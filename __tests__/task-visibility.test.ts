/**
 * TASK VISIBILITY in the app (lib/task-authz.ts; the database side is
 * __tests__/task-read-scope-db.test.ts): canViewTask, hasTaskOversight and
 * filterVisibleTaskIds, and the service-role reads that apply the rule on
 * someone's behalf — global search through a user-bound credential.
 */
import { describe, expect, it, vi } from 'vitest'

/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */

const hoisted = vi.hoisted(() => ({ admin: null as any }))
vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig() as object), serviceRoleClient: async () => hoisted.admin }))

import { canViewTask, filterVisibleTaskIds, hasTaskOversight } from '@/lib/task-authz'
import * as search from '@/lib/services/search'
import type { ServiceContext } from '@/lib/services/context'
import { createMemorySupabase } from './fixtures/supabase-memory'

const T = 'ta'
const memberPerms = new Set(['tasks.view_own', 'tasks.complete'])

function db(rpc?: (name: string, args: any) => any) {
  const client: any = createMemorySupabase({
    tasks: [
      { id: 'own', tenant_id: T, title: 'My task', assignee_id: 'amy', deleted_at: null, status: 'todo' },
      { id: 'peer', tenant_id: T, title: 'Peer task', assignee_id: 'ben', deleted_at: null, status: 'todo' },
      { id: 'claimed', tenant_id: T, title: 'Claimed team task', assignee_id: 'ben', assigned_team_id: 'team-1', deleted_at: null, status: 'todo' },
    ],
    task_assignees: [],
    user_teams: [{ team_id: 'team-1', user_id: 'amy' }],
    user_memberships: [
      { tenant_id: T, user_id: 'amy', manager_user_id: 'mia', is_active: true },
      { tenant_id: T, user_id: 'ben', manager_user_id: 'mia', is_active: true },
      { tenant_id: T, user_id: 'mia', manager_user_id: null, is_active: true },
    ],
    object_permissions: [],
    user_roles: [],
    teams: [{ id: 'team-1', tenant_id: T }],
    task_viewers: [],
  })
  if (rpc) client.rpc = vi.fn(async (name: string, args: any) => rpc(name, args))
  return client
}

describe('hasTaskOversight', () => {
  it('tasks.view_all, tasks.manage_queue or tasks.complete_any — or an unrestricted context', () => {
    expect(hasTaskOversight(null)).toBe(true)
    for (const p of ['tasks.view_all', 'tasks.manage_queue', 'tasks.complete_any']) expect(hasTaskOversight(new Set([p]))).toBe(true)
    expect(hasTaskOversight(memberPerms)).toBe(false)
  })
})

describe('canViewTask', () => {
  const view = (actorId: string, taskId: string, permissions: ReadonlySet<string> | null = memberPerms) =>
    canViewTask(db(), { tenantId: T, taskId, actorId, permissions })

  it('a peer (same manager, not on the task) cannot see the task', async () => {
    await expect(view('amy', 'peer')).resolves.toBe(false)
  })

  it('the assignee and their manager can', async () => {
    await expect(view('amy', 'own')).resolves.toBe(true)
    await expect(view('mia', 'peer')).resolves.toBe(true)
  })

  it('a member of the assigned team can, even when someone claimed it', async () => {
    await expect(view('amy', 'claimed')).resolves.toBe(true)
  })

  it('task oversight sees every task (manage_queue and complete_any too)', async () => {
    await expect(view('amy', 'peer', new Set(['tasks.manage_queue']))).resolves.toBe(true)
    await expect(view('amy', 'peer', new Set(['tasks.complete_any']))).resolves.toBe(true)
  })
})

describe('filterVisibleTaskIds', () => {
  it('asks task_visible_ids once for a person without oversight and keeps only what it returns', async () => {
    const client = db(() => ({ data: ['own'], error: null }))
    const out = await filterVisibleTaskIds(client, { userId: 'amy', permissions: memberPerms, taskIds: ['own', 'peer', 'own'] })
    expect([...out]).toEqual(['own'])
    expect(client.rpc).toHaveBeenCalledTimes(1)
    expect(client.rpc).toHaveBeenCalledWith('task_visible_ids', { p_user_id: 'amy', p_task_ids: ['own', 'peer'] })
  })

  it('accepts row-shaped results', async () => {
    const client = db(() => ({ data: [{ task_visible_ids: 'peer' }], error: null }))
    expect([...await filterVisibleTaskIds(client, { userId: 'mia', permissions: memberPerms, taskIds: ['peer'] })]).toEqual(['peer'])
  })

  it('fails closed on a database error', async () => {
    const client = db(() => ({ data: null, error: { message: 'boom' } }))
    expect((await filterVisibleTaskIds(client, { userId: 'amy', permissions: memberPerms, taskIds: ['own'] })).size).toBe(0)
  })

  it('oversight holders and credentials with no person keep every id, without a query', async () => {
    const client = db(() => { throw new Error('not called') })
    expect([...await filterVisibleTaskIds(client, { userId: 'amy', permissions: new Set(['tasks.view_all']), taskIds: ['own', 'peer'] })]).toEqual(['own', 'peer'])
    expect([...await filterVisibleTaskIds(client, { userId: null, permissions: memberPerms, taskIds: ['peer'] })]).toEqual(['peer'])
    expect(client.rpc).not.toHaveBeenCalled()
  })
})

describe('global search: task hits through a user-bound credential follow the rule', () => {
  const ctx = (over: Partial<ServiceContext>): ServiceContext => ({
    tenantId: T, actorId: 'amy', permissions: new Set(['tasks.view_own']), authKind: 'api_key', source: 'api', ...over,
  } as ServiceContext)

  it('an API key acting for a member finds their own task, not the peer\'s', async () => {
    const client = db((name, args) => ({ data: name === 'task_visible_ids' ? args.p_task_ids.filter((id: string) => id === 'own') : [], error: null }))
    hoisted.admin = client
    const res = await search.globalSearch(ctx({ db: client, supabase: client }), 'task')
    const ids = (res.sections.find((s: any) => s.key === 'tasks')?.hits ?? []).map((h: any) => h.id)
    expect(ids).toContain('own')
    expect(ids).not.toContain('peer')
    expect(ids).not.toContain('claimed')
  })

  it('a key with tasks.view_all (or no person behind it) is not filtered', async () => {
    const client = db(() => { throw new Error('not called') })
    hoisted.admin = client
    const all = await search.globalSearch(ctx({ db: client, supabase: client, permissions: new Set(['tasks.view_all']) }), 'task')
    expect((all.sections.find((s: any) => s.key === 'tasks')?.hits ?? []).map((h: any) => h.id).sort()).toEqual(['claimed', 'own', 'peer'])
    const tenantKey = await search.globalSearch(ctx({ db: client, supabase: client, actorId: null }), 'task')
    expect((tenantKey.sections.find((s: any) => s.key === 'tasks')?.hits ?? []).length).toBe(3)
  })
})
