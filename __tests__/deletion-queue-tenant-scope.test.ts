/**
 * The deletion worker runs with the service role and takes target_id and
 * payload from the queue row, which a signed-in member holding any delete
 * permission can insert straight through the REST API (RLS only checks
 * tenant_id). A job must therefore never delete another workspace's row,
 * table, workflow, report … or a stored file outside its own tables' folders.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const storageDelete = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('@/lib/providers/storage', () => ({ getStorageProviderFor: async () => ({ delete: storageDelete }) }))
vi.mock('@/lib/data-table-workflow-triggers', () => ({
  enqueueDataTableEventWorkflows: vi.fn(async () => undefined),
  invalidateDataTableTriggerCache: vi.fn(),
}))
vi.mock('@/lib/agent-references', () => ({ deactivateWorkflowsReferencingAgent: vi.fn(async () => []) }))

import { processDeletionJob } from '@/lib/deletion-queue'
import { enqueueDataTableEventWorkflows } from '@/lib/data-table-workflow-triggers'
import { createFakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */

const A = '0e5f0000-0000-4000-8000-00000000000a'
const B = '0e5f0000-0000-4000-8000-00000000000b'
const TABLE_A = '0e5f0000-0000-4000-8000-0000000000a3'
const TABLE_B = '0e5f0000-0000-4000-8000-0000000000b3'
const ROW_A = '0e5f0000-0000-4000-8000-0000000000a4'
const ROW_B = '0e5f0000-0000-4000-8000-0000000000b4'
const fileB = { path: `data-tables/${TABLE_B}/b.pdf`, url: 'https://files.example.com/b.pdf' }
const fileA = { path: `data-tables/${TABLE_A}/a.pdf`, url: 'https://files.example.com/a.pdf' }

function seed() {
  return createFakeSupabase({
    custom_tables: [{ id: TABLE_A, tenant_id: A, name: 'A' }, { id: TABLE_B, tenant_id: B, name: 'B' }],
    custom_table_rows: [
      { id: ROW_A, tenant_id: A, table_id: TABLE_A, data: { doc: fileA, other: fileB, logo: { path: `agent-knowledge/${B}/kb.pdf`, url: 'x' } } },
      { id: ROW_B, tenant_id: B, table_id: TABLE_B, data: { doc: fileB } },
    ],
    workflows: [{ id: 'wf-b', tenant_id: B, name: 'B flow' }, { id: 'wf-a', tenant_id: A, name: 'A flow' }],
    tasks: [],
    reports: [{ id: 'rep-b', tenant_id: B }, { id: 'rep-a', tenant_id: A }],
    decision_tables: [{ id: 'dt-b', tenant_id: B }],
    custom_workflow_activities: [{ id: 'act-b', tenant_id: B }],
    retention_policies: [{ id: 'ret-b', tenant_id: B }],
  } as any)
}

const job = (target_type: string, target_id: string, payload: any = {}) => ({ id: 'job', tenant_id: A, target_type, target_id, payload }) as any

describe('deletion worker: a job only deletes in its own tenant', () => {
  beforeEach(() => { storageDelete.mockClear(); vi.mocked(enqueueDataTableEventWorkflows).mockClear() })

  it.each([
    ['data_table', TABLE_B, 'custom_tables'],
    ['workflow', 'wf-b', 'workflows'],
    ['report', 'rep-b', 'reports'],
    ['decision_table', 'dt-b', 'decision_tables'],
    ['workflow_activity', 'act-b', 'custom_workflow_activities'],
    ['retention_policy', 'ret-b', 'retention_policies'],
  ])('%s of another tenant is left alone', async (type, id, table) => {
    const fake = seed()
    await processDeletionJob(fake.client, job(type, id))
    expect((fake.tables as any)[table].some((r: any) => r.id === id)).toBe(true)
    expect((fake.tables as any).custom_table_rows).toHaveLength(2)
    expect(storageDelete).not.toHaveBeenCalled()
  })

  it('data_row: another tenant\'s row id survives, with or without a forged payload', async () => {
    for (const payload of [{}, { table_id: TABLE_A, row_data: { doc: fileB } }, { table_id: TABLE_B, row_data: { doc: fileB } }]) {
      const fake = seed()
      await processDeletionJob(fake.client, job('data_row', ROW_B, payload))
      expect((fake.tables as any).custom_table_rows.some((r: any) => r.id === ROW_B)).toBe(true)
      expect(storageDelete).not.toHaveBeenCalled()
    }
    // A payload naming another tenant's table fires nothing there either.
    expect(vi.mocked(enqueueDataTableEventWorkflows).mock.calls.every(([arg]: any) => arg.tableId === TABLE_A && arg.tenantId === A)).toBe(true)
  })

  it('data_row: own row is deleted; only files in its own table folder are removed', async () => {
    const fake = seed()
    await processDeletionJob(fake.client, job('data_row', ROW_A, { table_id: TABLE_A, row_data: { doc: fileB } }))
    expect((fake.tables as any).custom_table_rows.map((r: any) => r.id)).toEqual([ROW_B])
    // The private bucket and the legacy public copy (same keys), nothing else.
    expect(storageDelete).toHaveBeenCalledTimes(2)
    expect(storageDelete).toHaveBeenCalledWith('task-files-private', [fileA.path])
    expect(storageDelete).toHaveBeenCalledWith('task-files', [fileA.path])
  })

  it('data_row already deleted (replace-all import): the payload is used for a table of the tenant', async () => {
    const fake = seed()
    ;(fake.tables as any).custom_table_rows = (fake.tables as any).custom_table_rows.filter((r: any) => r.id !== ROW_A)
    await processDeletionJob(fake.client, job('data_row', ROW_A, { table_id: TABLE_A, row_data: { doc: fileA, other: fileB } }))
    expect(storageDelete).toHaveBeenCalledWith('task-files', [fileA.path])
    expect(vi.mocked(enqueueDataTableEventWorkflows)).toHaveBeenCalledTimes(1)
  })

  it('own table, workflow and report are still deleted', async () => {
    const fake = seed()
    await processDeletionJob(fake.client, job('data_table', TABLE_A))
    await processDeletionJob(fake.client, job('workflow', 'wf-a'))
    await processDeletionJob(fake.client, job('report', 'rep-a'))
    expect((fake.tables as any).custom_tables.map((r: any) => r.id)).toEqual([TABLE_B])
    expect((fake.tables as any).custom_table_rows.map((r: any) => r.id)).toEqual([ROW_B])
    expect((fake.tables as any).workflows.map((r: any) => r.id)).toEqual(['wf-b'])
    expect((fake.tables as any).reports.map((r: any) => r.id)).toEqual(['rep-b'])
    expect(storageDelete).toHaveBeenCalledWith('task-files', [fileA.path])
  })
})
