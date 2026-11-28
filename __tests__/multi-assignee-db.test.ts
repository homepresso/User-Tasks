/**
 * User Tasks with several assignees (config.assignees — lib/tasks/multi-assignee.ts)
 * end to end on a real database: the engine resolves the list set-based and
 * creates one task —
 *  - resolution: a mix of people, a variable (ids, emails, a list), a team,
 *    a role, the starter's manager; de-duplicated; inactive members, other
 *    workspaces' people and unknown values skipped with run-log warnings;
 *    Everyone in the workspace; All teams;
 *  - claim (default): candidates, the first claim wins;
 *  - everyone: one collaborative task, the completion rule decides
 *    (first_response, all_complete, consensus = at least N);
 *  - one person → an ordinary individual task; one team → a team task;
 *  - visibility (RLS, 20270202110000): every assignee sees the task, a peer
 *    who is not on it does not;
 *  - old single-assignee configs run unchanged.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (DB_PROVIDER=postgres serves the
 * service client in-process), e.g.
 *   . pg.env && npx vitest run --no-file-parallelism __tests__/multi-assignee-db.test.ts
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ServiceContext } from '@/lib/services/context'
import { createClient } from './helpers/db-test-client'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY
  ?? 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImV4cCI6MTk4MzgxMjk5Nn0.EGIM96RAZx35lJzdJsyH-qQwv8Hdp7fsn3W0YpN81IU'

const T = 'aa000000-0000-4000-8000-0000000000a1'
const O = 'aa000000-0000-4000-8000-0000000000a2'
const u = (n: number) => `aa00b${n.toString(16).padStart(3, '0')}-0000-4000-8000-0000000000b0`
const P = {
  alice: u(1), bob: u(2), carol: u(3), dave: u(4) /* inactive in T */, erin: u(5) /* only in O */,
  frank: u(6) /* team FIN */, gina: u(7) /* Manager role */, peer: u(8), starter: u(9) /* manager: carol */,
} as const
const ALL = Object.values(P)
const FIN = 'aa000000-0000-4000-8000-0000000000f1'
const OPS = 'aa000000-0000-4000-8000-0000000000f2'
const STAMP = Date.now().toString(36)
const email = (k: string) => `${k}.${STAMP}@multi.test`

let supabase: SupabaseClient
vi.mock('@/lib/cron-auth', async (orig) => ({ ...(await orig() as object), createServiceClient: () => supabase }))

const edges = [{ id: 'e1', source: 'start', target: 'approve' }]
const nodes = (config: Record<string, unknown>) => [
  { id: 'start', type: 'manual', label: 'Start', config: {} },
  { id: 'approve', type: 'user_task', label: 'Approve', config: { task_title: 'Approve budget', outcomes: ['Approved', 'Rejected'], ...config } },
]

describe.skipIf(!DB_URL)('engine: User Task with several assignees', () => {
  const db = new Client({ connectionString: DB_URL })
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as any[]
  const ctx = (actorId: string): ServiceContext =>
    ({ supabase, db: supabase, tenantId: T, actorId, permissions: new Set(['tasks.view_own', 'tasks.complete']), authKind: 'api_key', source: 'api' } as ServiceContext)
  let wfSeq = 0

  async function cleanup() {
    const personal = (await q('SELECT tenant_id FROM public.users WHERE id = ANY($1::uuid[])', [ALL]).catch(() => [])).map((r: any) => r.tenant_id)
    for (const table of ['task_responses', 'task_assignees', 'notifications', 'lifecycle_events', 'workflow_logs', 'workflow_queue', 'workflow_runs', 'tasks', 'workflow_versions', 'workflows', 'user_teams', 'teams', 'object_audit_log']) {
      await db.query(`DELETE FROM public.${table} WHERE tenant_id = ANY($1::uuid[])`, [[T, O]]).catch(() => undefined)
    }
    await db.query('DELETE FROM public.user_teams WHERE team_id = ANY($1::uuid[])', [[FIN, OPS]]).catch(() => undefined)
    await db.query('DELETE FROM public.teams WHERE id = ANY($1::uuid[])', [[FIN, OPS]]).catch(() => undefined)
    await db.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [ALL])
    await db.query('DELETE FROM public.tenants WHERE id = ANY($1::uuid[])', [[T, O, ...personal.filter((t: string | null) => t && t !== T && t !== O)]])
    // Each auth user got a personal workspace (slug personal-<id prefix>): they are moved to T, so remove those by slug.
    await db.query(`DELETE FROM public.tenants WHERE slug = ANY($1::text[])`, [ALL.map((id) => `personal-${id.slice(0, 8)}`)]).catch(() => undefined)
  }

  beforeAll(async () => {
    await db.connect()
    await cleanup()
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    await q(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Multi T', 'multi-t-${STAMP}'), ($2, 'Multi O', 'multi-o-${STAMP}')`, [T, O])
    for (const [key, id] of Object.entries(P)) {
      await q(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [id, email(key)])
      await q('DELETE FROM public.user_memberships WHERE user_id = $1', [id])
      const home = key === 'erin' ? O : T
      await q('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2, display_name = $3 WHERE id = $1', [id, home, key[0].toUpperCase() + key.slice(1)])
    }
    for (const [key, id] of Object.entries(P)) {
      const home = key === 'erin' ? O : T
      await q(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active, manager_user_id) VALUES ($1, $2, 'member', $3, $4)`,
        [id, home, key !== 'dave', key === 'starter' ? P.carol : null])
      await q(`INSERT INTO public.user_roles (tenant_id, user_id, role_id) SELECT tenant_id, $1, id FROM public.roles WHERE tenant_id = $2 AND slug = $3`,
        [id, home, key === 'gina' ? 'manager' : 'member'])
    }
    await q(`INSERT INTO public.teams (id, tenant_id, name) VALUES ($1, $3, 'Finance'), ($2, $3, 'Ops')`, [FIN, OPS, T])
    await q('INSERT INTO public.user_teams (user_id, team_id) VALUES ($1, $4), ($2, $4), ($3, $4), ($1, $5)', [P.frank, P.bob, P.dave, FIN, OPS])
    // Bob queues everything; the others add tasks straight away.
    await q(`UPDATE public.users SET preferences = coalesce(preferences, '{}'::jsonb) || '{"queue_rules": {"default": "queue", "rules": []}}' WHERE id = $1`, [P.bob])
    await q(`UPDATE public.users SET preferences = coalesce(preferences, '{}'::jsonb) || '{"queue_rules": {"default": "add", "rules": []}}' WHERE id <> $1 AND id = ANY($2::uuid[])`, [P.bob, ALL])
  })

  afterAll(async () => {
    await cleanup().catch(() => undefined)
    await db.end()
  })

  async function run(config: Record<string, unknown>, variables: Record<string, unknown> = {}) {
    const id = `aa000000-0000-4000-8000-${(0xc00 + ++wfSeq).toString(16).padStart(12, '0')}`
    await q(`INSERT INTO public.workflows (id, tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, 'Multi', true, 'manual', $3::jsonb, $4::jsonb)`,
      [id, T, JSON.stringify(nodes(config)), JSON.stringify(edges)])
    const { executeWorkflow } = await import('@/lib/workflow-engine')
    const result = await executeWorkflow(id, undefined, false, variables, undefined, undefined, undefined, { supabase, initiator: { userId: P.starter, via: 'manual' } as any })
    expect(result.error).toBeUndefined()
    expect(result.status).toBe('waiting_for_event')
    const [task] = await q('SELECT * FROM public.tasks WHERE tenant_id = $1 AND workflow_run_id = $2', [T, result.run_id])
    const assignees = await q('SELECT user_id, role, acceptance_status FROM public.task_assignees WHERE task_id = $1 ORDER BY user_id', [task.id])
    const logs = (await q('SELECT level, message FROM public.workflow_logs WHERE tenant_id = $1 AND run_id = $2', [T, result.run_id])).map((l: any) => `${l.level}: ${l.message}`).join('\n')
    const notified = (await q('SELECT user_id FROM public.notifications WHERE task_id = $1', [task.id])).map((r: any) => r.user_id).sort()
    return { task, assignees, logs, notified, ids: assignees.map((a: any) => a.user_id).sort() }
  }

  /** The task ids `who` can read through RLS (as PostgREST runs a signed-in request). */
  async function visibleTo(who: string, taskId: string): Promise<boolean> {
    await db.query('BEGIN')
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: who, role: 'authenticated' })])
      const { rows } = await db.query('SELECT id FROM public.tasks WHERE id = $1', [taskId])
      return rows.length === 1
    } finally {
      await db.query('ROLLBACK')
    }
  }

  const sorted = (ids: string[]) => [...ids].sort()

  it('resolves a mix: de-duplicated, inactive / other-workspace / unknown entries skipped with warnings', async () => {
    const { task, ids, logs, notified } = await run({
      assignment_type: 'multiple',
      assignees: [
        { type: 'user', id: P.alice, name: 'Alice' },
        { type: 'user', id: P.alice },                       // duplicate entry
        { type: 'user', id: P.dave },                        // inactive membership
        { type: 'user', id: P.erin },                        // another workspace
        { type: 'variable', value: '{{approvers}}' },        // ids, an email, junk
        { type: 'team', id: FIN, name: 'Finance' },          // frank, bob (+ inactive dave)
        { type: 'role', id: 'manager' },                     // gina, by slug
        { type: 'initiator_manager' },                       // carol
      ],
    }, { approvers: [P.alice, email('bob').toUpperCase(), 'nobody@nowhere.test', 'not-an-id'] })
    expect(ids).toEqual(sorted([P.alice, P.bob, P.carol, P.frank, P.gina]))
    expect(task).toMatchObject({ assignee_id: null, assigned_team_id: null, assignment_type: 'multiple', assignment_mode: 'team' })
    expect(task.metadata.completion_rule).toBe('first_response')
    expect(task.metadata.assignees).toMatchObject({ count: 5, mode: 'claim' })
    expect(task.metadata.assignees.targets).toContain('Finance (team)')
    expect(logs).toMatch(/warn: Assignee .*aa00b004.* is not a member of this workspace: skipped/)
    expect(logs).toMatch(/warn: Assignee .*aa00b005.* is not a member of this workspace: skipped/)
    expect(logs).toMatch(/warn: Assignees from \{\{approvers\}\}: 2 values matched no user/)
    expect(logs).toMatch(/Assigned to 5 people \(one person claims it\)/)
    expect(notified).toEqual(sorted([P.alice, P.bob, P.carol, P.frank, P.gina]))
  })

  it('claim: candidates queue it, the first claim wins, the others drop out', async () => {
    const { task, assignees } = await run({ assignees: [{ type: 'user', id: P.alice }, { type: 'user', id: P.bob }, { type: 'user', id: P.carol }] })
    expect(assignees.every((a: any) => a.role === 'candidate' && a.acceptance_status === 'pending')).toBe(true)
    const home = await import('@/lib/services/home')
    const queue = await home.listQueueTasks(ctx(P.carol), {}, { limit: 50, offset: 0 })
    expect(queue.tasks.find((t) => t.id === task.id)?.action).toBe('claim')
    await expect(home.claimTask(ctx(P.peer), task.id)).rejects.toThrow(/group/)
    expect(await home.claimTask(ctx(P.carol), task.id)).toEqual({ claimed: true, task_id: task.id })
    await expect(home.claimTask(ctx(P.alice), task.id)).rejects.toThrow(/already claimed/)
    expect(await q('SELECT user_id, role FROM public.task_assignees WHERE task_id = $1', [task.id])).toEqual([{ user_id: P.carol, role: 'lead' }])
  })

  it('everyone + all_complete: each person responds, the last one completes it', async () => {
    const { task, assignees } = await run({
      assignees: [{ type: 'user', id: P.alice }, { type: 'user', id: P.bob }, { type: 'user', id: P.carol }],
      assignees_mode: 'everyone', completion_rule: 'all_complete',
    })
    expect(task).toMatchObject({ assignee_id: P.alice, assignment_type: 'multiple', assignment_mode: 'collaborative' })
    const byUser = Object.fromEntries(assignees.map((a: any) => [a.user_id, a]))
    expect(byUser[P.alice]).toMatchObject({ role: 'lead', acceptance_status: 'accepted' })
    expect(byUser[P.bob]).toMatchObject({ role: 'collaborator', acceptance_status: 'pending' }) // Bob's queue rules
    const { recordTaskResponse } = await import('@/lib/task-completion')
    const load = async () => (await q('SELECT * FROM public.tasks WHERE id = $1', [task.id]))[0]
    expect((await recordTaskResponse({ supabase, task: await load(), userId: P.alice, outcome: 'Approved', source: 'api' })).status).toBe('waiting')
    expect((await recordTaskResponse({ supabase, task: await load(), userId: P.bob, outcome: 'Rejected', source: 'api' })).status).toBe('waiting')
    const last = await recordTaskResponse({ supabase, task: await load(), userId: P.carol, outcome: 'Approved', source: 'api' })
    expect(last.status).not.toBe('waiting')
    expect(await load()).toMatchObject({ status: 'completed', outcome: 'Approved' })
  })

  it('everyone + first_response and consensus (at least N)', async () => {
    const people = [{ type: 'user', id: P.alice }, { type: 'user', id: P.carol }, { type: 'user', id: P.frank }]
    const { recordTaskResponse } = await import('@/lib/task-completion')
    const load = async (id: string) => (await q('SELECT * FROM public.tasks WHERE id = $1', [id]))[0]

    const first = await run({ assignees: people, assignees_mode: 'everyone' })
    await recordTaskResponse({ supabase, task: await load(first.task.id), userId: P.frank, outcome: 'Rejected', source: 'api' })
    expect(await load(first.task.id)).toMatchObject({ status: 'completed', outcome: 'Rejected' })

    const quorum = await run({ assignees: people, assignees_mode: 'everyone', completion_rule: 'consensus', min_responses: 2 })
    expect((await recordTaskResponse({ supabase, task: await load(quorum.task.id), userId: P.alice, outcome: 'Approved', source: 'api' })).status).toBe('waiting')
    await recordTaskResponse({ supabase, task: await load(quorum.task.id), userId: P.carol, outcome: 'Approved', source: 'api' })
    expect(await load(quorum.task.id)).toMatchObject({ status: 'completed', outcome: 'Approved' })
  })

  it('Everyone in the workspace and All teams', async () => {
    const everyone = await run({ assignees: [{ type: 'everyone' }] })
    // Active members of T (not inactive Dave, not Erin of O).
    expect(everyone.ids).toEqual(sorted([P.alice, P.bob, P.carol, P.frank, P.gina, P.peer, P.starter]))
    expect(everyone.task.metadata.assignees.targets).toEqual(['Everyone in the workspace'])

    const teams = await run({ assignees: [{ type: 'all_teams' }], assignees_mode: 'everyone' })
    expect(teams.ids).toEqual(sorted([P.bob, P.frank]))
    expect(teams.task.assignment_mode).toBe('collaborative')
  })

  it('one person → an individual task; one team → a team task; nobody → unassigned with a warning', async () => {
    const one = await run({ assignees: [{ type: 'team', id: OPS }, { type: 'user', id: P.frank }] })
    expect(one.task).toMatchObject({ assignee_id: P.frank, assignment_type: 'individual', assignment_mode: 'single' })
    expect(one.assignees).toEqual([])
    expect(one.notified).toEqual([P.frank])

    const team = await run({ assignees: [{ type: 'team', id: FIN }] })
    expect(team.task).toMatchObject({ assignee_id: null, assigned_team_id: FIN, assignment_type: 'team', assignment_mode: 'team' })

    const nobody = await run({ assignees: [{ type: 'user', id: P.erin }] })
    expect(nobody.task).toMatchObject({ assignee_id: null, assigned_team_id: null })
    expect(nobody.logs).toMatch(/warn: Nobody on the assignee list is an active member of this workspace/)
  })

  it('visibility: every assignee sees the task, a peer who is not on it does not', async () => {
    for (const mode of ['claim', 'everyone']) {
      const { task } = await run({ assignees: [{ type: 'user', id: P.alice }, { type: 'team', id: FIN }], assignees_mode: mode })
      for (const who of [P.alice, P.bob, P.frank]) expect(await visibleTo(who, task.id), `${mode}: ${who}`).toBe(true)
      expect(await visibleTo(P.peer, task.id), `${mode}: peer`).toBe(false)
      expect(await visibleTo(P.dave, task.id), `${mode}: inactive member`).toBe(false)
      expect(await visibleTo(P.erin, task.id), `${mode}: other workspace`).toBe(false)
    }
  })

  it('old single-assignee configs run unchanged', async () => {
    const individual = await run({ assignment_type: 'individual', assignee_id: P.alice })
    expect(individual.task).toMatchObject({ assignee_id: P.alice, assignment_type: 'individual', assignment_mode: 'single' })
    expect(individual.task.metadata.assignees).toBeUndefined()

    const manager = await run({ assignment_type: 'individual', assignee_relation: 'initiator_manager', assignee_id: P.alice })
    expect(manager.task.assignee_id).toBe(P.carol)

    const viaVariable = await run({ assignment_type: 'individual', assignee_variable: '{{who}}', assignee_id: P.alice }, { who: P.frank })
    expect(viaVariable.task.assignee_id).toBe(P.frank)

    const team = await run({ assignment_type: 'team', team_id: FIN })
    expect(team.task).toMatchObject({ assignee_id: null, assigned_team_id: FIN, assignment_type: 'team' })

    const outsider = await run({ assignment_type: 'individual', assignee_id: P.erin })
    expect(outsider.task.assignee_id).toBeNull()
    expect(outsider.logs).toMatch(/is not a member of this workspace: the task was created unassigned/)
  })
})
