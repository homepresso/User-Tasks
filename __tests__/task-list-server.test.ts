/**
 * The task list view on the server (lib/services/task-list-query.ts) through
 * the app task_list widget's read (lib/services/app-task-list.ts, via
 * widgetData) and Home's My tasks (lib/services/home.ts listMyTasks),
 * evaluated against an in-memory PostgREST stand-in that applies `or()`:
 *  - each filter, the search, every sort field, "Load more" pages;
 *  - the widget's defaults vs. the viewer's choices (allow_* off: ignored);
 *  - visibility is never widened: filters naming tasks outside the viewer's
 *    reach (another person's, another team's, another workspace's, deleted)
 *    return nothing more.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- seeded rows */
import { describe, expect, it } from 'vitest'
import { createEvalDb } from './fixtures/postgrest-eval'
import type { ServiceContext } from '@/lib/services/context'
import { widgetData } from '@/lib/services/app-widgets'
import { effectiveTaskView, taskListRows } from '@/lib/services/app-task-list'
import { listMyTasks } from '@/lib/services/home'
import { shortIdClause, taskSearchClause, withRunCondition } from '@/lib/services/task-list-query'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { IN_PROGRESS_STATUSES } from '@/lib/tasks/list-query'

const T = 'aaaaaaaa-0000-4000-8000-000000000001'
const T2 = 'aaaaaaaa-0000-4000-8000-000000000002'
const ME = 'bbbbbbbb-0000-4000-8000-000000000001'
const OTHER = 'bbbbbbbb-0000-4000-8000-000000000002'
const TEAM = 'cccccccc-0000-4000-8000-000000000001'
const TEAM2 = 'cccccccc-0000-4000-8000-000000000002'
const WF1 = 'dddddddd-0000-4000-8000-000000000001'
const WF2 = 'dddddddd-0000-4000-8000-000000000002'
const R1 = 'eeeeeeee-0000-4000-8000-000000000001'
const R2 = 'eeeeeeee-0000-4000-8000-000000000002'
const FORM = 'ffffffff-0000-4000-8000-000000000001'
const tid = (n: number) => `${String(n).padStart(8, '1')}-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`

const NOW = Date.now()
const day = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

const base = { tenant_id: T, deleted_at: null, parent_task_id: null, acceptance_status: 'not_required', tags: [], metadata: {}, description: null, workflow_step_id: null, event_id: null, accepted_at: null }
const TASKS = [
  { ...base, id: tid(1), title: 'Approve expense report', status: 'todo', priority: 'high', assignee_id: ME, assigned_team_id: null, workflow_id: WF1, workflow_run_id: R1, due_date: iso(NOW - day), created_at: '2026-11-01T10:00:00Z', updated_at: '2026-11-20T10:00:00Z', metadata: { form_ref: { form_id: FORM } } },
  { ...base, id: tid(2), title: 'Set up account', status: 'in_progress', priority: 'low', assignee_id: ME, assigned_team_id: null, workflow_id: WF2, workflow_run_id: R2, due_date: iso(NOW + 2 * 3_600_000), created_at: '2026-11-05T10:00:00Z', updated_at: '2026-11-25T10:00:00Z', description: '<p>New laptop for Dana</p>' },
  { ...base, id: tid(3), title: 'Archive files', status: 'completed', priority: 'medium', assignee_id: ME, assigned_team_id: null, workflow_id: null, workflow_run_id: null, due_date: null, created_at: '2026-10-01T10:00:00Z', updated_at: '2026-10-02T10:00:00Z' },
  { ...base, id: tid(4), title: 'Review contract', status: 'todo', priority: 'critical', assignee_id: null, assigned_team_id: TEAM, workflow_id: WF1, workflow_run_id: null, due_date: iso(NOW + 6 * day), created_at: '2026-11-10T10:00:00Z', updated_at: '2026-11-10T10:00:00Z' },
  { ...base, id: tid(5), title: 'Approve other expense', status: 'todo', priority: 'high', assignee_id: OTHER, assigned_team_id: null, workflow_id: WF1, workflow_run_id: R1, due_date: iso(NOW - day), created_at: '2026-11-02T10:00:00Z', updated_at: '2026-11-02T10:00:00Z' },
  { ...base, id: tid(6), title: 'Other team review', status: 'todo', priority: 'high', assignee_id: null, assigned_team_id: TEAM2, workflow_id: WF1, workflow_run_id: null, due_date: null, created_at: '2026-11-03T10:00:00Z', updated_at: '2026-11-03T10:00:00Z' },
  { ...base, id: tid(7), tenant_id: T2, title: 'Approve expense elsewhere', status: 'todo', priority: 'high', assignee_id: ME, assigned_team_id: null, workflow_id: WF1, workflow_run_id: R1, due_date: null, created_at: '2026-11-03T10:00:00Z', updated_at: '2026-11-03T10:00:00Z' },
  { ...base, id: tid(8), title: 'Deleted expense', status: 'blocked', priority: 'none', assignee_id: ME, assigned_team_id: null, workflow_id: WF1, workflow_run_id: R1, due_date: null, created_at: '2026-11-04T10:00:00Z', updated_at: '2026-11-04T10:00:00Z', deleted_at: '2026-11-05T00:00:00Z' },
  { ...base, id: tid(9), title: 'Blocked by vendor', status: 'blocked', priority: 'none', assignee_id: ME, assigned_team_id: null, workflow_id: null, workflow_run_id: null, due_date: null, created_at: '2026-11-15T10:00:00Z', updated_at: '2026-11-30T10:00:00Z' },
]

function seed() {
  return createEvalDb({
    tasks: TASKS,
    users: [{ id: ME, display_name: 'Morgan Lee', email: 'morgan@example.com', team_id: null }, { id: OTHER, display_name: 'Avery Kim', email: 'avery@example.com', team_id: null }],
    user_teams: [{ user_id: ME, team_id: TEAM, team: { tenant_id: T } }],
    teams: [{ id: TEAM, tenant_id: T, name: 'Finance' }, { id: TEAM2, tenant_id: T, name: 'Legal' }],
    workflows: [{ id: WF1, tenant_id: T, name: 'Expense approval' }, { id: WF2, tenant_id: T, name: 'Onboarding' }],
    forms: [{ id: FORM, tenant_id: T, name: 'Expense form' }],
    workflow_runs: [
      { id: R1, tenant_id: T, workflow_id: WF1, sla_status: 'breached', started_by: ME, started_at: '2026-11-01T00:00:00Z', variables: { ticket_id: 'T-1', amount: 250, region: 'North' } },
      { id: R2, tenant_id: T, workflow_id: WF2, sla_status: 'on_track', started_by: ME, started_at: '2026-11-05T00:00:00Z', variables: { ticket_id: 'T-2', amount: 50 } },
    ],
  }, { enums: { status: ['draft', 'todo', 'in_progress', 'blocked', 'completed', 'cancelled'], priority: ['critical', 'high', 'medium', 'low', 'none'] } })
}

function ctxFor(db: any, perms: string[], actor = ME): ServiceContext {
  return { db, supabase: db, tenantId: T, actorId: actor, permissions: new Set(perms), authKind: 'api_key', source: 'api' } as unknown as ServiceContext
}
const VIEWER = ['tasks.view_own', 'tasks.complete']
const ADMIN = ['tasks.view_own', 'tasks.view_all', 'tasks.complete', 'team.view_members']

const config = (c: Record<string, unknown> = {}) => WIDGET_CONFIG_SCHEMAS.task_list.parse(c) as any
async function read(c: Record<string, unknown>, task?: unknown, opts: { perms?: string[]; page?: number } = {}) {
  const db = seed()
  const data: any = await widgetData(ctxFor(db, opts.perms ?? ADMIN), 'task_list', config(c), { params: { task, page: opts.page } as any, filters: {}, role: 'viewer', widgetKey: 'k', preview: false })
  return { data, ids: (data.tasks as any[]).map((t) => t.id), db }
}
const all = { scope: 'all', status: 'all', limit: 50 }

describe('visibility first', () => {
  it('a viewer without tasks.view_all sees their own and their teams’ tasks, of this workspace, not deleted', async () => {
    const { ids } = await read(all, undefined, { perms: VIEWER })
    expect(ids.sort()).toEqual([tid(1), tid(2), tid(3), tid(4), tid(9)].sort())
  })
  it('filters never widen it: another person, another team, another workspace’s run, search for hidden titles', async () => {
    const hidden = new Set([tid(5), tid(6), tid(7), tid(8)])
    const cases: unknown[] = [
      { filters: { assignee: OTHER } },
      { filters: { team: TEAM2 } },
      { filters: { claimed: 'unclaimed' } },
      { filters: { workflow_id: WF1 } },
      { filters: { sla_breached: true } },
      { filters: { conditions: [{ variable: 'ticket_id', op: 'equals', value: 'T-1' }] } },
      { search: 'expense' },
      { search: 'Avery' },
      { search: tid(5) },
      { filters: { status: ['todo', 'in_progress', 'blocked', 'completed', 'cancelled', 'draft'] } },
    ]
    for (const task of cases) {
      const { ids } = await read(all, task, { perms: VIEWER })
      expect(ids.filter((id: string) => hidden.has(id)), JSON.stringify(task)).toEqual([])
    }
    expect((await read(all, { filters: { assignee: OTHER } }, { perms: VIEWER })).ids).toEqual([])
    expect((await read(all, { filters: { team: TEAM2 } }, { perms: VIEWER })).ids).toEqual([])
  })
  it('scope mine stays mine whatever the filters say', async () => {
    const { ids } = await read({ scope: 'mine', status: 'all', limit: 50 }, { filters: { claimed: 'unclaimed' } })
    expect(ids).toEqual([])
  })
})

describe('each filter', () => {
  const ids = async (filters: Record<string, unknown>) => (await read(all, { filters, tz: 'UTC' })).ids.sort()
  it('status (replaces the widget’s status input) and the In progress default', async () => {
    expect(await ids({ status: ['completed'] })).toEqual([tid(3)])
    expect(await ids({ status: [...IN_PROGRESS_STATUSES] })).toEqual([tid(1), tid(2), tid(4), tid(5), tid(6), tid(9)].sort())
    // A widget with status "open": the panel status still decides.
    expect((await read({ ...all, status: 'open' }, { filters: { status: ['completed'] } })).ids).toEqual([tid(3)])
  })
  it('priority', async () => {
    expect(await ids({ priority: ['critical', 'low'] })).toEqual([tid(2), tid(4)])
  })
  it('due: overdue, today, this week, none, range', async () => {
    expect(await ids({ due: 'overdue' })).toEqual([tid(1), tid(5)])
    expect(await ids({ due: 'none' })).toEqual([tid(3), tid(6), tid(9)])
    const today = await ids({ due: 'today' })
    expect(today).toContain(tid(2))
    expect(today).not.toContain(tid(4))
    expect(await ids({ due: 'range', due_from: new Date(NOW + 5 * day).toISOString().slice(0, 10), due_to: new Date(NOW + 7 * day).toISOString().slice(0, 10) })).toEqual([tid(4)])
    const week = await ids({ due: 'this_week' })
    expect(week).not.toContain(tid(3))
  })
  it('created range (inclusive dates)', async () => {
    expect(await ids({ created_from: '2026-11-05', created_to: '2026-11-10' })).toEqual([tid(2), tid(4)])
  })
  it('assignee (me / a person), team (my teams / a team), claimed / unclaimed', async () => {
    expect(await ids({ assignee: 'me' })).toEqual([tid(1), tid(2), tid(3), tid(9)])
    expect(await ids({ assignee: OTHER })).toEqual([tid(5)])
    expect(await ids({ team: 'my_teams' })).toEqual([tid(4)])
    expect(await ids({ team: TEAM2 })).toEqual([tid(6)])
    expect(await ids({ claimed: 'unclaimed' })).toEqual([tid(4), tid(6)])
    expect((await ids({ claimed: 'claimed' })).includes(tid(4))).toBe(false)
  })
  it('workflow, form', async () => {
    expect(await ids({ workflow_id: WF2 })).toEqual([tid(2)])
    expect(await ids({ form_id: FORM })).toEqual([tid(1)])
  })
  it('SLA breached: tasks of runs past their SLA', async () => {
    expect(await ids({ sla_breached: true })).toEqual([tid(1), tid(5)])
  })
  it('run variable conditions: text and numeric operators, empty / not empty, all together', async () => {
    expect(await ids({ conditions: [{ variable: 'ticket_id', op: 'equals', value: 'T-2' }] })).toEqual([tid(2)])
    expect(await ids({ conditions: [{ variable: 'amount', op: 'gt', value: '100' }] })).toEqual([tid(1), tid(5)])
    expect(await ids({ conditions: [{ variable: 'amount', op: 'lte', value: '50' }] })).toEqual([tid(2)])
    expect(await ids({ conditions: [{ variable: 'region', op: 'is_empty' }] })).toEqual([tid(2)])
    expect(await ids({ conditions: [{ variable: 'region', op: 'not_empty' }] })).toEqual([tid(1), tid(5)])
    expect(await ids({ conditions: [{ variable: 'ticket_id', op: 'starts_with', value: 'T-' }, { variable: 'amount', op: 'lt', value: '100' }] })).toEqual([tid(2)])
    expect(await ids({ conditions: [{ variable: 'ticket_id', op: 'not_equals', value: 'T-1' }] })).toEqual([tid(2)])
    expect(await ids({ conditions: [{ variable: 'missing', op: 'equals', value: 'x' }] })).toEqual([])
  })
  it('filters combine (AND)', async () => {
    expect(await ids({ status: ['todo'], priority: ['high'], assignee: 'me' })).toEqual([tid(1)])
  })
  it('a record’s run variable (run_variable / run_value) and the run filters intersect', async () => {
    const { ids: got } = await read({ ...all, run_variable: 'ticket_id', run_value: 'T-1' }, { filters: { conditions: [{ variable: 'amount', op: 'lt', value: '100' }] } })
    expect(got).toEqual([])
    const { ids: one } = await read({ ...all, run_variable: 'ticket_id', run_value: 'T-1' }, { filters: { assignee: 'me' } })
    expect(one).toEqual([tid(1)])
  })
  it('chip names come back for the ids the filters name (people only with View members)', async () => {
    const { data } = await read(all, { filters: { workflow_id: WF1, team: TEAM, assignee: OTHER, form_id: FORM } })
    expect(data.filter_labels).toEqual({ [WF1]: 'Expense approval', [TEAM]: 'Finance', [OTHER]: 'Avery Kim', [FORM]: 'Expense form' })
    const { data: viewer } = await read(all, { filters: { assignee: OTHER } }, { perms: VIEWER })
    expect(viewer.filter_labels).toEqual({})
  })
})

describe('search', () => {
  const ids = async (search: string) => (await read(all, { search })).ids.sort()
  it('title, description, process name, assignee name / e-mail, the task id (full or its first 8 characters)', async () => {
    expect(await ids('contract')).toEqual([tid(4)])
    expect(await ids('laptop')).toEqual([tid(2)])
    expect(await ids('onboarding')).toEqual([tid(2)])
    expect(await ids('avery')).toEqual([tid(5)])
    expect(await ids('morgan@example')).toEqual([tid(1), tid(2), tid(3), tid(9)])
    expect(await ids(tid(9))).toEqual([tid(9)])
    expect(await ids(`#${tid(4).slice(0, 8)}`)).toEqual([tid(4)])
  })
  it('the clause builders', async () => {
    expect(shortIdClause('#1a2B3c4d')).toBe('and(id.gte.1a2b3c4d-0000-0000-0000-000000000000,id.lte.1a2b3c4d-ffff-ffff-ffff-ffffffffffff)')
    expect(shortIdClause('report')).toBeNull()
    expect(await taskSearchClause(seed() as any, T, '  ')).toBeNull()
    // The tasks search (requester names, no description) reuses it.
    const clause = await taskSearchClause(seed() as any, T, 'avery', { description: false, people: ['assigner'] })
    expect(clause).toBe(`title.ilike.%avery%,assigner_id.in.(${OTHER})`)
    const q = { calls: [] as unknown[], eq(...a: unknown[]) { this.calls.push(['eq', ...a]); return this } }
    expect(withRunCondition(q, { variable: 'amount', op: 'gt', value: '5' })).toBeNull()
  })
})

describe('sort', () => {
  const order = async (field: string, dir: 'asc' | 'desc', extra: Record<string, unknown> = {}) =>
    (await read({ ...all, ...extra }, { sort: { field, dir }, filters: { assignee: 'me' } })).ids
  it('due date: soonest first, no due date last both ways', async () => {
    const asc = await order('due', 'asc')
    expect(asc.slice(0, 2)).toEqual([tid(1), tid(2)])
    const desc = await order('due', 'desc')
    expect(desc.slice(0, 2)).toEqual([tid(2), tid(1)])
    expect(desc.slice(2).sort()).toEqual([tid(3), tid(9)].sort())
  })
  it('priority (highest first), status (enum order), title, created, updated', async () => {
    expect(await order('priority', 'asc')).toEqual([tid(1), tid(3), tid(2), tid(9)])
    expect(await order('priority', 'desc')).toEqual([tid(9), tid(2), tid(3), tid(1)])
    expect(await order('status', 'asc')).toEqual([tid(1), tid(2), tid(9), tid(3)])
    expect(await order('title', 'asc')).toEqual([tid(1), tid(3), tid(9), tid(2)])
    expect(await order('created', 'desc')).toEqual([tid(9), tid(2), tid(1), tid(3)])
    expect(await order('updated', 'asc')).toEqual([tid(3), tid(1), tid(2), tid(9)])
  })
  it('process name and assignee name (to-one embeds; empty last)', async () => {
    const wf = (await read(all, { sort: { field: 'workflow', dir: 'asc' }, filters: { status: ['todo', 'in_progress'] } })).ids
    expect(wf.slice(0, 4).every((id: string) => [tid(1), tid(4), tid(5), tid(6)].includes(id))).toBe(true)
    expect(wf[4]).toBe(tid(2))
    const people = (await read(all, { sort: { field: 'assignee', dir: 'asc' }, filters: { status: ['todo'] } })).ids
    expect(people[0]).toBe(tid(5)) // Avery
    expect(people[1]).toBe(tid(1)) // Morgan
    expect(people.slice(2).sort()).toEqual([tid(4), tid(6)].sort()) // unassigned last
  })
  it('the widget’s default sort applies until the viewer picks one (and always with allow_sort off)', async () => {
    const def = (await read({ ...all, sort: { field: 'title', dir: 'desc' } }, { filters: { assignee: 'me' } })).ids
    expect(def).toEqual([tid(2), tid(9), tid(3), tid(1)])
    const locked = (await read({ ...all, sort: { field: 'title', dir: 'desc' }, allow_sort: false }, { sort: { field: 'title', dir: 'asc' }, filters: { assignee: 'me' } })).ids
    expect(locked).toEqual(def)
  })
})

describe('defaults and allow_* toggles', () => {
  it('the widget’s default filters apply until the viewer sends theirs; an empty set clears them', async () => {
    const c = { ...all, filters: { status: ['completed'] } }
    expect((await read(c)).ids).toEqual([tid(3)])
    expect((await read(c, { filters: {} })).ids.length).toBe(7)
  })
  it('allow_filter / allow_search off: what the browser sends is ignored', async () => {
    expect((await read({ ...all, filters: { status: ['completed'] }, allow_filter: false }, { filters: {} })).ids).toEqual([tid(3)])
    expect((await read({ ...all, allow_search: false }, { search: 'contract' })).ids.length).toBe(7)
    expect(effectiveTaskView({ allow_filter: false, allow_sort: true, allow_search: true, filters: { priority: ['low'] } }, { filters: { priority: ['high'] }, search: ' x ' })).toEqual({ filters: { priority: ['low'] }, sort: null, search: 'x' })
    expect(effectiveTaskView({ allow_filter: true, allow_sort: true, allow_search: true }, 'junk')).toEqual({ filters: {}, sort: null })
  })
})

describe('pagination', () => {
  it('page_size (else limit) rows per page; "Load more" pages add up; has_more; capped', async () => {
    const first = await read({ ...all, page_size: 3 }, { sort: { field: 'created', dir: 'asc' } })
    expect(first.ids).toHaveLength(3)
    expect(first.data).toMatchObject({ total: 7, has_more: true, page_size: 3 })
    const second = await read({ ...all, page_size: 3 }, { sort: { field: 'created', dir: 'asc' } }, { page: 1 })
    expect(second.ids).toHaveLength(6)
    expect(second.ids.slice(0, 3)).toEqual(first.ids)
    const last = await read({ ...all, page_size: 3 }, { sort: { field: 'created', dir: 'asc' } }, { page: 2 })
    expect(last.ids).toHaveLength(7)
    expect(last.data.has_more).toBe(false)
    const legacy = await read({ scope: 'all', status: 'all', limit: 2 })
    expect(legacy.ids).toHaveLength(2)
    expect(taskListRows({ limit: 10, page_size: 100 }, 9)).toEqual({ size: 100, want: 500 })
    expect(taskListRows({ limit: 5, page_size: null }, undefined)).toEqual({ size: 5, want: 5 })
  })
})

describe('Home My tasks', () => {
  const home = async (view: any, input: Record<string, unknown> = {}) => {
    const db = seed()
    return listMyTasks(ctxFor(db, ADMIN), { include_queued: true, view, ...input }, { limit: 25, offset: 0 })
  }
  it('without a view: open tasks only (the old default); with the In progress status filter: the same set; cleared: completed too', async () => {
    const plain = (await home(null)).tasks.map((t) => t.id).sort()
    const inProgress = (await home({ filters: { status: [...IN_PROGRESS_STATUSES] } })).tasks.map((t) => t.id).sort()
    expect(inProgress).toEqual(plain)
    expect(plain).not.toContain(tid(3))
    expect((await home({ filters: {} }, { include_closed: true })).tasks.map((t) => t.id)).toContain(tid(3))
    expect((await home({ filters: { status: ['completed'] } })).tasks.map((t) => t.id)).toEqual([tid(3)])
  })
  it('search, filters and sort narrow the person’s own list only', async () => {
    expect((await home({ search: 'laptop' })).tasks.map((t) => t.id)).toEqual([tid(2)])
    expect((await home({ filters: { assignee: OTHER } })).tasks).toEqual([])
    expect((await home({ search: 'Avery' })).tasks).toEqual([])
    expect((await home({ sort: { field: 'title', dir: 'asc' }, filters: { status: ['todo', 'in_progress', 'blocked'] } })).tasks.map((t) => t.title))
      .toEqual(['Approve expense report', 'Blocked by vendor', 'Review contract', 'Set up account'])
    const labeled = await home({ filters: { workflow_id: WF1 } })
    expect(labeled.filter_labels).toEqual({ [WF1]: 'Expense approval' })
  })
})
