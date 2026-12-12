/**
 * F5 — the Agent calling API references (Settings → Agent → API references;
 * lib/assistants/tools/api-references.ts), off by default:
 *
 *  - off: no tool, and the instructions say how to turn it on;
 *  - read: list + read-only call (executeReference readOnly: true — a call
 *    that could change data is refused before it is sent); no write tool;
 *  - read_write: the write tool shows a confirmation card first (nothing
 *    runs before the person confirms); destructive = red card + typed
 *    confirmation, run with confirm: true only after it;
 *  - always as the person: integrations.test, and the integration's Execute
 *    grant inside executeReference (REST / MCP / the Agent alike);
 *  - the setting: normalised to off, per-profile override.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows and payloads */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

const executed = vi.hoisted(() => ({ calls: [] as any[] }))
vi.mock('@/lib/reference-executor', async (orig) => {
  const real: any = await orig()
  const { httpMethodReadOnlyProblem, ReadOnlyReferenceError } = await import('@/lib/integrations/read-only-reference')
  return {
    ...real,
    // Stands in for the HTTP call; keeps the executor's read-only rule for hand-built references (by method).
    executeReference: vi.fn(async (opts: any) => {
      const { data: ref } = await opts.supabase.from('integration_references').select('*').eq('id', opts.referenceId).maybeSingle()
      const problem = httpMethodReadOnlyProblem(ref?.request_config?.method ?? 'GET')
      if (opts.readOnly && problem) throw new ReadOnlyReferenceError(ref?.name, problem)
      executed.calls.push(opts)
      return { status: 200, data: { ok: true, ref: ref?.name }, headers: {} }
    }),
  }
})

import { runAssistantTurn } from '@/lib/assistants/engine'
import { apiReferenceTools, API_REFERENCES_SETTING } from '@/lib/assistants/tools/api-references'
import { normalizeAgentSettings, DEFAULT_AGENT_SETTINGS } from '@/lib/assistants/config'
import { normalizeProfile, profileApiReferences } from '@/lib/assistants/profiles'
import { assistantInstructions, API_REFERENCES_RULES } from '@/lib/assistants/prompts'
import { parseChatRequest, prepareAssistantTurn } from '@/lib/assistants/chat'
import { executeReference, listExecutableReferences } from '@/lib/services/references'
import type { ServiceContext } from '@/lib/services/context'
import type { AssistantEvent, ChatMessage } from '@/lib/assistants/types'
import { createMemorySupabase } from './fixtures/supabase-memory'

const T = 'tenant-a'
const ME = '0a000000-0000-4000-8000-000000000001'
const INT = '0c000000-0000-4000-8000-000000000001'
const LOCKED = '0c000000-0000-4000-8000-000000000002'
const GET_REF = '0d000000-0000-4000-8000-000000000001'
const POST_REF = '0d000000-0000-4000-8000-000000000002'
const LOCKED_REF = '0d000000-0000-4000-8000-000000000003'
const DEL_REF = '0d000000-0000-4000-8000-000000000004'

function seed(extra: Record<string, any[]> = {}) {
  return createMemorySupabase({
    integrations: [
      { id: INT, tenant_id: T, name: 'CRM', type: 'rest', is_active: true },
      { id: LOCKED, tenant_id: T, name: 'Payroll', type: 'rest', is_active: true },
    ],
    integration_references: [
      { id: GET_REF, tenant_id: T, integration_id: INT, name: 'Find customer', description: 'Look a customer up', inputs: [{ name: 'email', type: 'string', required: true }], request_config: { method: 'GET', path_template: '/customers?email={{email}}' } },
      { id: POST_REF, tenant_id: T, integration_id: INT, name: 'Create customer', description: null, inputs: [{ name: 'name' }], request_config: { method: 'POST', path_template: '/customers' } },
      { id: DEL_REF, tenant_id: T, integration_id: INT, name: 'Delete customer', description: null, inputs: [{ name: 'id' }], request_config: { method: 'DELETE', path_template: '/customers/{{id}}', risk: 'destructive', connector_template: { key: 'none' } } },
      { id: LOCKED_REF, tenant_id: T, integration_id: LOCKED, name: 'Pay slips', description: null, inputs: [], request_config: { method: 'GET', path_template: '/slips' } },
    ],
    // Payroll is restricted to someone else (an Execute grant that does not name the person).
    object_permissions: [{ tenant_id: T, object_type: 'integration', object_id: LOCKED, user_id: '0a000000-0000-4000-8000-0000000000ff', role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: true }],
    user_roles: [], user_teams: [], teams: [],
    users: [{ id: ME, display_name: 'Grace', email: 'grace@example.com' }],
    user_memberships: [{ tenant_id: T, user_id: ME, is_active: true }],
    ...extra,
  }, { uuids: true })
}

const PERMS = new Set(['integrations.view', 'integrations.test', 'tasks.view_own'])
const agentCtx = (db: any, perms = PERMS): ServiceContext => ({ tenantId: T, actorId: ME, permissions: perms, supabase: db, db, authKind: 'mcp', source: 'mcp', keyType: 'user', via: 'agent', onBehalfOfSession: true })
const noLimit = async () => ({ ok: true }) as any
const env = { emit: () => {}, toolCallId: 'c1' }

describe('the setting', () => {
  it('defaults to off (absent, unknown); keeps read / read_write; a profile can choose its own', () => {
    expect(DEFAULT_AGENT_SETTINGS.api_references).toBe('off')
    expect(normalizeAgentSettings({ version: 3, enabled: true }).api_references).toBe('off')
    expect(normalizeAgentSettings({ version: 3, api_references: 'everything' }).api_references).toBe('off')
    expect(normalizeAgentSettings({ version: 3, api_references: 'read' }).api_references).toBe('read')
    expect(normalizeAgentSettings({ version: 3, api_references: 'read_write' }).api_references).toBe('read_write')
    const profile = normalizeProfile({ name: 'Ops', users: [ME], api_references: 'read_write' })!
    expect(profile.api_references).toBe('read_write')
    expect(normalizeProfile({ name: 'Ops', users: [ME] })!.api_references).toBeNull()
    expect(profileApiReferences('read', profile)).toBe('read_write')
    expect(profileApiReferences('read', { api_references: null })).toBe('read')
    expect(profileApiReferences(undefined, null)).toBe('off')
  })
})

describe('off: no tools; the instructions say how to turn it on', () => {
  it('no tool exists', () => {
    expect(apiReferenceTools({ ctx: agentCtx(seed()), mode: 'off' })).toEqual([])
  })

  it('a turn with the workspace default (off) offers none and mentions the setting', async () => {
    const db: any = seed({ assistant_settings: [{ tenant_id: T, provider: 'ollama', key_source: 'key', api_key: null, base_url: null, model: 'llama3.1', capabilities: { version: 3, enabled: true }, limits: {} }] })
    const ctx: ServiceContext = { tenantId: T, actorId: ME, permissions: PERMS, supabase: db, db, authKind: 'session', source: 'ui' }
    const p = await prepareAssistantTurn(ctx, parseChatRequest({ messages: [{ role: 'user', content: 'look up acme in the CRM' }] }), { serviceDb: db as any, skipBurst: true })
    expect(p.tools.some((t) => t.name.startsWith('api_reference'))).toBe(false)
    expect(p.instructions).toContain(API_REFERENCES_RULES.off)
    expect(API_REFERENCES_RULES.off).toContain(API_REFERENCES_SETTING)
  }, 60_000)

  it('on for the workspace: offered to people with Test integrations only', async () => {
    const db: any = seed({ assistant_settings: [{ tenant_id: T, provider: 'ollama', key_source: 'key', api_key: null, base_url: null, model: 'llama3.1', capabilities: { version: 3, enabled: true, api_references: 'read_write' }, limits: {} }] })
    const prep = (perms: Set<string>) => prepareAssistantTurn({ tenantId: T, actorId: ME, permissions: perms, supabase: db, db, authKind: 'session', source: 'ui' }, parseChatRequest({ messages: [{ role: 'user', content: 'hi' }] }), { serviceDb: db as any, skipBurst: true })
    const on = await prep(PERMS)
    expect(on.tools.filter((t) => t.name.startsWith('api_reference')).map((t) => t.name).sort()).toEqual(['api_reference_call', 'api_reference_call_write', 'api_references_list'])
    expect(on.instructions).toContain(API_REFERENCES_RULES.read_write)
    // A write call never makes the person a "builder" in the instructions.
    expect(on.instructions).not.toContain('write tools are available')
    const without = await prep(new Set(['integrations.view', 'tasks.view_own']))
    expect(without.tools.some((t) => t.name.startsWith('api_reference'))).toBe(false)
    expect(without.instructions).toContain(API_REFERENCES_RULES.no_permission)
  }, 60_000)

  it('the instructions per mode', () => {
    expect(assistantInstructions({ groups: [], apiReferences: 'read' })).toContain('"Read only"')
    expect(assistantInstructions({ groups: [] })).not.toContain('API references')
  })
})

describe('read: list and read-only calls; writes refused', () => {
  it('offers the list and the read call only; descriptions say how to get writes', () => {
    const tools = apiReferenceTools({ ctx: agentCtx(seed()), mode: 'read' })
    expect(tools.map((t) => [t.name, t.mode])).toEqual([['api_references_list', 'read'], ['api_reference_call', 'read']])
    expect(tools[1].description).toContain(API_REFERENCES_SETTING)
    expect(tools.every((t) => t.requires && 'anyOf' in t.requires && t.requires.anyOf.includes('integrations.test'))).toBe(true)
  })

  it('a GET runs read-only; a POST is refused before anything is sent', async () => {
    executed.calls = []
    const db = seed()
    const [, call] = apiReferenceTools({ ctx: agentCtx(db), mode: 'read', limit: noLimit })
    const ok = await call.run({ reference_id: GET_REF, inputs: { email: 'a@acme.test' } }, env)
    expect(ok.ok).toBe(true)
    expect((ok.result as any).data).toEqual({ ok: true, ref: 'Find customer' })
    expect(executed.calls[0].readOnly).toBe(true)
    expect(executed.calls[0].caller.callerType).toBe('agent_tool')
    const refused = await call.run({ reference_id: POST_REF, inputs: { name: 'Acme' } }, env)
    expect(refused.ok).toBe(false)
    expect((refused.result as any).read_only_refused).toBe(true)
    expect(executed.calls).toHaveLength(1)
  })

  it('the list shows only references the person can run, with risk and how to call them', async () => {
    const [list] = apiReferenceTools({ ctx: agentCtx(seed()), mode: 'read' })
    const out = (await list.run({}, env)).result as any
    const byName = Object.fromEntries(out.references.map((r: any) => [r.name, r]))
    expect(Object.keys(byName).sort()).toEqual(['Create customer', 'Delete customer', 'Find customer'])
    expect(byName['Find customer']).toMatchObject({ risk: 'read', call_with: 'api_reference_call', inputs: [{ name: 'email', required: true }] })
    expect(byName['Create customer']).toMatchObject({ risk: 'write', call_with: null })
    expect(out.note).toContain('Read only')
  })
})

describe('read_write: changes go through a confirmation card', () => {
  const conn = { provider: 'openai' as const, model: 'gpt-4.1', url: 'https://llm.test/v1/chat/completions', headers: {}, baseUrl: 'https://llm.test' }
  const reply = (msg: any) => (async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))) as unknown as typeof fetch
  const call = (id: string, args: unknown) => ({ id, type: 'function', function: { name: 'api_reference_call_write', arguments: JSON.stringify(args) } })

  it('a write call shows a card and runs nothing until confirmed; then runs once with confirm', async () => {
    executed.calls = []
    const db = seed()
    const tools = apiReferenceTools({ ctx: agentCtx(db), mode: 'read_write', limit: noLimit })
    const events: AssistantEvent[] = []
    const args = { reference_id: POST_REF, inputs: { name: 'Acme' }, reason: 'New customer' }
    const first = await runAssistantTurn({ connection: conn, instructions: 'I', context: null, history: [{ role: 'user', content: 'create Acme in the CRM' }], tools, onEvent: (e) => events.push(e), fetchImpl: reply({ tool_calls: [call('w1', args)] }), access: { permissions: PERMS } })
    expect(first.status).toBe('awaiting_confirmation')
    const card = (events.find((e) => e.type === 'confirm') as any).card
    expect(card).toMatchObject({ tool: 'api_reference_call_write', title: 'Run “Create customer”' })
    // (The in-memory store does not join the integration's name; the card names it when the database does.)
    expect(card.lines).toEqual(expect.arrayContaining(['Request: POST /customers', 'Risk: changes data', 'name: Acme', 'Reason: New customer']))
    expect(card.danger).toBeUndefined()
    expect(executed.calls).toHaveLength(0)
    const history: ChatMessage[] = [{ role: 'user', content: 'create Acme in the CRM' }, ...first.newMessages]
    const second = await runAssistantTurn({ connection: conn, instructions: 'I', context: null, history, tools, decision: { tool_call_id: 'w1', approved: true, ticket: card.ticket ?? null }, onEvent: () => {}, fetchImpl: reply({ content: 'Done.' }), access: { permissions: PERMS } })
    expect(second.status).toBe('completed')
    expect(executed.calls).toHaveLength(1)
    expect(executed.calls[0].readOnly).toBeUndefined()
  })

  it('a destructive reference: a red card with typed confirmation', async () => {
    const tools = apiReferenceTools({ ctx: agentCtx(seed()), mode: 'read_write', limit: noLimit })
    const card = await tools.find((t) => t.name === 'api_reference_call_write')!.confirm!({ reference_id: DEL_REF, inputs: { id: '42' } })
    expect(card).toMatchObject({ danger: true, typed_confirm: 'run Delete customer', confirm_label: 'Run destructive call' })
    expect(card.lines).toContain('Risk: destructive (deletes, terminates, changes access or writes secrets)')
  })

  it('the engine refuses the write tool for someone without Test integrations (no card)', async () => {
    const tools = apiReferenceTools({ ctx: agentCtx(seed()), mode: 'read_write', limit: noLimit })
    const events: AssistantEvent[] = []
    const r = await runAssistantTurn({ connection: conn, instructions: 'I', context: null, history: [{ role: 'user', content: 'x' }], tools, onEvent: (e) => events.push(e), fetchImpl: reply({ tool_calls: [call('w1', { reference_id: POST_REF })] }), access: { permissions: new Set(['integrations.view']) } })
    expect(events.some((e) => e.type === 'confirm')).toBe(false)
    expect(String(r.newMessages.find((m) => m.role === 'tool')?.content)).toMatch(/integrations\.test/)
  })
})

describe('the integration\'s Execute grant (inside executeReference: REST, MCP and the Agent)', () => {
  it('a restricted integration is hidden from the list and refused on call, for every tool', async () => {
    executed.calls = []
    const db = seed()
    const [list, read, write] = apiReferenceTools({ ctx: agentCtx(db), mode: 'read_write', limit: noLimit })
    const names = ((await list.run({}, env)).result as any).references.map((r: any) => r.name)
    expect(names).not.toContain('Pay slips')
    const refused = await read.run({ reference_id: LOCKED_REF }, env)
    expect((refused.result as any).error).toMatch(/Reference not found/)
    await expect(write.confirm!({ reference_id: LOCKED_REF })).rejects.toThrow(/Reference not found/)
    const ran = await write.run({ reference_id: LOCKED_REF }, env)
    expect(ran.ok).toBe(false)
    expect(executed.calls).toHaveLength(0)
  })

  it('the service itself: Execute grant for any caller; readOnly refuses a write with a 403; capture_schema not with readOnly', async () => {
    const db: any = seed()
    const apiKey: ServiceContext = { tenantId: T, actorId: ME, permissions: PERMS, supabase: db, db, authKind: 'api_key', source: 'api', keyType: 'user' }
    await expect(executeReference(apiKey, LOCKED_REF, {})).rejects.toMatchObject({ code: 'not_found' })
    await expect(executeReference(apiKey, POST_REF, {}, { readOnly: true })).rejects.toMatchObject({ code: 'forbidden', status: 403, details: { code: 'read_only' } })
    await expect(executeReference(apiKey, GET_REF, {}, { readOnly: true, captureSchema: true })).rejects.toMatchObject({ code: 'validation_error' })
    // Someone who holds Manage roles (grant bypass) reaches it.
    const admin = { ...apiKey, permissions: new Set([...PERMS, 'team.change_roles']) }
    expect((await executeReference(admin, LOCKED_REF, {})).status).toBe(200)
    expect((await listExecutableReferences(admin)).map((r) => r.name)).toContain('Pay slips')
    // Without Test integrations: nothing runs or lists.
    const viewer = { ...apiKey, permissions: new Set(['integrations.view']) }
    await expect(executeReference(viewer, GET_REF, {})).rejects.toMatchObject({ code: 'forbidden' })
    await expect(listExecutableReferences(viewer)).rejects.toMatchObject({ code: 'forbidden' })
  })
})
