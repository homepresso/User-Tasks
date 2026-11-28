/**
 * Recovering a run whose worker was lost just after a User Task step created
 * its task, against a real database (2026-11-28 uncovered-areas review).
 *
 * User Task steps are never memoised in the checkpoint (they end the
 * segment), so the replay ran the step again and created a SECOND task for
 * the same person; the run then waited on the new one and the first stayed
 * open for ever. The replay now waits on the task the step already created.
 *
 * Runs only when EVENT_STREAM_DB_URL is set. Rows are committed and deleted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { executeWorkflow, recoverRunFromCheckpoint } from '@/lib/workflow-engine'
import { newCheckpoint } from '@/lib/workflow-checkpoints'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a4f0000-0000-4000-8000-0000000000ad'

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'workflow_step_effects', 'notifications', 'lifecycle_events', 'task_assignees', 'tasks', 'workflows']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('recovered run and its User Task (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'perf recover task', 'perf-recover-task')`, [TENANT])
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 60_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 60_000)

  it('the replay waits on the task the lost worker created; no second task', async () => {
    const nodes = [
      { id: 's', type: 'manual', label: 'Start', config: {} },
      { id: 't', type: 'user_task', label: 'Approve', config: { task_title: 'perf approve', outcomes: ['Approved'] } },
    ]
    const { rows: [wf] } = await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, 'recover task', true, 'manual', $2::jsonb, $3::jsonb) RETURNING id`,
      [TENANT, JSON.stringify(nodes), JSON.stringify([{ id: 's-t', source: 's', target: 't' }])],
    )
    const first: any = await executeWorkflow(wf.id, undefined, false, {}, undefined, undefined, undefined, { supabase })
    expect(first.status).toBe('waiting_for_event')
    // As a worker lost after the task insert leaves it: running, no pause written, its segment's checkpoint.
    const checkpoint = newCheckpoint({ kind: 'start', task_id: null, test: false, variables: {} })
    await db.query(
      `UPDATE public.workflow_runs SET status = 'running', event_id = NULL, paused_at = NULL, paused_node_id = NULL, pause_variables = NULL, checkpoint = $2::jsonb WHERE id = $1`,
      [first.run_id, JSON.stringify(checkpoint)])

    const recovered: any = await recoverRunFromCheckpoint(first.run_id, { tenantId: TENANT, workflowId: wf.id }, { supabase })
    expect(recovered?.status).toBe('waiting_for_event')
    const { rows: tasks } = await db.query(`SELECT id, event_id FROM public.tasks WHERE workflow_run_id = $1`, [first.run_id])
    expect(tasks).toHaveLength(1)
    const { rows: [run] } = await db.query(`SELECT status, event_id FROM public.workflow_runs WHERE id = $1`, [first.run_id])
    expect(run).toEqual({ status: 'waiting_for_event', event_id: tasks[0].event_id })
  }, 60_000)
})
