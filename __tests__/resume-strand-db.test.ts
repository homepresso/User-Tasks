/**
 * A resume whose worker is lost right after it claimed the run, against a real
 * database (2026-11-28 uncovered-areas review).
 *
 * resumeWorkflow claimed the run (status running) and cleared its pause
 * columns alongside the definition / task reads, then stored the segment's
 * checkpoint. A worker lost in between left the run `running` with neither
 * its pause state nor a checkpoint: the retried resume job could not recover
 * it and failed the run as interrupted (the person's task answer lost); a
 * resume started in a request (no job) left it running for ever.
 *
 * Now the pause columns are cleared in the same write as the checkpoint,
 * guarded by a claim token, and a retried job hands an unstarted claim back
 * to its wait and resumes it.
 *
 * Runs only when EVENT_STREAM_DB_URL is set. Rows are committed and deleted.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

process.env.WORKFLOW_SIGNING_SECRET ??= 'perf-strand-test-signing-secret-0123456789'

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { resumeWorkflow } from '@/lib/workflow-engine'
import { enqueueResume } from '@/lib/workflow-resume-queue'
import { runJob } from '@/lib/workflow-queue-processor'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const TENANT = '0a4f0000-0000-4000-8000-0000000000a9'
const WF = '0a4f0000-0000-4000-8000-0000000000aa'
const RUN = '0a4f0000-0000-4000-8000-0000000000ab'
const EVENT = 'perf-strand-event-1'

async function cleanup(db: Client) {
  for (const t of ['workflow_logs', 'workflow_queue', 'workflow_runs', 'workflow_step_effects', 'workflows']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

/** The test client, except that reading a workflow definition never answers (the worker stalls, then is lost). */
function stallingDefinitionReads(client: SupabaseClient): SupabaseClient {
  return new Proxy(client as any, {
    get(target, prop, receiver) {
      if (prop === 'from') {
        return (table: string) => table === 'workflows'
          ? { select: () => ({ eq: () => ({ maybeSingle: () => new Promise(() => undefined) }) }) }
          : target.from(table)
      }
      return Reflect.get(target, prop, receiver)
    },
  }) as SupabaseClient
}

describe.skipIf(!DB_URL)('a resume whose worker is lost after the claim (real database)', () => {
  const db = new Client({ connectionString: DB_URL })
  let supabase: SupabaseClient
  const runRow = async () => (await db.query(`SELECT status, event_id, paused_node_id, pause_variables, variables, error FROM public.workflow_runs WHERE id = $1`, [RUN])).rows[0]

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'perf strand', 'perf-strand')`, [TENANT])
    const nodes = [
      { id: 's', type: 'manual', label: 'Start', config: {} },
      { id: 'w', type: 'log', label: 'Wait here', config: { message: 'waiting' } },
      { id: 'v', type: 'set_variable', label: 'After', config: { name: 'after', expression: 'done {{answer}}' } },
    ]
    const edges = [{ id: 's-w', source: 's', target: 'w' }, { id: 'w-v', source: 'w', target: 'v' }]
    await db.query(
      `INSERT INTO public.workflows (id, tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, 'strand', true, 'manual', $3::jsonb, $4::jsonb)`,
      [WF, TENANT, JSON.stringify(nodes), JSON.stringify(edges)],
    )
    await db.query(
      `INSERT INTO public.workflow_runs (id, workflow_id, tenant_id, status, event_id, paused_at, paused_node_id, pause_variables, node_results)
       VALUES ($1, $2, $3, 'waiting_for_event', $4, now(), 'w', '{"kept": "yes"}'::jsonb, '{"s": {}, "w": {}}'::jsonb)`,
      [RUN, WF, TENANT, EVENT],
    )
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  }, 60_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 60_000)

  it('the run keeps its pause state, and the retried job resumes it with the answer', async () => {
    const queued = await enqueueResume({ tenantId: TENANT, eventId: EVENT, variables: { answer: 'yes' }, supabase })
    const { rows: [job] } = await db.query(
      `UPDATE public.workflow_queue SET status = 'processing', locked_at = now(), locked_by = 'lost-worker',
              lease_expires_at = now() + interval '120 seconds', attempts = attempts + 1
        WHERE id = $1 RETURNING *`, [queued.job_id])

    // Worker 1 claims the run, then stalls reading the definition and is lost.
    void resumeWorkflow(RUN, { answer: 'yes' }, undefined, { supabase: stallingDefinitionReads(supabase), eventId: EVENT }).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 600))
    const claimed = await runRow()
    expect(claimed.status).toBe('running')
    expect(claimed.paused_node_id).toBe('w')
    expect(claimed.pause_variables).toEqual({ kept: 'yes' })

    // Its lease expires; the queue retries the job on another worker.
    const { rows: [retry] } = await db.query(
      `UPDATE public.workflow_queue SET attempts = attempts + 1, lease_lost_count = coalesce(lease_lost_count, 0) + 1,
              locked_by = 'worker-2', lease_expires_at = now() + interval '120 seconds'
        WHERE id = $1 RETURNING *`, [job.id])
    const result: any = await runJob(supabase, retry)
    expect(result.run_status).toBe('completed')
    const done = await runRow()
    expect(done.status).toBe('completed')
    expect(done.variables?.after).toBe('done yes')
  }, 60_000)
})
