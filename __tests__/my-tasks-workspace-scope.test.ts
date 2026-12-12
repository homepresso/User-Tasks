/**
 * B3: My tasks (and its team / collaborator lookups) only ever list the
 * current workspace's tasks — even when users.current_tenant_id is NULL (the
 * retired "All organizations" view) and RLS would span every member
 * workspace. Side-menu "Open tasks" pins and recent apps are per workspace;
 * the switcher has no combined entry.
 */
import { describe, expect, it } from 'vitest'
import { runUiRead } from '@/lib/services/ui-reads'
import type { ServiceContext } from '@/lib/services/context'
import { migrateAppState, openTasksFor, withOpenTask, withoutOpenTask } from '@/stores/app-store'
import { resolvedWorkspaceId, switcherLabel, workspaceMenuEntries } from '@/lib/workspace-memberships'
import { recentAppsKey } from '@/components/apps/use-apps'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake client rows */

const ME = '11111111-1111-4111-8111-111111111111'
const TEAM_A = '33333333-3333-4333-8333-333333333333'
const TEAM_B = '33333333-3333-4333-8333-333333333334'
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const COLLAB_B = '55555555-5555-4555-8555-555555555555'

/** RLS-like fake: rows of every member workspace are readable; only explicit eq filters narrow. */
function fakeDb(tables: Record<string, any[]>) {
  const calls: Array<{ table: string; op: string; args: unknown[] }> = []
  return {
    calls,
    from(table: string) {
      const filters: Array<(row: any) => boolean> = []
      const api: any = {}
      const record = (op: string, args: unknown[]) => calls.push({ table, op, args })
      for (const op of ['select', 'order', 'limit', 'or', 'ilike', 'lt', 'lte', 'is', 'neq']) {
        api[op] = (...args: unknown[]) => { record(op, args); return api }
      }
      api.eq = (field: string, value: unknown) => {
        record('eq', [field, value])
        if (field === 'team.tenant_id') filters.push((row) => row.team?.tenant_id === value)
        else filters.push((row) => row[field] === value)
        return api
      }
      api.in = (field: string, values: unknown[]) => { record('in', [field, values]); filters.push((row) => values.includes(row[field])); return api }
      const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      api.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null })
      api.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows(), error: null })
      return api
    },
  }
}

const seed = () => ({
  // The retired combined view: no current workspace stored.
  users: [{ id: ME, current_tenant_id: null, tenant_id: A, team_id: TEAM_B }],
  teams: [{ id: TEAM_A, tenant_id: A }, { id: TEAM_B, tenant_id: B }],
  user_teams: [{ user_id: ME, team_id: TEAM_A, team: { tenant_id: A } }, { user_id: ME, team_id: TEAM_B, team: { tenant_id: B } }],
  task_assignees: [{ task_id: COLLAB_B, user_id: ME, acceptance_status: 'pending', tenant_id: B, role: 'collaborator' }],
  tasks: [
    { id: 'a-mine', tenant_id: A, title: 'A mine', status: 'todo', assignee_id: ME, acceptance_status: 'accepted', parent_task_id: null, deleted_at: null },
    { id: 'b-mine', tenant_id: B, title: 'B mine', status: 'todo', assignee_id: ME, acceptance_status: 'accepted', parent_task_id: null, deleted_at: null },
    { id: 'b-team', tenant_id: B, title: 'B team', status: 'todo', assignee_id: null, assigned_team_id: TEAM_B, acceptance_status: 'accepted', parent_task_id: null, deleted_at: null },
    { id: COLLAB_B, tenant_id: B, title: 'B collab', status: 'todo', assignee_id: 'x', acceptance_status: 'accepted', parent_task_id: null, deleted_at: null },
  ],
})

const ctx = (db: any, tenantId = A): ServiceContext =>
  ({ db, supabase: db, tenantId, actorId: ME, permissions: new Set(['tasks.view_own', 'tasks.view_all']), authKind: 'session', source: 'ui' }) as ServiceContext

describe('My tasks: current workspace only', () => {
  it('a NULL current workspace never widens the list: only the context workspace is listed', async () => {
    const db = fakeDb(seed())
    const result: any = await runUiRead(ctx(db), { name: 'tasks.list', args: { mine: true } })
    expect(result.ok).toBe(true)
    expect((result.data as any[]).map((r) => r.id)).toEqual(['a-mine'])
    // The team (incl. the legacy users.team_id of another workspace) and collaborator lookups are scoped too.
    const or = String(db.calls.find((c) => c.table === 'tasks' && c.op === 'or')?.args[0])
    expect(or).not.toContain(TEAM_B)
    expect(or).not.toContain(COLLAB_B)
    expect(db.calls.some((c) => c.table === 'task_assignees' && c.op === 'eq' && c.args[0] === 'tenant_id' && c.args[1] === A)).toBe(true)
  })

  it('the other workspace lists its own tasks once it is the current one', async () => {
    const result: any = await runUiRead(ctx(fakeDb(seed()), B), { name: 'tasks.list', args: { mine: true } })
    expect((result.data as any[]).map((r) => r.id).sort()).toEqual([COLLAB_B, 'b-mine', 'b-team'].sort())
  })

  it('asking for another workspace returns nothing (mine and the plain list)', async () => {
    for (const mine of [true, false]) {
      const result: any = await runUiRead(ctx(fakeDb(seed())), { name: 'tasks.list', args: { mine, tenantId: B } })
      expect(result.data).toEqual([])
    }
  })

  it('the plain list filters by the context workspace', async () => {
    const db = fakeDb(seed())
    const result: any = await runUiRead(ctx(db), { name: 'tasks.list', args: {} })
    expect((result.data as any[]).every((r) => r.tenant_id === A)).toBe(true)
  })
})

describe('workspace switcher without "All organizations"', () => {
  const m = (id: string, name: string, isHome = false) => ({ id: `m-${id}`, tenant: { id, name, slug: id, branding: {} }, is_home: isHome }) as any
  const memberships = [m(A, 'Northwind', true), m(B, 'Acme')]

  it('lists the workspaces only; a NULL current workspace resolves to home', () => {
    const entries = workspaceMenuEntries(memberships, null)
    expect(entries.map((e) => e.name)).toEqual(['Northwind', 'Acme'])
    expect(entries.map((e) => e.current)).toEqual([true, false])
    expect(resolvedWorkspaceId(memberships, null)).toBe(A)
    expect(switcherLabel(memberships, null)).toMatchObject({ kind: 'workspace', membership: { tenant: { id: A } } })
    expect(workspaceMenuEntries(memberships, B).map((e) => e.current)).toEqual([false, true])
  })
})

describe('per-workspace pins', () => {
  it('"Open tasks" pins are listed for their own workspace only', () => {
    let pins = withOpenTask({}, A, { id: 't1', title: 'A task' })
    pins = withOpenTask(pins, B, { id: 't2', title: 'B task' })
    expect(openTasksFor(pins, A).map((t) => t.id)).toEqual(['t1'])
    expect(openTasksFor(pins, B).map((t) => t.id)).toEqual(['t2'])
    expect(openTasksFor(pins, null)).toEqual([])
    pins = withoutOpenTask(pins, 't2')
    expect(openTasksFor(pins, B)).toEqual([])
    // Capped at 6, most recent first, deduped.
    for (let i = 0; i < 8; i++) pins = withOpenTask(pins, A, { id: `x${i}`, title: `X${i}` })
    pins = withOpenTask(pins, A, { id: 'x5', title: 'X5' })
    expect(openTasksFor(pins, A).map((t) => t.id)).toEqual(['x5', 'x7', 'x6', 'x4', 'x3', 'x2'])
  })

  it('the old unkeyed pins are dropped by the v5 migration (other state kept)', () => {
    const migrated = migrateAppState({ openTasks: [{ id: 'old', title: 'Old' }], sidebarCollapsed: true, taskFilters: { status: ['queued'] } }, 4)
    expect(migrated.openTasks).toBeUndefined()
    expect(migrated.openTasksByWorkspace).toEqual({})
    expect(migrated.sidebarCollapsed).toBe(true)
  })

  it('recent apps are keyed per person and workspace', () => {
    expect(recentAppsKey('u1', A)).not.toBe(recentAppsKey('u1', B))
    expect(recentAppsKey('u1', A)).not.toBe('ut:apps:recent:u1')
  })
})
