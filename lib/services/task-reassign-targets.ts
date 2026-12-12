/**
 * Who a task may be (re)assigned to from the task Reassign dialog ("Assign
 * to…" / "Reassign…", components/tasks/assign-task.tsx) and the services
 * behind it (lib/services/task-ownership.ts assignTask: app, REST, MCP, the
 * Agent's task_assign).
 *
 * The same rule as the Agent's people look-ups (lib/assistants/assignment.ts
 * assignableDirectory):
 *  - with "View members" (team.view_members), or an admin
 *    (tasks.complete_any), or a credential with no permission set: every
 *    active member of this workspace and every team of it;
 *  - otherwise: the person themselves, the teams of this workspace they are
 *    in, the people already on this task (its assignee, collaborators / claim
 *    candidates, the requester and the run's initiator) and the person's own
 *    reports (they manage those tasks already: My team) — active members of
 *    this workspace only.
 *
 * This narrows WHO may be picked, never WHETHER the person may reassign: that
 * stays lib/task-authz.ts decideTaskAssignment (an assignee can redirect,
 * managers, workflow managers and admins reassign).
 *
 * The shared type-ahead (lib/services/assignee-search.ts searchAssignees:
 * the designer's multi-assignee picker, package assignee requirements,
 * Create task) is unchanged.
 */

import { holdsPermission } from '@/lib/permissions'
import { canViewTask } from '@/lib/task-authz'
import { listReports, loadReportingIndex } from '@/lib/reporting-lines'
import { ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { dbError, serviceRoleClient } from './_shared'
import { searchAssignees, searchAssigneesWithin, type AssigneeSearchInput, type AssigneeSearchResult } from './assignee-search'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

export type ReassignScope =
  | { all: true }
  | { all: false; userIds: Set<string>; teamIds: Set<string> }

/** Facts of the task the scope reads (any of them may be missing: then read from the row). */
export interface ReassignTaskFacts {
  id: string
  assignee_id?: string | null
  assigner_id?: string | null
  workflow_run_id?: string | null
}

export const REASSIGN_NARROWED_NOTE = 'Only you, your teams, the people on this task and your reports are listed: you don\'t have the "View members" permission.'

/** Every active member and team (View members, admins, credentials without a permission set). */
export function seesAllAssignees(permissions: ReadonlySet<string> | null): boolean {
  return permissions === null || holdsPermission(permissions, 'team.view_members') || holdsPermission(permissions, 'tasks.complete_any')
}

/** The people on a task: assignee, task_assignees (collaborators, claim candidates), requester, run initiator. */
async function peopleOnTask(db: any, tenantId: string, task: ReassignTaskFacts): Promise<string[]> {
  let row: Record<string, any> = task as any
  if (!('assignee_id' in task) || !('assigner_id' in task) || !('workflow_run_id' in task)) {
    const { data, error } = await db.from('tasks').select('id, assignee_id, assigner_id, workflow_run_id').eq('id', task.id).eq('tenant_id', tenantId).maybeSingle()
    if (error) throw dbError(error)
    row = { ...(data ?? {}), ...task }
  }
  const ids: string[] = []
  if (row.assignee_id) ids.push(String(row.assignee_id))
  if (row.assigner_id) ids.push(String(row.assigner_id))
  const { data: assignees } = await db.from('task_assignees').select('user_id').eq('tenant_id', tenantId).eq('task_id', task.id).limit(1000)
  for (const a of (assignees ?? []) as any[]) if (a?.user_id) ids.push(String(a.user_id))
  if (row.workflow_run_id) {
    const { data: run } = await db.from('workflow_runs').select('variables').eq('id', row.workflow_run_id).eq('tenant_id', tenantId).maybeSingle()
    const startedBy = run?.variables?.workflow_started_by
    if (typeof startedBy === 'string' && startedBy) ids.push(startedBy)
  }
  return ids
}

/** Who this person may pick for this task (see the header). `db`: the service client (tenant-filtered reads). */
export async function reassignTargetScope(ctx: ServiceContext, db: AnySupabaseClient, task: ReassignTaskFacts): Promise<ReassignScope> {
  if (seesAllAssignees(ctx.permissions)) return { all: true }
  const d = db as any
  const meId = ctx.actorId ?? ''
  const candidates = new Set<string>()
  if (meId) candidates.add(meId)
  for (const id of await peopleOnTask(d, ctx.tenantId, task)) candidates.add(id)
  if (meId) {
    const index = await loadReportingIndex(d, ctx.tenantId)
    for (const r of listReports(index, meId, { indirect: true })) candidates.add(r.user_id)
  }
  // Active members of THIS workspace only.
  const userIds = new Set<string>()
  const ids = [...candidates]
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await d.from('user_memberships').select('user_id').eq('tenant_id', ctx.tenantId).eq('is_active', true).in('user_id', ids.slice(i, i + 200))
    if (error) throw dbError(error)
    for (const m of (data ?? []) as any[]) userIds.add(String(m.user_id))
  }
  // The person's own teams in this workspace.
  const teamIds = new Set<string>()
  if (meId) {
    const { data: mine } = await d.from('user_teams').select('team_id').eq('user_id', meId)
    const own = ((mine ?? []) as any[]).map((t) => String(t.team_id)).filter(Boolean)
    if (own.length) {
      const { data, error } = await d.from('teams').select('id').eq('tenant_id', ctx.tenantId).in('id', own)
      if (error) throw dbError(error)
      for (const t of (data ?? []) as any[]) teamIds.add(String(t.id))
    }
  }
  return { all: false, userIds, teamIds }
}

/** Refuse a target outside the scope (assignTask, after the may-they-reassign check). */
export async function requireReassignTarget(ctx: ServiceContext, db: AnySupabaseClient, task: ReassignTaskFacts, target: { userId?: string | null; teamId?: string | null }): Promise<void> {
  const scope = await reassignTargetScope(ctx, db, task)
  if (scope.all) return
  if (target.userId && !scope.userIds.has(target.userId)) {
    throw ServiceError.forbidden('Forbidden: without the "View members" permission you can reassign this task only to yourself, your teams, the people already on it or your reports')
  }
  if (target.teamId && !scope.teamIds.has(target.teamId)) {
    throw ServiceError.forbidden('Forbidden: without the "View members" permission you can reassign this task only to a team you are in (or to yourself, the people already on it or your reports)')
  }
}

/**
 * The Reassign dialog's type-ahead (tasks.reassignSearch): the shared search
 * with "View members", else narrowed to the scope. A task the person can't
 * see is not found.
 */
export async function searchTaskReassignTargets(ctx: ServiceContext, taskId: string, input: AssigneeSearchInput = {}): Promise<AssigneeSearchResult> {
  const db = await serviceRoleClient(ctx)
  const visible = await canViewTask(db, { tenantId: ctx.tenantId, taskId, actorId: ctx.actorId ?? null, permissions: ctx.permissions })
  if (!visible) throw ServiceError.notFound('Task not found')
  const { data: task, error } = await (db as any).from('tasks').select('id, assignee_id, assigner_id, workflow_run_id')
    .eq('id', taskId).eq('tenant_id', ctx.tenantId).is('deleted_at', null).maybeSingle()
  if (error) throw dbError(error)
  if (!task) throw ServiceError.notFound('Task not found')
  const scope = await reassignTargetScope(ctx, db, task)
  if (scope.all) return { ...(await searchAssignees(ctx, input)), all_members: true }
  return { ...(await searchAssigneesWithin(ctx, input, scope)), all_members: false }
}
