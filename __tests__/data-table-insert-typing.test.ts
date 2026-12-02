/**
 * The engine's Update Data Table step (insert / update): system columns are
 * written under their KEY (date_created, never the "Date Created" label),
 * each cell is typed by its column (lib/data-table-coerce.ts), and a value
 * that does not fit is stored as given and reported on the step
 * (cell_warnings + a warn log) — never silently replaced by null.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the engine context and node are free-form */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/process-queue', () => ({ kickQueueProcessor: vi.fn() }))
const service = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/cron-auth', () => ({ createServiceClient: () => service.client }))

import { createFakeSupabase } from './helpers/fake-supabase'
import { invalidateDataTableTriggerCache } from '@/lib/data-table-workflow-triggers'
import { __testing } from '@/lib/workflow-engine'

process.env.WORKFLOW_SIGNING_SECRET ??= 'data-table-typing-test-signing-secret-0123456789'

const TENANT = 'tenant-a'

/** The columns "Map to data event" made for the incident's form (before the fix: date_time was a Date column, items Text). */
const COLUMNS = [
  { id: 'c1', key: 'id', name: 'ID', type: 'number' },
  { id: 'c2', key: 'date_created', name: 'Date Created', type: 'date' },
  { id: 'c3', key: 'checkbox', name: 'Checkbox', type: 'boolean' },
  { id: 'c4', key: 'date_time', name: 'Date & time', type: 'datetime' },
  { id: 'c5', key: 'items', name: 'Items', type: 'multiselect' },
  { id: 'c6', key: 'amount', name: 'Amount', type: 'number' },
]

function setup(columns = COLUMNS) {
  const fake = createFakeSupabase({
    workflows: [],
    custom_tables: [{ id: 'tbl', tenant_id: TENANT, name: 'Untitled form submissions', slug: 'untitled', columns }],
    custom_table_rows: [],
  })
  fake.rpcs.reserve_data_row_numbers = () => ({ data: 1 })
  fake.rpcs.enqueue_workflow_batch = (args) => ({ data: (args.p_jobs as unknown[]).length })
  service.client = fake.client
  const ctx: any = {
    supabase: fake.client, tenantId: TENANT, runId: 'run-1', workflowId: 'wf-1',
    variables: { form: { checkbox: true, date_time: '2026-11-29T21:30:00.000Z', items: ['1', '2', '3'], amount: '1,250.50', bad: 'not a number' } },
    liveBindings: {}, nodeResults: {}, executedNodes: new Set<string>(), executionTrace: [], logs: [], onEvent: () => {},
  }
  return { fake, ctx }
}

const insertNode = (column_values: Record<string, string>): any => ({
  id: 'ins', type: 'update_data_table', label: 'Add to Untitled form submissions', position: { x: 0, y: 0 },
  config: { table_id: 'tbl', operation: 'insert', column_values },
})

beforeEach(() => invalidateDataTableTriggerCache())

describe('update_data_table insert', () => {
  it('stamps date_created under its key and keeps every typed value (the incident\'s form)', async () => {
    const { fake, ctx } = setup()
    const node = insertNode({ checkbox: '{{form.checkbox}}', date_time: '{{form.date_time}}', items: '{{form.items}}', amount: '{{form.amount}}' })
    await __testing.executeNode(node, [node], [], ctx)
    expect(ctx.nodeResults.ins?.status, JSON.stringify(ctx.nodeResults.ins)).toBe('success')
    const [row] = fake.tables.custom_table_rows as Array<{ data: Record<string, unknown> }>
    expect(row.data).toEqual({ id: 1, date_created: new Date().toISOString().slice(0, 10), checkbox: true, date_time: '2026-11-29T21:30:00.000Z', items: ['1', '2', '3'], amount: 1250.5 })
    expect(row.data).not.toHaveProperty('Date Created')
    expect(ctx.nodeResults.ins.output?.cell_warnings).toBeUndefined()
  })

  it('a value that does not fit its column is stored as given and reported on the step', async () => {
    const { fake, ctx } = setup()
    const node = insertNode({ amount: '{{form.bad}}', date_time: 'next Tuesday' })
    await __testing.executeNode(node, [node], [], ctx)
    expect(ctx.nodeResults.ins?.status).toBe('success')
    const [row] = fake.tables.custom_table_rows as Array<{ data: Record<string, unknown> }>
    expect(row.data.amount).toBe('not a number')
    expect(row.data.date_time).toBe('next Tuesday')
    expect(ctx.nodeResults.ins.output.cell_warnings).toEqual([
      { column: 'amount', message: '"not a number" is not a number' },
      { column: 'date_time', message: '"next Tuesday" is not a date and time (ISO 8601)' },
    ])
    expect(ctx.logs.some((l: any) => l.level === 'warn' && /stored as given/.test(l.message))).toBe(true)
  })

  it('an older table whose Date & time column is a Date column keeps the time', async () => {
    const { fake, ctx } = setup(COLUMNS.map((c) => (c.key === 'date_time' ? { ...c, type: 'date' } : c.key === 'items' ? { ...c, type: 'text' } : c)))
    const node = insertNode({ date_time: '{{form.date_time}}', items: '{{form.items}}' })
    await __testing.executeNode(node, [node], [], ctx)
    const [row] = fake.tables.custom_table_rows as Array<{ data: Record<string, unknown> }>
    expect(row.data.date_time).toBe('2026-11-29T21:30:00.000Z')
    // A list in a Text column: kept (not flattened, not null) and reported.
    expect(row.data.items).toEqual(['1', '2', '3'])
    expect(ctx.nodeResults.ins.output.cell_warnings).toEqual([{ column: 'items', message: 'a list was stored in a text column as it is' }])
  })
})
