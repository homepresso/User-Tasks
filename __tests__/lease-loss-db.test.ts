/**
 * A worker that lost its queue job's lease stops at the next step, against a
 * real database (2026-11-28 uncovered-areas review).
 *
 * The lease keeper marked the lease lost, but the engine never looked: the
 * worker kept running the run's remaining steps while the queue handed the
 * job to another worker that continued the same run from its checkpoint, so
 * the steps after the hand-over ran twice. Only the job result was discarded.
 *
 * Runs only when EVENT_STREAM_DB_URL is set. Rows are committed and deleted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { executeWorkflow } from '@/lib/workflow-engine'
import { runUnderLease } from '@/lib/workflow-lease-context'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a4f0000-0000-4000-8000-0000000000ac'

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'workflow_step_effects', 'workflows']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('lease lost while a run executes (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'perf lease', 'perf-lease')`, [TENANT])
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 60_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 60_000)

  it('the steps after the lease is lost do not run, and the run is left for the new worker', async () => {
    const nodes = [
      { id: 's', type: 'manual', label: 'Start', config: {} },
      { id: 'a', type: 'set_variable', label: 'A', config: { name: 'a', expression: 'one' } },
      { id: 'b', type: 'set_variable', label: 'B', config: { name: 'b', expression: 'two' } },
    ]
    const { rows: [wf] } = await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, 'lease', true, 'manual', $2::jsonb, $3::jsonb) RETURNING id`,
      [TENANT, JSON.stringify(nodes), JSON.stringify([{ id: 's-a', source: 's', target: 'a' }, { id: 'a-b', source: 'a', target: 'b' }])],
    )
    // The keeper loses the lease while step A runs (after the first two step checks).
    let checks = 0
    const lease = { get lost() { return ++checks > 2 } }
    const result: any = await runUnderLease(lease, () => executeWorkflow(wf.id, undefined, false, {}, undefined, undefined, undefined, { supabase }))
    expect(result.status).toBe('lease_lost')
    expect(Object.keys(result.node_results)).not.toContain('b')
    const { rows: [run] } = await db.query(`SELECT status FROM public.workflow_runs WHERE id = $1`, [result.run_id])
    expect(run.status).toBe('running')
  }, 60_000)
})
