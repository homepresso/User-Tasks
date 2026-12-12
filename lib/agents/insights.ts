/**
 * Agent insights (client-safe, pure): how agents are used — runs, people,
 * success rate, duration, tokens and estimated cost in USD — for app
 * dashboard widgets (agent_kpis, agent_trend, agent_breakdown,
 * agent_leaderboard, agent_recent_runs), GET /api/v1/agents/insights and the
 * MCP tool agents_insights_get. lib/services/agent-insights.ts loads the
 * data for the viewer's scope; everything here is unit-tested
 * (__tests__/agent-insights.test.ts).
 *
 * Input is a "cube": agent runs (public.agent_runs) and in-product Agent
 * requests (public.assistant_usage) already grouped per UTC day, kind,
 * agent, entry point, capability, provider, model, person, outcome and cost
 * status — from the SQL function public.agent_insights_cube, or built here
 * from raw rows (cubeFromInsightRuns / cubeFromInsightRequests) when the
 * function isn't deployed yet.
 *
 * Definitions:
 *  - person: the run's initiated_by, else actor_id; the request's user.
 *  - entry point: how the run started (caller_type): workflow step, API,
 *    MCP, app, designer & tests, evaluation; in-product Agent requests are
 *    their own entry points (Agent chat, PDF import AI, redaction AI).
 *  - use case: there is no use-case field on agents, so it is derived —
 *    the agent's first tag, or (no tags) the agent itself; an in-product
 *    Agent request's capability (Form help, Task help, Building help).
 *  - success rate: successful ÷ finished (successful + errors); runs still
 *    running or waiting for approval are left out.
 *  - cost (USD): the cost stored with each run when it was priced in USD;
 *    runs recorded without a cost are estimated at today's price
 *    (`estimated_usd`); runs priced in another currency are counted in
 *    `other_currency_runs` and left out of the USD total, never converted.
 */
import { costOf, resolvePrice, type ModelPrice } from './pricing'
import { CAPABILITY_LABELS } from '@/lib/assistants/types'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

export const INSIGHT_SCOPES = ['auto', 'me', 'reports', 'my_teams', 'team', 'workspace'] as const
export type InsightScope = (typeof INSIGHT_SCOPES)[number]
export type ResolvedInsightScope = Exclude<InsightScope, 'auto'>
export const INSIGHT_SCOPE_LABELS: Record<InsightScope, string> = {
  auto: 'Widest I may see', me: 'Me', reports: 'Me and my reports', my_teams: 'Teams I lead', team: 'A team', workspace: 'Whole workspace',
}

export const INSIGHT_KPIS = ['runs', 'users', 'success_rate', 'avg_duration', 'tokens', 'cost'] as const
export type InsightKpi = (typeof INSIGHT_KPIS)[number]
export const INSIGHT_KPI_LABELS: Record<InsightKpi, string> = {
  runs: 'Agent runs', users: 'People', success_rate: 'Success rate', avg_duration: 'Avg duration', tokens: 'Tokens', cost: 'Est. cost (USD)',
}

/** What a chart / table measures. */
export const INSIGHT_MEASURES = ['runs', 'tokens', 'cost'] as const
export type InsightMeasure = (typeof INSIGHT_MEASURES)[number]
export const INSIGHT_MEASURE_LABELS: Record<InsightMeasure, string> = { runs: 'Runs', tokens: 'Tokens', cost: 'Cost (USD)' }

export const INSIGHT_BREAKDOWNS = ['agent', 'use_case', 'entry', 'model', 'provider', 'outcome'] as const
export type InsightBreakdown = (typeof INSIGHT_BREAKDOWNS)[number]
export const INSIGHT_BREAKDOWN_LABELS: Record<InsightBreakdown, string> = {
  agent: 'Agent', use_case: 'Use case', entry: 'Entry point', model: 'Model', provider: 'Provider', outcome: 'Outcome',
}

export const INSIGHT_STACKS = ['none', 'outcome', 'agent', 'entry', 'model'] as const
export type InsightStack = (typeof INSIGHT_STACKS)[number]

export const INSIGHT_LEADERBOARDS = ['person', 'team'] as const
export type InsightLeaderboard = (typeof INSIGHT_LEADERBOARDS)[number]

export const INSIGHT_OUTCOMES = ['completed', 'failed', 'waiting', 'running', 'cancelled'] as const
export type InsightOutcome = (typeof INSIGHT_OUTCOMES)[number]
export const INSIGHT_OUTCOME_LABELS: Record<InsightOutcome, string> = {
  completed: 'Succeeded', failed: 'Failed', waiting: 'Waiting for approval', running: 'Running', cancelled: 'Cancelled',
}

/** Entry points (agent_runs.caller_type, assistant_usage.source). */
export const INSIGHT_ENTRY_LABELS: Record<string, string> = {
  workflow: 'Workflow step',
  api: 'API',
  mcp: 'MCP',
  app_widget: 'App',
  queued: 'Queued (API, MCP or app)',
  manual: 'Designer & tests',
  eval: 'Evaluation',
  embedded_widget: 'Embedded widget',
  assistant: 'In-product Agent',
  pdf_import: 'PDF import AI',
  redact_ai: 'Redaction AI',
  other: 'Other',
}
export const INSIGHT_ENTRIES = Object.keys(INSIGHT_ENTRY_LABELS)

export const INSIGHT_INCLUDE = ['all', 'agents', 'assistant'] as const
export type InsightInclude = (typeof INSIGHT_INCLUDE)[number]

/** Team member roles that lead a team (user_teams.role). */
export const LEAD_TEAM_ROLES: readonly string[] = ['lead', 'manager', 'owner']

/** Longest period one read covers. */
export const MAX_INSIGHT_DAYS = 366
export const RESTRICTED_AGENT_KEY = 'restricted'
export const RESTRICTED_AGENT_LABEL = 'Restricted agent'

export interface InsightRow {
  day: string
  kind: 'agent' | 'assistant'
  agent_id: string | null
  entry: string
  capability: string | null
  provider: string | null
  model: string | null
  user_id: string | null
  outcome: InsightOutcome
  cost_status: 'priced' | 'unknown'
  cost_currency: string | null
  runs: number
  duration_ms: number
  timed_runs: number
  input_tokens: number
  output_tokens: number
  cached_tokens: number
  cache_write_tokens: number
  total_tokens: number
  cost_amount: number | null
}

export interface InsightNames {
  agents?: Record<string, { name: string; tags?: readonly string[] | null; provider?: string | null }>
  users?: Record<string, string>
  teams?: Record<string, string>
  /** Agents the viewer may not see (object grants): counted under "Restricted agent". */
  hidden?: ReadonlySet<string>
}

export interface PriceLayersLike { workspace?: readonly ModelPrice[]; instance?: readonly ModelPrice[]; defaults?: readonly ModelPrice[] }

/* ── Building the cube ─────────────────────────────────────────────────── */

const num = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
const OUTCOMES = new Set<string>(INSIGHT_OUTCOMES)
const RUN_ENTRIES = new Set(['manual', 'api', 'mcp', 'app_widget', 'queued', 'eval', 'embedded_widget'])

/** An agent run's entry point (same rule as the SQL function). */
export function runEntry(r: { caller_type?: string | null; workflow_run_id?: string | null }): string {
  if (r.caller_type === 'workflow_node' || r.workflow_run_id) return 'workflow'
  return r.caller_type && RUN_ENTRIES.has(r.caller_type) ? r.caller_type : 'other'
}

/** An agent run's outcome bucket (same rule as the SQL function). */
export function runOutcome(r: { status?: string | null; paused_at?: string | null }): InsightOutcome {
  if (r.status === 'completed') return 'completed'
  if (r.status === 'failed' || r.status === 'error' || r.status === 'timeout') return 'failed'
  if (r.status === 'cancelled') return 'cancelled'
  if (r.status === 'awaiting_approval' || r.paused_at) return 'waiting'
  return 'running'
}

export function requestOutcome(status: string | null | undefined): InsightOutcome {
  return status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : status === 'cancelled' ? 'cancelled' : 'waiting'
}

const DIMS: ReadonlyArray<keyof InsightRow> = ['day', 'kind', 'agent_id', 'entry', 'capability', 'provider', 'model', 'user_id', 'outcome', 'cost_status', 'cost_currency']
const cubeKey = (r: InsightRow) => DIMS.map((k) => r[k] ?? '').join('\u0001')

function addInto(cube: Map<string, InsightRow>, row: InsightRow) {
  const key = cubeKey(row)
  const hit = cube.get(key)
  if (!hit) { cube.set(key, { ...row }); return }
  hit.runs += row.runs
  hit.duration_ms += row.duration_ms
  hit.timed_runs += row.timed_runs
  hit.input_tokens += row.input_tokens
  hit.output_tokens += row.output_tokens
  hit.cached_tokens += row.cached_tokens
  hit.cache_write_tokens += row.cache_write_tokens
  hit.total_tokens += row.total_tokens
  if (row.cost_amount !== null) hit.cost_amount = (hit.cost_amount ?? 0) + row.cost_amount
}

const dayOf = (ts: unknown) => {
  const t = Date.parse(String(ts ?? ''))
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null
}

/** Raw agent_runs rows → cube rows (fallback; same rules as the SQL function). */
export function cubeFromInsightRuns(rows: readonly any[]): InsightRow[] {
  const cube = new Map<string, InsightRow>()
  for (const r of rows) {
    const day = dayOf(r.started_at)
    if (!day) continue
    const priced = r.cost_status === 'priced' && Boolean(r.cost_currency)
    const input = num(r.input_tokens)
    const output = num(r.output_tokens)
    const duration = r.duration_ms === null || r.duration_ms === undefined || Number(r.duration_ms) < 0 ? null : num(r.duration_ms)
    addInto(cube, {
      day, kind: 'agent', agent_id: r.agent_id ?? null, entry: runEntry(r), capability: null,
      provider: r.price?.provider && r.price.provider !== '*' ? String(r.price.provider) : null, model: r.model ?? null,
      user_id: r.initiated_by ?? r.actor_id ?? null, outcome: runOutcome(r),
      cost_status: priced ? 'priced' : 'unknown', cost_currency: priced ? String(r.cost_currency) : null,
      runs: 1, duration_ms: duration ?? 0, timed_runs: duration === null ? 0 : 1,
      input_tokens: input, output_tokens: output,
      cached_tokens: typeof r.usage?.cached_tokens === 'number' ? r.usage.cached_tokens : 0,
      cache_write_tokens: typeof r.usage?.cache_write_tokens === 'number' ? r.usage.cache_write_tokens : 0,
      total_tokens: r.total_tokens == null ? input + output : num(r.total_tokens),
      cost_amount: priced ? num(r.cost_amount) : null,
    })
  }
  return [...cube.values()]
}

/** Raw assistant_usage rows → cube rows (fallback). */
export function cubeFromInsightRequests(rows: readonly any[]): InsightRow[] {
  const cube = new Map<string, InsightRow>()
  for (const r of rows) {
    const day = dayOf(r.created_at)
    if (!day) continue
    const priced = r.cost_status === 'priced' && Boolean(r.cost_currency)
    addInto(cube, {
      day, kind: 'assistant', agent_id: null, entry: r.source || 'assistant', capability: r.capability ?? null,
      provider: r.provider ?? null, model: r.model ?? null, user_id: r.user_id ?? null, outcome: requestOutcome(r.status),
      cost_status: priced ? 'priced' : 'unknown', cost_currency: priced ? String(r.cost_currency) : null,
      runs: 1, duration_ms: 0, timed_runs: 0,
      input_tokens: num(r.prompt_tokens), output_tokens: num(r.completion_tokens), cached_tokens: num(r.cached_tokens), cache_write_tokens: 0,
      total_tokens: num(r.total_tokens), cost_amount: priced ? num(r.cost_amount) : null,
    })
  }
  return [...cube.values()]
}

/** Rows of public.agent_insights_cube → cube rows (bigint / numeric arrive as strings). */
export function cubeFromInsightRpc(rows: readonly any[]): InsightRow[] {
  return rows.map((r) => {
    const priced = r.cost_status === 'priced' && Boolean(r.cost_currency)
    return {
      day: String(r.day).slice(0, 10),
      kind: r.kind === 'assistant' ? 'assistant' : 'agent',
      agent_id: r.agent_id ?? null, entry: String(r.entry ?? 'other'), capability: r.capability ?? null,
      provider: r.provider ?? null, model: r.model ?? null, user_id: r.user_id ?? null,
      outcome: OUTCOMES.has(r.outcome) ? r.outcome : 'running',
      cost_status: priced ? 'priced' : 'unknown', cost_currency: priced ? String(r.cost_currency) : null,
      runs: num(r.runs), duration_ms: num(r.duration_ms), timed_runs: num(r.timed_runs),
      input_tokens: num(r.input_tokens), output_tokens: num(r.output_tokens), cached_tokens: num(r.cached_tokens),
      cache_write_tokens: num(r.cache_write_tokens), total_tokens: num(r.total_tokens),
      cost_amount: priced ? num(r.cost_amount) : null,
    } satisfies InsightRow
  })
}

/* ── Cost in USD ───────────────────────────────────────────────────────── */

export interface CostedRow extends InsightRow {
  /** USD of this row: stored (priced in USD) or estimated at today's price; 0 when unknown / another currency. */
  usd: number
  /** Part of `usd` that is an estimate. */
  estimated_usd: number
  /** Runs priced in another currency (left out of USD). */
  other_currency_runs: number
  /** Runs with no price, even today. */
  unknown_cost_runs: number
}

const round = (v: number, digits = 8) => Math.round(v * 10 ** digits) / 10 ** digits

/** Each row's USD cost: stored, else estimated at today's price (workspace → instance → shipped prices). */
export function costRows(cube: readonly InsightRow[], layers: PriceLayersLike, names: InsightNames = {}): CostedRow[] {
  const cache = new Map<string, ReturnType<typeof resolvePrice>>()
  return cube.map((r) => {
    if (r.cost_status === 'priced') {
      const usd = r.cost_currency === 'USD' ? r.cost_amount ?? 0 : 0
      return { ...r, usd, estimated_usd: 0, other_currency_runs: r.cost_currency === 'USD' ? 0 : r.runs, unknown_cost_runs: 0 }
    }
    if (!r.total_tokens && !r.input_tokens && !r.output_tokens) return { ...r, usd: 0, estimated_usd: 0, other_currency_runs: 0, unknown_cost_runs: 0 }
    const provider = r.provider ?? (r.agent_id ? names.agents?.[r.agent_id]?.provider ?? null : null)
    const key = `${provider ?? ''}:${r.model ?? ''}`
    if (!cache.has(key)) cache.set(key, r.model ? resolvePrice(layers, provider ?? '', r.model) : null)
    const price = cache.get(key)
    if (!price) return { ...r, usd: 0, estimated_usd: 0, other_currency_runs: 0, unknown_cost_runs: r.runs }
    if (price.currency !== 'USD') return { ...r, usd: 0, estimated_usd: 0, other_currency_runs: r.runs, unknown_cost_runs: 0 }
    const amount = costOf({ prompt_tokens: r.input_tokens, completion_tokens: r.output_tokens, cached_tokens: r.cached_tokens, cache_write_tokens: r.cache_write_tokens }, price)
    return { ...r, usd: amount, estimated_usd: amount, other_currency_runs: 0, unknown_cost_runs: 0 }
  })
}

/* ── Totals (KPI tiles) ────────────────────────────────────────────────── */

export interface InsightTotals {
  runs: number
  /** Distinct people (runs with no person, e.g. scheduled workflow runs, count in runs only). */
  users: number
  succeeded: number
  failed: number
  /** succeeded ÷ (succeeded + failed), 0..1; null when nothing finished. */
  success_rate: number | null
  /** Mean duration of the runs that recorded one (in-product Agent requests record none); null without any. */
  avg_duration_ms: number | null
  tokens: number
  input_tokens: number
  output_tokens: number
  cost_usd: number
  estimated_usd: number
  other_currency_runs: number
  unknown_cost_runs: number
  agents: number
}

export function insightTotals(rows: readonly CostedRow[]): InsightTotals {
  const users = new Set<string>()
  const agents = new Set<string>()
  const t = { runs: 0, succeeded: 0, failed: 0, duration: 0, timed: 0, tokens: 0, input: 0, output: 0, usd: 0, est: 0, other: 0, unknown: 0 }
  for (const r of rows) {
    t.runs += r.runs
    if (r.outcome === 'completed') t.succeeded += r.runs
    if (r.outcome === 'failed') t.failed += r.runs
    t.duration += r.duration_ms
    t.timed += r.timed_runs
    t.tokens += r.total_tokens
    t.input += r.input_tokens
    t.output += r.output_tokens
    t.usd += r.usd
    t.est += r.estimated_usd
    t.other += r.other_currency_runs
    t.unknown += r.unknown_cost_runs
    if (r.user_id) users.add(r.user_id)
    if (r.agent_id) agents.add(r.agent_id)
  }
  const finished = t.succeeded + t.failed
  return {
    runs: t.runs, users: users.size, succeeded: t.succeeded, failed: t.failed,
    success_rate: finished ? round(t.succeeded / finished, 4) : null,
    avg_duration_ms: t.timed ? Math.round(t.duration / t.timed) : null,
    tokens: t.tokens, input_tokens: t.input, output_tokens: t.output,
    cost_usd: round(t.usd, 6), estimated_usd: round(t.est, 6), other_currency_runs: t.other, unknown_cost_runs: t.unknown, agents: agents.size,
  }
}

/** Change from the previous period, as a fraction (0.25 = +25%); null without a base. */
export function changeOf(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null || previous === 0) return null
  return round((current - previous) / Math.abs(previous), 4)
}

/* ── Grouping ──────────────────────────────────────────────────────────── */

export function agentLabel(id: string | null, names: InsightNames): string {
  if (!id) return 'No agent'
  if (id === RESTRICTED_AGENT_KEY || names.hidden?.has(id)) return RESTRICTED_AGENT_LABEL
  return names.agents?.[id]?.name || 'Deleted agent'
}

const agentKey = (id: string | null, names: InsightNames) => (id && names.hidden?.has(id) ? RESTRICTED_AGENT_KEY : id ?? 'none')

/**
 * A row's use case: the in-product Agent's capability; an agent's first tag,
 * else the agent itself (no use-case field exists on agents — see the header).
 */
export function insightUseCase(r: Pick<InsightRow, 'kind' | 'agent_id' | 'capability' | 'entry'>, names: InsightNames): { key: string; label: string } {
  if (r.kind === 'assistant') {
    if (r.entry !== 'assistant') return { key: `source:${r.entry}`, label: INSIGHT_ENTRY_LABELS[r.entry] ?? r.entry }
    const cap = r.capability ?? 'other'
    return { key: `capability:${cap}`, label: (CAPABILITY_LABELS as Record<string, string>)[cap] ?? 'Agent chat' }
  }
  if (r.agent_id && names.hidden?.has(r.agent_id)) return { key: RESTRICTED_AGENT_KEY, label: RESTRICTED_AGENT_LABEL }
  const tag = r.agent_id ? names.agents?.[r.agent_id]?.tags?.find((t) => typeof t === 'string' && t.trim()) : undefined
  if (tag) return { key: `tag:${tag.trim().toLowerCase()}`, label: tag.trim() }
  return { key: `agent:${r.agent_id ?? 'none'}`, label: agentLabel(r.agent_id, names) }
}

export function groupOf(r: InsightRow, by: InsightBreakdown | Exclude<InsightStack, 'none'>, names: InsightNames): { key: string; label: string } {
  switch (by) {
    case 'agent':
      if (r.kind === 'assistant') return { key: 'assistant', label: 'In-product Agent' }
      return { key: agentKey(r.agent_id, names), label: agentLabel(r.agent_id, names) }
    case 'use_case': return insightUseCase(r, names)
    case 'entry': return { key: r.entry, label: INSIGHT_ENTRY_LABELS[r.entry] ?? r.entry }
    case 'model': return { key: r.model || 'unknown', label: r.model || 'Unknown model' }
    case 'provider': {
      const p = r.provider ?? (r.agent_id ? names.agents?.[r.agent_id]?.provider ?? null : null)
      return { key: p || 'unknown', label: p ? providerLabel(p) : 'Unknown provider' }
    }
    case 'outcome': return { key: r.outcome, label: INSIGHT_OUTCOME_LABELS[r.outcome] }
  }
}

const PROVIDER_LABELS: Record<string, string> = { openai: 'OpenAI', anthropic: 'Anthropic', azure_openai: 'Azure OpenAI', azure: 'Azure OpenAI', google: 'Google', gemini: 'Google Gemini', ollama: 'Ollama', bedrock: 'Amazon Bedrock', mistral: 'Mistral', usertasks: 'UserTasks trial' }
export function providerLabel(p: string): string {
  return PROVIDER_LABELS[p.toLowerCase()] ?? p
}

export const measureOf = (r: CostedRow, m: InsightMeasure) => (m === 'runs' ? r.runs : m === 'tokens' ? r.total_tokens : r.usd)

export interface InsightGroupRow {
  key: string
  label: string
  runs: number
  succeeded: number
  failed: number
  tokens: number
  cost_usd: number
  /** Share of the measure's total, 0..1. */
  share: number
  /** The measure the rows are ranked by. */
  value: number
}

/** Rows grouped by one dimension, ranked by the measure (largest first); past `limit` they fold into "Other". */
export function insightBreakdown(rows: readonly CostedRow[], by: InsightBreakdown, measure: InsightMeasure, names: InsightNames, limit = 10): InsightGroupRow[] {
  const groups = new Map<string, InsightGroupRow>()
  for (const r of rows) {
    const g = groupOf(r, by, names)
    const e = groups.get(g.key) ?? { key: g.key, label: g.label, runs: 0, succeeded: 0, failed: 0, tokens: 0, cost_usd: 0, share: 0, value: 0 }
    e.runs += r.runs
    if (r.outcome === 'completed') e.succeeded += r.runs
    if (r.outcome === 'failed') e.failed += r.runs
    e.tokens += r.total_tokens
    e.cost_usd += r.usd
    e.value += measureOf(r, measure)
    groups.set(g.key, e)
  }
  return rankGroups([...groups.values()], limit)
}

function rankGroups(list: InsightGroupRow[], limit: number): InsightGroupRow[] {
  const total = list.reduce((a, g) => a + g.value, 0)
  const sorted = list.filter((g) => g.runs > 0).sort((a, b) => b.value - a.value || b.runs - a.runs || a.label.localeCompare(b.label))
  const top = sorted.slice(0, Math.max(1, limit))
  const rest = sorted.slice(top.length)
  if (rest.length) {
    top.push(rest.reduce((o, g) => ({ ...o, runs: o.runs + g.runs, succeeded: o.succeeded + g.succeeded, failed: o.failed + g.failed, tokens: o.tokens + g.tokens, cost_usd: o.cost_usd + g.cost_usd, value: o.value + g.value }),
      { key: '__other', label: `Other (${rest.length})`, runs: 0, succeeded: 0, failed: 0, tokens: 0, cost_usd: 0, share: 0, value: 0 }))
  }
  return top.map((g) => ({ ...g, cost_usd: round(g.cost_usd, 6), value: round(g.value, 6), share: total ? round(g.value / total, 4) : 0 }))
}

/**
 * People or teams ranked by the measure. Teams: a person's runs count for
 * each of their teams (`teamsOf`), only the teams in `teamIds` when given;
 * runs with no person are left out.
 */
export function insightLeaderboard(rows: readonly CostedRow[], by: InsightLeaderboard, measure: InsightMeasure, names: InsightNames, opts: { teamsOf?: ReadonlyMap<string, readonly string[]>; teamIds?: readonly string[] | null; limit?: number } = {}): InsightGroupRow[] {
  const groups = new Map<string, InsightGroupRow>()
  const allowed = opts.teamIds ? new Set(opts.teamIds) : null
  const add = (key: string, label: string, r: CostedRow) => {
    const e = groups.get(key) ?? { key, label, runs: 0, succeeded: 0, failed: 0, tokens: 0, cost_usd: 0, share: 0, value: 0 }
    e.runs += r.runs
    if (r.outcome === 'completed') e.succeeded += r.runs
    if (r.outcome === 'failed') e.failed += r.runs
    e.tokens += r.total_tokens
    e.cost_usd += r.usd
    e.value += measureOf(r, measure)
    groups.set(key, e)
  }
  for (const r of rows) {
    if (!r.user_id) continue
    if (by === 'person') { add(r.user_id, names.users?.[r.user_id] ?? 'Former member', r); continue }
    for (const team of opts.teamsOf?.get(r.user_id) ?? []) {
      if (allowed && !allowed.has(team)) continue
      add(team, names.teams?.[team] ?? 'Team', r)
    }
  }
  return rankGroups([...groups.values()], opts.limit ?? 10)
}

/* ── Over time ─────────────────────────────────────────────────────────── */

export type InsightInterval = 'day' | 'week' | 'month'

/** The bucket of a UTC day: itself, its week's Monday, or YYYY-MM. */
export function bucketOf(day: string, interval: InsightInterval): string {
  if (interval === 'month') return day.slice(0, 7)
  if (interval === 'day') return day
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7))
  return d.toISOString().slice(0, 10)
}

export function bucketName(key: string, interval: InsightInterval): string {
  const d = new Date(interval === 'month' ? `${key}-01T00:00:00Z` : `${key}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return key
  if (interval === 'month') return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })
  const day = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  return interval === 'week' ? `Wk of ${day}` : day
}

export interface InsightTrend {
  interval: InsightInterval
  measure: InsightMeasure
  stack_by: InsightStack
  series: Array<{ key: string; label: string }>
  /** One point per bucket (empty buckets as zero): `value` the total, `values` per series. */
  points: Array<{ key: string; label: string; value: number; values: Record<string, number> }>
}

const TREND_SERIES = 6

/** The measure per time bucket, stacked by a dimension (its top 6, the rest as Other). */
export function insightTrend(rows: readonly CostedRow[], days: readonly string[], interval: InsightInterval, measure: InsightMeasure, stackBy: InsightStack, names: InsightNames): InsightTrend {
  const buckets: string[] = []
  for (const d of days) { const k = bucketOf(d, interval); if (buckets[buckets.length - 1] !== k) buckets.push(k) }
  const totals = new Map<string, { label: string; value: number }>()
  const keyed = rows.map((r) => {
    const g = stackBy === 'none' ? { key: 'value', label: INSIGHT_MEASURE_LABELS[measure] } : groupOf(r, stackBy, names)
    const t = totals.get(g.key) ?? { label: g.label, value: 0 }
    t.value += measureOf(r, measure)
    totals.set(g.key, t)
    return { r, g }
  })
  let ranked = [...totals.entries()].filter(([, t]) => t.value > 0).sort((a, b) => b[1].value - a[1].value)
  if (stackBy === 'outcome') ranked = INSIGHT_OUTCOMES.filter((o) => totals.get(o)?.value).map((o) => [o, totals.get(o)!] as [string, { label: string; value: number }])
  const top = ranked.slice(0, TREND_SERIES).map(([k]) => k)
  const other = ranked.length > TREND_SERIES
  const series = [...top.map((k) => ({ key: k, label: totals.get(k)!.label })), ...(other ? [{ key: 'other', label: 'Other' }] : [])]
  const index = new Map(buckets.map((b, i) => [b, i]))
  const points = buckets.map((b) => ({ key: b, label: bucketName(b, interval), value: 0, values: Object.fromEntries(series.map((s) => [s.key, 0])) as Record<string, number> }))
  const topSet = new Set(top)
  for (const { r, g } of keyed) {
    const i = index.get(bucketOf(r.day, interval))
    if (i === undefined) continue
    const v = measureOf(r, measure)
    points[i].value += v
    const slot = topSet.has(g.key) ? g.key : other ? 'other' : null
    if (slot) points[i].values[slot] += v
  }
  const rounded = points.map((p) => ({ ...p, value: round(p.value, 6), values: Object.fromEntries(Object.entries(p.values).map(([k, v]) => [k, round(v, 6)])) }))
  return { interval, measure, stack_by: stackBy, series: stackBy === 'none' ? [] : series, points: rounded }
}

/* ── Scope (who the viewer may see) ────────────────────────────────────── */

export interface InsightAccess {
  /** May read workspace-wide totals: agents.view, observability.view or assistants.manage. */
  workspace: boolean
  /** May see workspace-wide figures per person: observability.view or assistants.manage. */
  workspacePeople: boolean
}

export interface ScopeFacts {
  /** The viewer (null: a credential with no person). */
  me: string | null
  access: InsightAccess
  /** Teams the viewer leads (user_teams.role lead / manager / owner). */
  ledTeams: readonly string[]
  /** Every team the viewer is a member of. */
  memberTeams: readonly string[]
  /** People below the viewer in the reporting lines (direct and indirect). */
  reports: readonly string[]
}

export type ScopeDecision =
  | { ok: true; scope: ResolvedInsightScope; teamIds: string[] | null; people: boolean; usersFrom: 'me' | 'reports' | 'teams' | 'all' }
  | { ok: false; reason: string }

/**
 * Which scope a request resolves to and whether figures per person may be
 * shown. Pure: the facts are loaded by lib/services/agent-insights.ts.
 *  - me: anyone signed in (their own runs).
 *  - reports: themselves and everyone below them in the reporting lines.
 *  - my_teams / team: teams the viewer leads; workspace readers may pick any team.
 *  - workspace: workspace readers only.
 *  - auto: the widest of these the viewer may see.
 */
export function decideScope(requested: InsightScope, facts: ScopeFacts, teamId?: string | null): ScopeDecision {
  const { access } = facts
  if (!facts.me && requested !== 'workspace' && requested !== 'auto') return { ok: false, reason: 'This view needs a signed-in person' }
  switch (requested) {
    case 'auto':
      if (access.workspace) return { ok: true, scope: 'workspace', teamIds: null, people: access.workspacePeople, usersFrom: 'all' }
      if (!facts.me) return { ok: false, reason: 'Agent insights for the whole workspace need the View agents or View event stream permission' }
      if (facts.ledTeams.length) return { ok: true, scope: 'my_teams', teamIds: [...facts.ledTeams], people: true, usersFrom: 'teams' }
      if (facts.reports.length) return { ok: true, scope: 'reports', teamIds: null, people: true, usersFrom: 'reports' }
      return { ok: true, scope: 'me', teamIds: null, people: true, usersFrom: 'me' }
    case 'me': return { ok: true, scope: 'me', teamIds: null, people: true, usersFrom: 'me' }
    case 'reports': return { ok: true, scope: 'reports', teamIds: null, people: true, usersFrom: 'reports' }
    case 'my_teams': {
      const teams = access.workspace ? [...new Set([...facts.memberTeams, ...facts.ledTeams])] : [...facts.ledTeams]
      if (!teams.length) return { ok: false, reason: access.workspace ? 'You aren\'t in a team' : 'You don\'t lead a team: team insights are for team leads' }
      return { ok: true, scope: 'my_teams', teamIds: teams, people: access.workspacePeople || teams.every((t) => facts.ledTeams.includes(t)), usersFrom: 'teams' }
    }
    case 'team': {
      if (!teamId) return { ok: false, reason: 'Choose a team' }
      const leads = facts.ledTeams.includes(teamId)
      if (!leads && !access.workspace) return { ok: false, reason: 'Only the team\'s leads and people who may see the whole workspace can see this team\'s agent insights' }
      return { ok: true, scope: 'team', teamIds: [teamId], people: leads || access.workspacePeople, usersFrom: 'teams' }
    }
    case 'workspace':
      if (!access.workspace) return { ok: false, reason: 'Agent insights for the whole workspace need the View agents or View event stream permission' }
      return { ok: true, scope: 'workspace', teamIds: null, people: access.workspacePeople, usersFrom: 'all' }
  }
}

/** The permissions behind InsightAccess (lib/permissions.ts keys). */
export function insightAccessFrom(has: (permission: string) => boolean): InsightAccess {
  const people = has('observability.view') || has('assistants.manage')
  return { workspace: people || has('agents.view'), workspacePeople: people }
}
