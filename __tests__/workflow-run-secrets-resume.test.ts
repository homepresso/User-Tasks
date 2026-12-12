/**
 * One-time secrets across a wait: a run seals a sensitive value, waits (an
 * extension event wait with a timeout), and resumes — the resumed steps
 * still read the real value (from its encrypted copy), and nothing stored
 * before or after the wait holds it.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => { process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64') })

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

import exampleDefinition from '@/extensions/example-hello/manifest'
import exampleServer from '@/extensions/example-hello/server'
import { registerExtensionsForTest, resetExtensionsForTest } from '@/lib/extensions/testing'
import { invalidateTenantExtensions } from '@/lib/extensions/state'
import { _resetRunSecrets, REDACTED } from '@/lib/workflow-secrets'
import { createFakeSupabase } from './helpers/fake-supabase'

const KEY = 'whsec_5e4d3c2b1a0f9e8d'
const TENANT = '0e000000-0000-4000-8000-0000000a6001'
const STARTER = '0e000000-0000-4000-8000-0000000a6011'
const WF = '0e000000-0000-4000-8000-0000000a6c01'

const waitingServer = { ...exampleServer, nodes: { ...exampleServer.nodes, greet: async ({ ctx }: any) => ctx.runs.waitFor({ key: 'item_update', match: { item: 1 }, description: 'the approval', timeoutMinutes: 60, onTimeout: 'branch' }) } } as any

const nodes = [
  { id: 'trigger', type: 'ext.example-hello.greeting_received', label: 'Start', position: { x: 0, y: 0 }, config: {} },
  { id: 'make', type: 'set_variable', label: 'Make secret', position: { x: 0, y: 100 }, config: { name: 'signing_secret', expression: KEY } },
  { id: 'wait', type: 'ext.example-hello.greet', label: 'Wait', position: { x: 0, y: 200 }, config: { _output_prefix: 'w', input_mappings: { name: 'x' } } },
  { id: 'use', type: 'set_variable', label: 'Use', position: { x: 0, y: 300 }, config: { name: 'secret_length', expression: '{{=LENGTH(signing_secret)}}' } },
  { id: 'echo', type: 'set_variable', label: 'Echo', position: { x: 0, y: 400 }, config: { name: 'note', expression: 'secret {{signing_secret}}' } },
]
const edges = [
  { id: 'e1', source: 'trigger', target: 'make' },
  { id: 'e2', source: 'make', target: 'wait' },
  { id: 'e3', source: 'wait', target: 'use', label: 'Timed out' },
  { id: 'e4', source: 'use', target: 'echo' },
]

beforeEach(() => { _resetRunSecrets(); registerExtensionsForTest({ definitions: [exampleDefinition], servers: [waitingServer] }) })
afterEach(() => { resetExtensionsForTest(); db.current = null })

describe('a sensitive value across a wait', () => {
  it('resumes with the real value; nothing stored holds it', async () => {
    const fake = createFakeSupabase({
      workflows: [{ id: WF, tenant_id: TENANT, name: 'Webhook secret', trigger_type: 'ext.example-hello.greeting_received', nodes, edges, user_variables: [{ id: 'v', name: 'signing_secret', type: 'string', defaultValue: '', description: '', sensitive: true }], run_count: 0, published_version_id: null, created_by: STARTER }],
      workflow_runs: [], workflow_logs: [], workflow_event_waits: [], workflow_queue: [], workflow_run_secrets: [],
      tenant_extensions: [{ tenant_id: TENANT, extension_id: 'example-hello', enabled: true, config: { greeting_word: 'Hello' }, secrets: {}, config_version: 1 }],
    })
    fake.rpcs.record_workflow_run = () => ({})
    fake.rpcs.enqueue_workflow = () => ({ data: 'job-1' })
    db.current = fake.client
    invalidateTenantExtensions()
    process.env.NEXT_PUBLIC_SUPABASE_URL ??= 'http://127.0.0.1:54321'
    process.env.SUPABASE_SERVICE_ROLE_KEY ??= 'test'

    const { executeWorkflow, resumeTimedPause } = await import('@/lib/workflow-engine')
    const first: any = await executeWorkflow(WF, undefined, false, {}, undefined, undefined, undefined, { supabase: fake.client, initiator: { userId: STARTER, via: 'ui' } })
    expect(first.status, JSON.stringify(first)).toBe('waiting_for_event')
    const run: any = fake.tables.workflow_runs[0]
    // Waiting: the pause variables hold the marker, the encrypted copy is kept.
    expect(run.pause_variables.signing_secret).toEqual({ $sensitive: true })
    const stored = () => { const { workflows: _definition, ...rest } = fake.tables as any; return JSON.stringify(rest) } // the definition is the fixture that types the value
    expect(stored()).not.toContain(KEY)
    expect(fake.tables.workflow_run_secrets).toHaveLength(1)

    // A fresh process: nothing in memory (the scrub list and store come back from the table).
    _resetRunSecrets()
    const resumed: any = await resumeTimedPause(run.id, run.event_id, { workflowId: WF, tenantId: TENANT }, { supabase: fake.client })
    expect(resumed.status, JSON.stringify(resumed)).toBe('completed')
    const after: any = fake.tables.workflow_runs[0]
    expect(resumed.node_results.use.output.value).toBe(KEY.length)
    expect(after.variables.note).toBe(`secret ${REDACTED}`)
    expect(stored()).not.toContain(KEY)
    expect(JSON.stringify(resumed)).not.toContain(KEY)
  }, 30_000)
})
