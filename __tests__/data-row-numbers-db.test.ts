/**
 * The system ID column of a data table numbers rows 1, 2, 3 … Every insert
 * site read the newest row and added one, so inserts at the same moment got
 * the SAME number (2026-11-28 uncovered-areas review). Numbers now come from
 * a per-table counter reserved in one statement (reserve_data_row_numbers).
 *
 * Runs only when EVENT_STREAM_DB_URL is set. Rows are committed and deleted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { executeWorkflow } from '@/lib/workflow-engine'
import { upsertRows } from '@/lib/services/data-tables'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a4f0000-0000-4000-8000-0000000000b1'
const WRITERS = 12

/* eslint-disable @typescript-eslint/no-explicit-any -- free-form rows */

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'workflow_step_effects', 'custom_table_row_changes', 'custom_table_rows', 'custom_tables', 'workflows']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('data-table system ID numbers under concurrent inserts (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient
  const ctx = () => ({ supabase, tenantId: TENANT, actorId: null, permissions: null, authKind: 'session', source: 'api' }) as any

  async function newTable(slug: string): Promise<string> {
    const { rows: [table] } = await db.query(
      `INSERT INTO public.custom_tables (tenant_id, name, slug, columns) VALUES ($1, $2, $2, $3::jsonb) RETURNING id`,
      [TENANT, slug, JSON.stringify([{ key: 'id', name: 'ID', type: 'number' }, { key: 'name', name: 'Name', type: 'text' }])],
    )
    return table.id
  }
  const idsOf = async (tableId: string) =>
    (await db.query(`SELECT (data->>'id')::int AS id FROM public.custom_table_rows WHERE table_id = $1 ORDER BY 1`, [tableId])).rows.map((r) => r.id)

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'perf row numbers', 'perf-row-numbers')`, [TENANT])
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 60_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 60_000)

  it('API inserts at the same moment get distinct numbers, after the existing ones', async () => {
    const tableId = await newTable('api-numbers')
    await db.query(`INSERT INTO public.custom_table_rows (table_id, tenant_id, data) VALUES ($1, $2, '{"id": 7, "name": "old"}'::jsonb)`, [tableId, TENANT])
    await Promise.all(Array.from({ length: WRITERS }, (_, i) => upsertRows(ctx(), tableId, [{ data: { name: `n${i}` } }])))
    const ids = await idsOf(tableId)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual(Array.from({ length: WRITERS + 1 }, (_, i) => 7 + i))
  }, 120_000)

  it('Insert Data Table steps of runs at the same moment get distinct numbers', async () => {
    const tableId = await newTable('engine-numbers')
    const workflowIds: string[] = []
    for (let i = 0; i < WRITERS; i++) {
      const nodes = [
        { id: 's', type: 'manual', label: 'Start', config: {} },
        { id: 'u', type: 'update_data_table', label: 'Insert', config: { table_id: tableId, operation: 'insert', column_values: { name: `w${i}` } } },
      ]
      const { rows: [wf] } = await db.query(
        `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, true, 'manual', $3::jsonb, $4::jsonb) RETURNING id`,
        [TENANT, `perf numbers ${i}`, JSON.stringify(nodes), JSON.stringify([{ id: 'e', source: 's', target: 'u' }])],
      )
      workflowIds.push(wf.id)
    }
    const results = await Promise.all(workflowIds.map((id) => executeWorkflow(id, undefined, false, {}, undefined, undefined, undefined, { supabase })))
    expect(results.map((r) => r.status)).toEqual(Array(WRITERS).fill('completed'))
    const ids = await idsOf(tableId)
    expect(ids).toEqual(Array.from({ length: WRITERS }, (_, i) => i + 1))
  }, 120_000)

  it('a number typed in by hand moves the counter past it', async () => {
    const tableId = await newTable('manual-numbers')
    await upsertRows(ctx(), tableId, [{ data: { name: 'a' } }])
    await upsertRows(ctx(), tableId, [{ data: { id: 50, name: 'typed' } }])
    await upsertRows(ctx(), tableId, [{ data: { name: 'b' } }, { data: { name: 'c' } }])
    expect(await idsOf(tableId)).toEqual([1, 50, 51, 52])
  }, 120_000)
  it('recount (import that replaced every row) restarts after what is left', async () => {
    const tableId = await newTable('recount-numbers')
    await upsertRows(ctx(), tableId, [{ data: { name: 'a' } }, { data: { name: 'b' } }, { data: { name: 'c' } }])
    await db.query('DELETE FROM public.custom_table_rows WHERE table_id = $1', [tableId])
    const { data, error } = await (supabase as any).rpc('reserve_data_row_numbers', { p_table_id: tableId, p_count: 2, p_recount: true })
    expect(error).toBeNull()
    expect(Number(data)).toBe(1)
    await upsertRows(ctx(), tableId, [{ data: { name: 'd' } }])
    expect(await idsOf(tableId)).toEqual([3])
  }, 60_000)

  it('a signed-in person outside the workspace cannot reserve numbers; the counter table is not readable', async () => {
    const tableId = await newTable('authz-numbers')
    const client = new Client({ connectionString: DB_URL })
    await client.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE authenticated')
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: '0a4f0000-0000-4000-8000-0000000000e9', role: 'authenticated' })])
      await expect(client.query('SELECT public.reserve_data_row_numbers($1, 1)', [tableId])).rejects.toThrow(/table not found/)
      await client.query('ROLLBACK')
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE authenticated')
      await expect(client.query('SELECT * FROM public.custom_table_row_counters')).rejects.toThrow(/permission denied/)
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      await client.end()
    }
  }, 60_000)
})
