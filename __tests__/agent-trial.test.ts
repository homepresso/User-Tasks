/**
 * The agent trial (lib/agents/trial.ts, trial-meter.ts, prepare.ts):
 * metering math for all four token types, cloud vs self-hosted defaults,
 * provider precedence, the executor's reserve / settle hooks, the "credit
 * used" refusal, and that the platform key never leaks (results, run
 * records, logs, status / usage views, the MCP usage tool's service).
 * Anthropic HTTP is always mocked; the real API is never called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const http = vi.hoisted(() => ({ calls: [] as Array<{ url: string; init: any }>, respond: null as null | ((url: string, init: any) => Response) }))
vi.mock('@/lib/egress-guard', async (orig) => {
  const actual: any = await orig()
  return {
    ...actual,
    modelFetch: async (url: string, init: any) => {
      http.calls.push({ url, init })
      if (!http.respond) throw new Error('no mocked response')
      return http.respond(url, init)
    },
  }
})

import { addUsage, executeAgent, MeterRefusedError, type AgentUsage, type ModelCallMeter } from '@/lib/agent-executor'
import { anthropicUsage } from '@/lib/agents/stream'
import { costOf, DEFAULT_MODEL_PRICES, resolvePrice } from '@/lib/agents/pricing'
import {
  TRIAL_PROVIDER, estimateCallCost, trialEndpoint, trialExhaustedMessage, trialPrice, trialSettings, trialStatus, trialUsageSplit,
} from '@/lib/agents/trial'
import { createTrialMeter } from '@/lib/agents/trial-meter'
import { AgentRunError, buildAgentRun, loadAgentForRun } from '@/lib/agents/prepare'
import { runAgent } from '@/lib/agents/run'
import { priceRunResult, type PriceLayers } from '@/lib/agents/costs'
import { createFakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON / fake rows */

const KEY = 'sk-ant-api03-TRIALKEY-0123456789abcdefghijklmnopqrstuvwxyz'
const TENANT = '0a000000-0000-4000-8000-00000000a001'
const AGENT = '0a000000-0000-4000-8000-00000000a0a1'
const CLOUD = { DEPLOYMENT_MODE: 'cloud', AGENT_TRIAL_ANTHROPIC_API_KEY: KEY }

const ENV_KEYS = ['DEPLOYMENT_MODE', 'AGENT_TRIAL_ANTHROPIC_API_KEY', 'AGENT_TRIAL_ENABLED', 'AGENT_TRIAL_MODEL', 'AGENT_TRIAL_BUDGET_USD', 'AGENT_TRIAL_PRICES', 'AGENT_TRIAL_MAX_TOKENS']
let saved: Record<string, string | undefined> = {}
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  http.calls = []
  http.respond = null
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  vi.restoreAllMocks()
})

const sonnet = () => trialPrice('claude-sonnet-5-5', CLOUD)!

/* ── Metering math ── */

describe('trial metering math', () => {
  it('prices all four token types at the Sonnet 5.5 rates (input $2, output $10, cache read $0.10, writes $2.50 / $4.00 per MTok)', () => {
    const p = sonnet()
    expect(p).toMatchObject({ input_per_1m: 2, output_per_1m: 10, cached_input_per_1m: 0.1, cache_write_per_1m: 2.5, cache_write_1h_per_1m: 4, currency: 'USD' })
    // 1M prompt tokens: 200k cache reads, 300k cache writes (100k of them 1-hour), 500k uncached; 100k output.
    const usage: AgentUsage = { prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000, cached_tokens: 200_000, cache_write_tokens: 300_000, cache_write_1h_tokens: 100_000 }
    // 500k × $2 + 200k × $0.10 + 200k × $2.50 + 100k × $4 + 100k × $10
    expect(costOf(usage, p)).toBeCloseTo(1.0 + 0.02 + 0.5 + 0.4 + 1.0, 10)
    expect(trialUsageSplit(usage)).toEqual({ input_tokens: 500_000, output_tokens: 100_000, cache_read_tokens: 200_000, cache_write_5m_tokens: 200_000, cache_write_1h_tokens: 100_000 })
    // Each type on its own.
    expect(costOf({ prompt_tokens: 1_000_000, completion_tokens: 0 } as any, p)).toBe(2)
    expect(costOf({ prompt_tokens: 0, completion_tokens: 1_000_000 } as any, p)).toBe(10)
    expect(costOf({ prompt_tokens: 1_000_000, completion_tokens: 0, cached_tokens: 1_000_000 } as any, p)).toBeCloseTo(0.1, 10)
    expect(costOf({ prompt_tokens: 1_000_000, completion_tokens: 0, cache_write_tokens: 1_000_000 } as any, p)).toBeCloseTo(2.5, 10)
    expect(costOf({ prompt_tokens: 1_000_000, completion_tokens: 0, cache_write_tokens: 1_000_000, cache_write_1h_tokens: 1_000_000 } as any, p)).toBeCloseTo(4, 10)
  })

  it('reads the four token types from an Anthropic usage block (5-minute and 1-hour cache writes)', () => {
    const raw = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 4000, cache_creation_input_tokens: 3000, cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 1000 } }
    const total: AgentUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    const step = addUsage(total, anthropicUsage(raw))!
    expect(step).toMatchObject({ prompt_tokens: 8000, completion_tokens: 500, cached_tokens: 4000, cache_write_tokens: 3000, cache_write_1h_tokens: 1000 })
    expect(trialUsageSplit(step)).toEqual({ input_tokens: 1000, output_tokens: 500, cache_read_tokens: 4000, cache_write_5m_tokens: 2000, cache_write_1h_tokens: 1000 })
    // Raw (un-normalised) Messages usage too.
    expect(addUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, raw)).toMatchObject({ prompt_tokens: 8000, cache_write_1h_tokens: 1000 })
    // $: 1000×2 + 4000×0.1 + 2000×2.5 + 1000×4 + 500×10 per 1M
    expect(costOf(step, sonnet())).toBeCloseTo((2000 + 400 + 5000 + 4000 + 5000) / 1_000_000, 12)
  })

  it('the shipped Anthropic list prices carry the 1-hour cache-write rate (2× input)', () => {
    expect(resolvePrice({ defaults: DEFAULT_MODEL_PRICES }, 'anthropic', 'claude-sonnet-5-5')).toMatchObject({ cache_write_per_1m: 2.5, cache_write_1h_per_1m: 4 })
  })

  it('prices are env-overridable in one table (AGENT_TRIAL_PRICES); a model without a price never runs', () => {
    const env = { ...CLOUD, AGENT_TRIAL_PRICES: JSON.stringify({ 'claude-sonnet-5-5': { input: 3, output: 15, cache_read: 0.3, cache_write_5m: 3.75, cache_write_1h: 6 } }) }
    expect(trialPrice('claude-sonnet-5-5', env)).toMatchObject({ input_per_1m: 3, output_per_1m: 15, cache_write_1h_per_1m: 6 })
    expect(trialSettings({ ...CLOUD, AGENT_TRIAL_MODEL: 'claude-unpriced-9' })).toMatchObject({ enabled: false, reason: 'no_price' })
    expect(trialPrice('claude-sonnet-5-5', { ...CLOUD, AGENT_TRIAL_PRICES: '{not json' })).toMatchObject({ input_per_1m: 2 })
  })

  it('a trial run is priced from the trial table only (a workspace override never changes it)', () => {
    const layers: PriceLayers = { workspace: [{ provider: '*', model: 'claude-sonnet-5-5', input_per_1m: 0, output_per_1m: 0, cached_input_per_1m: 0, currency: 'USD', effective_date: '2020-01-01' }], instance: [], defaults: DEFAULT_MODEL_PRICES }
    const result = { usage: { prompt_tokens: 1_000_000, completion_tokens: 0, total_tokens: 1_000_000 }, steps: [] }
    expect(priceRunResult(result, 'anthropic', 'claude-sonnet-5-5', layers).amount).toBe(0)
    process.env.DEPLOYMENT_MODE = 'cloud'
    process.env.AGENT_TRIAL_ANTHROPIC_API_KEY = KEY
    expect(priceRunResult(result, TRIAL_PROVIDER, 'claude-sonnet-5-5', { workspace: [], instance: [], defaults: [trialPrice('claude-sonnet-5-5')!] }).amount).toBe(2)
  })

  it('reserves the prompt estimate (min) and the worst case with every output token (max)', () => {
    const body = { messages: [{ role: 'user', content: 'x'.repeat(2990) }], max_completion_tokens: 8192 }
    const est = estimateCallCost(body, sonnet())
    expect(est.min).toBeGreaterThan(0.002) // ≥ 1000 tokens × $2 / 1M
    expect(est.max).toBeCloseTo(est.min + 8192 * 10 / 1_000_000, 6)
  })
})

/* ── Defaults ── */

describe('trial settings: cloud vs self-hosted', () => {
  it('cloud: on when the key is set, $10 budget, Claude Sonnet 5.5; AGENT_TRIAL_ENABLED=false turns it off', () => {
    expect(trialSettings(CLOUD)).toMatchObject({ enabled: true, reason: 'on', model: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', budgetUsd: 10 })
    expect(trialSettings({ DEPLOYMENT_MODE: 'cloud' })).toMatchObject({ enabled: false, reason: 'no_key' })
    expect(trialSettings({ ...CLOUD, AGENT_TRIAL_ENABLED: 'false' })).toMatchObject({ enabled: false, reason: 'disabled' })
    expect(trialSettings({ ...CLOUD, AGENT_TRIAL_BUDGET_USD: '25.5', AGENT_TRIAL_MAX_TOKENS: '2048' })).toMatchObject({ budgetUsd: 25.5, maxTokensPerCall: 2048 })
  })

  it('self-hosted: off unless the operator sets the key AND AGENT_TRIAL_ENABLED=true', () => {
    expect(trialSettings({})).toMatchObject({ enabled: false, reason: 'no_key' })
    expect(trialSettings({ AGENT_TRIAL_ANTHROPIC_API_KEY: KEY })).toMatchObject({ enabled: false, reason: 'self_hosted' })
    expect(trialSettings({ DEPLOYMENT_MODE: 'self_hosted', AGENT_TRIAL_ANTHROPIC_API_KEY: KEY, AGENT_TRIAL_ENABLED: 'true' })).toMatchObject({ enabled: true })
  })

  it('the settings never carry the key; only trialEndpoint puts it in a header', () => {
    expect(JSON.stringify(trialSettings(CLOUD))).not.toContain(KEY)
    const ep = trialEndpoint(CLOUD)
    expect(ep.url).toBe('https://api.anthropic.com/v1/chat/completions')
    expect(ep.headers.Authorization).toBe(`Bearer ${KEY}`)
  })

  it('the exhausted message', () => {
    expect(trialExhaustedMessage(10)).toBe('Your agent trial has used its $10 budget. Add your own model provider in Integrations to keep using agents.')
    expect(trialExhaustedMessage(12.5)).toContain('$12.50 budget')
  })
})

/* ── A JS model of the SQL reserve / settle (the DB test checks the real functions) ── */

function ledger(budgetSpent = 0) {
  const state = { spent: budgetSpent, open: new Map<string, number>(), usage: [] as any[], n: 0 }
  const rpcs = {
    agent_trial_reserve: (a: any) => {
      const open = [...state.open.values()].reduce((x, y) => x + y, 0)
      const left = a.p_budget - state.spent - open
      if (left <= 0 || left < Math.min(a.p_min_amount, a.p_amount)) return { data: { ok: false, reason: a.p_budget - state.spent <= 0 ? 'exhausted' : 'in_use' } }
      const id = `r${++state.n}`
      const reserved = Math.min(a.p_amount, left)
      state.open.set(id, reserved)
      return { data: { ok: true, reservation_id: id, reserved_usd: reserved, spent_usd: state.spent, budget_usd: a.p_budget } }
    },
    agent_trial_settle: (a: any) => {
      state.open.delete(a.p_reservation_id)
      if (a.p_usage !== null || a.p_cost > 0) { state.spent += a.p_cost; state.usage.push(a) }
      return { data: { spent_usd: state.spent } }
    },
  }
  return { state, rpcs }
}

const okResponse = (usage: any = { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 }, text = 'Done.') =>
  new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage }), { status: 200, headers: { 'content-type': 'application/json' } })

const allow = async () => ({ ok: true, retryAfterMs: 0 }) as any

describe('the meter in the agent executor', () => {
  const config = { baseUrl: '', apiKey: '', model: 'claude-sonnet-5-5', systemPrompt: 'x', temperature: null, maxTokens: 1000, maxIterations: 3, tools: [], provider: 'anthropic' as const, endpoint: { url: 'https://api.anthropic.com/v1/chat/completions', headers: { Authorization: `Bearer ${KEY}` } } }

  it('reserves before each call and charges the reported usage after it', async () => {
    const { state, rpcs } = ledger()
    const db = createFakeSupabase()
    Object.assign(db.rpcs, rpcs)
    const meter = createTrialMeter({ db: db.client, tenantId: TENANT, agentId: AGENT, settings: trialSettings(CLOUD), price: sonnet(), limiter: allow })
    const result = await executeAgent(config, 'hi', { meter, fetchImpl: (async () => okResponse()) as any, maxRetries: 0 })
    expect(result.status).toBe('completed')
    expect(state.open.size).toBe(0)
    expect(state.spent).toBeCloseTo((1000 * 2 + 200 * 10) / 1_000_000, 12)
    expect(state.usage[0]).toMatchObject({ p_tenant_id: TENANT, p_agent_id: AGENT, p_model: 'claude-sonnet-5-5', p_usage: { input_tokens: 1000, output_tokens: 200 } })
  })

  it('releases the reservation of a failed call (no charge) and charges a success without usage its reservation', async () => {
    const { state, rpcs } = ledger()
    const db = createFakeSupabase()
    Object.assign(db.rpcs, rpcs)
    const meter = createTrialMeter({ db: db.client, tenantId: TENANT, agentId: AGENT, settings: trialSettings(CLOUD), price: sonnet(), limiter: allow })
    const failed = await executeAgent(config, 'hi', { meter, fetchImpl: (async () => new Response('{"error":{"type":"invalid_request_error"}}', { status: 400 })) as any, maxRetries: 0 })
    expect(failed.status).toBe('failed')
    expect(state.open.size).toBe(0)
    expect(state.spent).toBe(0)
    const noUsage = new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }), { status: 200 })
    await executeAgent(config, 'hi', { meter, fetchImpl: (async () => noUsage) as any, maxRetries: 0 })
    expect(state.spent).toBeGreaterThan(0)
  })

  it('stops at $0 left with the clear message, and never calls the model', async () => {
    const { rpcs } = ledger(10)
    const db = createFakeSupabase()
    Object.assign(db.rpcs, rpcs)
    const meter = createTrialMeter({ db: db.client, tenantId: TENANT, agentId: AGENT, settings: trialSettings(CLOUD), price: sonnet(), limiter: allow })
    const fetchImpl = vi.fn(async () => okResponse())
    const result = await executeAgent(config, 'hi', { meter, fetchImpl: fetchImpl as any, maxRetries: 0 })
    expect(result).toMatchObject({ status: 'failed', error_kind: 'budget', error: 'Your agent trial has used its $10 budget. Add your own model provider in Integrations to keep using agents.' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('enforces the per-workspace rate limit', async () => {
    const db = createFakeSupabase()
    Object.assign(db.rpcs, ledger().rpcs)
    const meter = createTrialMeter({ db: db.client, tenantId: TENANT, agentId: AGENT, settings: trialSettings(CLOUD), price: sonnet(), limiter: async () => ({ ok: false, retryAfterMs: 5000 }) as any })
    const result = await executeAgent(config, 'hi', { meter, fetchImpl: (async () => okResponse()) as any, maxRetries: 0 })
    expect(result).toMatchObject({ status: 'failed', error_kind: 'rate_limited' })
    expect(result.error).toMatch(/20 model calls a minute per workspace/)
  })

  it('a meter refusal is a MeterRefusedError; other reserve errors fail the run without calling the model', async () => {
    const fetchImpl = vi.fn(async () => okResponse())
    const broken: ModelCallMeter = { reserve: async () => { throw new Error('db down') }, settle: async () => undefined }
    const result = await executeAgent(config, 'hi', { meter: broken, fetchImpl: fetchImpl as any, maxRetries: 0 })
    expect(result.status).toBe('failed')
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(new MeterRefusedError('x')).toBeInstanceOf(Error)
  })
})

/* ── Provider precedence ── */

function workspace(opts: { integrationId?: string | null; integrations?: any[]; tenantSettings?: any } = {}) {
  const db = createFakeSupabase({
    tenants: [{ id: TENANT, deleted_at: null, settings: opts.tenantSettings ?? {} }],
    agents: [{ id: AGENT, tenant_id: TENANT, name: 'Helper', is_active: true, integration_id: opts.integrationId ?? null, model: 'gpt-4.1', max_tokens: 100_000, output_config: { variables: [] } }],
    integrations: opts.integrations ?? [],
  })
  Object.assign(db.rpcs, ledger().rpcs)
  return db
}
const OPENAI = { id: '0a000000-0000-4000-8000-00000000b001', tenant_id: TENANT, name: 'Our OpenAI', type: 'openai', is_active: true, created_at: '2026-11-01T00:00:00Z', config: { base_url: 'https://api.openai.com', auth_config: { key_value: 'sk-own-key-000000000000000000' } } }

describe('provider precedence', () => {
  it('an agent with its own provider uses it (trial unaffected)', async () => {
    Object.assign(process.env, CLOUD)
    const loaded = await loadAgentForRun(workspace({ integrationId: OPENAI.id, integrations: [OPENAI] }).client, TENANT, AGENT)
    expect(loaded.trial).toBeFalsy()
    expect(loaded.integration.id).toBe(OPENAI.id)
  })

  it('no provider chosen: the workspace\'s own provider, else the trial, else the old error', async () => {
    Object.assign(process.env, CLOUD)
    const own = await loadAgentForRun(workspace({ integrations: [OPENAI] }).client, TENANT, AGENT)
    expect(own).toMatchObject({ workspaceDefault: true, integration: { id: OPENAI.id } })
    const trial = await loadAgentForRun(workspace().client, TENANT, AGENT)
    expect(trial.trial).toBe(true)
    expect(JSON.stringify(trial)).not.toContain(KEY)
    delete process.env.AGENT_TRIAL_ANTHROPIC_API_KEY
    await expect(loadAgentForRun(workspace().client, TENANT, AGENT)).rejects.toBeInstanceOf(AgentRunError)
  })

  it('a chosen provider that is gone is an error (never a silent switch to the trial)', async () => {
    Object.assign(process.env, CLOUD)
    await expect(loadAgentForRun(workspace({ integrationId: OPENAI.id }).client, TENANT, AGENT)).rejects.toThrow(/not found in this workspace/)
  })

  it('no trial for a suspended / opted-out workspace, nor on self-hosted by default', async () => {
    Object.assign(process.env, CLOUD)
    await expect(loadAgentForRun(workspace({ tenantSettings: { suspended: true } }).client, TENANT, AGENT)).rejects.toThrow(/no AI provider/)
    await expect(loadAgentForRun(workspace({ tenantSettings: { agent_trial_disabled: true } }).client, TENANT, AGENT)).rejects.toThrow(/no AI provider/)
    process.env.DEPLOYMENT_MODE = 'self_hosted'
    await expect(loadAgentForRun(workspace().client, TENANT, AGENT)).rejects.toThrow(/no AI provider/)
  })

  it('a trial run: the trial model, the max-tokens cap, the meter, recorded as the trial', async () => {
    Object.assign(process.env, CLOUD, { AGENT_TRIAL_MAX_TOKENS: '4096' })
    const db = workspace()
    const loaded = await loadAgentForRun(db.client, TENANT, AGENT)
    const prepared = await buildAgentRun({ db: db.client, tenantId: TENANT, loaded, actingUserId: null })
    expect(prepared.config).toMatchObject({ model: 'claude-sonnet-5-5', maxTokens: 4096, provider: 'anthropic', apiKey: '' })
    expect(prepared.recordProvider).toBe(TRIAL_PROVIDER)
    expect(prepared.options.meter).toBeTruthy()
  })
})

/* ── The key never leaks ── */

describe('the platform key never leaks', () => {
  it('not in the run result, the run record, the steps or the logs — even when the provider errors', async () => {
    Object.assign(process.env, CLOUD)
    const logs: string[] = []
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')) })
    const db = workspace()
    for (const respond of [
      () => okResponse(),
      // A provider error that echoes the credential back.
      () => new Response(JSON.stringify({ error: { type: 'authentication_error', message: `invalid x-api-key ${KEY}` } }), { status: 401 }),
    ]) {
      http.respond = respond
      const outcome = await runAgent({ db: db.client, tenantId: TENANT, loaded: await loadAgentForRun(db.client, TENANT, AGENT), message: 'hello', actingUserId: null, callerType: 'api' })
      expect(JSON.stringify(outcome)).not.toContain(KEY)
      expect(outcome.provider).toBe(TRIAL_PROVIDER)
    }
    // It was sent to Anthropic (and only there).
    expect(http.calls.length).toBeGreaterThan(0)
    for (const c of http.calls) {
      expect(new URL(c.url).hostname).toBe('api.anthropic.com')
      expect(c.init.headers.Authorization).toBe(`Bearer ${KEY}`)
    }
    expect(JSON.stringify(db.tables)).not.toContain(KEY)
    expect(JSON.stringify(db.calls)).not.toContain(KEY)
    expect(logs.join('\n')).not.toContain(KEY)
    // The run was recorded as a trial run, priced at the trial prices.
    const run = (db.tables.agent_runs ?? [])[0] as any
    expect(run).toMatchObject({ tenant_id: TENANT, cost_status: 'priced', cost_currency: 'USD' })
  })

  it('not in the trial status (designer / Costs / GET /agents/usage / the MCP usage tool all read it)', async () => {
    Object.assign(process.env, CLOUD)
    const db = workspace()
    db.tables.agent_trial_credits = [{ tenant_id: TENANT, spent_usd: 8.5, calls: 12 }]
    const status = await trialStatus(db.client, TENANT)
    expect(status).toMatchObject({ enabled: true, eligible: true, budget_usd: 10, spent_usd: 8.5, remaining_usd: 1.5, warning: true, exhausted: false })
    expect(status.message).toMatch(/\$1.50 of \$10 left/)
    expect(JSON.stringify(status)).not.toContain(KEY)
    db.tables.agent_trial_credits = [{ tenant_id: TENANT, spent_usd: 10.02, calls: 13 }]
    expect(await trialStatus(db.client, TENANT)).toMatchObject({ remaining_usd: 0, exhausted: true, warning: false, message: trialExhaustedMessage(10) })
  })

  it('the trial key is not reachable from the reference executor / HTTP connector code', async () => {
    const { readFileSync, readdirSync, statSync } = await import('node:fs')
    const { join } = await import('node:path')
    const files: string[] = []
    const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(f)) files.push(p) } }
    walk(join(process.cwd(), 'lib')); walk(join(process.cwd(), 'app')); walk(join(process.cwd(), 'components'))
    // Docs pages name the variable in prose; code that reads it is what counts.
    const readers = files.filter((f) => !f.includes('/lib/docs/') && readFileSync(f, 'utf8').includes('AGENT_TRIAL_ANTHROPIC_API_KEY')).map((f) => f.slice(process.cwd().length + 1)).sort()
    // Only the trial module reads the variable (plus the installer's list of secret env names, which never prints it).
    expect(readers).toEqual(['lib/agents/trial.ts', 'lib/install/profile.ts'].sort())
    const importers = files.filter((f) => /from '\.\/trial'|agents\/trial'/.test(readFileSync(f, 'utf8')) && /trialEndpoint/.test(readFileSync(f, 'utf8'))).map((f) => f.slice(process.cwd().length + 1)).sort()
    expect(importers).toEqual(['lib/agents/eval-runner.ts', 'lib/agents/prepare.ts'])
  })
})
