/**
 * Task rules (lib/tasks/task-rules*.ts, 20270203140000) end to end on a real
 * database: the engine's snapshot (groups from teams / job titles / the
 * starter's manager, separation of duties, stages), decisions recorded with
 * the condition that decided them, two concurrent final responses (exactly
 * one decision, one queued resume), a deactivation making the rule
 * impossible (trigger → recheck → fallback outcome), the deadline fallback
 * and escalation, a response after the decision (recorded, not counted),
 * changes off, a redirect inheriting a seat, and visibility unchanged (a
 * later stage's people see the task only once their stage opens; the rule
 * tables are not readable by members).
 *
 * Runs only when EVENT_STREAM_DB_URL is set (DB_PROVIDER=postgres), e.g.
 *   . pg.env && npx vitest run --no-file-parallelism __tests__/task-rules-db.test.ts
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
process.env.WORKFLOW_SIGNING_SECRET ||= 'task-rules-db-test-signing-secret-0123456789'

const T = 'ab000000-0000-4000-8000-0000000000a1'
const u = (n: number) => `ab00b${n.toString(16).padStart(3, '0')}-0000-4000-8000-0000000000b0`
const P = {
  alice: u(1), bob: u(2), carol: u(3) /* Finance */, dan: u(4) /* Legal */, eve: u(5) /* Director */,
  fay: u(6) /* Director */, starter: u(7) /* manager: mgr */, mgr: u(8), peer: u(9), gus: u(10),
} as const
const ALL = Object.values(P)
const FIN = 'ab000000-0000-4000-8000-0000000000f1'
const LEGAL = 'ab000000-0000-4000-8000-0000000000f2'
const STAMP = Date.now().toString(36)
const email = (k: string) => `${k}.${STAMP}@rules.test`

let supabase: SupabaseClient
vi.mock('@/lib/cron-auth', async (orig) => ({ ...(await orig() as object), createServiceClient: () => supabase }))
vi.mock('@/lib/process-queue', async (orig) => ({ ...(await orig() as object), kickQueueProcessor: () => undefined }))

const edges = [{ id: 'e1', source: 'start', target: 'approve' }]
const nodes = (config: Record<string, unknown>) => [
  { id: 'start', type: 'manual', label: 'Start', config: {} },
  { id: 'approve', type: 'user_task', label: 'Approve', config: { task_title: 'Approve purchase (USD 52,000)', outcomes: ['Approved', 'Rejected'], assignees_mode: 'everyone', ...config } },
]
const user = (id: string) => ({ type: 'user', id })
const DIRECTORS = { id: 'directors', label: 'Directors', any_of: [{ type: 'job_title', value: 'Director' }] }

describe.skipIf(!DB_URL)('task rules on a real database', () => {
  const db = new Client({ connectionString: DB_URL })
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as any[]
  const ctx = (actorId: string): ServiceContext =>
    ({ supabase, db: supabase, tenantId: T, actorId, permissions: new Set(['tasks.view_own', 'tasks.complete']), authKind: 'api_key', source: 'api' } as ServiceContext)
  let wfSeq = 0

  async function cleanup() {
    const personal = (await q('SELECT tenant_id FROM public.users WHERE id = ANY($1::uuid[])', [ALL]).catch(() => [])).map((r: any) => r.tenant_id)
    for (const table of ['task_rule_voters', 'task_rule_state', 'task_responses', 'task_assignees', 'notifications', 'lifecycle_events', 'workflow_logs', 'workflow_queue', 'workflow_runs', 'tasks', 'workflow_versions', 'workflows', 'object_audit_log']) {
      await db.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [T]).catch(() => undefined)
    }
    await db.query('DELETE FROM public.user_teams WHERE team_id = ANY($1::uuid[])', [[FIN, LEGAL]]).catch(() => undefined)
    await db.query('DELETE FROM public.teams WHERE id = ANY($1::uuid[])', [[FIN, LEGAL]]).catch(() => undefined)
    await db.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [ALL])
    await db.query('DELETE FROM public.tenants WHERE id = ANY($1::uuid[])', [[T, ...personal.filter((t: string | null) => t && t !== T)]])
    await db.query(`DELETE FROM public.tenants WHERE slug = ANY($1::text[])`, [ALL.map((id) => `personal-${id.slice(0, 8)}`)]).catch(() => undefined)
  }

  beforeAll(async () => {
    await db.connect()
    await cleanup()
    supabase = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    await q(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Rules T', 'rules-t-${STAMP}')`, [T])
    for (const [key, id] of Object.entries(P)) {
      await q(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [id, email(key)])
      await q('DELETE FROM public.user_memberships WHERE user_id = $1', [id])
      await q('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2, display_name = $3, preferences = $4::jsonb WHERE id = $1',
        [id, T, key[0].toUpperCase() + key.slice(1), JSON.stringify({ queue_rules: { default: 'add', rules: [] } })])
      const title = key === 'eve' || key === 'fay' ? 'Director' : key === 'mgr' ? 'Head of Operations' : null
      await q(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active, manager_user_id, job_title) VALUES ($1, $2, 'member', true, $3, $4)`,
        [id, T, null, title])
      await q(`INSERT INTO public.user_roles (tenant_id, user_id, role_id) SELECT tenant_id, $1, id FROM public.roles WHERE tenant_id = $2 AND slug = 'member'`, [id, T])
    }
    await q('UPDATE public.user_memberships SET manager_user_id = $1 WHERE user_id = $2 AND tenant_id = $3', [P.mgr, P.starter, T])
    await q(`INSERT INTO public.teams (id, tenant_id, name) VALUES ($1, $3, 'Finance'), ($2, $3, 'Legal')`, [FIN, LEGAL, T])
    await q('INSERT INTO public.user_teams (user_id, team_id) VALUES ($1, $3), ($2, $4)', [P.carol, P.dan, FIN, LEGAL])
  })

  afterAll(async () => {
    await cleanup().catch(() => undefined)
    await db.end()
  })

  async function run(config: Record<string, unknown>, variables: Record<string, unknown> = {}) {
    const id = `ab000000-0000-4000-8000-${(0xc00 + ++wfSeq).toString(16).padStart(12, '0')}`
    await q(`INSERT INTO public.workflows (id, tenant_id, name, is_active, trigger_type, nodes, edges) VALUES ($1, $2, 'Rules', true, 'manual', $3::jsonb, $4::jsonb)`,
      [id, T, JSON.stringify(nodes(config)), JSON.stringify(edges)])
    const { executeWorkflow } = await import('@/lib/workflow-engine')
    const result = await executeWorkflow(id, undefined, false, variables, undefined, undefined, undefined, { supabase, initiator: { userId: P.starter, via: 'manual' } as any })
    const logs = (await q('SELECT level, message FROM public.workflow_logs WHERE tenant_id = $1 AND run_id = $2', [T, result.run_id])).map((l: any) => `${l.level}: ${l.message}`).join('\n')
    const [task] = await q('SELECT * FROM public.tasks WHERE tenant_id = $1 AND workflow_run_id = $2', [T, result.run_id])
    return { result, task, logs }
  }
  const load = async (id: string) => (await q('SELECT * FROM public.tasks WHERE id = $1', [id]))[0]
  const respond = async (taskId: string, who: string, outcome: string) => {
    const { recordTaskResponse } = await import('@/lib/task-completion')
    return recordTaskResponse({ supabase, task: await load(taskId), userId: who, outcome, source: 'api' })
  }
  const act = async (taskId: string, who: string, outcome: string) => {
    const { completeWorkflowTaskAction } = await import('@/lib/services/task-actions')
    return completeWorkflowTaskAction(ctx(who), taskId, { outcome }, { via: 'api' })
  }
  const resumes = async (runId: string | undefined) => (await q(`SELECT id FROM public.workflow_queue WHERE tenant_id = $1 AND trigger_type = 'task_resume' AND trigger_data->'_task_resume'->>'run_id' = $2`, [T, runId])).length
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

  it('snapshots groups (team, job title, starter\'s manager) and records which condition decided it', async () => {
    const { task, logs } = await run({
      assignees: [user(P.alice), user(P.carol), user(P.dan), user(P.mgr)],
      task_rules: {
        groups: [
          { id: 'finance', label: 'Finance', any_of: [{ type: 'team', id: FIN }] },
          { id: 'legal', label: 'Legal', any_of: [{ type: 'team', id: LEGAL }] },
          { id: 'boss', label: 'Manager', any_of: [{ type: 'starter_manager' }] },
        ],
        decisions: [
          { id: 'veto', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'legal' } },
          { id: 'ok', outcome: 'Approved', when: { type: 'or', any: [
            { type: 'and', all: [{ type: 'threshold', outcome: 'Approved', count: 1, group: 'finance' }, { type: 'threshold', outcome: 'Approved', count: 1, group: 'legal' }] },
            { type: 'threshold', outcome: 'Approved', count: 1, group: 'boss' },
          ] } },
        ],
      },
    })
    expect(task.metadata.completion_rule).toBe('task_rules')
    expect(logs).toMatch(/Rule group Finance: 1 of the 4 people/)
    const voters = await q('SELECT user_id, groups FROM public.task_rule_voters WHERE task_id = $1 ORDER BY user_id', [task.id])
    expect(Object.fromEntries(voters.map((v: any) => [v.user_id, v.groups]))).toEqual({ [P.alice]: [], [P.carol]: ['finance'], [P.dan]: ['legal'], [P.mgr]: ['boss'] })
    const first = await respond(task.id, P.carol, 'Approved')
    expect(first).toMatchObject({ status: 'waiting', rule: { waiting_on: ['Legal', 'Manager'] } })
    expect((first as any).rule.summary).toContain('Finance (Approved): 1 of 1 ✓')
    const done = await respond(task.id, P.dan, 'Approved')
    expect(done.status).toBe('completed')
    expect((done as any).resume.rule_decision).toMatchObject({ outcome: 'Approved', kind: 'decision', condition: expect.stringContaining('Approved when') })
    const [state] = await q('SELECT decided_at, decision FROM public.task_rule_state WHERE task_id = $1', [task.id])
    expect(state.decided_at).not.toBeNull()
    expect(state.decision.outcome).toBe('Approved')
    const [event] = await q(`SELECT metadata FROM public.lifecycle_events WHERE task_id = $1 AND event_type = 'task_rule_decided'`, [task.id])
    expect(event.metadata).toMatchObject({ outcome: 'Approved', kind: 'decision' })
  })

  it('two concurrent final responses: exactly one decision and one queued resume', async () => {
    for (let round = 0; round < 4; round++) {
      const { task, result } = await run({
        assignees: [user(P.alice), user(P.bob), user(P.carol), user(P.gus)],
        task_rules: { groups: [], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 3 } }] },
      })
      await act(task.id, P.alice, 'Approved')
      const settled = await Promise.allSettled([act(task.id, P.bob, 'Approved'), act(task.id, P.carol, 'Approved')])
      const completed = settled.filter((s) => s.status === 'fulfilled' && (s.value as any).status === 'completed')
      const refused = settled.filter((s) => s.status === 'rejected') as PromiseRejectedResult[]
      expect(completed).toHaveLength(1)
      for (const r of refused) expect(String(r.reason?.message)).toMatch(/already (closed|decided)/)
      expect(completed.length + refused.length + settled.filter((s) => s.status === 'fulfilled' && (s.value as any).status === 'waiting').length).toBe(2)
      expect(await load(task.id)).toMatchObject({ status: 'completed', outcome: 'Approved' })
      expect(await resumes(result.run_id)).toBe(1)
      expect((await q(`SELECT id FROM public.lifecycle_events WHERE task_id = $1 AND event_type = 'task_rule_decided'`, [task.id])).length).toBe(1)
    }
  }, 120_000)

  it('a director deactivated makes "2 directors" impossible: the trigger asks for a recheck and the fallback decides', async () => {
    const { task, result } = await run({
      assignees: [user(P.eve), user(P.fay), user(P.alice)],
      task_rules: { groups: [DIRECTORS], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' } }], options: { on_impossible: { action: 'outcome', outcome: 'Rejected' } } },
    })
    expect((await respond(task.id, P.eve, 'Approved')).status).toBe('waiting')
    await q('UPDATE public.user_memberships SET is_active = false WHERE user_id = $1 AND tenant_id = $2', [P.fay, T])
    try {
      const [state] = await q('SELECT recheck_at FROM public.task_rule_state WHERE task_id = $1', [task.id])
      expect(state.recheck_at).not.toBeNull()
      const { processTaskRuleChecks } = await import('@/lib/tasks/task-rules-sweep')
      const pass = await processTaskRuleChecks({ supabase })
      expect(pass.decided).toBeGreaterThanOrEqual(1)
      expect(await load(task.id)).toMatchObject({ status: 'completed', outcome: 'Rejected' })
      expect((await load(task.id)).metadata.rule_decision).toMatchObject({ kind: 'impossible' })
      expect(await resumes(result.run_id)).toBe(1)
    } finally {
      await q('UPDATE public.user_memberships SET is_active = true WHERE user_id = $1 AND tenant_id = $2', [P.fay, T])
    }
  })

  it('impossible when created: fail_step fails the step, warn creates it with a warning', async () => {
    const tooMany = { groups: [DIRECTORS], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 5, group: 'directors' } }] }
    const failed = await run({ assignees: [user(P.eve), user(P.fay)], task_rules: { ...tooMany, options: { on_impossible: { action: 'wait', at_start: 'fail_step' } } } })
    expect(String(failed.result.error ?? '')).toMatch(/Task rules cannot be met/)
    expect(failed.task).toBeUndefined()
    const warned = await run({ assignees: [user(P.eve), user(P.fay)], task_rules: tooMany })
    expect(warned.logs).toMatch(/warn: Task rules cannot be met/)
    expect(warned.task.status).toBe('todo')
  })

  it('deadline: a fallback outcome once the due date passed', async () => {
    const { task, result } = await run({
      assignees: [user(P.alice), user(P.bob), user(P.carol)],
      task_rules: { groups: [], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'all' } }], options: { deadline: { action: 'outcome', outcome: 'Rejected' } } },
    })
    await respond(task.id, P.alice, 'Approved')
    await q(`UPDATE public.tasks SET due_date = now() - interval '1 minute' WHERE id = $1`, [task.id])
    const { processTaskRuleChecks } = await import('@/lib/tasks/task-rules-sweep')
    await processTaskRuleChecks({ supabase })
    expect(await load(task.id)).toMatchObject({ status: 'completed', outcome: 'Rejected' })
    expect((await load(task.id)).metadata.rule_decision).toMatchObject({ kind: 'deadline' })
    expect(await resumes(result.run_id)).toBe(1)
    // The pass does not run it twice.
    const again = await processTaskRuleChecks({ supabase })
    expect(again.decided).toBe(0)
  })

  it('deadline: escalate to the starter\'s manager, whose response decides', async () => {
    const { task } = await run({
      assignees: [user(P.alice), user(P.bob)],
      task_rules: { groups: [], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'all' } }], options: { deadline: { action: 'escalate', escalate_to: [{ type: 'starter_manager' }] } } },
    })
    await q(`UPDATE public.tasks SET due_date = now() - interval '1 minute' WHERE id = $1`, [task.id])
    const { processTaskRuleChecks } = await import('@/lib/tasks/task-rules-sweep')
    await processTaskRuleChecks({ supabase })
    expect((await q('SELECT user_id FROM public.task_assignees WHERE task_id = $1 AND user_id = $2', [task.id, P.mgr])).length).toBe(1)
    expect(await visibleTo(P.mgr, task.id)).toBe(true)
    const decided = await act(task.id, P.mgr, 'Rejected')
    expect(decided).toMatchObject({ status: 'completed', outcome: 'Rejected' })
  })

  it('stages: the second level sees the task only once its stage opens; members cannot read the rule tables', async () => {
    const { task } = await run({
      assignees: [user(P.alice), user(P.eve), user(P.fay)],
      task_rules: {
        groups: [{ id: 'l1', label: 'Alice', any_of: [{ type: 'user', id: P.alice }] }, DIRECTORS],
        decisions: [{ outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1 } }],
        stages: [
          { label: 'Level 1', groups: ['l1'], pass: { type: 'threshold', outcome: 'Approved', count: 1 } },
          { label: 'Level 2', groups: ['directors'], pass: { type: 'threshold', outcome: 'Approved', count: 2 } },
        ],
        stages_outcome: 'Approved',
      },
    })
    expect((await q('SELECT user_id FROM public.task_assignees WHERE task_id = $1', [task.id])).map((r: any) => r.user_id)).toEqual([P.alice])
    expect(await visibleTo(P.eve, task.id)).toBe(false)
    expect(await visibleTo(P.peer, task.id)).toBe(false)
    await expect(act(task.id, P.eve, 'Approved')).rejects.toThrow()
    const advanced = await respond(task.id, P.alice, 'Approved')
    expect(advanced.status).toBe('waiting')
    expect(await visibleTo(P.eve, task.id)).toBe(true)
    expect(await visibleTo(P.fay, task.id)).toBe(true)
    expect(await visibleTo(P.peer, task.id)).toBe(false)
    expect((await q(`SELECT event_type FROM public.lifecycle_events WHERE task_id = $1 AND event_type = 'task_rule_stage'`, [task.id])).length).toBe(1)
    await act(task.id, P.eve, 'Approved')
    expect(await act(task.id, P.fay, 'Approved')).toMatchObject({ status: 'completed', outcome: 'Approved' })
    // Members (RLS clients) cannot read who takes part or the decision.
    await db.query('BEGIN')
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: P.alice, role: 'authenticated' })])
      await expect(db.query('SELECT 1 FROM public.task_rule_voters LIMIT 1')).rejects.toThrow(/permission denied/)
    } finally {
      await db.query('ROLLBACK')
    }
  })

  it('separation of duties, changes off, and a response after the decision (recorded, not counted)', async () => {
    const { task } = await run({
      assignees: [user(P.starter), user(P.alice), user(P.bob), user(P.carol)],
      task_rules: { groups: [], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2 } }], options: { self_approval: 'blocked', allow_change: false } },
    })
    const [starterSeat] = await q('SELECT excluded FROM public.task_rule_voters WHERE task_id = $1 AND user_id = $2', [task.id, P.starter])
    expect(starterSeat.excluded).toBe(true)
    await expect(act(task.id, P.starter, 'Approved')).rejects.toThrow(/separation of duties/)
    await act(task.id, P.alice, 'Approved')
    await expect(act(task.id, P.alice, 'Rejected')).rejects.toThrow(/cannot be changed/)
    expect(await act(task.id, P.bob, 'Approved')).toMatchObject({ status: 'completed', outcome: 'Approved' })
    await expect(act(task.id, P.carol, 'Rejected')).rejects.toThrow(/already decided \(Approved\): your response was recorded but not counted/)
    const [ignored] = await q(`SELECT metadata FROM public.lifecycle_events WHERE task_id = $1 AND event_type = 'task_response_ignored'`, [task.id])
    expect(ignored.metadata).toMatchObject({ outcome: 'Rejected', reason: 'after_decision' })
    expect((await q('SELECT user_id FROM public.task_responses WHERE task_id = $1 AND user_id = $2', [task.id, P.carol])).length).toBe(0)
  })

  it('a redirected person takes over the redirecting person\'s seat (groups) — inherit', async () => {
    const { task } = await run({
      assignees: [user(P.eve), user(P.fay), user(P.alice)],
      task_rules: { groups: [DIRECTORS], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' } }] },
    })
    // Fay redirects to Gus (not a director): the app swaps the assignee rows, then syncs the rule.
    await q('DELETE FROM public.task_assignees WHERE task_id = $1 AND user_id = $2', [task.id, P.fay])
    await q(`INSERT INTO public.task_assignees (tenant_id, task_id, user_id, role, acceptance_status) VALUES ($1, $2, $3, 'collaborator', 'accepted')`, [T, task.id, P.gus])
    const { syncRuleVoters } = await import('@/lib/tasks/task-rules-sweep')
    await syncRuleVoters(supabase, task.id, { added: [P.gus], removed: [P.fay], redirectedFrom: P.fay })
    const [seat] = await q('SELECT groups, source, stands_for FROM public.task_rule_voters WHERE task_id = $1 AND user_id = $2', [task.id, P.gus])
    expect(seat).toEqual({ groups: ['directors'], source: 'redirect', stands_for: P.fay })
    await act(task.id, P.eve, 'Approved')
    expect(await act(task.id, P.gus, 'Approved')).toMatchObject({ status: 'completed', outcome: 'Approved' })
  })

  it('old completion rules run through the tally function unchanged (all_complete, consensus)', async () => {
    const people = [user(P.alice), user(P.bob), user(P.carol)]
    const all = await run({ assignees: people, completion_rule: 'all_complete' })
    expect((await q('SELECT count(*)::int AS n FROM public.task_rule_voters WHERE task_id = $1', [all.task.id]))[0].n).toBe(0)
    expect((await respond(all.task.id, P.alice, 'Approved')).status).toBe('waiting')
    expect((await respond(all.task.id, P.bob, 'Rejected')).status).toBe('waiting')
    expect((await respond(all.task.id, P.carol, 'Approved')).status).toBe('completed')
    expect(await load(all.task.id)).toMatchObject({ outcome: 'Approved' })
    const consensus = await run({ assignees: people, completion_rule: 'consensus', min_responses: 2 })
    await respond(consensus.task.id, P.alice, 'Rejected')
    expect((await respond(consensus.task.id, P.bob, 'Rejected')).status).toBe('completed')
    expect(await load(consensus.task.id)).toMatchObject({ outcome: 'Rejected' })
  })
})
