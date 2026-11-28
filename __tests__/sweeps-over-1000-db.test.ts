/**
 * The scheduler's sweeps with more than 1,000 pending rows, against a real
 * database (2026-11-27 final reliability review).
 *
 * One select returns at most the API's max rows (1,000) and does not say
 * when it cut the result. The reminder, escalation, schedule and SLA sweeps
 * each read "everything pending" in one select, so once more than 1,000 rows
 * were pending — open tasks with a reminder, active schedules, waiting runs
 * with an SLA — the ones past the cut were never handled: no reminder, no
 * escalation, no scheduled run, no SLA event, and no error.
 *
 * Also here: a schedule whose occurrence was claimed but could not be queued
 * is handed back (it used to count as fired and never ran), and SLA handler
 * workflows are queued, not started unawaited inside the tick.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (same harness as
 * workflow-engine-qa-db). Rows are committed and deleted afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { processTaskReminders } from '@/lib/jobs/reminders'
import { processTaskEscalations } from '@/lib/jobs/escalations'
import { processScheduledWorkflows } from '@/lib/jobs/schedules'
import { processWorkflowSlaTriggers } from '@/lib/workflow-sla'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a3f0000-0000-4000-8000-00000000000a'
const USER = '0a3f0000-0000-4000-8000-0000000000b1'
const FILLER = 1001

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'notifications', 'lifecycle_events', 'task_reminders', 'task_escalations', 'task_assignees', 'tasks', 'workflow_versions', 'workflows']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.users WHERE id = $1', [USER]).catch(() => undefined)
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('sweeps with more than 1,000 pending rows (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'rel sweeps', 'rel-sweeps')`, [TENANT])
    await db.query(`INSERT INTO public.users (id, tenant_id, email, display_name) VALUES ($1, $2, 'rel-sweeps@example.test', 'Rel Sweeps')`, [USER, TENANT])
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 120_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 120_000)

  /** `FILLER` open tasks due next year, each with a reminder and an escalation; then one overdue task with both. */
  async function seedTasks(): Promise<string> {
    await db.query(
      `WITH t AS (
         INSERT INTO public.tasks (tenant_id, title, status, due_date, assignee_id)
         SELECT $1, 'rel filler ' || g, 'todo', now() + interval '300 days', $2 FROM generate_series(1, $3) g
         RETURNING id
       ), r AS (
         INSERT INTO public.task_reminders (task_id, tenant_id, offset_minutes) SELECT id, $1, 60 FROM t
       )
       INSERT INTO public.task_escalations (task_id, tenant_id, escalation_type, user_id, escalate_after_minutes)
       SELECT id, $1, 'individual', $2, 60 FROM t`,
      [TENANT, USER, FILLER],
    )
    const { rows: [task] } = await db.query(
      `INSERT INTO public.tasks (tenant_id, title, status, due_date, assignee_id)
       VALUES ($1, 'rel overdue', 'todo', now() - interval '3 hours', $2) RETURNING id`,
      [TENANT, USER],
    )
    await db.query(`INSERT INTO public.task_reminders (task_id, tenant_id, offset_minutes) VALUES ($1, $2, 60)`, [task.id, TENANT])
    await db.query(
      `INSERT INTO public.task_escalations (task_id, tenant_id, escalation_type, user_id, escalate_after_minutes) VALUES ($1, $2, 'individual', $3, 60)`,
      [task.id, TENANT, USER],
    )
    return task.id
  }

  it('reminders and escalations past the first 1,000 pending rows are still handled', async () => {
    const overdue = await seedTasks()

    const reminders = await processTaskReminders({ supabase })
    expect(reminders.total).toBeGreaterThan(1000)
    const { rows: [reminder] } = await db.query('SELECT is_sent FROM public.task_reminders WHERE task_id = $1', [overdue])
    expect(reminder.is_sent).toBe(true)
    const { rows: reminded } = await db.query(`SELECT id FROM public.notifications WHERE task_id = $1 AND type = 'task_reminder'`, [overdue])
    expect(reminded).toHaveLength(1)

    const escalations = await processTaskEscalations({ supabase })
    expect(escalations.total).toBeGreaterThan(1000)
    const { rows: [escalation] } = await db.query('SELECT is_escalated FROM public.task_escalations WHERE task_id = $1', [overdue])
    expect(escalation.is_escalated).toBe(true)
  }, 180_000)

  it('a schedule past the first 1,000 active schedules still fires; a refused enqueue hands the occurrence back', async () => {
    const never = [{ id: 't', type: 'schedule', label: 'Once', config: { schedule_mode: 'once', run_at: '2099-01-01T00:00:00Z' } }]
    await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges)
       SELECT $1, 'rel schedule filler ' || g, true, 'schedule', $2::jsonb, '[]'::jsonb FROM generate_series(1, $3) g`,
      [TENANT, JSON.stringify(never), FILLER],
    )
    const everyMinute = [{ id: 't', type: 'schedule', label: 'Every minute', config: { schedule_mode: 'every_minutes', interval_minutes: 1 } }]
    const { rows: [due] } = await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges)
       VALUES ($1, 'rel schedule due', true, 'schedule', $2::jsonb, '[]'::jsonb) RETURNING id`,
      [TENANT, JSON.stringify(everyMinute)],
    )

    // The queue refuses the job: the occurrence must not be recorded as fired.
    const refusing = new Proxy(supabase, {
      get(target, prop, receiver) {
        if (prop !== 'rpc') return Reflect.get(target, prop, receiver)
        return (name: string, args: unknown) =>
          name === 'enqueue_workflow'
            ? Promise.resolve({ data: null, error: { message: 'TypeError: fetch failed' } })
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- rpc passthrough
            : (target.rpc as any)(name, args)
      },
    }) as SupabaseClient
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    const now = new Date('2030-01-01T10:00:30Z')
    const refused = await processScheduledWorkflows({ supabase: refusing, now })
    errorLog.mockRestore()
    expect(refused.checked).toBeGreaterThan(1000)
    expect(refused.results.some((r) => r.workflow_id === due.id)).toBe(false)
    const { rows: [afterRefusal] } = await db.query('SELECT schedule_last_fired_at FROM public.workflows WHERE id = $1', [due.id])
    expect(afterRefusal.schedule_last_fired_at).toBeNull()

    // The next sweep fires it.
    const fired = await processScheduledWorkflows({ supabase, now })
    expect(fired.results.some((r) => r.workflow_id === due.id)).toBe(true)
    const { rows: jobs } = await db.query(`SELECT trigger_type FROM public.workflow_queue WHERE workflow_id = $1`, [due.id])
    expect(jobs).toHaveLength(1)
  }, 180_000)

  it('an SLA breach past the first 1,000 runs with an SLA is seen, and its handler workflow is queued', async () => {
    const { rows: [source] } = await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, 'rel sla source', true, 'manual', '[]'::jsonb, '[]'::jsonb) RETURNING id`,
      [TENANT],
    )
    const handlerNodes = [{ id: 't', type: 'workflow_sla', label: 'On SLA', config: { workflow_scope: 'all' } }]
    const { rows: [handler] } = await db.query(
      `INSERT INTO public.workflows (tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, 'rel sla handler', true, 'workflow_sla', $2::jsonb, '[]'::jsonb) RETURNING id`,
      [TENANT, JSON.stringify(handlerNodes)],
    )
    await db.query(
      `INSERT INTO public.workflow_runs (tenant_id, workflow_id, status, sla_due_at, sla_status)
       SELECT $1, $2, 'waiting_for_event', now() + interval '300 days', 'on_track' FROM generate_series(1, $3)`,
      [TENANT, source.id, FILLER],
    )
    const { rows: [breached] } = await db.query(
      `INSERT INTO public.workflow_runs (tenant_id, workflow_id, status, sla_due_at, sla_status)
       VALUES ($1, $2, 'waiting_for_event', now() - interval '1 hour', 'on_track') RETURNING id`,
      [TENANT, source.id],
    )

    const result = await processWorkflowSlaTriggers({ supabase })
    expect(result.evaluated).toBeGreaterThan(1000)
    const { rows: [run] } = await db.query('SELECT sla_status, sla_breached_triggered_at FROM public.workflow_runs WHERE id = $1', [breached.id])
    expect(run.sla_status).toBe('breached')
    expect(run.sla_breached_triggered_at).not.toBeNull()
    // Queued (a job with a lease and retries), not an unawaited run inside the tick.
    const { rows: jobs } = await db.query(
      `SELECT trigger_type, trigger_data->>'workflow_sla_run_id' AS run_id FROM public.workflow_queue WHERE workflow_id = $1`,
      [handler.id],
    )
    expect(jobs).toEqual([{ trigger_type: 'workflow_sla', run_id: breached.id }])

    // A second sweep does not fire the same breach again.
    await processWorkflowSlaTriggers({ supabase })
    const { rows: again } = await db.query(`SELECT id FROM public.workflow_queue WHERE workflow_id = $1`, [handler.id])
    expect(again).toHaveLength(1)
  }, 180_000)
})
