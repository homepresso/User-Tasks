/**
 * Run durability against a real database, through the real queue code
 * (enqueue_workflow → claimed by hand → runJob), from the 2026-11-27 final
 * reliability review:
 *
 * - a step output the database cannot store (a NUL character in text: jsonb
 *   refuses \u0000) must not leave the run `running` for ever, and must not
 *   make the queue start the whole workflow again;
 * - a run whose row cannot be created must not execute its steps untracked;
 * - a job retried after a lost lease whose run already finished (or reached
 *   a wait) must not start a second run.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (same harness as
 * workflow-engine-qa-db). Rows are committed and deleted afterwards; jobs are
 * claimed by id, never from the shared queue.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { executeWorkflow } from '@/lib/workflow-engine'
import { runJob } from '@/lib/workflow-queue-processor'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a2f0000-0000-4000-8000-00000000000a'
let seq = 0
const nextId = () => `0a2f0000-0000-4000-8000-0000000001${(seq++).toString(16).padStart(2, '0')}`

/* eslint-disable @typescript-eslint/no-explicit-any -- queue rows / node results are free-form JSON */

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'task_assignees', 'lifecycle_events', 'notifications', 'tasks', 'workflow_versions', 'workflows', 'custom_table_rows', 'custom_tables']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

const start = { id: 's', type: 'manual', label: 'Start', config: {} }
const setVar = (id: string, name: string, expression: string) => ({ id, type: 'set_variable', label: id, config: { name, expression } })
const edge = (source: string, target: string, label?: string) => ({ id: `${source}-${target}`, source, target, ...(label ? { label } : {}) })
const userTask = { id: 'task', type: 'user_task', label: 'Approve', config: { task_title: 'rel approve', outcomes: ['Approved'] } }

describe.skipIf(!DB_URL)('run durability (real database, through the queue)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient

  async function workflow(nodes: unknown[], edges: unknown[]) {
    const id = nextId()
    await db.query(
      `INSERT INTO public.workflows (id, tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, $3, true, 'manual', $4::jsonb, $5::jsonb)`,
      [id, TENANT, `rel-wf ${id.slice(-4)}`, JSON.stringify(nodes), JSON.stringify(edges)],
    )
    return id
  }

  async function enqueue(workflowId: string, data: Record<string, unknown> = {}): Promise<string> {
    const { data: jobId, error } = await (supabase.rpc as any)('enqueue_workflow', {
      p_workflow_id: workflowId, p_tenant_id: TENANT, p_trigger_type: 'manual', p_trigger_data: data,
    })
    expect(error).toBeNull()
    return String(jobId)
  }

  /** Claim one job by id the way claim_jobs does (never from the shared queue). */
  async function claim(jobId: string, worker = 'rel-test') {
    const { rows: [job] } = await db.query(
      `UPDATE public.workflow_queue SET status = 'processing', locked_at = now(), locked_by = $2,
              lease_expires_at = now() + interval '120 seconds', attempts = attempts + 1
        WHERE id = $1 AND (status = 'pending' OR status = 'failed') RETURNING *`,
      [jobId, worker],
    )
    expect(job).toBeTruthy()
    return job
  }

  /** The same client, except that writing a job's result fails (a dropped connection, a gateway error). */
  function resultWriteFails(): SupabaseClient {
    return new Proxy(supabase, {
      get(target, prop, receiver) {
        if (prop !== 'rpc') return Reflect.get(target, prop, receiver)
        return (name: string, args: unknown) =>
          name === 'complete_leased_job' || name === 'fail_leased_job'
            ? Promise.resolve({ data: null, error: { message: 'TypeError: fetch failed', code: '' } })
            : (target.rpc as any)(name, args)
      },
    }) as SupabaseClient
  }

  const runsOf = async (workflowId: string) =>
    (await db.query('SELECT id, status, error FROM public.workflow_runs WHERE workflow_id = $1 ORDER BY started_at', [workflowId])).rows

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'rel durability', 'rel-durability')`, [TENANT])
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  })
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  })

  it('a step output with a NUL character: the run finishes (not left running) and the job is not retried as a new run', async () => {
    const wf = await workflow(
      [start, setVar('nul', 'raw', '{{=BASE64_DECODE("QQBC")}}'), setVar('after', 'done', 'yes')],
      [edge('s', 'nul'), edge('nul', 'after')],
    )
    const jobId = await enqueue(wf)
    const summary = await runJob(supabase, await claim(jobId), { workerId: 'rel-test' })
    const runs = await runsOf(wf)
    const { rows: [job] } = await db.query('SELECT status, error FROM public.workflow_queue WHERE id = $1', [jobId])
    expect(runs).toHaveLength(1)
    expect(runs[0].status).not.toBe('running')
    // Nothing for the queue to run again: a retry would start a second run.
    expect(job.status).toBe('completed')
    expect(summary.status).toBe('completed')
  }, 60_000)

  it('a run whose row cannot be created does not execute its steps', async () => {
    const wf = await workflow([start, setVar('v', 'seen', 'ran')], [edge('s', 'v')])
    const events: string[] = []
    // A task id that does not exist: workflow_runs.task_id refuses it.
    const missingTask = '0a2f0000-0000-4000-8000-0000000000ff'
    const attempt = executeWorkflow(wf, missingTask, false, {}, (e) => { if (e.type === 'node_complete' || e.type === 'node_start') events.push(e.type) }, undefined, undefined, { supabase })
    await expect(attempt).rejects.toThrow(/run/i)
    expect(events).toEqual([])
    expect(await runsOf(wf)).toHaveLength(0)
  }, 60_000)

  it('a job retried after a lost lease whose run already completed does not start a second run', async () => {
    const wf = await workflow([start, setVar('v', 'seen', 'ran')], [edge('s', 'v')])
    const jobId = await enqueue(wf)
    // The run completes, but the write of the job's result fails: the job
    // stays `processing` until its lease runs out.
    const first = await claim(jobId, 'rel-worker-1')
    const lost = await runJob(resultWriteFails(), first, { workerId: 'rel-worker-1' })
    expect(lost.status).toBe('lease_lost')
    expect((await runsOf(wf)).map((r) => r.status)).toEqual(['completed'])
    // The lease expires; recovery puts the job back for a retry.
    await db.query(`UPDATE public.workflow_queue SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId])
    await db.query('SELECT public.recover_expired_jobs(1000)')
    const { rows: [recovered] } = await db.query('SELECT status, lease_lost_count, run_id FROM public.workflow_queue WHERE id = $1', [jobId])
    expect(recovered.status).toBe('failed')
    expect(recovered.lease_lost_count).toBe(1)
    const retry = await claim(jobId, 'rel-worker-2')
    const summary = await runJob(supabase, retry, { workerId: 'rel-worker-2' })
    expect(summary.status).toBe('completed')
    expect((await runsOf(wf)).map((r) => r.status)).toEqual(['completed'])
    const { rows: [done] } = await db.query('SELECT status, result FROM public.workflow_queue WHERE id = $1', [jobId])
    expect(done.status).toBe('completed')
    expect(done.result.run_id).toBe(recovered.run_id)
  }, 60_000)

  it('a person\'s Retry of a failed job still starts a new run', async () => {
    const wf = await workflow([start, setVar('v', 'seen', 'ran')], [edge('s', 'v')])
    const jobId = await enqueue(wf)
    await runJob(resultWriteFails(), await claim(jobId, 'rel-worker-1'), { workerId: 'rel-worker-1' })
    await db.query(`UPDATE public.workflow_queue SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId])
    await db.query('SELECT public.recover_expired_jobs(1000)')
    // Workflow queue → Retry (lib/services/workflow-queue): forgets the earlier run.
    const { actOnQueueJob } = await import('@/lib/services/workflow-queue')
    const result = await actOnQueueJob(
      { supabase, tenantId: TENANT, actorId: null, permissions: null, authKind: 'session', source: 'ui' } as any,
      jobId, 'retry',
    )
    expect(result.action).toBe('retried')
    const summary = await runJob(supabase, await claim(jobId, 'rel-worker-2'), { workerId: 'rel-worker-2' })
    expect(summary.status).toBe('completed')
    expect((await runsOf(wf)).map((r) => r.status)).toEqual(['completed', 'completed'])
  }, 60_000)

  it('a job retried after a lost lease whose run is waiting on a task does not create the task twice', async () => {
    const wf = await workflow([start, userTask, setVar('v', 'seen', 'ran')], [edge('s', 'task'), edge('task', 'v')])
    const jobId = await enqueue(wf)
    const lost = await runJob(resultWriteFails(), await claim(jobId, 'rel-worker-1'), { workerId: 'rel-worker-1' })
    expect(lost.status).toBe('lease_lost')
    await db.query(`UPDATE public.workflow_queue SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId])
    await db.query('SELECT public.recover_expired_jobs(1000)')
    const summary = await runJob(supabase, await claim(jobId, 'rel-worker-2'), { workerId: 'rel-worker-2' })
    expect(summary.status).toBe('completed')
    expect((await runsOf(wf)).map((r) => r.status)).toEqual(['waiting_for_event'])
    const { rows: tasks } = await db.query(`SELECT id FROM public.tasks WHERE tenant_id = $1 AND title = 'rel approve'`, [TENANT])
    expect(tasks).toHaveLength(1)
  }, 60_000)
})
