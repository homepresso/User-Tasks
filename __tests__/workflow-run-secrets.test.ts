/**
 * One-time secrets of workflow runs (lib/workflow-secrets.ts,
 * lib/services/workflow-run-secrets.ts): a sensitive variable never reaches
 * anything stored or emitted (run row, logs, events, the caller's result,
 * checkpoints), later steps still read the real value, the run's starter can
 * read it back exactly once before it expires, nobody else can, and a run
 * that waits and resumes keeps working with it.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64') })

const db = vi.hoisted(() => ({ current: null as any }))
vi.mock('@/lib/providers/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/db')>()),
  getServiceDb: () => db.current,
  hasServiceDb: () => false,
}))
vi.mock('@/lib/process-queue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/process-queue')>()),
  kickQueueProcessor: () => {},
}))
vi.mock('@/lib/audit-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/audit-log')>()),
  writeAudit: vi.fn(async () => {}),
}))

import { readFileSync } from 'node:fs'
import { createFakeSupabase } from './helpers/fake-supabase'
import {
  REDACTED, SENSITIVE, SENSITIVE_MARKER, _resetRunSecrets, declareSensitive, isSensitiveMarker, redactPaths, registerRunSecrets,
  revealValue, scrubForRun, scrubSecrets, sealVariables, sensitiveStore,
} from '@/lib/workflow-secrets'
import { resolveExpression } from '@/lib/expression-resolver'
import { isEncrypted } from '@/lib/secret-crypto'
import { RUN_SECRET_TTL_MS, loadRunSecrets, revealRunSecret, storeRunSecret } from '@/lib/services/workflow-run-secrets'
import { workflowActions } from '@/lib/apps/button-rules'
import { onResultSchema } from '@/lib/apps/schema'
import { ruleActionSchema } from '@/lib/apps/rules'
import { revealText } from '@/components/apps/secret-reveal-dialog'
import { referenceSecretPaths } from '@/lib/workflow-engine'

const KEY = 'sk_live_9f8e7d6c5b4a3210'
const TENANT = '0e000000-0000-4000-8000-0000000a5001'
const OTHER_TENANT = '0e000000-0000-4000-8000-0000000a5002'
const STARTER = '0e000000-0000-4000-8000-0000000a5011'
const SOMEONE = '0e000000-0000-4000-8000-0000000a5012'
const WF = '0e000000-0000-4000-8000-0000000a5c01'

beforeEach(() => _resetRunSecrets())

describe('sealing and revealing in memory', () => {
  it('a sealed variable is a marker everywhere it is copied or serialised; the resolver reveals it', () => {
    const vars: Record<string, any> = { api_key: KEY, other: 'x' }
    declareSensitive(vars, ['api_key'])
    const sealed = sealVariables(vars)
    expect(sealed).toEqual([{ name: 'api_key', value: KEY }])
    expect(isSensitiveMarker(vars.api_key)).toBe(true)
    expect(JSON.stringify(vars)).not.toContain(KEY)
    expect(JSON.stringify({ ...vars })).not.toContain(KEY)
    expect(Object.values(vars).join(' ')).not.toContain(KEY)
    // Copies the engine makes (Parallel branches, pause variables) keep the in-memory store.
    const { other: _o, ...rest } = vars
    expect(sensitiveStore({ ...vars })?.get('api_key')).toBe(KEY)
    expect(sensitiveStore(rest)?.get('api_key')).toBe(KEY)
    expect(resolveExpression('{{api_key}}', { variables: vars })).toBe(KEY)
    expect(resolveExpression('Bearer {{api_key}}', { variables: vars })).toBe(`Bearer ${KEY}`)
    expect(resolveExpression('{{=LENGTH(api_key)}}', { variables: vars })).toBe(KEY.length)
    expect(revealValue({ api_key: SENSITIVE_MARKER }, 'api_key', SENSITIVE_MARKER)).toBeNull()
    // Sealing again is a no-op; a new value replaces the stored one.
    expect(sealVariables(vars)).toEqual([])
    vars.api_key = 'sk_live_second_value_1'
    expect(sealVariables(vars)[0].value).toBe('sk_live_second_value_1')
    expect((vars as any)[SENSITIVE].get('api_key')).toBe('sk_live_second_value_1')
  })

  it('echoes are scrubbed (strings, keys, numbers); short values are not', () => {
    const out = scrubSecrets({ msg: `the key is ${KEY}!`, [KEY]: 1, nested: [{ v: KEY }], n: 12345678, short: 'abc' }, [KEY, '12345678', 'abc'])
    expect(JSON.stringify(out)).not.toContain(KEY)
    expect(out.msg).toBe(`the key is ${REDACTED}!`)
    expect(out.n).toBe(REDACTED)
    expect(out.short).toBe('abc')
  })

  it('redact_paths replace values in the response and report them', () => {
    const r = redactPaths({ key: KEY, data: { secret: 'whsec_abcdef123', id: 'k1' } }, ['key', 'data.secret', 'missing.path'])
    expect(r.value).toEqual({ key: REDACTED, data: { secret: REDACTED, id: 'k1' } })
    expect(r.removed).toEqual([KEY, 'whsec_abcdef123'])
  })
})

/* ── The engine ─────────────────────────────────────────────────────────── */

const nodes = [
  { id: 'trigger', type: 'manual_trigger', label: 'Start', position: { x: 0, y: 0 }, config: {} },
  { id: 'make', type: 'set_variable', label: 'Make key', position: { x: 0, y: 100 }, config: { name: 'api_key', expression: KEY } },
  { id: 'echo', type: 'set_variable', label: 'Echo', position: { x: 0, y: 200 }, config: { name: 'note', expression: 'Created {{api_key}} for you' } },
  { id: 'use', type: 'set_variable', label: 'Use', position: { x: 0, y: 300 }, config: { name: 'key_length', expression: '{{=LENGTH(api_key)}}' } },
]
const edges = [
  { id: 'e1', source: 'trigger', target: 'make' },
  { id: 'e2', source: 'make', target: 'echo' },
  { id: 'e3', source: 'echo', target: 'use' },
]

function seed(extra: { nodes?: any[]; edges?: any[] } = {}) {
  const fake = createFakeSupabase({
    workflows: [{ id: WF, tenant_id: TENANT, name: 'Admin key', trigger_type: 'manual', nodes: extra.nodes ?? nodes, edges: extra.edges ?? edges, user_variables: [{ id: 'v1', name: 'api_key', type: 'string', defaultValue: '', description: '', sensitive: true }], run_count: 0, published_version_id: null, created_by: STARTER }],
    workflow_runs: [],
    workflow_logs: [],
    workflow_queue: [],
    workflow_run_secrets: [],
    workflow_event_waits: [],
  })
  fake.rpcs.record_workflow_run = () => ({})
  db.current = fake.client
  process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'http://127.0.0.1:54321'
  process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test'
  return fake
}

const runIt = async (fake: any, onEvent?: (e: any) => void) => {
  const { executeWorkflow } = await import('@/lib/workflow-engine')
  return executeWorkflow(WF, undefined, false, {}, onEvent, undefined, undefined, { supabase: fake.client, initiator: { userId: STARTER, via: 'ui' } }) as Promise<any>
}

const ctxFor = (actorId: string, tenantId = TENANT) => ({ authKind: 'session', actorId, tenantId, permissions: new Set<string>() }) as any

describe('a run with a sensitive variable', () => {
  afterEach(() => { db.current = null })

  it('stores and emits no plaintext anywhere; later steps read the real value; the starter gets an encrypted copy', async () => {
    const fake = seed()
    const events: any[] = []
    const result = await runIt(fake, (e) => events.push(e))
    expect(result.status).toBe('completed')
    const run: any = fake.tables.workflow_runs[0]
    const persisted = JSON.stringify({ run, logs: fake.tables.workflow_logs, events, result })
    expect(persisted).not.toContain(KEY)
    // The marker in place of the value; the echo scrubbed; the derived value computed from the real key.
    // The reportable copy drops key-like names anyway; the step result holds the marker, the echo is scrubbed, and the derived value came from the real key.
    expect(run.variables.api_key).toBeUndefined()
    expect(run.node_results.make.output.value).toBe(REDACTED)
    expect(run.variables.note).toBe(`Created ${REDACTED} for you`)
    expect(Number(run.variables.key_length)).toBe(KEY.length)
    // Delivery: one encrypted row for the starter, about ten minutes.
    const [secret]: any[] = fake.tables.workflow_run_secrets
    expect(secret).toMatchObject({ run_id: run.id, name: 'api_key', recipient_user_id: STARTER, consumed_at: null })
    expect(isEncrypted(secret.ciphertext)).toBe(true)
    expect(secret.ciphertext).not.toContain(KEY)
    const ttl = new Date(secret.expires_at).getTime() - new Date(secret.created_at).getTime()
    expect(ttl).toBe(RUN_SECRET_TTL_MS)
  })

  it('reveals once to the starter; a second read, another person, another workspace and an expired secret are refused', async () => {
    const fake = seed()
    const result = await runIt(fake)
    const runId = result.run_id
    const deps = { db: fake.client }
    await expect(revealRunSecret(ctxFor(SOMEONE), runId, 'api_key', deps)).rejects.toThrow(/isn’t available/)
    await expect(revealRunSecret(ctxFor(STARTER, OTHER_TENANT), runId, 'api_key', deps)).rejects.toThrow(/isn’t available/)
    await expect(revealRunSecret({ ...ctxFor(STARTER), authKind: 'api_key' }, runId, 'api_key', deps)).rejects.toThrow(/person who started/)
    const late = new Date(Date.now() + RUN_SECRET_TTL_MS + 1000)
    await expect(revealRunSecret(ctxFor(STARTER), runId, 'api_key', { ...deps, now: late })).rejects.toThrow(/isn’t available/)
    expect(await revealRunSecret(ctxFor(STARTER), runId, 'api_key', deps)).toEqual({ name: 'api_key', value: KEY })
    // Consumed and wiped: a second read is refused.
    expect(fake.tables.workflow_run_secrets[0].ciphertext).toBeNull()
    expect(fake.tables.workflow_run_secrets[0].consumed_at).toBeTruthy()
    await expect(revealRunSecret(ctxFor(STARTER), runId, 'api_key', deps)).rejects.toThrow(/isn’t available/)
  })

  it('a run that waits and resumes reads the value back from its encrypted copy (until it expires)', async () => {
    const fake = seed()
    const runId = '0e000000-0000-4000-8000-0000000a5r01'.replace('r', 'e')
    fake.tables.workflow_runs.push({ id: runId, tenant_id: TENANT, workflow_id: WF, status: 'paused' })
    expect(await storeRunSecret(fake.client, { tenantId: TENANT, runId, name: 'api_key', value: KEY, recipientUserId: STARTER })).toEqual({ stored: true })
    const vars: Record<string, any> = { api_key: { ...SENSITIVE_MARKER }, _sensitive_variables: ['api_key'] }
    expect(await loadRunSecrets(fake.client, TENANT, runId, vars)).toEqual(['api_key'])
    expect(resolveExpression('{{api_key}}', { variables: vars })).toBe(KEY)
    // Echoes after the resume are scrubbed too (the scrub list was restored).
    expect(scrubForRun(runId, { msg: KEY })).toEqual({ msg: REDACTED })
    // Expired: not restored (the step reads empty, never the marker).
    const later = new Date(Date.now() + RUN_SECRET_TTL_MS + 1000)
    const fresh: Record<string, any> = { api_key: { ...SENSITIVE_MARKER } }
    expect(await loadRunSecrets(fake.client, TENANT, runId, fresh, later)).toEqual([])
    expect(resolveExpression('{{api_key}}', { variables: fresh })).toBeNull()
    // Another workspace's run id: nothing.
    expect(await loadRunSecrets(fake.client, OTHER_TENANT, runId, {}, new Date())).toEqual([])
  })

  it('is not stored without a person to reveal it to, or without an encryption key', async () => {
    const fake = seed()
    const runId = '0e000000-0000-4000-8000-0000000a5e02'
    fake.tables.workflow_runs.push({ id: runId, tenant_id: TENANT, workflow_id: WF, status: 'running' })
    expect(await storeRunSecret(fake.client, { tenantId: TENANT, runId, name: 'api_key', value: KEY, recipientUserId: null })).toEqual({ stored: false, reason: 'no_recipient' })
    expect(await storeRunSecret(fake.client, { tenantId: TENANT, runId, name: 'bad name', value: KEY, recipientUserId: STARTER })).toEqual({ stored: false, reason: 'failed' })
    expect(fake.tables.workflow_run_secrets).toHaveLength(0)
  })

  it('a child run never inherits a caller’s in-memory secrets or sensitive list', () => {
    const src = readFileSync('lib/workflow-engine.ts', 'utf8')
    expect(src).toMatch(/delete \(startVariables as Record<string \| symbol, unknown>\)\[SENSITIVE\];/)
    expect(src).toMatch(/delete startVariables\[SENSITIVE_NAMES_VAR\];/)
  })

  it('a resumed run keeps the engine-owned sensitive list (a task cannot drop it) and restores secrets', () => {
    const src = readFileSync('lib/workflow-engine.ts', 'utf8')
    expect(src).toMatch(/SENSITIVE_NAMES_VAR in savedVariables \? \{ \[SENSITIVE_NAMES_VAR\]: savedVariables\[SENSITIVE_NAMES_VAR\] \}/)
    expect(src).toMatch(/loadRunSecrets\(supabase, run\.tenant_id, runId, ctx\.variables\)/)
  })
})

describe('Call API / Reference steps', () => {
  it('sensitive outputs and redact_paths: which variables are sealed and which response paths are kept out', () => {
    const outputs = [{ name: 'key', path: 'key' }, { name: 'id', path: 'id' }, { name: 'secret', path: 'data.secret' }]
    expect(referenceSecretPaths({ output_mappings: { key: { enabled: true, variableName: 'api_key', sensitive: true }, id: { enabled: true, variableName: 'key_id' } } }, outputs)).toEqual({ names: ['api_key'], paths: ['key'] })
    // An output read from a redacted path is sensitive too.
    expect(referenceSecretPaths({ redact_paths: ['data.secret'], output_mappings: { secret: { enabled: true, variableName: 'signing_secret' }, id: { enabled: true, variableName: 'hook_id' } } }, outputs)).toEqual({ names: ['signing_secret'], paths: ['data.secret'] })
    // sensitive: true on the step: every mapped output.
    expect(referenceSecretPaths({ sensitive: true, output_mappings: { key: { enabled: true, variableName: 'a' }, id: { enabled: false, variableName: 'b' } } }, outputs).names).toEqual(['a'])
    expect(referenceSecretPaths({}, outputs)).toEqual({ names: [], paths: [] })
  })
})

describe('admin logs and the event stream stay clean', () => {
  it('every persistence funnel scrubs with the run’s secrets', () => {
    const engine = readFileSync('lib/workflow-engine.ts', 'utf8')
    // workflow_runs updates (node_results, trace, variables, pause variables, checkpoint): the event stream triggers read these rows.
    expect(engine).toMatch(/Object\.entries\(scrubForRun\(runId, updates\)\)/)
    // workflow_logs: the admin log view, timeline, event stream and log export read these rows.
    expect(engine).toMatch(/scrubForRun\(runId \?\? ctx\.runId, capLogs\(persisted/)
    // Live events (designer test runs, streaming starts).
    expect(engine.match(/onEvent: onEvent \? \(e: NodeEvent\) => onEvent\(scrubForRun\(runId, e\)\) : undefined/g)).toHaveLength(2)
    const checkpoints = readFileSync('lib/workflow-checkpoints.ts', 'utf8')
    expect(checkpoints).toMatch(/p_completed: patch\.p_completed \? scrubForRun\(this\.runId, patch\.p_completed\)/)
    expect(checkpoints).toMatch(/truncateForStorage\(scrubForRun\(input\.runId/)
  })

  it('registerRunSecrets / scrubForRun only touch that run', () => {
    registerRunSecrets('run-a', [KEY])
    expect(scrubForRun('run-a', `x ${KEY}`)).toBe(`x ${REDACTED}`)
    expect(scrubForRun('run-b', `x ${KEY}`)).toBe(`x ${KEY}`)
  })
})

describe('the button reveal', () => {
  it('on_result reveal becomes a reveal_secret action on the started run', () => {
    const reaction = onResultSchema.parse({ when: { conditions: [{ column: 'status', operator: 'eq', value: 'completed' }] }, reveal: { variable: 'api_key', title: 'Your admin API key', snippet: 'Authorization: Bearer {{value}}' } })
    const then = workflowActions({ workflow_id: WF, on_result: [reaction] }, 'Create key', 0)
    const start = then.find((a) => a.type === 'start_workflow')
    expect(start.wait).toBe(true)
    // The secret is never a result variable read back.
    expect(start.result_variables).not.toContain('api_key')
    const reveal = then.find((a) => a.type === 'reveal_secret')
    expect(reveal).toMatchObject({ run_id: '{{results.0.run_id}}', variable: 'api_key', title: 'Your admin API key', snippet: 'Authorization: Bearer {{value}}' })
    expect(reveal.when.conditions[0]).toMatchObject({ column: 'results.0.status', operator: 'eq', value: 'completed' })
    expect(() => ruleActionSchema.parse(reveal)).not.toThrow()
  })

  it('the dialog text: the value, or the snippet around it', () => {
    expect(revealText(KEY)).toBe(KEY)
    expect(revealText(KEY, 'Authorization: Bearer {{value}}')).toBe(`Authorization: Bearer ${KEY}`)
    expect(revealText({ id: 'k', secret: 's' })).toBe('{"id":"k","secret":"s"}')
  })

  it('the value goes only to the dialog: not the rule result, the debug panel, a toast or a variable', () => {
    const runtime = readFileSync('components/apps/runtime.tsx', 'utf8')
    const block = runtime.slice(runtime.indexOf('case "reveal_secret"'), runtime.indexOf('case "set_control"'))
    expect(block).toMatch(/return \{ revealed: action\.variable \}/)
    expect(block).not.toMatch(/setToast|setVariable|assign\(/)
    const actions = readFileSync('lib/services/app-rule-actions.ts', 'utf8')
    expect(actions).toMatch(/isSensitiveMarker\(vars\[n\]\) \? null : vars\[n\]/)
  })
})
