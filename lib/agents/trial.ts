/**
 * The UserTasks trial (server only): a model the platform pays for, so a
 * beta (cloud) workspace can use the built-in Agent (the in-product
 * assistant) before it brings its own provider.
 *
 *  - Who uses it: ONLY the in-product Agent (lib/assistants/trial.ts), when
 *    the workspace has no usable provider of its own in Settings → Agent.
 *    Saving a provider there replaces it; the credit left stays. User-built
 *    agents (agent designer, Run Agent steps, evals) never use the trial.
 *  - The key comes ONLY from the server env AGENT_TRIAL_ANTHROPIC_API_KEY.
 *    It is read in trialEndpoint() alone, put in the request headers of the
 *    Agent's model calls and nowhere else: never stored, returned, logged,
 *    exported or shown (trialSettings() / trialStatus() never carry it).
 *  - On by default in the cloud edition when the key is set
 *    (AGENT_TRIAL_ENABLED=false turns it off); self-hosted only with
 *    AGENT_TRIAL_ENABLED=true as well.
 *  - Every workspace has its own lifetime credit (AGENT_TRIAL_BUDGET_USD,
 *    default $10.00). No grant step: the credit row appears on the first call
 *    (migration 20270205130000_agent_trial.sql).
 *  - Metering: createTrialMeter() (lib/agents/trial-meter.ts) reserves the call's worst-case cost before
 *    every model call (atomically, in the database: agent_trial_reserve) and
 *    settles the actual cost from the provider's reported usage after it
 *    (agent_trial_settle), at the prices of TRIAL_MODEL_PRICES (env
 *    AGENT_TRIAL_PRICES overrides). Calls stop at $0 left.
 *  - Abuse limits: calls per workspace per minute and per day, a max-tokens
 *    cap per call, and no trial for deleted / suspended workspaces.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AgentUsage } from '@/lib/agent-executor'
import { decryptSensitiveFields } from '@/lib/secret-fields'
import { costOf, type ModelPrice } from './pricing'
import { isAiProviderIntegration, providerAllowsNoKey, resolveAgentEndpoint } from './provider'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped service-role rows */

type Env = Record<string, string | undefined>

/** agent_runs.provider of a trial run (priced from TRIAL_MODEL_PRICES only, never a workspace's price overrides). */
export const TRIAL_PROVIDER = 'usertasks_trial'
export const TRIAL_DEFAULT_MODEL = 'claude-sonnet-5-5'
export const TRIAL_BASE_URL = 'https://api.anthropic.com'
/** Where a workspace replaces the trial with its own provider. */
export const TRIAL_SETTINGS_PATH = '/settings/assistants'

/** Prices per 1M tokens in USD. Cache writes: 5-minute TTL at 1.25× input, 1-hour TTL at 2× input. */
export interface TrialModelPrice { input: number; output: number; cache_read: number; cache_write_5m: number; cache_write_1h: number }

/**
 * The trial's price table (the one place trial prices live). Override or add
 * models with AGENT_TRIAL_PRICES, e.g.
 * {"claude-sonnet-5-5":{"input":2,"output":10,"cache_read":0.1,"cache_write_5m":2.5,"cache_write_1h":4}}.
 * A trial model without a price is never run (a call can't be metered).
 */
export const TRIAL_MODEL_PRICES: Readonly<Record<string, TrialModelPrice>> = {
  'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1, cache_write_5m: 2.5, cache_write_1h: 4 },
}

export interface TrialSettings {
  /** The instance offers the trial (key set, edition / switch allow it, the model has a price). */
  enabled: boolean
  reason: 'on' | 'no_key' | 'disabled' | 'self_hosted' | 'no_price'
  model: string
  /** "Claude Sonnet 5.5" */
  label: string
  budgetUsd: number
  maxTokensPerCall: number
  callsPerMinute: number
  callsPerDay: number
}

const num = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(String(v ?? '').trim())
  if (String(v ?? '').trim() === '' || !Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, n))
}
const flag = (v: unknown): boolean | null => {
  const t = String(v ?? '').trim().toLowerCase()
  if (['1', 'true', 'on', 'yes'].includes(t)) return true
  if (['0', 'false', 'off', 'no'].includes(t)) return false
  return null
}

/** "claude-sonnet-5-5" → "Claude Sonnet 5.5". */
export function trialModelLabel(model: string): string {
  const m = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(model.trim().toLowerCase())
  if (!m) return model
  return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
}

/** The trial's price table with AGENT_TRIAL_PRICES applied (invalid entries ignored). */
export function trialPriceTable(env: Env = process.env): Record<string, TrialModelPrice> {
  const table: Record<string, TrialModelPrice> = { ...TRIAL_MODEL_PRICES }
  const raw = String(env.AGENT_TRIAL_PRICES ?? '').trim()
  if (!raw) return table
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return table
    for (const [model, p] of Object.entries(parsed as Record<string, any>)) {
      const values = ['input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h'].map((k) => Number(p?.[k]))
      if (!/^[a-z0-9.-]{1,100}$/i.test(model)) continue
      const [input, output] = values
      if (!(input >= 0 && output >= 0 && input < 10_000 && output < 10_000)) continue
      const or = (v: number, fallback: number) => (Number.isFinite(v) && v >= 0 && v < 10_000 ? v : fallback)
      table[model.toLowerCase()] = {
        input, output, cache_read: or(values[2], input * 0.1), cache_write_5m: or(values[3], input * 1.25), cache_write_1h: or(values[4], input * 2),
      }
    }
  } catch {
    console.warn('[agent-trial] AGENT_TRIAL_PRICES is not valid JSON: using the shipped prices')
  }
  return table
}

/** The trial model's price as a ModelPrice (lib/agents/pricing.ts), or null when it has none. */
export function trialPrice(model: string, env: Env = process.env): (ModelPrice & { source: 'default' }) | null {
  const p = trialPriceTable(env)[model.trim().toLowerCase()]
  if (!p) return null
  return {
    provider: TRIAL_PROVIDER, model, input_per_1m: p.input, output_per_1m: p.output, cached_input_per_1m: p.cache_read,
    cache_write_per_1m: p.cache_write_5m, cache_write_1h_per_1m: p.cache_write_1h, currency: 'USD', effective_date: '1970-01-01',
    note: 'UserTasks agent trial', source: 'default',
  }
}

/** The instance's trial settings (no key: only whether one is set). */
export function trialSettings(env: Env = process.env): TrialSettings {
  const model = String(env.AGENT_TRIAL_MODEL ?? '').trim() || TRIAL_DEFAULT_MODEL
  const base = {
    model, label: trialModelLabel(model),
    budgetUsd: Math.round(num(env.AGENT_TRIAL_BUDGET_USD, 10, 0, 100_000) * 100) / 100,
    maxTokensPerCall: Math.floor(num(env.AGENT_TRIAL_MAX_TOKENS, 8192, 256, 64_000)),
    callsPerMinute: Math.floor(num(env.AGENT_TRIAL_CALLS_PER_MINUTE, 20, 1, 10_000)),
    callsPerDay: Math.floor(num(env.AGENT_TRIAL_CALLS_PER_DAY, 600, 1, 1_000_000)),
  }
  const cloud = String(env.DEPLOYMENT_MODE ?? '').trim().toLowerCase() === 'cloud'
  const switched = flag(env.AGENT_TRIAL_ENABLED)
  let reason: TrialSettings['reason'] = 'on'
  if (!String(env.AGENT_TRIAL_ANTHROPIC_API_KEY ?? '').trim()) reason = 'no_key'
  else if (switched === false) reason = 'disabled'
  else if (!cloud && switched !== true) reason = 'self_hosted'
  else if (!trialPrice(model, env)) reason = 'no_price'
  return { ...base, enabled: reason === 'on', reason }
}

/** "$10" / "$12.50". */
export function formatUsd(amount: number): string {
  const cents = Math.round(amount * 100)
  return cents % 100 === 0 ? `$${(cents / 100).toFixed(0)}` : `$${(cents / 100).toFixed(2)}`
}

/** The message of a run stopped because the credit is spent. */
export function trialExhaustedMessage(budgetUsd: number): string {
  return `Your UserTasks trial has used its ${formatUsd(budgetUsd)} credit. Add your own model provider in Settings → Agent to keep using the Agent.`
}

export const TRIAL_IN_USE_MESSAGE = 'The UserTasks trial credit left is held by this workspace\'s other Agent requests in progress (or is less than this request needs). Try again when they finish, or add your own model provider in Settings → Agent.'

/**
 * The trial's chat endpoint and headers, the key in them. Only the Agent's
 * turn (lib/assistants/trial.ts trialConnection, used by
 * lib/assistants/chat.ts) calls this; the result is never stored or returned.
 */
export function trialEndpoint(env: Env = process.env): { url: string; headers: Record<string, string> } {
  const key = String(env.AGENT_TRIAL_ANTHROPIC_API_KEY ?? '').trim()
  const { url, headers } = resolveAgentEndpoint({ type: 'claude', config: { base_url: TRIAL_BASE_URL, auth_config: { key_value: key } } })
  return { url, headers }
}

/** A provider integration row usable by agents: active, an AI provider, with a key (or a local server needing none). Decrypted. */
export function usableProvider(row: any): { id: string; type: string; name: string | null; config: Record<string, any> } | null {
  if (!row?.config || row.is_active === false) return null
  if (!isAiProviderIntegration({ type: row.type, config: row.config })) return null
  const config = decryptSensitiveFields(row.config) as Record<string, any>
  const resolved = { id: String(row.id), type: String(row.type ?? ''), name: row.name ?? null, config }
  return resolveAgentEndpoint(resolved).apiKey || providerAllowsNoKey(resolved) ? resolved : null
}

/** The workspace's own AI provider for user-built agents with none chosen: the first usable one added (not trial related). */
export async function workspaceDefaultProvider(db: SupabaseClient, tenantId: string): Promise<ReturnType<typeof usableProvider>> {
  const { data: rows } = await (db as any).from('integrations').select('id, name, type, config, is_active, created_at')
    .eq('tenant_id', tenantId).order('created_at', { ascending: true }).limit(200)
  for (const row of (rows ?? []) as any[]) {
    const usable = usableProvider(row)
    if (usable) return usable
  }
  return null
}

/** Is this workspace allowed the trial (exists, not deleted / suspended / opted out by the operator)? */
export async function workspaceTrialEligible(db: SupabaseClient, tenantId: string): Promise<boolean> {
  const { data } = await (db as any).from('tenants').select('id, deleted_at, settings').eq('id', tenantId).maybeSingle()
  if (!data || data.deleted_at) return false
  const s = data.settings && typeof data.settings === 'object' ? data.settings : {}
  return !(s.suspended === true || s.agent_trial_disabled === true)
}

export interface TrialStatus {
  enabled: boolean
  eligible: boolean
  model: string
  label: string
  budget_usd: number
  spent_usd: number
  remaining_usd: number
  /** Share of the credit used, 0–1. */
  used: number
  /** 80% or more used (and some left). */
  warning: boolean
  exhausted: boolean
  calls: number
  message: string | null
}

/** The workspace's trial credit (what Settings → Agent, the Agent panel and Agents → Costs show). */
export async function trialStatus(db: SupabaseClient, tenantId: string, env: Env = process.env): Promise<TrialStatus> {
  const s = trialSettings(env)
  const [eligible, credit] = await Promise.all([
    s.enabled ? workspaceTrialEligible(db, tenantId).catch(() => false) : Promise.resolve(false),
    (db as any).from('agent_trial_credits').select('spent_usd, calls').eq('tenant_id', tenantId).maybeSingle().then((r: any) => r?.data ?? null, () => null),
  ])
  const spent = Math.max(0, Number(credit?.spent_usd) || 0)
  const remaining = Math.max(0, Math.round((s.budgetUsd - spent) * 1e6) / 1e6)
  const used = s.budgetUsd > 0 ? Math.min(1, spent / s.budgetUsd) : 1
  const exhausted = remaining <= 0
  return {
    enabled: s.enabled, eligible, model: s.model, label: s.label, budget_usd: s.budgetUsd, spent_usd: Math.round(spent * 1e6) / 1e6, remaining_usd: remaining,
    used, warning: !exhausted && used >= 0.8, exhausted, calls: Number(credit?.calls) || 0,
    message: !s.enabled || !eligible ? null
      : exhausted ? trialExhaustedMessage(s.budgetUsd)
      : used >= 0.8 ? `Your UserTasks trial has ${formatUsd(remaining)} of ${formatUsd(s.budgetUsd)} left. Add your own model provider in Settings → Agent to keep using the Agent when it runs out.`
      : null,
  }
}

/** USD spent on the trial per day (UTC) over the last `days` days. */
export async function trialDailySpend(db: SupabaseClient, tenantId: string, days = 30): Promise<Array<{ day: string; cost_usd: number; calls: number; tokens: number }>> {
  const since = new Date(Date.now() - Math.min(Math.max(days, 1), 365) * 86_400_000).toISOString()
  const { data } = await (db as any).from('agent_trial_usage')
    .select('created_at, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens')
    .eq('tenant_id', tenantId).gte('created_at', since).order('created_at', { ascending: true }).limit(50_000)
  const byDay = new Map<string, { day: string; cost_usd: number; calls: number; tokens: number }>()
  for (const r of (data ?? []) as any[]) {
    const day = String(r.created_at ?? '').slice(0, 10)
    if (!day) continue
    const e = byDay.get(day) ?? { day, cost_usd: 0, calls: 0, tokens: 0 }
    e.cost_usd = Math.round((e.cost_usd + (Number(r.cost_usd) || 0)) * 1e8) / 1e8
    e.calls++
    e.tokens += ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_5m_tokens', 'cache_write_1h_tokens'].reduce((n, k) => n + (Number(r[k]) || 0), 0)
    byDay.set(day, e)
  }
  return Array.from(byDay.values())
}

/* ── Metering ─────────────────────────────────────────────────────────── */

/** The usage split the ledger stores: uncached input, output, cache reads, 5-minute and 1-hour cache writes. */
export function trialUsageSplit(usage: Pick<AgentUsage, 'prompt_tokens' | 'completion_tokens' | 'cached_tokens' | 'cache_write_tokens' | 'cache_write_1h_tokens'>) {
  const prompt = Math.max(0, Number(usage.prompt_tokens) || 0)
  const cached = Math.min(prompt, Math.max(0, Number(usage.cached_tokens) || 0))
  const written = Math.min(prompt - cached, Math.max(0, Number(usage.cache_write_tokens) || 0))
  const written1h = Math.min(written, Math.max(0, Number(usage.cache_write_1h_tokens) || 0))
  return {
    input_tokens: prompt - cached - written,
    output_tokens: Math.max(0, Number(usage.completion_tokens) || 0),
    cache_read_tokens: cached,
    cache_write_5m_tokens: written - written1h,
    cache_write_1h_tokens: written1h,
  }
}

/** Cost in USD of one call's usage at the trial price (all four token types: lib/agents/pricing.ts costOf). */
export function trialCallCost(usage: Parameters<typeof costOf>[0], price: ModelPrice): number {
  return costOf(usage, price)
}

/**
 * What to reserve for a request: the prompt's estimated cost (its JSON at
 * ~3 characters a token, a deliberate over-estimate for text) and the worst
 * case (plus every output token it may produce).
 */
export function estimateCallCost(body: Record<string, unknown>, price: ModelPrice): { min: number; max: number } {
  let chars = 0
  try { chars = JSON.stringify({ m: body.messages ?? [], t: body.tools ?? [] }).length } catch { chars = 0 }
  const inputTokens = Math.ceil(chars / 3)
  const maxOut = Math.max(0, Number(body.max_completion_tokens ?? body.max_tokens) || 0)
  const min = (inputTokens * price.input_per_1m) / 1_000_000
  const max = min + (maxOut * price.output_per_1m) / 1_000_000
  const round = (n: number) => Math.ceil(n * 1e8) / 1e8
  return { min: round(min), max: round(Math.max(max, 0.000001)) }
}
