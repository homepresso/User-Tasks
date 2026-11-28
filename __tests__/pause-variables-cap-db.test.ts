/**
 * A waiting run's variables (workflow_runs.pause_variables) are capped,
 * against a real database (2026-11-28 uncovered-areas review). They were
 * written in full at every pause and read back on every resume, however big.
 *
 * Runs only when EVENT_STREAM_DB_URL is set. Rows are committed and deleted.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { executeWorkflow } from '@/lib/workflow-engine'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a4f0000-0000-4000-8000-0000000000b2'

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'workflow_step_effects', 'notifications', 'lifecycle_events', 'task_assignees', 'tasks', 'workflows']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('pause_variables cap (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'perf pause cap', 'perf-pause-cap')`, [TENANT])
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 60_000)
  afterEach(() => { delete process.env.WORKFLOW_PAUSE_VARIABLES_MAX_BYTES })
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 60_000)

  async function run(size: number) {
    const nodes = [
      { id: 's', type: 'manual', label: 'Start', config: {} },
      { id: 'big', type: 'set_variable', label: 'Big', config: { name: 'big', expression: 'x'.repeat(size) } },
      { id: 't', type: 'user_task', label: 'Approve', config: { task_title: 'perf cap', outcomes: ['Approved'] } },
    ]
    const { rows: [wf] } = await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, 'cap', true, 'manual', $2::jsonb, $3::jsonb) RETURNING id`,
      [TENANT, JSON.stringify(nodes), JSON.stringify([{ id: 's-b', source: 's', target: 'big' }, { id: 'b-t', source: 'big', target: 't' }])],
    )
    const result: any = await executeWorkflow(wf.id, undefined, false, {}, undefined, undefined, undefined, { supabase })
    const { rows: [row] } = await db.query(`SELECT status, error, pause_variables IS NULL AS no_vars FROM public.workflow_runs WHERE id = $1`, [result.run_id])
    return { result, row }
  }

  it('a run whose variables are over the cap fails at the pause with a clear message', async () => {
    process.env.WORKFLOW_PAUSE_VARIABLES_MAX_BYTES = '20000'
    const { result, row } = await run(30_000)
    expect(result.status).toBe('failed')
    expect(row.status).toBe('failed')
    expect(row.error).toMatch(/The run's variables are \d+ KB, more than the 20 KB a waiting run can keep/)
    expect(row.no_vars).toBe(true)
  }, 60_000)

  it('a run under the cap waits as before', async () => {
    process.env.WORKFLOW_PAUSE_VARIABLES_MAX_BYTES = '20000'
    const { result, row } = await run(1_000)
    expect(result.status).toBe('waiting_for_event')
    expect(row.status).toBe('waiting_for_event')
  }, 60_000)
})
