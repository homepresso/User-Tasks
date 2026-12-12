/**
 * The task Reassign dialog's people list (lib/services/task-reassign-targets.ts):
 * without "View members" only the person, their own teams, the people on
 * the task (assignee, collaborators, requester, run initiator) and their
 * reports are listed, and assignTask refuses anyone else; with it (or as an
 * admin) every active member and team, as before. Who may reassign is
 * unchanged: an assignee with redirect and no task management permission
 * still reassigns to an allowed target. The shared search (designer,
 * packages) is unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServiceContext } from '@/lib/services/context'
import { createMemorySupabase } from './fixtures/supabase-memory'

/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */

const memory = vi.hoisted(() => ({ db: null as any, audits: [] as any[] }))
vi.mock('@/lib/services/_shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/_shared')>()
  return { ...actual, serviceRoleClient: async () => memory.db }
})
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async (entry: any) => { memory.audits.push(entry) }) }))

import { assignTask } from '@/lib/services/task-ownership'
import { searchTaskReassignTargets, seesAllAssignees } from '@/lib/services/task-reassign-targets'
import { searchAssignees } from '@/lib/services/assignee-search'
import { UI_READS } from '@/lib/services/ui-reads'

const T = 'ta'
const OTHER = 'tb'
const id = (n: number) => `0c000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const ALICE = id(1), CARL = id(2), REQ = id(3), INIT = id(4), STRANGER = id(5), MIA = id(6), REPORT = id(7), FORMER = id(8), ADMIN = id(9)
const TASK = id(20), RUN = id(21)
const MY_TEAM = id(30), OTHER_TEAM = id(31), FOREIGN_TEAM = id(32)

function seed() {
  return createMemorySupabase({
    tasks: [
      { id: TASK, tenant_id: T, title: 'Approve invoice', status: 'todo', is_workflow_task: true, event_id: 'e1', allow_reassign: true, assignee_id: ALICE, assigner_id: REQ, workflow_run_id: RUN, acceptance_status: 'accepted', deleted_at: null, metadata: {} },
    ],
    workflow_runs: [{ id: RUN, tenant_id: T, workflow_id: 'wf', status: 'waiting_for_event', variables: { workflow_started_by: INIT } }],
    users: [[ALICE, 'Alice'], [CARL, 'Carl'], [REQ, 'Rita Requester'], [INIT, 'Ivan Initiator'], [STRANGER, 'Sam Stranger'], [MIA, 'Mia'], [REPORT, 'Rob Report'], [FORMER, 'Fay Former'], [ADMIN, 'Ada Admin']]
      .map(([uid, name]) => ({ id: uid, display_name: name, email: `${name.split(' ')[0].toLowerCase()}@x`, deleted_at: null })),
    user_memberships: [
      { tenant_id: T, user_id: ALICE, manager_user_id: null, is_active: true },
      { tenant_id: T, user_id: CARL, manager_user_id: null, is_active: true },
      { tenant_id: T, user_id: REQ, manager_user_id: null, is_active: true },
      { tenant_id: T, user_id: INIT, manager_user_id: null, is_active: true },
      { tenant_id: T, user_id: STRANGER, manager_user_id: null, is_active: true },
      { tenant_id: T, user_id: MIA, manager_user_id: null, is_active: true },
      { tenant_id: T, user_id: REPORT, manager_user_id: MIA, is_active: true },
      { tenant_id: T, user_id: FORMER, manager_user_id: null, is_active: false },
      { tenant_id: T, user_id: ADMIN, manager_user_id: null, is_active: true },
    ],
    task_assignees: [
      { tenant_id: T, task_id: TASK, user_id: CARL, role: 'collaborator' },
      { tenant_id: T, task_id: TASK, user_id: FORMER, role: 'collaborator' },
    ],
    teams: [
      { id: MY_TEAM, tenant_id: T, name: 'Accounts' },
      { id: OTHER_TEAM, tenant_id: T, name: 'Legal' },
      { id: FOREIGN_TEAM, tenant_id: OTHER, name: 'Elsewhere' },
    ],
    user_teams: [
      { user_id: ALICE, team_id: MY_TEAM },
      { user_id: ALICE, team_id: FOREIGN_TEAM },
      { user_id: STRANGER, team_id: OTHER_TEAM },
    ],
    object_permissions: [], user_roles: [], lifecycle_events: [], notifications: [], task_viewers: [],
  })
}

const ctx = (actorId: string, extra: string[] = []): ServiceContext => ({
  db: memory.db, supabase: memory.db, tenantId: T, actorId, permissions: new Set(['tasks.complete', 'tasks.view_own', ...extra]), authKind: 'session', source: 'ui',
})
const peopleIds = (r: { people: Array<{ id: string }> }) => r.people.map((p) => p.id).sort()
const teamIds = (r: { teams: Array<{ id: string }> }) => r.teams.map((t) => t.id).sort()

describe('task Reassign dialog: who may be picked', () => {
  beforeEach(() => { memory.db = seed(); memory.audits = [] })

  it('View members / admins see everyone; others are narrowed', () => {
    expect(seesAllAssignees(new Set(['team.view_members']))).toBe(true)
    expect(seesAllAssignees(new Set(['tasks.complete_any']))).toBe(true)
    expect(seesAllAssignees(null)).toBe(true)
    expect(seesAllAssignees(new Set(['tasks.complete', 'tasks.view_own']))).toBe(false)
  })

  it('without View members: only themselves, their own teams and the people on the task (active members of this workspace)', async () => {
    const result = await searchTaskReassignTargets(ctx(ALICE), TASK, { limit: 50 })
    expect(result.all_members).toBe(false)
    expect(peopleIds(result)).toEqual([ALICE, CARL, REQ, INIT].sort())
    expect(peopleIds(result)).not.toContain(STRANGER)
    expect(peopleIds(result)).not.toContain(FORMER)
    expect(teamIds(result)).toEqual([MY_TEAM])
    // Other people's emails are not shown; the person's own is.
    expect(result.people.find((p) => p.id === CARL)?.email).toBeNull()
    expect(result.people.find((p) => p.id === ALICE)?.email).toBe('alice@x')
    // Typing narrows within the allowed set.
    const typed = await searchTaskReassignTargets(ctx(ALICE), TASK, { q: 'ivan' })
    expect(peopleIds(typed)).toEqual([INIT])
  })

  it('with View members: every active member and team of the workspace (unchanged)', async () => {
    const result = await searchTaskReassignTargets(ctx(ALICE, ['team.view_members']), TASK, { limit: 50 })
    expect(result.all_members).toBe(true)
    expect(peopleIds(result)).toContain(STRANGER)
    expect(peopleIds(result)).not.toContain(FORMER)
    expect(teamIds(result)).toEqual([MY_TEAM, OTHER_TEAM].sort())
  })

  it('a task the person cannot see is not found', async () => {
    await expect(searchTaskReassignTargets(ctx(STRANGER), TASK, {})).rejects.toMatchObject({ code: 'not_found' })
  })

  it('the server refuses a target outside the list; the assignee (no task.* management permission) still reassigns to an allowed one', async () => {
    await expect(assignTask(ctx(ALICE), TASK, { target_user_id: STRANGER, via: 'ui' })).rejects.toMatchObject({ code: 'forbidden', message: expect.stringContaining('View members') })
    await expect(assignTask(ctx(ALICE), TASK, { target_team_id: OTHER_TEAM, via: 'ui' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(assignTask(ctx(ALICE), TASK, { target_user_id: FORMER, via: 'ui' })).rejects.toMatchObject({ code: 'validation_error' })
    expect(memory.audits).toHaveLength(0)
    const result = await assignTask(ctx(ALICE), TASK, { target_user_id: CARL, reason: 'Carl knows it', via: 'ui' })
    expect(result).toMatchObject({ assignee_id: CARL, basis: 'assignee' })
  })

  it('the assignee may hand it to a team they are in', async () => {
    const result = await assignTask(ctx(ALICE), TASK, { target_team_id: MY_TEAM, via: 'ui' })
    expect(result).toMatchObject({ team_id: MY_TEAM, basis: 'assignee' })
  })

  it('with View members (or as an admin) anyone in the workspace may be picked', async () => {
    const result = await assignTask(ctx(ALICE, ['team.view_members']), TASK, { target_user_id: STRANGER, via: 'ui' })
    expect(result).toMatchObject({ assignee_id: STRANGER })
    memory.db = seed()
    const admin = await assignTask(ctx(ADMIN, ['tasks.complete_any']), TASK, { target_team_id: OTHER_TEAM, via: 'ui' })
    expect(admin).toMatchObject({ team_id: OTHER_TEAM, basis: 'admin' })
  })

  it('a manager without View members also lists and may pick their reports', async () => {
    await (memory.db as any).from('user_memberships').update({ manager_user_id: MIA }).eq('tenant_id', T).eq('user_id', ALICE)
    const result = await searchTaskReassignTargets(ctx(MIA), TASK, { limit: 50 })
    expect(peopleIds(result)).toEqual(expect.arrayContaining([MIA, REPORT, ALICE]))
    expect(peopleIds(result)).not.toContain(STRANGER)
    const done = await assignTask(ctx(MIA), TASK, { target_user_id: REPORT, via: 'ui' })
    expect(done).toMatchObject({ assignee_id: REPORT, basis: 'manager' })
  })

  it('the shared search (workflow designer, packages) is unchanged: all active members, no task scope', async () => {
    const result = await searchAssignees(ctx(ALICE), { kinds: ['person'], limit: 50 })
    expect(peopleIds(result)).toContain(STRANGER)
    expect(result.all_members).toBeUndefined()
    expect(UI_READS['tasks.assigneeSearch'].perm).toBeUndefined()
    expect(UI_READS['tasks.reassignSearch'].perm).toBe('tasks.complete')
  })
})
