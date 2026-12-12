/**
 * Tasks assigned to me that wait for my acceptance are in My tasks
 * (lib/services/home.ts listMyTasks include_pending, the side menu / Home
 * counts), marked "Waiting for you to accept", with Accept / Decline from the
 * list (components/tasks/queued-task-actions respondFromList); the team queue
 * stays out of My tasks; the REST / MCP default is unchanged.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { matchesOr } from './helpers/postgrest-or'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */

const memory = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/services/_shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/_shared')>()
  return { ...actual, serviceRoleClient: async () => memory.db }
})
const taskQueue = vi.hoisted(() => ({ respondToTask: vi.fn(async (..._args: unknown[]) => ({ success: true }) as any) }))
const homeActions = vi.hoisted(() => ({ claimTask: vi.fn(async (..._args: unknown[]) => ({ ok: true }) as any) }))
vi.mock('@/app/actions/task-queue', () => taskQueue)
vi.mock('@/app/actions/home', () => homeActions)

import { getNavCounts, getTaskMetrics, listMyTasks, withAwaitingAcceptance } from '@/lib/services/home'
import { navBadgeCount } from '@/lib/nav-badges'
import { DECLINE_NO_REASON, TaskListStatus, respondFromList } from '@/components/tasks/queued-task-actions'
import { RUN_TASK_PERSON_STATUS_LABEL } from '@/lib/run-tasks'
import type { ServiceContext } from '@/lib/services/context'

const ME = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const TEAM = '33333333-3333-4333-8333-333333333333'
const COLLAB = '55555555-5555-4555-8555-555555555555'
const CANDIDATE = '77777777-7777-4777-8777-777777777777'
const TENANT = '66666666-6666-4666-8666-666666666666'

/** A fake client applying eq / neq / is / in / or and counting heads; rpcs from `rpcs`. */
function fakeDb(tables: Record<string, any[]>, rpcs: Record<string, unknown> = {}) {
  const calls: Array<{ table: string; op: string; args: unknown[] }> = []
  return {
    calls,
    rpc: async (name: string) => ({ data: rpcs[name] ?? null, error: null }),
    from(table: string) {
      const filters: Array<(row: any) => boolean> = []
      let head = false
      let range: [number, number] | null = null
      const api: any = {}
      const record = (op: string, args: unknown[]) => calls.push({ table, op, args })
      for (const op of ['order', 'limit', 'ilike', 'lt', 'lte']) api[op] = (...args: unknown[]) => { record(op, args); return api }
      api.select = (_cols: string, opts?: { head?: boolean }) => { if (opts?.head) head = true; return api }
      api.eq = (f: string, v: unknown) => { record('eq', [f, v]); if (!f.includes('.')) filters.push((r) => r[f] === undefined || r[f] === v); return api }
      api.neq = (f: string, v: unknown) => { record('neq', [f, v]); filters.push((r) => r[f] !== v); return api }
      api.is = (f: string, v: unknown) => { record('is', [f, v]); filters.push((r) => (v === null ? r[f] == null : r[f] === v)); return api }
      api.in = (f: string, vs: unknown[]) => { record('in', [f, vs]); filters.push((r) => vs.includes(r[f])); return api }
      api.or = (expr: string) => { record('or', [expr]); filters.push((r) => matchesOr(r, expr)); return api }
      api.range = (a: number, b: number) => { range = [a, b]; return api }
      const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      api.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null })
      api.then = (resolve: (v: unknown) => unknown) => {
        const all = rows()
        if (head) return resolve({ data: null, count: all.length, error: null })
        return resolve({ data: range ? all.slice(range[0], range[1] + 1) : all, count: all.length, error: null })
      }
      return api
    },
  }
}

const seed = () => ({
  users: [{ id: ME, team_id: null }],
  user_teams: [{ user_id: ME, team_id: TEAM, team: { tenant_id: TENANT } }],
  teams: [{ id: TEAM, tenant_id: TENANT, name: 'Finance' }],
  task_assignees: [
    { task_id: COLLAB, user_id: ME, acceptance_status: 'pending', role: 'collaborator', tenant_id: TENANT },
    { task_id: CANDIDATE, user_id: ME, acceptance_status: 'pending', role: 'candidate', tenant_id: TENANT },
  ],
  tasks: [
    { id: 'mine-open', tenant_id: TENANT, title: 'Mine', status: 'in_progress', assignee_id: ME, acceptance_status: 'accepted', parent_task_id: null, deleted_at: null },
    { id: 'mine-pending', tenant_id: TENANT, title: 'Self review', status: 'todo', assignee_id: ME, acceptance_status: 'pending', parent_task_id: null, deleted_at: null },
    { id: 'team-unclaimed', tenant_id: TENANT, title: 'Team', status: 'todo', assignee_id: null, assigned_team_id: TEAM, acceptance_status: 'pending', parent_task_id: null, deleted_at: null },
    { id: COLLAB, tenant_id: TENANT, title: 'Collab', status: 'todo', assignee_id: OTHER, acceptance_status: 'accepted', parent_task_id: null, deleted_at: null },
    { id: CANDIDATE, tenant_id: TENANT, title: 'AAD claim', status: 'todo', assignee_id: null, acceptance_status: 'pending', parent_task_id: null, deleted_at: null },
    { id: 'mine-done', tenant_id: TENANT, title: 'Done', status: 'completed', assignee_id: ME, acceptance_status: 'pending', parent_task_id: null, deleted_at: null },
  ],
})

function ctx(db: any, permissions = ['tasks.view_own', 'tasks.complete']): ServiceContext {
  return { db, supabase: db, tenantId: TENANT, actorId: ME, permissions: new Set(permissions), authKind: 'session', source: 'ui' } as unknown as ServiceContext
}

beforeEach(() => {
  memory.db = fakeDb(seed(), {
    nav_task_counts: { my_tasks: 1, queue: 2, tracker: 0, unread: 0 },
    home_task_metrics: { open: 1, overdue: 0, sla_breached: 0, completed_30d: 0, queue: 2 },
  })
})

describe('My tasks (include_pending): a direct assignment awaiting acceptance is in it, flagged', () => {
  it('lists mine — pending included, with action accept + awaiting_acceptance — and my pending collaboration; not the team queue', async () => {
    const { tasks, total } = await listMyTasks(ctx(memory.db), { include_pending: true }, { limit: 25, offset: 0 })
    const byId = Object.fromEntries(tasks.map((t) => [t.id, t]))
    expect(Object.keys(byId).sort()).toEqual([COLLAB, 'mine-open', 'mine-pending'].sort())
    expect(total).toBe(3)
    expect(byId['mine-pending']).toMatchObject({ status: 'todo', action: 'accept', awaiting_acceptance: true })
    expect(byId[COLLAB]).toMatchObject({ action: 'accept', awaiting_acceptance: true })
    expect(byId['mine-open'].action).toBeUndefined()
    expect(byId['mine-open'].awaiting_acceptance).toBeUndefined()
    // Team-queue and claim-candidate tasks stay in the queue.
    expect(byId['team-unclaimed']).toBeUndefined()
    expect(byId[CANDIDATE]).toBeUndefined()
  })

  it('the REST / MCP default is unchanged: accepted tasks only', async () => {
    const { tasks } = await listMyTasks(ctx(memory.db), {}, { limit: 25, offset: 0 })
    expect(tasks.map((t) => t.id)).toEqual(['mine-open'])
    expect(memory.db.calls.some((c: any) => c.table === 'tasks' && c.op === 'neq' && c.args[0] === 'acceptance_status')).toBe(true)
  })

  it('the queue (queued_only) still lists what waits for me: to accept and to claim', async () => {
    const { tasks } = await listMyTasks(ctx(memory.db), { queued_only: true }, { limit: 25, offset: 0 })
    const byId = Object.fromEntries(tasks.map((t) => [t.id, t]))
    expect(byId['mine-pending']).toMatchObject({ action: 'accept', awaiting_acceptance: true })
    expect(byId['team-unclaimed']).toMatchObject({ action: 'claim' })
    expect(byId['team-unclaimed'].awaiting_acceptance).toBeUndefined()
    expect(byId['mine-open']).toBeUndefined()
  })
})

describe('counts', () => {
  it('the side menu: my_tasks includes the ones awaiting my acceptance; queue is the team queue', async () => {
    const counts = await getNavCounts(ctx(memory.db))
    // DB: my_tasks 1 (accepted only), queue 2 (= 1 pending direct + 1 team). Awaiting: 1 direct + 1 collaboration.
    expect(counts).toMatchObject({ my_tasks: 3, awaiting: 2, queue: 1 })
    expect(navBadgeCount(counts, '/tasks')).toBe(4)
  })

  it('Home\'s My tasks card: open includes them, awaiting says how many', async () => {
    expect(await getTaskMetrics(ctx(memory.db))).toMatchObject({ open: 3, awaiting: 2, queue: 1 })
  })

  it('withAwaitingAcceptance never goes below zero', () => {
    expect(withAwaitingAcceptance({ my_tasks: 0, queue: 0 }, 'my_tasks', { direct: 2, collab: 0 })).toEqual({ my_tasks: 2, queue: 0, awaiting: 2 })
  })

  it('no tasks.view_own: zeros', async () => {
    expect(await getNavCounts(ctx(memory.db, []))).toMatchObject({ my_tasks: 0, awaiting: 0, queue: 0 })
  })
})

describe('Accept / Decline from the list', () => {
  beforeEach(() => { taskQueue.respondToTask.mockClear(); homeActions.claimTask.mockClear() })

  it('accept → respondToTask(accepted)', async () => {
    expect(await respondFromList({ id: 't1', title: 'Self review' }, 'accept')).toBe('Accepted “Self review”.')
    expect(taskQueue.respondToTask).toHaveBeenCalledWith('t1', 'accepted')
  })

  it('decline with a reason, or without one (the service gets a stated "no reason")', async () => {
    await respondFromList({ id: 't1', title: 'Self review' }, 'decline', '  Not mine ')
    expect(taskQueue.respondToTask).toHaveBeenLastCalledWith('t1', 'rejected', 'Not mine')
    expect(await respondFromList({ id: 't1', title: 'Self review' }, 'decline', '   ')).toBe('Declined “Self review”.')
    expect(taskQueue.respondToTask).toHaveBeenLastCalledWith('t1', 'rejected', DECLINE_NO_REASON)
    expect(DECLINE_NO_REASON.trim().length).toBeGreaterThan(0)
  })

  it('a refused response surfaces the service\'s error', async () => {
    taskQueue.respondToTask.mockResolvedValueOnce({ success: false, error: 'Only the assignee can respond' })
    await expect(respondFromList({ id: 't1', title: 'x' }, 'accept')).rejects.toThrow('Only the assignee can respond')
  })

  it('claim → claimTask', async () => {
    expect(await respondFromList({ id: 't2', title: 'Team' }, 'claim')).toBe('Claimed “Team”.')
    expect(homeActions.claimTask).toHaveBeenCalledWith('t2')
  })
})

describe('the chip and labels', () => {
  it('a task awaiting acceptance shows "Waiting for you to accept"; a team task Queued; others their status', () => {
    expect(renderToStaticMarkup(createElement(TaskListStatus, { status: 'todo', action: 'accept' }))).toContain('Waiting for you to accept')
    expect(renderToStaticMarkup(createElement(TaskListStatus, { status: 'todo', action: 'claim' }))).toContain('Queued')
    expect(renderToStaticMarkup(createElement(TaskListStatus, { status: 'in_progress', action: null }))).toContain('In progress')
  })

  it('the run panel says "Waiting to accept" (the status value stays queued)', () => {
    expect(RUN_TASK_PERSON_STATUS_LABEL.queued).toBe('Waiting to accept')
  })
})
