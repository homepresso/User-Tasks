/**
 * Agent insights (server): how agents are used in the viewer's scope — app
 * dashboard widgets (lib/services/app-widgets-more.ts → agentInsightWidget),
 * GET /api/v1/agents/insights, the MCP tool agents_insights_get and the ui
 * read agents.insights all call agentInsights() here. The rollups are pure
 * (lib/agents/insights.ts).
 *
 * Scope and permissions (decided on the server, never in the browser):
 *  - me: anyone signed in — the runs they started or that acted for them,
 *    and their in-product Agent requests.
 *  - reports: themselves and everyone below them in the reporting lines
 *    (lib/reporting-lines.ts; like the manager view of tasks).
 *  - my_teams / team: the members of teams the viewer leads (user_teams.role
 *    lead / manager / owner); people who may read the whole workspace may
 *    pick any team.
 *  - workspace: agents.view, observability.view or assistants.manage.
 *    Figures per person at workspace scope need observability.view or
 *    assistants.manage (like Costs → By person); team leads always see
 *    their own teams' people.
 *  - auto: the widest of these the viewer may see.
 * A scope the viewer may not use is a 403 (API / MCP) or an empty widget
 * with the reason; a config can never widen it.
 *
 * Agents the viewer may not see (object grants, deniedObjectIds — the same
 * helper every agent list uses) still count in totals, as "Restricted
 * agent", and their runs are never linked. Recent runs link to the run page
 * only when the viewer may open the run (filterVisibleAgentRuns).
 *
 * Rows are read with the service role after these checks, every query
 * pinned to ctx.tenantId: public.agent_insights_cube aggregates in SQL;
 * until that migration (20270221090000) is applied the rows are summed
 * here, capped at RAW_LIMIT per table (`truncated`).
 */

import { resolvePeriod, periodBounds, PeriodError, type Period } from '@/lib/agents/cost-breakdown'
import {
  INSIGHT_BREAKDOWNS, MAX_INSIGHT_DAYS, LEAD_TEAM_ROLES, RESTRICTED_AGENT_LABEL, changeOf, costRows, cubeFromInsightRequests, cubeFromInsightRpc, cubeFromInsightRuns,
  decideScope, insightAccessFrom, insightBreakdown, insightLeaderboard, insightTotals, insightTrend, agentLabel, INSIGHT_ENTRY_LABELS, INSIGHT_OUTCOME_LABELS, runEntry, runOutcome,
  type InsightBreakdown, type InsightGroupRow, type InsightInclude, type InsightInterval, type InsightLeaderboard, type InsightMeasure, type InsightNames, type InsightRow,
  type InsightScope, type InsightStack, type InsightTotals, type InsightTrend, type ResolvedInsightScope, type ScopeFacts,
} from '@/lib/agents/insights'
import { listReports, loadReportingIndex } from '@/lib/reporting-lines'
import { hasPerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { dbError, serviceRoleClient } from './_shared'
import { deniedObjectIds } from './object-access'
import { filterVisibleAgentRuns } from './run-visibility'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped tables / rpc */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RAW_LIMIT = 50_000
/** Most people a scope lists (a team / reporting subtree); larger scopes read the workspace and filter in SQL by that list anyway. */
const MAX_SCOPE_USERS = 5_000

export const INSIGHT_SECTIONS = ['totals', 'previous', 'trend', 'breakdowns', 'leaderboard', 'recent'] as const
export type InsightSection = (typeof INSIGHT_SECTIONS)[number]

export interface AgentInsightsQuery {
  scope?: InsightScope | null
  team_id?: string | null
  /** 7d, 30d, 90d, this_month, last_month; from / to (YYYY-MM-DD, inclusive) win. */
  period?: string | null
  from?: string | null
  to?: string | null
  agent_id?: string | null
  include?: InsightInclude | null
  /** Default: every section. */
  sections?: readonly InsightSection[] | null
  interval?: InsightInterval | null
  measure?: InsightMeasure | null
  stack_by?: InsightStack | null
  /** Default: every breakdown. */
  breakdowns?: readonly InsightBreakdown[] | null
  leaderboard_by?: InsightLeaderboard | null
  limit?: number | null
  recent_limit?: number | null
}

export interface RecentAgentRun {
  id: string
  agent_id: string | null
  agent: string
  status: string
  outcome: string
  outcome_label: string
  entry: string
  entry_label: string
  model: string | null
  person: string | null
  tokens: number
  cost_usd: number | null
  duration_ms: number | null
  started_at: string
  /** The run page, when the viewer may open the run. */
  href: string | null
}

export interface AgentInsights {
  scope: ResolvedInsightScope
  scope_label: string
  team_ids: string[] | null
  /** May this viewer see figures per person in this scope? */
  people: boolean
  period: { from: string; to: string; preset: string; days: number }
  include: InsightInclude
  agent_id: string | null
  currency: 'USD'
  totals?: InsightTotals
  previous?: InsightTotals | null
  change?: Partial<Record<'runs' | 'users' | 'success_rate' | 'avg_duration_ms' | 'tokens' | 'cost_usd', number | null>>
  trend?: InsightTrend
  breakdowns?: Partial<Record<InsightBreakdown, InsightGroupRow[]>>
  leaderboard?: { by: InsightLeaderboard; rows: InsightGroupRow[] } | null
  recent?: RecentAgentRun[]
  /** The rows were summed in the app and capped (the SQL function isn't deployed yet). */
  truncated: boolean
  aggregated_in: 'database' | 'app'
  notes: string[]
}

/* ── Scope ─────────────────────────────────────────────────────────────── */

/** The viewer's scope facts (their teams, reports, workspace access): exported for the Home agent widget settings. */
export async function scopeFacts(ctx: ServiceContext, db: AnySupabaseClient): Promise<ScopeFacts> {
  const access = insightAccessFrom((p) => hasPerm(ctx, p))
  const me = ctx.actorId && UUID_RE.test(ctx.actorId) ? ctx.actorId : null
  if (!me) return { me: null, access, ledTeams: [], memberTeams: [], reports: [] }
  const [teams, index] = await Promise.all([
    (db as any).from('user_teams').select('team_id, role, team:teams!inner(tenant_id)').eq('user_id', me).eq('team.tenant_id', ctx.tenantId).limit(500),
    loadReportingIndex(db, ctx.tenantId).catch(() => null),
  ])
  if (teams.error) throw dbError(teams.error)
  const rows = (teams.data ?? []) as any[]
  return {
    me, access,
    memberTeams: rows.map((r) => String(r.team_id)),
    ledTeams: rows.filter((r) => LEAD_TEAM_ROLES.includes(String(r.role ?? '').toLowerCase())).map((r) => String(r.team_id)),
    reports: index ? listReports(index, me, { indirect: true }).map((r) => r.user_id) : [],
  }
}

/** Members of these teams (this workspace's teams only). */
async function teamMembers(db: AnySupabaseClient, tenantId: string, teamIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  const ids = teamIds.filter((t) => UUID_RE.test(t))
  if (!ids.length) return out
  const { data, error } = await (db as any).from('user_teams').select('user_id, team_id, team:teams!inner(tenant_id)').in('team_id', ids).eq('team.tenant_id', tenantId).limit(MAX_SCOPE_USERS)
  if (error) throw dbError(error)
  for (const r of (data ?? []) as any[]) {
    const u = String(r.user_id)
    out.set(u, [...(out.get(u) ?? []), String(r.team_id)])
  }
  return out
}

/** Every person's teams in the workspace (team leaderboards at workspace scope). */
async function allTeamsOf(db: AnySupabaseClient, tenantId: string): Promise<Map<string, string[]>> {
  const { data, error } = await (db as any).from('teams').select('id').eq('tenant_id', tenantId).limit(2_000)
  if (error) throw dbError(error)
  return teamMembers(db, tenantId, ((data ?? []) as any[]).map((t) => String(t.id)))
}

export interface ResolvedScope {
  scope: ResolvedInsightScope
  teamIds: string[] | null
  people: boolean
  /** null = every run of the workspace. */
  userIds: string[] | null
  /** Person → their teams in scope (team scopes). */
  teamsOf: Map<string, string[]> | null
}

/** The viewer's scope for a request (403 when they may not use it). */
export async function resolveInsightScope(ctx: ServiceContext, requested: InsightScope, teamId?: string | null): Promise<ResolvedScope> {
  const db = await serviceRoleClient(ctx)
  const team = teamId && UUID_RE.test(teamId) ? teamId : null
  if (requested === 'team' && teamId && !team) throw ServiceError.validation('team_id must be a team id')
  if (team) {
    const { data } = await (db as any).from('teams').select('id').eq('tenant_id', ctx.tenantId).eq('id', team).maybeSingle()
    if (!data) throw ServiceError.notFound('Team not found')
  }
  const facts = await scopeFacts(ctx, db)
  const decision = decideScope(requested, facts, team)
  if (!decision.ok) throw ServiceError.forbidden(decision.reason)
  if (decision.usersFrom === 'all') return { scope: decision.scope, teamIds: null, people: decision.people, userIds: null, teamsOf: null }
  if (decision.usersFrom === 'me') return { scope: decision.scope, teamIds: null, people: decision.people, userIds: [facts.me!], teamsOf: null }
  if (decision.usersFrom === 'reports') return { scope: decision.scope, teamIds: null, people: decision.people, userIds: [facts.me!, ...facts.reports].slice(0, MAX_SCOPE_USERS), teamsOf: null }
  const teamsOf = await teamMembers(db, ctx.tenantId, decision.teamIds ?? [])
  return { scope: decision.scope, teamIds: decision.teamIds, people: decision.people, userIds: [...teamsOf.keys()], teamsOf }
}

/* ── Period ────────────────────────────────────────────────────────────── */

export function insightPeriod(query: Pick<AgentInsightsQuery, 'period' | 'from' | 'to'>, now?: Date): Period {
  try {
    const p = resolvePeriod({ preset: query.from || query.to ? null : (query.period ?? '30d'), from: query.from, to: query.to }, now)
    if (p.days.length > MAX_INSIGHT_DAYS) throw new PeriodError(`A period covers at most ${MAX_INSIGHT_DAYS} days`)
    return p
  } catch (error) {
    if (error instanceof PeriodError) throw ServiceError.validation(error.message)
    throw error
  }
}

/** The period just before, of the same length. */
export function previousPeriod(period: Period): Period {
  const day = 86_400_000
  const len = period.days.length
  const to = new Date(Date.parse(`${period.from}T00:00:00Z`) - day).toISOString().slice(0, 10)
  const from = new Date(Date.parse(`${to}T00:00:00Z`) - (len - 1) * day).toISOString().slice(0, 10)
  return resolvePeriod({ from, to })
}

/* ── Loading ───────────────────────────────────────────────────────────── */

async function loadCube(db: any, tenantId: string, period: Period, scope: ResolvedScope, agentId: string | null, include: InsightInclude): Promise<{ rows: InsightRow[]; truncated: boolean; aggregatedIn: 'database' | 'app' }> {
  const { fromIso, toIso } = periodBounds(period)
  if (scope.userIds && !scope.userIds.length) return { rows: [], truncated: false, aggregatedIn: 'database' }
  const keep = (rows: InsightRow[]) => rows.filter((r) => (include === 'agents' ? r.kind === 'agent' : include === 'assistant' ? r.kind === 'assistant' : true))
  try {
    const { data, error } = await db.rpc('agent_insights_cube', {
      p_tenant_id: tenantId, p_from: fromIso, p_to: toIso, p_user_ids: scope.userIds, p_agent_id: agentId, p_include_assistant: include !== 'agents' && !agentId,
    })
    if (!error && Array.isArray(data)) return { rows: keep(cubeFromInsightRpc(data)), truncated: false, aggregatedIn: 'database' }
    if (error && !/agent_insights_cube|function|schema cache/i.test(String(error.message ?? ''))) throw dbError(error)
  } catch (error) {
    if (error instanceof ServiceError) throw error
    /* not deployed: sum the rows here */
  }
  const users = scope.userIds
  const ids = users ? users.filter((u) => UUID_RE.test(u)) : null
  let runs: any = include === 'assistant' ? null : db.from('agent_runs')
    .select('started_at, agent_id, caller_type, workflow_run_id, price, model, initiated_by, actor_id, status, paused_at, duration_ms, cost_status, cost_currency, cost_amount, input_tokens, output_tokens, total_tokens, usage')
    .eq('tenant_id', tenantId).gte('started_at', fromIso).lt('started_at', toIso)
  if (runs && agentId) runs = runs.eq('agent_id', agentId)
  if (runs && ids) runs = runs.or(`initiated_by.in.(${ids.join(',')}),and(initiated_by.is.null,actor_id.in.(${ids.join(',')}))`)
  // source / cached_tokens: migration 20270126130000 (a database without them reads the rest).
  const readRequests = (columns: string) => {
    if (include === 'agents' || agentId) return Promise.resolve({ data: [], error: null })
    let q: any = db.from('assistant_usage').select(columns).eq('tenant_id', tenantId).gte('created_at', fromIso).lt('created_at', toIso)
    if (ids) q = q.in('user_id', ids)
    return q.order('created_at', { ascending: false }).limit(RAW_LIMIT)
  }
  const base = 'created_at, user_id, capability, provider, model, status, cost_status, cost_currency, cost_amount, prompt_tokens, completion_tokens, total_tokens'
  const [r1, first] = await Promise.all([runs ? runs.order('started_at', { ascending: false }).limit(RAW_LIMIT) : { data: [] }, readRequests(`${base}, source, cached_tokens`)])
  if (r1.error) throw dbError(r1.error)
  const r2 = first.error ? await readRequests(base) : first
  const reqRows = r2.error ? [] : (r2.data ?? []) as any[]
  const runRows = (r1.data ?? []) as any[]
  return { rows: [...cubeFromInsightRuns(runRows), ...cubeFromInsightRequests(reqRows)], truncated: runRows.length >= RAW_LIMIT || reqRows.length >= RAW_LIMIT, aggregatedIn: 'app' }
}

async function agentInfo(db: any, tenantId: string): Promise<NonNullable<InsightNames['agents']>> {
  const [{ data: agents }, { data: integrations }] = await Promise.all([
    db.from('agents').select('id, name, tags, integration_id').eq('tenant_id', tenantId).limit(5_000),
    db.from('integrations').select('id, type, base_url:config->>base_url').eq('tenant_id', tenantId).limit(5_000),
  ])
  const { agentProviderKind } = await import('@/lib/agents/provider')
  const kinds = new Map(((integrations ?? []) as any[]).map((i) => [String(i.id), agentProviderKind(i.type, i.base_url)]))
  return Object.fromEntries(((agents ?? []) as any[]).map((a) => [String(a.id), {
    name: String(a.name ?? ''), tags: Array.isArray(a.tags) ? a.tags.map(String) : [], provider: a.integration_id ? kinds.get(String(a.integration_id)) ?? null : null,
  }]))
}

async function peopleNames(db: any, ids: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const unique = [...new Set(ids.filter((id) => UUID_RE.test(id)))]
  for (let i = 0; i < unique.length; i += 500) {
    const { data } = await db.from('users').select('id, display_name, email').in('id', unique.slice(i, i + 500))
    for (const u of (data ?? []) as any[]) out[String(u.id)] = String(u.display_name || (u.email ? String(u.email).split('@')[0] : '') || 'Member')
  }
  return out
}

async function teamNames(db: any, tenantId: string, ids: string[]): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter((id) => UUID_RE.test(id)))]
  if (!unique.length) return {}
  const { data } = await db.from('teams').select('id, name').eq('tenant_id', tenantId).in('id', unique.slice(0, 2_000))
  return Object.fromEntries(((data ?? []) as any[]).map((t) => [String(t.id), String(t.name ?? 'Team')]))
}

async function recentRuns(ctx: ServiceContext, db: any, period: Period, scope: ResolvedScope, agentId: string | null, names: InsightNames, limit: number, layers: Parameters<typeof costRows>[1]): Promise<RecentAgentRun[]> {
  if (scope.userIds && !scope.userIds.length) return []
  const { fromIso, toIso } = periodBounds(period)
  let q = db.from('agent_runs')
    .select('id, agent_id, status, paused_at, model, caller_type, workflow_run_id, initiated_by, actor_id, total_tokens, input_tokens, output_tokens, usage, price, cost_amount, cost_currency, cost_status, duration_ms, started_at')
    .eq('tenant_id', ctx.tenantId).gte('started_at', fromIso).lt('started_at', toIso)
  if (agentId) q = q.eq('agent_id', agentId)
  const ids = scope.userIds?.filter((u) => UUID_RE.test(u)) ?? null
  if (ids) q = q.or(`initiated_by.in.(${ids.join(',')}),and(initiated_by.is.null,actor_id.in.(${ids.join(',')}))`)
  const { data, error } = await q.order('started_at', { ascending: false }).limit(limit)
  if (error) throw dbError(error)
  const rows = (data ?? []) as any[]
  const openable = new Set((await filterVisibleAgentRuns(ctx, rows)).map((r: any) => String(r.id)))
  // People are named only where the scope shows people (or it is the viewer).
  const personOf = (r: any): string | null => r.initiated_by ?? r.actor_id ?? null
  const shown = rows.map(personOf).filter((p): p is string => !!p && (scope.people || p === ctx.actorId))
  const people = await peopleNames(db, shown)
  return rows.map((r) => {
    const person = personOf(r)
    const hidden = Boolean(r.agent_id && names.hidden?.has(String(r.agent_id)))
    const outcome = runOutcome(r)
    const entry = runEntry(r)
    const [cost] = costRows(cubeFromInsightRuns([r]), layers, names)
    const known = cost && !cost.unknown_cost_runs && !cost.other_currency_runs
    return {
      id: String(r.id),
      agent_id: hidden ? null : r.agent_id ?? null,
      agent: hidden ? RESTRICTED_AGENT_LABEL : agentLabel(r.agent_id ?? null, names),
      status: String(r.status ?? ''),
      outcome, outcome_label: INSIGHT_OUTCOME_LABELS[outcome],
      entry, entry_label: INSIGHT_ENTRY_LABELS[entry] ?? entry,
      model: r.model ?? null,
      person: person && (scope.people || person === ctx.actorId) ? people[person] ?? 'Member' : null,
      tokens: Number(r.total_tokens) || 0,
      cost_usd: known ? Math.round(cost.usd * 1e6) / 1e6 : null,
      duration_ms: r.duration_ms ?? null,
      started_at: String(r.started_at),
      href: !hidden && r.agent_id && openable.has(String(r.id)) ? `/agents/${r.agent_id}/runs/${r.id}` : null,
    }
  })
}

const SCOPE_LABEL: Record<ResolvedInsightScope, string> = { me: 'My agent runs', reports: 'Me and my reports', my_teams: 'Teams I lead', team: 'Team', workspace: 'Whole workspace' }

/**
 * Agent insights for the viewer's scope and a period. `sections` limits
 * what is computed (widgets ask for theirs only).
 */
export async function agentInsights(ctx: ServiceContext, query: AgentInsightsQuery = {}): Promise<AgentInsights> {
  const requested = (query.scope ?? 'auto') as InsightScope
  const period = insightPeriod(query)
  const include: InsightInclude = query.include ?? 'all'
  const agentId = query.agent_id && UUID_RE.test(query.agent_id) ? query.agent_id : null
  if (query.agent_id && !agentId) throw ServiceError.validation('agent_id must be an agent id')
  const sections = new Set<InsightSection>(query.sections?.length ? query.sections : INSIGHT_SECTIONS)
  const scope = await resolveInsightScope(ctx, requested, query.team_id ?? null)
  if (query.leaderboard_by === 'person' && sections.has('leaderboard') && !scope.people) {
    throw ServiceError.forbidden('Agent usage per person at workspace scope needs the View event stream or Manage the Agent permission')
  }
  const db = await serviceRoleClient(ctx)
  const hidden = await deniedObjectIds(ctx, 'agent', 'view')
  if (agentId && hidden.has(agentId)) throw ServiceError.notFound('Agent not found')
  const { priceLayers } = await import('@/lib/agents/costs')
  const [cube, agents, layers, previous] = await Promise.all([
    loadCube(db, ctx.tenantId, period, scope, agentId, include),
    agentInfo(db, ctx.tenantId),
    priceLayers(db, ctx.tenantId),
    sections.has('previous') ? loadCube(db, ctx.tenantId, previousPeriod(period), scope, agentId, include) : Promise.resolve(null),
  ])
  const names: InsightNames = { agents, hidden }
  const rows = costRows(cube.rows, layers, names)
  const out: AgentInsights = {
    scope: scope.scope, scope_label: SCOPE_LABEL[scope.scope], team_ids: scope.teamIds, people: scope.people,
    period: { from: period.from, to: period.to, preset: period.preset, days: period.days.length },
    include, agent_id: agentId, currency: 'USD', truncated: cube.truncated || !!previous?.truncated, aggregated_in: cube.aggregatedIn, notes: [],
  }
  const totals = insightTotals(rows)
  if (sections.has('totals') || sections.has('previous')) out.totals = totals
  if (previous) {
    const prev = insightTotals(costRows(previous.rows, layers, names))
    out.previous = prev
    out.change = {
      runs: changeOf(totals.runs, prev.runs), users: changeOf(totals.users, prev.users), success_rate: changeOf(totals.success_rate, prev.success_rate),
      avg_duration_ms: changeOf(totals.avg_duration_ms, prev.avg_duration_ms), tokens: changeOf(totals.tokens, prev.tokens), cost_usd: changeOf(totals.cost_usd, prev.cost_usd),
    }
  }
  const measure = query.measure ?? 'runs'
  const limit = Math.min(Math.max(Math.floor(query.limit ?? 10), 1), 50)
  if (sections.has('trend')) {
    const interval = query.interval ?? (period.days.length > 120 ? 'week' : 'day')
    out.trend = insightTrend(rows, period.days, interval, measure, query.stack_by ?? 'outcome', names)
  }
  if (sections.has('breakdowns')) {
    const bys = query.breakdowns?.length ? query.breakdowns : INSIGHT_BREAKDOWNS
    out.breakdowns = Object.fromEntries(bys.map((by) => [by, insightBreakdown(rows, by, measure, names, limit)]))
  }
  if (sections.has('leaderboard')) {
    const by = query.leaderboard_by ?? (scope.people ? 'person' : 'team')
    if (by === 'person') {
      const users = await peopleNames(db, [...new Set(rows.map((r) => r.user_id).filter((u): u is string => !!u))])
      out.leaderboard = { by, rows: insightLeaderboard(rows, 'person', measure, { ...names, users }, { limit }) }
    } else {
      const teamsOf = scope.teamsOf ?? (scope.scope === 'workspace' ? await allTeamsOf(db, ctx.tenantId) : await teamsForPeople(db, ctx.tenantId, scope.userIds ?? []))
      const teamIds = [...new Set([...teamsOf.values()].flat())]
      const teams = await teamNames(db, ctx.tenantId, teamIds)
      out.leaderboard = { by, rows: insightLeaderboard(rows, 'team', measure, { ...names, teams }, { teamsOf, teamIds: scope.teamIds, limit }) }
    }
  }
  if (sections.has('recent') && include !== 'assistant') {
    out.recent = await recentRuns(ctx, db, period, scope, agentId, names, Math.min(Math.max(Math.floor(query.recent_limit ?? 10), 1), 50), layers)
  }
  if (out.truncated) out.notes.push('Counted from the newest 50,000 runs of the period (the agent insights database function is not installed yet).')
  if (totals.other_currency_runs) out.notes.push(`${totals.other_currency_runs} run(s) priced in another currency are left out of the USD cost.`)
  if (totals.unknown_cost_runs) out.notes.push(`${totals.unknown_cost_runs} run(s) use a model with no price: their cost is unknown.`)
  if (totals.estimated_usd > 0) out.notes.push('Part of the cost is estimated at today\'s prices (runs recorded without a cost).')
  return out
}

async function teamsForPeople(db: AnySupabaseClient, tenantId: string, userIds: string[]): Promise<Map<string, string[]>> {
  const ids = userIds.filter((u) => UUID_RE.test(u))
  const out = new Map<string, string[]>()
  if (!ids.length) return out
  const { data, error } = await (db as any).from('user_teams').select('user_id, team_id, team:teams!inner(tenant_id)').in('user_id', ids.slice(0, MAX_SCOPE_USERS)).eq('team.tenant_id', tenantId).limit(MAX_SCOPE_USERS)
  if (error) throw dbError(error)
  for (const r of (data ?? []) as any[]) out.set(String(r.user_id), [...(out.get(String(r.user_id)) ?? []), String(r.team_id)])
  return out
}
