/**
 * Scale: a User Task given to "Everyone in the workspace" in a workspace of
 * 10,000 members (lib/tasks/multi-assignee-runtime.ts). Checks that
 *  - resolution, the 10,000 task_assignees rows and 10,000 notifications are
 *    written (batched; nothing is cut at the data API's 1,000-row max_rows);
 *  - the 9,999th candidate can claim it (their row is looked up directly);
 *  - in "everyone gets it" mode the 9,999th person can act on it
 *    (loadTaskActorFacts) and responses past 1,000 still count;
 *  - the process view / tracker reads stay bounded per task.
 * Timings are printed.
 *
 * Opt-in (seeds 10,000 users): EVENT_STREAM_DB_URL and MULTI_ASSIGNEE_SCALE=1.
 * MULTI_ASSIGNEE_SCALE_KEEP=1 leaves the data for EXPLAIN ANALYZE.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ServiceContext } from '@/lib/services/context'
import { createClient } from './helpers/db-test-client'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const ENABLED = Boolean(DB_URL && process.env.MULTI_ASSIGNEE_SCALE === '1')
const KEEP = process.env.MULTI_ASSIGNEE_SCALE_KEEP === '1'
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const S = 'ab000000-0000-4000-8000-000000000001'
const N = 10_000
/** Seeded user n (1-based). */
const su = (n: number) => `ab${n.toString(16).padStart(6, '0')}-0000-4000-8000-0000000000ab`
const PEER = su(N + 1) // a member who is not in the workspace's active set: inactive membership

let supabase: SupabaseClient
vi.mock('@/lib/cron-auth', async (orig) => ({ ...(await orig() as object), createServiceClient: () => supabase }))

describe.skipIf(!ENABLED)('scale: Everyone in a 10,000-member workspace', () => {
  const db = new Client({ connectionString: DB_URL })
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as any[]
  const ctx = (actorId: string): ServiceContext =>
    ({ supabase, db: supabase, tenantId: S, actorId, permissions: new Set(['tasks.view_own', 'tasks.complete']), authKind: 'api_key', source: 'api' } as ServiceContext)
  let seq = 0

  async function cleanup() {
    for (const table of ['task_responses', 'task_assignees', 'notifications', 'lifecycle_events', 'workflow_logs', 'workflow_queue', 'workflow_runs', 'tasks', 'workflows', 'user_roles', 'user_memberships', 'object_audit_log']) {
      await db.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [S]).catch(() => undefined)
    }
    await db.query('SET session_replication_role = replica')
    await db.query(`DELETE FROM public.users WHERE tenant_id = $1`, [S])
    await db.query(`DELETE FROM auth.users WHERE id::text LIKE 'ab%-0000-4000-8000-0000000000ab'`)
    await db.query('SET session_replication_role = DEFAULT')
    // The tenant with its foreign-key actions on (cascades are triggers, off in replica mode).
    await db.query('DELETE FROM public.email_templates WHERE tenant_id = $1', [S]).catch(() => undefined)
    await db.query('DELETE FROM public.tenants WHERE id = $1', [S])
  }

  beforeAll(async () => {
    await db.connect()
    await cleanup()
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    const t0 = Date.now()
    await q(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Scale', 'scale-multi-assignee')`, [S])
    // Bulk seed without the per-user triggers (personal workspaces, role rows).
    await db.query('SET session_replication_role = replica')
    await q(`INSERT INTO auth.users (id, email, instance_id, aud, role)
             SELECT ('ab' || lpad(to_hex(n), 6, '0') || '-0000-4000-8000-0000000000ab')::uuid, 'scale' || n || '@scale.test', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated'
               FROM generate_series(1, $1::int) n`, [N + 1])
    await q(`INSERT INTO public.users (id, tenant_id, current_tenant_id, email, display_name)
             SELECT ('ab' || lpad(to_hex(n), 6, '0') || '-0000-4000-8000-0000000000ab')::uuid, $2::uuid, $2::uuid, 'scale' || n || '@scale.test', 'Person ' || n
               FROM generate_series(1, $1::int) n`, [N + 1, S])
    await q(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active)
             SELECT ('ab' || lpad(to_hex(n), 6, '0') || '-0000-4000-8000-0000000000ab')::uuid, $2::uuid, 'member', n <= $1
               FROM generate_series(1, $1::int + 1) n`, [N, S])
    await db.query('SET session_replication_role = DEFAULT')
    await q(`INSERT INTO public.user_roles (tenant_id, user_id, role_id) SELECT $1::uuid, m.user_id, r.id FROM public.user_memberships m JOIN public.roles r ON r.tenant_id = $1::uuid AND r.slug = 'member' WHERE m.tenant_id = $1::uuid`, [S])
    await q('ANALYZE public.users; ANALYZE public.user_memberships; ANALYZE public.user_roles')
    console.log(`[scale] seeded ${N.toLocaleString('en-US')} members in ${Date.now() - t0} ms`)
  }, 300_000)

  afterAll(async () => {
    if (!KEEP) await cleanup().catch(() => undefined)
    await db.end()
  })

  async function run(config: Record<string, unknown>) {
    const id = `ab000000-0000-4000-8000-${(0xc00 + ++seq).toString(16).padStart(12, '0')}`
    await q(`INSERT INTO public.workflows (id, tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, 'Scale', true, 'manual', $3::jsonb, $4::jsonb)`, [id, S, JSON.stringify([
      { id: 'start', type: 'manual', label: 'Start', config: {} },
      { id: 'approve', type: 'user_task', label: 'Approve', config: { task_title: 'Read the policy', outcomes: ['Done'], assignees: [{ type: 'everyone' }], ...config } },
    ]), JSON.stringify([{ id: 'e1', source: 'start', target: 'approve' }])])
    const { executeWorkflow } = await import('@/lib/workflow-engine')
    const t0 = Date.now()
    const result = await executeWorkflow(id, undefined, false, {}, undefined, undefined, undefined, { supabase })
    const ms = Date.now() - t0
    expect(result.error).toBeUndefined()
    const [task] = await q('SELECT * FROM public.tasks WHERE tenant_id = $1 AND workflow_run_id = $2', [S, result.run_id])
    const [{ count }] = await q('SELECT count(*)::int AS count FROM public.task_assignees WHERE task_id = $1', [task.id])
    const [{ notified }] = await q('SELECT count(*)::int AS notified FROM public.notifications WHERE task_id = $1', [task.id])
    return { task, count, notified, ms }
  }

  it('claim: 10,000 candidates and notifications; the 9,999th claims it', async () => {
    const { task, count, notified, ms } = await run({})
    console.log(`[scale] claim task for everyone: run step ${ms} ms`)
    expect(count).toBe(N)
    expect(notified).toBe(N)
    expect(task.metadata.assignees).toMatchObject({ count: N, targets: ['Everyone in the workspace'] })
    const home = await import('@/lib/services/home')
    await expect(home.claimTask(ctx(PEER), task.id)).rejects.toThrow(/group/)
    const t0 = Date.now()
    expect(await home.claimTask(ctx(su(9999)), task.id)).toEqual({ claimed: true, task_id: task.id })
    console.log(`[scale] claim by the 9,999th candidate: ${Date.now() - t0} ms (9,999 other candidates removed)`)
  }, 300_000)

  it('everyone: the 9,999th person can act, and responses past 1,000 count', async () => {
    const { task, count, ms } = await run({ assignees_mode: 'everyone', completion_rule: 'all_complete' })
    console.log(`[scale] collaborative task for everyone (queue rules per person): run step ${ms} ms`)
    expect(count).toBe(N)
    const { loadTaskActorFacts } = await import('@/lib/task-authz')
    const facts = await loadTaskActorFacts(supabase, task, su(9999), { workflowManagerOf: false })
    expect(facts.isAssignee).toBe(true)
    const outsider = await loadTaskActorFacts(supabase, task, PEER, { workflowManagerOf: false })
    expect(outsider.isAssignee).toBe(false)

    // 1,500 people already responded; the next response is counted with them.
    await q(`INSERT INTO public.task_responses (tenant_id, task_id, user_id, outcome)
             SELECT $1, $2, ('ab' || lpad(to_hex(n), 6, '0') || '-0000-4000-8000-0000000000ab')::uuid, 'Done' FROM generate_series(1, 1500) n`, [S, task.id])
    const { recordTaskResponse } = await import('@/lib/task-completion')
    const t0 = Date.now()
    const result = await recordTaskResponse({ supabase, task, userId: su(9999), outcome: 'Done', source: 'api' })
    console.log(`[scale] one response evaluated against 1,501 responses: ${Date.now() - t0} ms`)
    expect(result).toMatchObject({ status: 'waiting', responses: 1501, needed: N })

    // Display reads stay bounded per task.
    const { boundedAssigneeRows } = await import('@/lib/services/task-assignee-rows')
    const bounded = await boundedAssigneeRows(supabase, { taskIds: [task.id], columns: 'task_id, user_id', tenantId: S })
    expect(bounded.rows.length).toBeLessThanOrEqual(25)
    expect(bounded.totals.get(task.id)).toBe(N)
  }, 300_000)
})
