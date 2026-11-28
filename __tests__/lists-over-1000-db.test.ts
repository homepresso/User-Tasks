/**
 * Reads that must return every row, with more than 1,000 rows, against a real
 * database (2026-11-28 uncovered-areas review). One select returns at most
 * the data API's max_rows (1,000) and does not say it cut the result:
 *  - a Data step listing rows with a limit above 1,000 got 1,000;
 *  - a lookup column offered only values from the first 1,000 source rows;
 *  - Settings → Team's reporting lines and the queue rules' manager chains
 *    stopped at 1,000 members.
 *
 * Runs only when EVENT_STREAM_DB_URL is set. Rows are committed and deleted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { executeWorkflow } from '@/lib/workflow-engine'
import { listReportingLines } from '@/lib/services/manager-tasks'
import { loadQueueOrgContexts } from '@/lib/tasks/queue-rules-server'
import { reads as dataReads } from '@/lib/services/ui-reads/data'

/* eslint-disable @typescript-eslint/no-explicit-any -- free-form rows */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a4f0000-0000-4000-8000-0000000000a8'
const ROWS = 1500
const MEMBERS = 1100
const uid = (i: number) => `0a4f0000-0000-4000-9100-${String(i).padStart(12, '0')}`

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'workflow_step_effects', 'custom_table_rows', 'custom_tables', 'workflows', 'user_memberships']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.users WHERE tenant_id = $1', [TENANT]).catch(() => undefined)
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('reads past 1,000 rows (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient
  let tableId: string
  const ctx = () => ({ supabase, tenantId: TENANT, actorId: null, permissions: null, authKind: 'service', source: 'api' }) as any

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'perf lists', 'perf-lists-1000')`, [TENANT])
    const { rows: [table] } = await db.query(
      `INSERT INTO public.custom_tables (tenant_id, name, slug, columns) VALUES ($1, 'Big', 'big', $2::jsonb) RETURNING id`,
      [TENANT, JSON.stringify([{ key: 'code', name: 'Code', type: 'text' }])],
    )
    tableId = table.id
    await db.query(
      `INSERT INTO public.custom_table_rows (table_id, tenant_id, data, created_at)
       SELECT $1, $2, jsonb_build_object('code', 'C' || lpad(g::text, 5, '0')), now() - (g || ' seconds')::interval FROM generate_series(1, $3::int) g`,
      [tableId, TENANT, ROWS])
    await db.query(
      `INSERT INTO public.users (id, tenant_id, email, display_name)
       SELECT ('0a4f0000-0000-4000-9100-' || lpad(g::text, 12, '0'))::uuid, $1, 'list' || g || '@example.test', 'Member ' || g
         FROM generate_series(1, $2::int) g`, [TENANT, MEMBERS])
    // Member g reports to member g - 1 (one long chain).
    await db.query(
      `INSERT INTO public.user_memberships (user_id, tenant_id, is_active, manager_user_id)
       SELECT ('0a4f0000-0000-4000-9100-' || lpad(g::text, 12, '0'))::uuid, $1, true,
              CASE WHEN g > 1 THEN ('0a4f0000-0000-4000-9100-' || lpad((g - 1)::text, 12, '0'))::uuid END
         FROM generate_series(1, $2::int) g`, [TENANT, MEMBERS])
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 120_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 120_000)

  it('a Data step listing 1,200 rows gets 1,200, in order, without repeats', async () => {
    const nodes = [
      { id: 's', type: 'manual', label: 'Start', config: {} },
      { id: 'l', type: 'update_data_table', label: 'List', config: { table_id: tableId, operation: 'list', limit: 1200, sort_column: 'code', sort_direction: 'asc' } },
    ]
    const { rows: [wf] } = await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, 'perf list', true, 'manual', $2::jsonb, $3::jsonb) RETURNING id`,
      [TENANT, JSON.stringify(nodes), JSON.stringify([{ id: 'e', source: 's', target: 'l' }])],
    )
    const result: any = await executeWorkflow(wf.id, undefined, false, {}, undefined, undefined, undefined, { supabase })
    expect(result.status).toBe('completed')
    const out = result.node_results?.l?.output ?? result.node_results?.l ?? {}
    const codes = (out.rows ?? []).map((r: any) => r.code)
    expect(out.row_count).toBe(1200)
    expect(new Set(codes).size).toBe(1200)
    expect(codes[0]).toBe('C00001')
    expect(codes[1199]).toBe('C01200')
  }, 120_000)

  it('lookup column options include values past the first 1,000 source rows', async () => {
    const options = await (dataReads as any)['data.lookupOptions'].run(ctx(), { sourceTableId: tableId, sourceColumn: 'code' })
    expect(options).toHaveLength(ROWS)
  }, 60_000)

  it('Settings → Team reporting lines list every member', async () => {
    const lines = await listReportingLines({ ...ctx(), permissions: new Set(['team.view_members']) })
    expect(lines).toHaveLength(MEMBERS)
  }, 60_000)

  it('queue rules see the whole manager chain', async () => {
    const contexts = await loadQueueOrgContexts(supabase, {
      tenantId: TENANT, assignerId: null, assigneeIds: [uid(MEMBERS)],
      needs: { reporting: true, teams: false, units: false, projects: false },
    })
    // The newest member's line is past the first 1,000 rows.
    expect(contexts?.get(uid(MEMBERS))?.managerChain[0]).toBe(uid(MEMBERS - 1))
  }, 60_000)
})
