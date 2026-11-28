/**
 * Concurrent updates of ONE data-table row, against a real database
 * (2026-11-27 final reliability review). A row's cells are one jsonb value;
 * every writer read it, merged its cells in memory and wrote the whole value
 * back, so two writers changing different columns at the same moment kept
 * only one of the changes (no error). The merge now writes only while the
 * row is unchanged since it was read, and tries again otherwise.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (same harness as
 * workflow-engine-qa-db). Rows are committed and deleted afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { executeWorkflow } from '@/lib/workflow-engine'
import { updateRow } from '@/lib/services/data-tables'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a4f0000-0000-4000-8000-00000000000a'
const WRITERS = 12

/* eslint-disable @typescript-eslint/no-explicit-any -- free-form rows */

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'workflow_step_effects', 'custom_table_row_changes', 'custom_table_rows', 'custom_tables', 'workflows']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('concurrent updates of one data-table row (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient
  let tableId: string
  const columns = Array.from({ length: WRITERS }, (_, i) => ({ key: `c${i}`, name: `C${i}`, type: 'text' }))

  async function newRow(): Promise<string> {
    const { rows: [row] } = await db.query(
      `INSERT INTO public.custom_table_rows (table_id, tenant_id, data) VALUES ($1, $2, '{"keep":"me"}'::jsonb) RETURNING id`,
      [tableId, TENANT],
    )
    return row.id
  }
  const dataOf = async (rowId: string) =>
    (await db.query('SELECT data FROM public.custom_table_rows WHERE id = $1', [rowId])).rows[0].data as Record<string, unknown>

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'rel row merge', 'rel-row-merge')`, [TENANT])
    const { rows: [table] } = await db.query(
      `INSERT INTO public.custom_tables (tenant_id, name, slug, columns) VALUES ($1, 'Rel merge', 'rel-merge', $2::jsonb) RETURNING id`,
      [TENANT, JSON.stringify([{ key: 'keep', name: 'Keep', type: 'text' }, ...columns])],
    )
    tableId = table.id
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 60_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 60_000)

  it('Update Data Table steps of runs at the same moment keep every column', async () => {
    const rowId = await newRow()
    const workflowIds: string[] = []
    for (let i = 0; i < WRITERS; i++) {
      const nodes = [
        { id: 's', type: 'manual', label: 'Start', config: {} },
        { id: 'u', type: 'update_data_table', label: 'Update', config: { table_id: tableId, operation: 'update', row_id: rowId, column_values: { [`c${i}`]: `v${i}` } } },
      ]
      const { rows: [wf] } = await db.query(
        `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, true, 'manual', $3::jsonb, $4::jsonb) RETURNING id`,
        [TENANT, `rel merge ${i}`, JSON.stringify(nodes), JSON.stringify([{ id: 'e', source: 's', target: 'u' }])],
      )
      workflowIds.push(wf.id)
    }
    const results = await Promise.all(workflowIds.map((id) => executeWorkflow(id, undefined, false, {}, undefined, undefined, undefined, { supabase })))
    expect(results.map((r) => r.status)).toEqual(Array(WRITERS).fill('completed'))
    const data = await dataOf(rowId)
    expect(Object.keys(data).sort()).toEqual(['keep', ...columns.map((c) => c.key)].sort())
  }, 120_000)

  it('API row updates at the same moment keep every column', async () => {
    const rowId = await newRow()
    const ctx = { supabase, tenantId: TENANT, actorId: null, permissions: null, authKind: 'session', source: 'api' } as any
    await Promise.all(columns.map((c, i) => updateRow(ctx, tableId, rowId, { [c.key]: `v${i}` })))
    const data = await dataOf(rowId)
    expect(Object.keys(data).sort()).toEqual(['keep', ...columns.map((c) => c.key)].sort())
  }, 120_000)
})
