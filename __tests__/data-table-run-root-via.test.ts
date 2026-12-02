/**
 * Runs a data-table event started keep the root started_via of the run that
 * wrote the row (follow-up to security review 2026-11-29 finding 6): an
 * Agent-started run that writes a row does not make the triggered run a
 * "person" run for the UserTasks Instance step or governance steps. A
 * person's own row edit stays its own root ('data_table').
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const kickMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/process-queue', () => ({ kickQueueProcessor: kickMock }))
const service = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/cron-auth', () => ({ createServiceClient: () => service.client }))

import { enqueueDataTableEventWorkflows, invalidateDataTableTriggerCache } from '@/lib/data-table-workflow-triggers'
import { initiatorFromRunVariables, initiatorVariables, readQueuedInitiator, rootViaOfRun, withQueuedInitiator } from '@/lib/workflow-initiator'
import { createFakeSupabase } from './helpers/fake-supabase'
import { __testing } from '@/lib/workflow-engine'

process.env.WORKFLOW_SIGNING_SECRET ??= 'data-table-root-test-signing-secret-0123456789'

const TENANT = 'tenant-a'
const USER = '0e000000-0000-4000-8000-0000000001c1'

function seed() {
  const fake = createFakeSupabase({
    workflows: [{ id: 'wf-any', tenant_id: TENANT, is_active: true, trigger_type: 'data_table_event', nodes: [{ id: 'trg', type: 'data_table_event', config: { event_types: ['created'] } }], published_version_id: null }],
    custom_tables: [{ id: 'tbl', tenant_id: TENANT, name: 'Orders', slug: 'orders', columns: [] }],
  })
  const jobs: Array<Record<string, any>> = []
  fake.rpcs.enqueue_workflow_batch = (args) => { jobs.push(...(args.p_jobs as Array<Record<string, any>>)); return { data: (args.p_jobs as unknown[]).length } }
  service.client = fake.client
  return { fake, jobs }
}

beforeEach(() => { invalidateDataTableTriggerCache(); kickMock.mockClear() })

describe('data-table-started runs keep their chain\'s root', () => {
  it('a row written by an Agent-started run queues a job whose verified initiator carries root "agent"', async () => {
    const parent = initiatorVariables({ userId: USER, via: 'agent' }, USER, { tenantId: TENANT, runId: 'run-parent' })
    const initiator = initiatorFromRunVariables(parent, 'data_table', rootViaOfRun(TENANT, 'run-parent', parent) ?? 'system')
    const { fake, jobs } = seed()
    await enqueueDataTableEventWorkflows({ supabase: fake.client, tenantId: TENANT, tableId: 'tbl', rowId: 'r1', rowData: {}, eventType: 'created', initiator })
    expect(jobs).toHaveLength(1)
    const read = readQueuedInitiator(jobs[0].trigger_data, { tenantId: TENANT, workflowId: 'wf-any' })
    expect(read).toEqual({ userId: USER, via: 'data_table', rootVia: 'agent' })
    // The triggered run records root "agent" (signed over its own id).
    const child = initiatorVariables(read, USER, { tenantId: TENANT, runId: 'run-child' })
    expect(child.workflow_started_via).toBe('data_table')
    expect(rootViaOfRun(TENANT, 'run-child', child)).toBe('agent')
  })

  it('a person\'s own row edit is its own root; a forged or stripped root_via does not verify', () => {
    expect(rootViaOfRun(TENANT, 'r', initiatorVariables({ userId: USER, via: 'data_table' }, USER, { tenantId: TENANT, runId: 'r' }))).toBe('data_table')
    const signed = withQueuedInitiator({ a: 1 }, { tenantId: TENANT, workflowId: 'wf' }, { userId: USER, via: 'data_table', rootVia: 'agent' })
    const target = { tenantId: TENANT, workflowId: 'wf' }
    const queued = signed._started_by as Record<string, unknown>
    expect(readQueuedInitiator({ ...signed, _started_by: { ...queued, root_via: 'ui' } }, target)).toBeNull()
    const { root_via: _drop, ...stripped } = queued
    expect(readQueuedInitiator({ ...signed, _started_by: stripped }, target)).toBeNull()
  })

  it('jobs queued before root_via existed still verify (no root)', () => {
    const old = withQueuedInitiator({ a: 1 }, { tenantId: TENANT, workflowId: 'wf' }, { userId: USER, via: 'ui' })
    expect((old._started_by as Record<string, unknown>).root_via).toBeUndefined()
    expect(readQueuedInitiator(old, { tenantId: TENANT, workflowId: 'wf' })).toEqual({ userId: USER, via: 'ui' })
  })

  it('the engine\'s Update Data Table insert hands the run\'s verified root to the triggered run', async () => {
    const { fake, jobs } = seed()
    fake.tables.custom_table_rows = []
    const variables = initiatorVariables({ userId: USER, via: 'agent' }, USER, { tenantId: TENANT, runId: 'run-parent' })
    const ctx: any = {
      supabase: fake.client, tenantId: TENANT, runId: 'run-parent', workflowId: 'wf-writer', variables,
      liveBindings: {}, nodeResults: {}, executedNodes: new Set<string>(), executionTrace: [], logs: [], onEvent: () => {},
    }
    const node: any = { id: 'ins', type: 'update_data_table', label: 'Add order', position: { x: 0, y: 0 }, config: { table_id: 'tbl', operation: 'insert', fields: [{ key: 'amount', value: '5' }] } }
    await __testing.executeNode(node, [node], [], ctx)
    expect(ctx.nodeResults.ins?.status, JSON.stringify(ctx.nodeResults.ins)).toBe('success')
    expect(jobs).toHaveLength(1)
    expect(readQueuedInitiator(jobs[0].trigger_data, { tenantId: TENANT, workflowId: 'wf-any' })).toEqual({ userId: USER, via: 'data_table', rootVia: 'agent' })
  })
})
