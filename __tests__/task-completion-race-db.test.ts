/**
 * Two people completing the same workflow task at the same moment, against a
 * real database (2026-11-27 final reliability review).
 *
 * A closed task is refused when the request loads it (409), but the write
 * that completes it did not check again: two requests that both loaded the
 * open task both "completed" it. The second write replaced the first one's
 * outcome on the task, and both callers went on to resume the workflow —
 * which resumes once, with the FIRST outcome. The task then showed one
 * decision while its workflow had followed the other.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (same harness as
 * workflow-engine-qa-db). Rows are committed and deleted afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'
import { recordTaskResponse, TaskAlreadyClosedError } from '@/lib/task-completion'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a5f0000-0000-4000-8000-00000000000a'
const USERS = ['0a5f0000-0000-4000-8000-0000000000b1', '0a5f0000-0000-4000-8000-0000000000b2']

async function cleanup(db: Client) {
  for (const t of ['task_responses', 'lifecycle_events', 'notifications', 'task_assignees', 'tasks']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.users WHERE id = ANY($1::uuid[])', [USERS]).catch(() => undefined)
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!DB_URL)('completing one task twice at the same moment (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'rel task race', 'rel-task-race')`, [TENANT])
    for (const [i, id] of USERS.entries()) {
      await db.query(`INSERT INTO public.users (id, tenant_id, email, display_name) VALUES ($1, $2, $3, $4)`, [id, TENANT, `rel-race-${i}@example.test`, `Racer ${i}`])
    }
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 60_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 60_000)

  it('only one of them completes it; the task keeps that outcome', async () => {
    for (let round = 0; round < 5; round++) {
      const { rows: [task] } = await db.query(
        `INSERT INTO public.tasks (tenant_id, title, status, is_workflow_task, event_id, available_outcomes, metadata)
         VALUES ($1, 'rel race', 'todo', true, $2, '["Approved","Rejected"]'::jsonb, '{"completion_rule":"first_response"}'::jsonb) RETURNING *`,
        [TENANT, `evt_rel_race_${round}`],
      )
      // Both requests loaded the open task (as the service does before calling).
      const settled = await Promise.allSettled([
        recordTaskResponse({ supabase, task: { ...task }, userId: USERS[0], outcome: 'Approved', source: 'ui' }),
        recordTaskResponse({ supabase, task: { ...task }, userId: USERS[1], outcome: 'Rejected', source: 'ui' }),
      ])
      const completed = settled.filter((s) => s.status === 'fulfilled' && s.value.status === 'completed') as Array<PromiseFulfilledResult<{ status: 'completed'; outcome: string }>>
      const refused = settled.filter((s) => s.status === 'rejected') as PromiseRejectedResult[]
      expect(completed).toHaveLength(1)
      expect(refused).toHaveLength(1)
      expect(refused[0].reason).toBeInstanceOf(TaskAlreadyClosedError)
      const { rows: [after] } = await db.query('SELECT status, outcome FROM public.tasks WHERE id = $1', [task.id])
      expect(after.status).toBe('completed')
      // The task shows the outcome the workflow is resumed with.
      expect(after.outcome).toBe(completed[0].value.outcome)
    }
  }, 120_000)

  it('a task cancelled meanwhile is not completed', async () => {
    const { rows: [task] } = await db.query(
      `INSERT INTO public.tasks (tenant_id, title, status, is_workflow_task, event_id, metadata)
       VALUES ($1, 'rel race cancelled', 'todo', true, 'evt_rel_race_c', '{"completion_rule":"first_response"}'::jsonb) RETURNING *`,
      [TENANT],
    )
    await db.query(`UPDATE public.tasks SET status = 'cancelled' WHERE id = $1`, [task.id])
    await expect(recordTaskResponse({ supabase, task: { ...task }, userId: USERS[0], outcome: 'Approved', source: 'ui' })).rejects.toBeInstanceOf(TaskAlreadyClosedError)
    const { rows: [after] } = await db.query('SELECT status FROM public.tasks WHERE id = $1', [task.id])
    expect(after.status).toBe('cancelled')
  }, 60_000)
})
