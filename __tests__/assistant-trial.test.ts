/**
 * The built-in Agent on the UserTasks trial (lib/assistants/trial.ts,
 * lib/assistants/chat.ts, lib/assistants/engine.ts, lib/services/assistants.ts):
 *  - a cloud workspace with nothing set up gets a working Agent (on, the
 *    trial connection); its own provider in Settings → Agent replaces it;
 *    self-hosted, suspended / opted-out workspaces never get it;
 *  - every model call is metered (reserve / settle on the trial ledger), the
 *    per-call output cap and the trial model apply, $0 left stops the turn
 *    with the exhausted message before any call;
 *  - usage is recorded and priced as the trial;
 *  - the key never appears in a view, a result, a DB write or a log.
 * Anthropic HTTP is always mocked; the real API is never called.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectiveAssistantSettings, trialConnection } from '@/lib/assistants/trial'
import { loadAssistantSettings } from '@/lib/assistants/settings'
import { parseChatRequest, prepareAssistantTurn, runPreparedTurn } from '@/lib/assistants/chat'
import { getAssistantAvailability, getAssistantSettings } from '@/lib/services/assistants'
import { TRIAL_PROVIDER, trialExhaustedMessage } from '@/lib/agents/trial'
import type { ServiceContext } from '@/lib/services/context'
import { createFakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON / fake rows */

const KEY = 'sk-ant-api03-TRIALKEY-0123456789abcdefghijklmnopqrstuvwxyz'
const TENANT = '0a000000-0000-4000-8000-00000000c001'
const USER = '0a000000-0000-4000-8000-00000000c0u1'
const CLOUD = { DEPLOYMENT_MODE: 'cloud', AGENT_TRIAL_ANTHROPIC_API_KEY: KEY }
const ENV_KEYS = ['DEPLOYMENT_MODE', 'AGENT_TRIAL_ANTHROPIC_API_KEY', 'AGENT_TRIAL_ENABLED', 'AGENT_TRIAL_MODEL', 'AGENT_TRIAL_BUDGET_USD', 'AGENT_TRIAL_PRICES', 'AGENT_TRIAL_MAX_TOKENS', 'AGENT_ANTHROPIC_NATIVE']

let saved: Record<string, string | undefined> = {}
let logs: string[] = []
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  for (const k of ENV_KEYS) delete process.env[k]
  logs = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')) })
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  vi.restoreAllMocks()
})

/** The trial ledger as a JS model of agent_trial_reserve / agent_trial_settle (the DB test checks the SQL). */
function ledger(spent = 0) {
  const state = { spent, open: new Map<string, number>(), settled: [] as any[], reserved: [] as any[], n: 0 }
  const rpcs = {
    agent_trial_reserve: (a: any) => {
      state.reserved.push(a)
      const open = [...state.open.values()].reduce((x, y) => x + y, 0)
      const left = a.p_budget - state.spent - open
      if (left <= 0 || left < Math.min(a.p_min_amount, a.p_amount)) return { data: { ok: false, reason: a.p_budget - state.spent <= 0 ? 'exhausted' : 'in_use' } }
      const id = `r${++state.n}`
      const reserved = Math.min(a.p_amount, left)
      state.open.set(id, reserved)
      return { data: { ok: true, reservation_id: id, reserved_usd: reserved } }
    },
    agent_trial_settle: (a: any) => {
      state.open.delete(a.p_reservation_id)
      state.spent += a.p_cost
      state.settled.push(a)
      return { data: { spent_usd: state.spent } }
    },
  }
  return { state, rpcs }
}

function workspace(opts: { settingsRow?: any; tenantSettings?: any; spent?: number } = {}) {
  const db = createFakeSupabase({
    tenants: [{ id: TENANT, deleted_at: null, settings: opts.tenantSettings ?? {} }],
    assistant_settings: opts.settingsRow ? [{ tenant_id: TENANT, ...opts.settingsRow }] : [],
    agent_trial_credits: opts.spent ? [{ tenant_id: TENANT, spent_usd: opts.spent, calls: 3 }] : [],
    assistant_usage: [],
    user_memberships: [{ tenant_id: TENANT, user_id: USER, is_active: true }],
  })
  const l = ledger(opts.spent ?? 0)
  Object.assign(db.rpcs, l.rpcs)
  return { db, ledger: l.state }
}

const ctxFor = (db: any, permissions: string[] = ['workflows.view', 'forms.view', 'assistants.manage']): ServiceContext =>
  ({ tenantId: TENANT, actorId: USER, permissions: new Set(permissions), supabase: db, db, authKind: 'api_key', source: 'api' }) as any

/** An Anthropic Messages answer (the trial runs over the native API). */
const nativeAnswer = (text = 'Hello from the trial.') => new Response(JSON.stringify({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-5-5',
  content: [{ type: 'text', text }], stop_reason: 'end_turn',
  usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0 },
}), { status: 200, headers: { 'content-type': 'application/json' } })

describe('which workspaces get the trial', () => {
  it('cloud, nothing set up: the Agent is usable and ON (the trial row), on the trial', async () => {
    Object.assign(process.env, CLOUD)
    const { db } = workspace()
    const effective = await effectiveAssistantSettings(db.client as any, TENANT, await loadAssistantSettings(db.client as any, TENANT))
    expect(effective.trial).toBe(true)
    expect(effective.availability).toMatchObject({ usable: true, agent: { enabled: true } })
  })

  it('a saved row without a provider keeps its own switch (an admin who turned the Agent off stays off) but runs on the trial', async () => {
    Object.assign(process.env, CLOUD)
    const { db } = workspace({ settingsRow: { provider: 'openai', key_source: 'key', api_key: null, model: '', capabilities: { version: 2, enabled: false } } })
    const effective = await effectiveAssistantSettings(db.client as any, TENANT, await loadAssistantSettings(db.client as any, TENANT))
    expect(effective.trial).toBe(true)
    expect(effective.availability).toMatchObject({ usable: true, agent: { enabled: false } })
  })

  it('the workspace\'s own provider replaces the trial', async () => {
    Object.assign(process.env, CLOUD)
    const { db } = workspace({ settingsRow: { provider: 'ollama', key_source: 'key', api_key: null, base_url: 'http://localhost:11434', model: 'llama3.1', capabilities: { version: 2, enabled: true } } })
    const effective = await effectiveAssistantSettings(db.client as any, TENANT, await loadAssistantSettings(db.client as any, TENANT))
    expect(effective.trial).toBe(false)
  })

  it('no trial self-hosted (by default), without the key, or for a suspended / opted-out workspace', async () => {
    for (const env of [{ DEPLOYMENT_MODE: 'self_hosted', AGENT_TRIAL_ANTHROPIC_API_KEY: KEY }, { DEPLOYMENT_MODE: 'cloud' }, { ...CLOUD, AGENT_TRIAL_ENABLED: 'false' }]) {
      for (const k of ENV_KEYS) delete process.env[k]
      Object.assign(process.env, env)
      const { db } = workspace()
      expect((await effectiveAssistantSettings(db.client as any, TENANT, null)).trial).toBe(false)
    }
    for (const k of ENV_KEYS) delete process.env[k]
    Object.assign(process.env, CLOUD)
    for (const tenantSettings of [{ suspended: true }, { agent_trial_disabled: true }]) {
      const { db } = workspace({ tenantSettings })
      const effective = await effectiveAssistantSettings(db.client as any, TENANT, null)
      expect(effective.trial).toBe(false)
      expect(effective.availability?.usable ?? false).toBe(false)
    }
  })

  it('self-hosted with the operator\'s opt-in gets it too', async () => {
    Object.assign(process.env, { DEPLOYMENT_MODE: 'self_hosted', AGENT_TRIAL_ANTHROPIC_API_KEY: KEY, AGENT_TRIAL_ENABLED: 'true' })
    const { db } = workspace()
    expect((await effectiveAssistantSettings(db.client as any, TENANT, null)).trial).toBe(true)
  })
})

describe('the views (Settings → Agent, the panel availability) show the credit, never the key', () => {
  it('Settings → Agent: the trial in use with the credit left; the switch shows on for a new workspace', async () => {
    Object.assign(process.env, CLOUD)
    const { db } = workspace({ spent: 2.58 })
    const view = await getAssistantSettings(ctxFor(db.client))
    expect(view.configured).toBe(false)
    expect(view.agent.enabled).toBe(true)
    expect(view.trial).toMatchObject({ in_use: true, eligible: true, label: 'Claude Sonnet 5.5', budget_usd: 10, remaining_usd: 7.42, warning: false, exhausted: false })
    expect(JSON.stringify(view)).not.toContain(KEY)
  })

  it('Settings → Agent: credit used → exhausted with the add-your-own-provider message', async () => {
    Object.assign(process.env, CLOUD)
    const { db } = workspace({ spent: 10 })
    const view = await getAssistantSettings(ctxFor(db.client))
    expect(view.trial).toMatchObject({ in_use: true, exhausted: true, remaining_usd: 0, message: trialExhaustedMessage(10) })
  })

  it('self-hosted: no trial in the view at all', async () => {
    Object.assign(process.env, { DEPLOYMENT_MODE: 'self_hosted' })
    const { db } = workspace()
    const view = await getAssistantSettings(ctxFor(db.client))
    expect(view.trial).toBeUndefined()
    expect(view.agent.enabled).toBe(false)
  })

  it('the panel: available to members on the trial, with the credit (no key)', async () => {
    Object.assign(process.env, CLOUD)
    const { db } = workspace({ spent: 8.5 })
    const availability = await getAssistantAvailability(ctxFor(db.client, ['workflows.view', 'workflows.create']))
    expect(availability.agent).toBe(true)
    expect(availability.trial).toMatchObject({ in_use: true, warning: true, remaining_usd: 1.5 })
    expect(JSON.stringify(availability)).not.toContain(KEY)
  })
})

describe('a turn on the trial', () => {
  const request = () => parseChatRequest({ messages: [{ role: 'user', content: 'hello' }] })

  it('prepares the trial connection (trial model, output cap, meter) whatever model the row names', async () => {
    Object.assign(process.env, CLOUD, { AGENT_TRIAL_MAX_TOKENS: '4096' })
    const { db } = workspace({ settingsRow: { provider: 'openai', key_source: 'key', api_key: null, model: 'gpt-4.1', capabilities: { version: 2, enabled: true } } })
    const turn = await prepareAssistantTurn(ctxFor(db.client), request(), { serviceDb: db.client as any, skipBurst: true })
    expect(turn.connection).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5', maxOutputTokens: 4096, trial: true })
    expect(turn.meter).toBeTruthy()
  }, 30_000)

  it('meters every call, caps the output, records the usage as the trial, never leaks the key', async () => {
    Object.assign(process.env, CLOUD)
    const { db, ledger: state } = workspace()
    const ctx = ctxFor(db.client)
    const prepared = await prepareAssistantTurn(ctx, request(), { serviceDb: db.client as any, skipBurst: true })
    const calls: Array<{ url: string; init: any }> = []
    const fetchImpl = vi.fn(async (url: string, init: any) => { calls.push({ url, init }); return nativeAnswer() })
    const result = await runPreparedTurn(ctx, prepared, request(), { serviceDb: db.client as any, onEvent: () => {}, fetchImpl: fetchImpl as any })
    expect(result.status).toBe('completed')
    // One model call: reserved first, then settled at the trial prices from the reported usage (1,000 in, 200 out, 4,000 cache reads).
    expect(state.reserved).toHaveLength(1)
    expect(state.reserved[0]).toMatchObject({ p_tenant_id: TENANT, p_budget: 10 })
    expect(state.settled).toHaveLength(1)
    expect(state.settled[0]).toMatchObject({ p_tenant_id: TENANT, p_agent_id: null, p_model: 'claude-sonnet-5-5' })
    expect(state.settled[0].p_cost).toBeCloseTo((1000 * 2 + 200 * 10 + 4000 * 0.1) / 1_000_000, 8)
    // Sent to Anthropic only, with the trial model and at most the per-call cap.
    expect(calls).toHaveLength(1)
    expect(new URL(calls[0].url).hostname).toBe('api.anthropic.com')
    const body = JSON.parse(calls[0].init.body)
    expect(body.model).toBe('claude-sonnet-5-5')
    expect(body.max_tokens).toBeLessThanOrEqual(8192)
    // Usage recorded as the trial, priced from the trial table.
    expect((db.tables.assistant_usage as any[])[0]).toMatchObject({ provider: TRIAL_PROVIDER, model: 'claude-sonnet-5-5', cost_status: 'priced', cost_currency: 'USD' })
    // The key: only in the request headers.
    expect(JSON.stringify(result)).not.toContain(KEY)
    expect(JSON.stringify(db.tables)).not.toContain(KEY)
    expect(JSON.stringify(db.calls)).not.toContain(KEY)
    expect(logs.join('\n')).not.toContain(KEY)
  }, 30_000)

  it('a provider error that echoes the key: the call is released, nothing leaks', async () => {
    Object.assign(process.env, CLOUD)
    const { db, ledger: state } = workspace()
    const ctx = ctxFor(db.client)
    const prepared = await prepareAssistantTurn(ctx, request(), { serviceDb: db.client as any, skipBurst: true })
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${KEY}` } }), { status: 401 }))
    const events: any[] = []
    const result = await runPreparedTurn(ctx, prepared, request(), { serviceDb: db.client as any, onEvent: (e) => events.push(e), fetchImpl: fetchImpl as any })
    expect(result.status).toBe('failed')
    expect(state.settled.every((s) => s.p_cost === 0)).toBe(true)
    expect(state.open.size).toBe(0)
    for (const blob of [JSON.stringify(result), JSON.stringify(events), JSON.stringify(db.tables), JSON.stringify(db.calls), logs.join('\n')]) expect(blob).not.toContain(KEY)
  }, 30_000)

  it('credit used: the turn stops with the exhausted message before any model call', async () => {
    Object.assign(process.env, CLOUD)
    const { db } = workspace({ spent: 10 })
    const ctx = ctxFor(db.client)
    const prepared = await prepareAssistantTurn(ctx, request(), { serviceDb: db.client as any, skipBurst: true })
    const fetchImpl = vi.fn(async () => nativeAnswer())
    const result = await runPreparedTurn(ctx, prepared, request(), { serviceDb: db.client as any, onEvent: () => {}, fetchImpl: fetchImpl as any })
    expect(result.status).toBe('failed')
    expect(result.error).toBe(trialExhaustedMessage(10))
    expect(fetchImpl).not.toHaveBeenCalled()
  }, 30_000)

  it('the trial connection carries the key in its headers only (never its other fields)', () => {
    Object.assign(process.env, CLOUD)
    const { headers, ...rest } = trialConnection()
    expect(JSON.stringify(rest)).not.toContain(KEY)
    expect(Object.values(headers).join(' ')).toContain(KEY)
  })
})
