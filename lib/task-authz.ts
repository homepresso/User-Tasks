/**
 * Who may action a task — the one rule every surface uses (task screen and
 * form buttons, POST /api/v1/tasks/{id}/action, PATCH values, MCP task
 * tools, the CLI through REST, agent action tools).
 *
 * Workflow tasks (a paused run waits on them) are actioned by their
 * assignee only:
 *  - the individual assignee, or a collaborator on a collaborative task;
 *  - a team task with no individual assignee: a member of that team (the
 *    team is the assignee; its completion rule counts every member);
 *  - a manager acting ON BEHALF of the assignee: anyone in the assignee's
 *    manager chain in this workspace (user_memberships.manager_user_id,
 *    direct or indirect), with a note. The response counts as the
 *    assignee's; the task records actioned_by = manager and
 *    actioned_on_behalf_of = assignee;
 *  - a WORKFLOW MANAGER acting on behalf: someone holding an explicit Edit
 *    grant on the task's workflow (object_permissions can_edit, naming them,
 *    a role they hold or a team they are in — lib/workflow-grants.ts), with
 *    a note. Recorded like a manager's on-behalf action, with
 *    on_behalf_basis = 'workflow_manager' in the task history and audit;
 *  - break-glass: `tasks.complete_any` (Owner only by default) lets someone
 *    outside the chain act on behalf, also with a note, audited as such.
 *    Credentials with no person behind them (tenant API keys, ungated
 *    automation) need it too.
 * There is no admin override beyond that — except for UNASSIGNED tasks
 * (no assignee, no collaborators, no team: nobody can act on them): a
 * workspace admin (`tasks.complete_any`) or a manager of the workflow may
 * take ownership (decideTaskAssignment), and acting on one directly takes
 * ownership first (decideTaskAction → takesOwnership).
 *
 * Assigning (decideTaskAssignment): taking ownership or (re)assigning to a
 * person or team — the current assignee when the step allows redirect
 * (allow_reassign), anyone in the assignee's manager chain, a manager of the
 * workflow, or a `tasks.complete_any` holder. Team tasks keep their claim
 * rule (lib/services/home claimTask) for team members.
 *
 * Standard (non-workflow) tasks keep their earlier rules: the caller's
 * tasks.complete permission, and for user-bound credentials the task must be
 * theirs (or a report's).
 */

import { isInManagerChain, listReports, loadReportingIndex, type ReportingIndex } from '@/lib/reporting-lines'
import { isWorkflowManager } from '@/lib/workflow-grants'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped client rows */

export const COMPLETE_ANY_PERMISSION = 'tasks.complete_any'
/** Collaborators loadTaskActorFacts lists (the actor's own row and their reports are looked up past it). */
export const ASSIGNEE_FACTS_LIMIT = 1000
export const ON_BEHALF_NOTE_MAX = 2000

export interface AuthzTask {
  id: string
  tenant_id: string
  status?: string | null
  is_workflow_task?: boolean | null
  event_id?: string | null
  assignee_id?: string | null
  assigned_team_id?: string | null
  assignment_mode?: string | null
  deleted_at?: string | null
  workflow_id?: string | null
  workflow_run_id?: string | null
  allow_reassign?: boolean | null
}

/** Facts about one actor and one task, loaded once (loadTaskActorFacts). */
export interface TaskActorFacts {
  /** Individual assignee, or a collaborator (task_assignees). */
  isAssignee: boolean
  /** Member of the assigned team of a team task with no individual assignee. */
  isTeamMember: boolean
  /** People the task is assigned to (assignee + collaborators). */
  assigneeIds: string[]
  /** The assignee this actor manages (manager chain), when any. */
  managedAssigneeId: string | null
  /** Holds an explicit Edit grant on the task's workflow (workflow manager). */
  isWorkflowManager?: boolean
}

export type TaskActMode = 'assignee' | 'on_behalf' | 'break_glass' | 'credential'
/** Why someone not assigned may act on behalf: manager chain, workflow manager grant, or break-glass. */
export type OnBehalfBasis = 'manager' | 'workflow_manager' | 'break_glass'

export type TaskActDecision =
  | { allowed: true; mode: TaskActMode; onBehalfOf: string | null; basis?: OnBehalfBasis | null; takesOwnership?: boolean }
  | { allowed: false; status: 400 | 403 | 409; code: 'forbidden' | 'validation_error' | 'conflict'; message: string }

export function isWorkflowTask(task: AuthzTask): boolean {
  return Boolean(task.is_workflow_task && task.event_id)
}

export function isClosedTask(task: AuthzTask): boolean {
  return task.status === 'completed' || task.status === 'cancelled'
}

function hasPermission(permissions: ReadonlySet<string> | null, key: string) {
  return permissions === null || permissions.has(key)
}

/** Nobody is on the task: no individual assignee, no collaborators, no team. */
export function isUnassignedTask(task: AuthzTask, facts: Pick<TaskActorFacts, 'assigneeIds'>): boolean {
  return !task.assignee_id && !facts.assigneeIds.length && !task.assigned_team_id
}

/** May take an unassigned task: a tasks.complete_any holder (admin) or a manager of the workflow. */
function unassignedTakeBasis(permissions: ReadonlySet<string> | null, facts: TaskActorFacts): AssignBasis | null {
  if (hasPermission(permissions, COMPLETE_ANY_PERMISSION)) return 'admin'
  if (facts.isWorkflowManager === true) return 'workflow_manager'
  return null
}

/** Why someone may take or (re)assign a task. */
export type AssignBasis = 'assignee' | 'manager' | 'workflow_manager' | 'admin'

export type TaskAssignDecision =
  | { allowed: true; basis: AssignBasis; unassigned: boolean }
  | { allowed: false; status: 400 | 403 | 409; code: 'forbidden' | 'validation_error' | 'conflict'; message: string }

/**
 * Take ownership (`take`: assign to the actor) or (re)assign to someone
 * else (`assign`), pure. Unassigned tasks: admins (tasks.complete_any) and
 * managers of the workflow. Assigned tasks: the assignee when the step
 * allows redirect (assign only), anyone in the assignee's manager chain, a
 * manager of the workflow, or an admin. Team members claim team tasks
 * through the claim rule instead.
 */
export function decideTaskAssignment(input: {
  task: AuthzTask
  actorId: string | null
  permissions: ReadonlySet<string> | null
  facts: TaskActorFacts
  action: 'take' | 'assign'
}): TaskAssignDecision {
  const { task, actorId, permissions, facts, action } = input
  if (!actorId) return { allowed: false, status: 403, code: 'forbidden', message: 'Forbidden: assigning a task needs a signed-in person' }
  if (isClosedTask(task)) return { allowed: false, status: 409, code: 'conflict', message: 'This task is already closed' }
  if (isUnassignedTask(task, facts)) {
    const basis = unassignedTakeBasis(permissions, facts)
    if (!basis) return { allowed: false, status: 403, code: 'forbidden', message: 'Forbidden: only an admin or a manager of the workflow can take or assign an unassigned task' }
    return { allowed: true, basis, unassigned: true }
  }
  if (facts.isAssignee) {
    if (action === 'take') {
      if (task.assignee_id === actorId && facts.assigneeIds.length <= 1) return { allowed: false, status: 409, code: 'conflict', message: 'This task is already assigned to you' }
    } else if (task.allow_reassign === true) {
      return { allowed: true, basis: 'assignee', unassigned: false }
    }
    // An assignee without redirect may still be an admin.
    if (hasPermission(permissions, COMPLETE_ANY_PERMISSION)) return { allowed: true, basis: 'admin', unassigned: false }
    return { allowed: false, status: 403, code: 'forbidden', message: 'Redirect is not enabled for this task — ask your manager or an admin to reassign it' }
  }
  if (facts.managedAssigneeId) return { allowed: true, basis: 'manager', unassigned: false }
  if (facts.isWorkflowManager === true) return { allowed: true, basis: 'workflow_manager', unassigned: false }
  if (hasPermission(permissions, COMPLETE_ANY_PERMISSION)) return { allowed: true, basis: 'admin', unassigned: false }
  if (facts.isTeamMember && action === 'take') {
    return { allowed: false, status: 403, code: 'forbidden', message: 'This is a team task: claim it instead (members of the team can claim it)' }
  }
  return { allowed: false, status: 403, code: 'forbidden', message: 'Forbidden: only the assignee (when the task allows redirect), their manager, a manager of the workflow or an admin can reassign this task' }
}

/**
 * The rule itself (pure). `onBehalf` is the caller's explicit request to act
 * for the assignee; `note` its reason (required for people acting on behalf).
 */
export function decideTaskAction(input: {
  task: AuthzTask
  actorId: string | null
  permissions: ReadonlySet<string> | null
  facts: TaskActorFacts
  onBehalf?: boolean
  note?: string | null
  /** Draft saves don't need a note. */
  requireNote?: boolean
  /** Allow actioning a closed task (never for completion). */
  allowClosed?: boolean
}): TaskActDecision {
  const { task, actorId, permissions, facts } = input
  const onBehalf = input.onBehalf === true
  const note = typeof input.note === 'string' ? input.note.trim() : ''
  const requireNote = input.requireNote !== false

  if (!input.allowClosed && isClosedTask(task)) {
    return { allowed: false, status: 409, code: 'conflict', message: 'This task is already closed' }
  }

  // No person behind the call (tenant API key, automation).
  if (!actorId) {
    if (hasPermission(permissions, COMPLETE_ANY_PERMISSION)) return { allowed: true, mode: 'credential', onBehalfOf: facts.assigneeIds[0] ?? null }
    return {
      allowed: false, status: 403, code: 'forbidden',
      message: `Forbidden: workflow tasks are actioned by their assignee. A credential with no user needs the '${COMPLETE_ANY_PERMISSION}' permission`,
    }
  }

  // Nobody is on the task: an admin / workflow manager acting on it takes ownership first.
  if (isUnassignedTask(task, facts)) {
    const basis = unassignedTakeBasis(permissions, facts)
    if (basis) return { allowed: true, mode: 'assignee', onBehalfOf: null, takesOwnership: true }
  }

  const isOwnTask = facts.isAssignee || facts.isTeamMember
  if (isOwnTask) {
    if (onBehalf) return { allowed: false, status: 400, code: 'validation_error', message: 'This task is assigned to you — act on it directly, not on behalf' }
    return { allowed: true, mode: 'assignee', onBehalfOf: null }
  }

  const target = facts.managedAssigneeId ?? facts.assigneeIds[0] ?? null
  const viaManager = Boolean(facts.managedAssigneeId)
  const viaWorkflowManager = !viaManager && facts.isWorkflowManager === true
  const viaBreakGlass = !viaManager && !viaWorkflowManager && hasPermission(permissions, COMPLETE_ANY_PERMISSION)

  if (!viaManager && !viaWorkflowManager && !viaBreakGlass) {
    return { allowed: false, status: 403, code: 'forbidden', message: 'Forbidden: only the assignee (or their manager, or a manager of the workflow, acting on their behalf) can action this task' }
  }
  if (!target) {
    return { allowed: false, status: 403, code: 'forbidden', message: 'Forbidden: this task has no individual assignee to act on behalf of' }
  }
  if (!onBehalf) {
    return {
      allowed: false, status: 403, code: 'forbidden',
      message: 'Forbidden: this task is not assigned to you. To act for the assignee, act on behalf (on_behalf=true) with a note',
    }
  }
  if (requireNote && !note) {
    return { allowed: false, status: 400, code: 'validation_error', message: 'A note is required when acting on behalf of the assignee' }
  }
  if (note.length > ON_BEHALF_NOTE_MAX) {
    return { allowed: false, status: 400, code: 'validation_error', message: `The on-behalf note is too long (${ON_BEHALF_NOTE_MAX} characters at most)` }
  }
  return {
    allowed: true, mode: viaBreakGlass ? 'break_glass' : 'on_behalf', onBehalfOf: target,
    basis: viaManager ? 'manager' : viaWorkflowManager ? 'workflow_manager' : 'break_glass',
  }
}

/** Load the facts decideTaskAction needs (tenant-filtered reads). */
export async function loadTaskActorFacts(db: any, task: AuthzTask, actorId: string | null, options: { index?: ReportingIndex; loadIndex?: () => Promise<ReportingIndex>; workflowManagerOf?: boolean } = {}): Promise<TaskActorFacts> {
  const tenantId = String(task.tenant_id)
  // A task given to everyone in a large workspace has thousands of
  // collaborators: the list read stops at ASSIGNEE_FACTS_LIMIT (and the data
  // API's max_rows), so the actor's own row is looked up directly.
  const [{ data: collaborators }, own] = await Promise.all([
    db.from('task_assignees').select('user_id').eq('tenant_id', tenantId).eq('task_id', task.id).limit(ASSIGNEE_FACTS_LIMIT),
    actorId && actorId !== String(task.assignee_id ?? '')
      ? db.from('task_assignees').select('user_id').eq('tenant_id', tenantId).eq('task_id', task.id).eq('user_id', actorId).limit(1)
      : Promise.resolve({ data: [] }),
  ])
  const collaboratorIds = ((collaborators ?? []) as any[]).map((row) => String(row.user_id ?? '')).filter(Boolean)
  const truncated = collaboratorIds.length >= ASSIGNEE_FACTS_LIMIT
  const ownRow = ((own?.data ?? []) as any[]).length > 0
  const assigneeIds = Array.from(new Set([
    ...(task.assignee_id ? [String(task.assignee_id)] : []),
    ...collaboratorIds,
  ]))

  if (!actorId) return { isAssignee: false, isTeamMember: false, assigneeIds, managedAssigneeId: null }

  const isAssignee = assigneeIds.includes(actorId) || ownRow
  let isTeamMember = false
  if (!isAssignee && task.assigned_team_id && !task.assignee_id) {
    const { data: member } = await db
      .from('user_teams')
      .select('user_id')
      .eq('team_id', task.assigned_team_id)
      .eq('user_id', actorId)
      .maybeSingle()
    isTeamMember = Boolean(member)
  }

  let managedAssigneeId: string | null = null
  if (!isAssignee && !isTeamMember && assigneeIds.length) {
    const index = options.index ?? (options.loadIndex ? await options.loadIndex() : await loadReportingIndex(db, tenantId))
    managedAssigneeId = assigneeIds.find((id) => isInManagerChain(index, actorId, id)) ?? null
    if (!managedAssigneeId && truncated) {
      // Past the list read: is one of the actor's reports on the task?
      const reports = listReports(index, actorId, { indirect: true }).map((r) => r.user_id)
      for (let i = 0; i < reports.length && !managedAssigneeId; i += 200) {
        const { data } = await db.from('task_assignees').select('user_id').eq('tenant_id', tenantId).eq('task_id', task.id).in('user_id', reports.slice(i, i + 200)).limit(1)
        managedAssigneeId = ((data ?? []) as any[])[0]?.user_id ? String((data as any[])[0].user_id) : null
      }
    }
  }
  let workflowManager = false
  if (!isAssignee && !isTeamMember && !managedAssigneeId) {
    // Callers that already know (the run read, batched) pass workflowManagerOf.
    workflowManager = options.workflowManagerOf ?? await isWorkflowManager(db, tenantId, actorId, await taskWorkflowId(db, task))
  }
  return { isAssignee, isTeamMember, assigneeIds, managedAssigneeId, isWorkflowManager: workflowManager }
}

/** The workflow a task belongs to: tasks.workflow_id, else its run's workflow. */
export async function taskWorkflowId(db: any, task: AuthzTask): Promise<string | null> {
  const tenantId = String(task.tenant_id)
  let workflowId = task.workflow_id ?? null
  let runId = task.workflow_run_id ?? null
  if (!workflowId && (task.workflow_id === undefined || task.workflow_run_id === undefined)) {
    const { data } = await db.from('tasks').select('workflow_id, workflow_run_id').eq('id', task.id).eq('tenant_id', tenantId).maybeSingle()
    workflowId = data?.workflow_id ?? null
    runId = data?.workflow_run_id ?? runId
  }
  if (!workflowId && runId) {
    const { data } = await db.from('workflow_runs').select('workflow_id').eq('id', runId).eq('tenant_id', tenantId).maybeSingle()
    workflowId = data?.workflow_id ?? null
  }
  return workflowId ? String(workflowId) : null
}

const AUTHZ_TASK_COLUMNS = 'id, tenant_id, status, is_workflow_task, event_id, assignee_id, assigned_team_id, assignment_mode, deleted_at, workflow_id, workflow_run_id, allow_reassign'

export class TaskAuthzError extends Error {
  readonly status: 400 | 403 | 404 | 409
  readonly code: 'forbidden' | 'validation_error' | 'conflict' | 'not_found'
  constructor(status: 400 | 403 | 404 | 409, code: TaskAuthzError['code'], message: string) {
    super(message)
    this.name = 'TaskAuthzError'
    this.status = status
    this.code = code
  }
}

export interface AuthorizedTaskAction {
  task: AuthzTask & Record<string, any>
  mode: TaskActMode
  onBehalfOf: string | null
  note: string | null
  /** Why an on-behalf action was allowed (manager / workflow_manager / break_glass). */
  basis: OnBehalfBasis | null
  /** An unassigned task an admin / workflow manager acts on: assign it to them first. */
  takesOwnership?: boolean
}

/**
 * Load the task (404 unless it is a live task of `tenantId`) and apply the
 * rule. Throws TaskAuthzError (403 / 400 / 404 / 409).
 *
 * `db` must be able to read the task, its collaborators, the team
 * membership and the workspace's reporting lines — the service-role client
 * on the server (every read is tenant-filtered).
 */
export async function authorizeTaskAction(db: any, params: {
  tenantId: string
  taskId: string
  actorId: string | null
  permissions: ReadonlySet<string> | null
  onBehalf?: boolean
  note?: string | null
  requireNote?: boolean
  allowClosed?: boolean
  /** Extra columns to load with the task. '*' loads the whole row. */
  columns?: string
}): Promise<AuthorizedTaskAction> {
  const columns = params.columns === '*' ? '*' : params.columns ? `${AUTHZ_TASK_COLUMNS}, ${params.columns}` : AUTHZ_TASK_COLUMNS
  const { data: task, error } = await db
    .from('tasks')
    .select(columns)
    .eq('id', params.taskId)
    .eq('tenant_id', params.tenantId)
    .is('deleted_at', null)
    .maybeSingle()
  if (error) throw new Error(error.message)
  if (!task) throw new TaskAuthzError(404, 'not_found', 'Task not found')

  const facts = await loadTaskActorFacts(db, task, params.actorId)
  const decision = decideTaskAction({
    task, actorId: params.actorId, permissions: params.permissions, facts,
    onBehalf: params.onBehalf, note: params.note, requireNote: params.requireNote, allowClosed: params.allowClosed,
  })
  if (!decision.allowed) throw new TaskAuthzError(decision.status, decision.code, decision.message)
  const note = typeof params.note === 'string' && params.note.trim() ? params.note.trim() : null
  return { task, mode: decision.mode, onBehalfOf: decision.onBehalfOf, note, basis: decision.basis ?? null, ...(decision.takesOwnership ? { takesOwnership: true } : {}) }
}

/** Load the task and apply decideTaskAssignment (throws TaskAuthzError). */
export async function authorizeTaskAssignment(db: any, params: {
  tenantId: string
  taskId: string
  actorId: string | null
  permissions: ReadonlySet<string> | null
  action: 'take' | 'assign'
  columns?: string
}): Promise<{ task: AuthzTask & Record<string, any>; basis: AssignBasis; unassigned: boolean; facts: TaskActorFacts }> {
  const columns = params.columns === '*' ? '*' : params.columns ? `${AUTHZ_TASK_COLUMNS}, ${params.columns}` : AUTHZ_TASK_COLUMNS
  const { data: task, error } = await db.from('tasks').select(columns)
    .eq('id', params.taskId).eq('tenant_id', params.tenantId).is('deleted_at', null).maybeSingle()
  if (error) throw new Error(error.message)
  if (!task) throw new TaskAuthzError(404, 'not_found', 'Task not found')
  // Workflow-manager status matters for unassigned tasks too (loadTaskActorFacts skips it only for own / managed tasks).
  const facts = await loadTaskActorFacts(db, task, params.actorId)
  const decision = decideTaskAssignment({ task, actorId: params.actorId, permissions: params.permissions, facts, action: params.action })
  if (!decision.allowed) throw new TaskAuthzError(decision.status, decision.code, decision.message)
  return { task, basis: decision.basis, unassigned: decision.unassigned, facts }
}

/**
 * Read access for user-bound credentials (tasks_get, PATCH of a standard
 * task): the user's own tasks (assignee, collaborator, team) and their
 * reports' tasks, and the tasks of workflows they manage (explicit Edit grant).
 */
export async function canUserSeeTask(db: any, tenantId: string, userId: string, taskId: string, options: { loadIndex?: () => Promise<ReportingIndex> } = {}): Promise<boolean> {
  const { data: task } = await db
    .from('tasks')
    .select(AUTHZ_TASK_COLUMNS)
    .eq('id', taskId)
    .eq('tenant_id', tenantId)
    .is('deleted_at', null)
    .maybeSingle()
  if (!task) return false
  const facts = await loadTaskActorFacts(db, task, userId, options)
  return facts.isAssignee || facts.isTeamMember || Boolean(facts.managedAssigneeId) || facts.isWorkflowManager === true
}

/**
 * May this person change a task (edit fields, tick, reopen, comment, log
 * effort, reorder)? Governance audit 2026-11: tasks.complete alone let anyone
 * edit any task in the workspace by id. Allowed when they hold
 * tasks.view_all (task oversight), assigned it (assigner), can see it as
 * assignee / collaborator / team member / manager of the assignee
 * (canUserSeeTask), or can reach its parent task (subtasks of their task).
 * `permissions` null = an unrestricted (internal) context.
 */
export async function canReachTask(db: any, params: { tenantId: string; taskId: string; actorId: string | null; permissions: ReadonlySet<string> | null }, depth = 0): Promise<boolean> {
  if (params.permissions === null || params.permissions.has('tasks.view_all')) return true
  if (!params.actorId) return false
  const { data: task } = await db.from('tasks').select('id, assigner_id, parent_task_id')
    .eq('id', params.taskId).eq('tenant_id', params.tenantId).is('deleted_at', null).maybeSingle()
  if (!task) return false
  if (task.assigner_id && task.assigner_id === params.actorId) return true
  if (await canUserSeeTask(db, params.tenantId, params.actorId, params.taskId)) return true
  if (task.parent_task_id && depth < 5) return canReachTask(db, { ...params, taskId: task.parent_task_id }, depth + 1)
  return false
}

/**
 * The open workflow task a run is waiting on for `eventId`, if any. Resuming
 * such an event directly (events/complete, complete_server_event) would
 * skip the assignee rule, so those paths refuse it and point at the task.
 */
export async function findOpenWorkflowTaskForEvent(db: any, tenantId: string | null, eventId: string): Promise<string | null> {
  let query = db.from('tasks').select('id, status')
    .eq('event_id', eventId)
    .eq('is_workflow_task', true)
    .is('deleted_at', null)
  if (tenantId) query = query.eq('tenant_id', tenantId)
  const { data } = await query.limit(5)
  const open = ((data ?? []) as any[]).find((t) => !isClosedTask(t))
  return open ? String(open.id) : null
}

export const USER_TASK_EVENT_MESSAGE = 'This event belongs to an open user task — complete the task instead (POST /api/v1/tasks/{id}/action; its assignee, or their manager on behalf)'

export interface TaskAccessSummary {
  /** How the user may act now: as the assignee, on behalf (manager / break-glass), or not at all. */
  mode: 'assignee' | 'on_behalf' | 'break_glass' | 'none'
  workflowTask: boolean
  closed: boolean
  /** The assignee an on-behalf action is for. */
  onBehalfOf: string | null
  /** Why on behalf is allowed (null for assignee / none). */
  basis?: OnBehalfBasis | null
  /** Nobody is on the task. */
  unassigned?: boolean
  /** May take ownership (assign to themselves): decideTaskAssignment 'take'. */
  canTakeOwnership?: boolean
  /** May (re)assign to someone else as manager / workflow manager / admin (the assignee's own redirect stays on the redirect panel). */
  canReassign?: boolean
  /** May invite viewers (read only) and remove them: decideViewerManagement. */
  canManageViewers?: boolean
  /**
   * Here only through an invite (read only — mode 'none'): who invited them,
   * and whether through a team / role or a parent task. They may comment.
   */
  viewer?: { invitedBy: string | null; principalType: ViewerPrincipalType; inherited: boolean } | null
}

/** What the task screen should offer the signed-in user (the server re-checks on every action). */
export async function describeTaskAccess(db: any, params: { tenantId: string; taskId: string; actorId: string; permissions: ReadonlySet<string> | null }): Promise<TaskAccessSummary | null> {
  const { data: task } = await db.from('tasks').select(`${AUTHZ_TASK_COLUMNS}, assigner_id`)
    .eq('id', params.taskId).eq('tenant_id', params.tenantId).is('deleted_at', null).maybeSingle()
  if (!task) return null
  const facts = await loadTaskActorFacts(db, task, params.actorId)
  const summary = describeFromFacts(task, facts, params.actorId, params.permissions)
  summary.canManageViewers = decideViewerManagement({ actorId: params.actorId, permissions: params.permissions, facts, assignerId: task.assigner_id ?? null }).allowed
  // Nothing else lets them in: an invite (read only) — the task screen's banner.
  if (summary.mode === 'none' && !summary.canManageViewers && !hasPermission(params.permissions, 'tasks.view_all')) {
    const grant = await findTaskViewerGrant(db, params.tenantId, params.actorId, params.taskId)
    summary.viewer = grant ? { invitedBy: grant.invited_by, principalType: grant.principal_type, inherited: grant.inherited } : null
  }
  return summary
}

function describeFromFacts(task: AuthzTask, facts: TaskActorFacts, actorId: string, permissions: ReadonlySet<string> | null): TaskAccessSummary {
  const unassigned = isUnassignedTask(task, facts)
  const take = decideTaskAssignment({ task, actorId, permissions, facts, action: 'take' })
  const assign = decideTaskAssignment({ task, actorId, permissions, facts, action: 'assign' })
  const base = {
    workflowTask: isWorkflowTask(task), closed: isClosedTask(task), unassigned,
    canTakeOwnership: take.allowed, canReassign: assign.allowed && assign.basis !== 'assignee',
  }
  if (facts.isAssignee || facts.isTeamMember) return { ...base, mode: 'assignee', onBehalfOf: null, basis: null }
  // Unassigned: an admin / workflow manager acts directly (taking ownership); everyone else read-only.
  if (unassigned) return { ...base, mode: take.allowed ? 'assignee' : 'none', onBehalfOf: null, basis: null }
  const target = facts.managedAssigneeId ?? facts.assigneeIds[0] ?? null
  if (facts.managedAssigneeId) return { ...base, mode: 'on_behalf', onBehalfOf: facts.managedAssigneeId, basis: 'manager' }
  if (target && facts.isWorkflowManager) return { ...base, mode: 'on_behalf', onBehalfOf: target, basis: 'workflow_manager' }
  if (target && hasPermission(permissions, COMPLETE_ANY_PERMISSION)) return { ...base, mode: 'break_glass', onBehalfOf: target, basis: 'break_glass' }
  return { ...base, mode: 'none', onBehalfOf: null, basis: null }
}

/* ── Invite (read only): task viewers ─────────────────────────────────────
 *
 * People who can act on a task may share it, read only, with a person, a
 * team or a role (task_viewers, migration 20270105000000). Everyone the
 * invite names may open the task (and its subtasks when include_subtasks),
 * its comments, attachments, history and the process view of its run, and
 * may COMMENT on it. Nothing else: an invite never makes someone an assignee,
 * so decideTaskAction / decideTaskAssignment / canReachTask (every write
 * check) ignore it — completing, outcomes, form saves, subtasks, effort,
 * reassigning and inviting others stay with the people working on it.
 */

export type ViewerPrincipalType = 'user' | 'team' | 'role'
export const VIEWER_PRINCIPAL_TYPES: readonly ViewerPrincipalType[] = ['user', 'team', 'role']

export interface TaskViewerGrant {
  /** The task_viewers row. */
  id: string
  /** The task the invite is on (a parent task when inherited through include_subtasks). */
  task_id: string
  principal_type: ViewerPrincipalType
  principal_id: string
  invited_by: string | null
  /** Invited to a parent task (include_subtasks), not this one. */
  inherited: boolean
}

/**
 * The invite that lets this person view the task (task_viewer_grant: on the
 * task or a parent with include_subtasks, naming them, a team of the
 * workspace they are in or a role they hold there), or null. `db` is the
 * service-role client, or the person's own RLS client (the function answers
 * a signed-in caller about themselves only).
 */
export async function findTaskViewerGrant(db: any, tenantId: string, userId: string | null, taskId: string): Promise<TaskViewerGrant | null> {
  if (!userId || !taskId || typeof db?.rpc !== 'function') return null
  let grantId: unknown = null
  try {
    const { data, error } = await db.rpc('task_viewer_grant', { p_task_id: taskId, p_user_id: userId })
    // Not applied yet (no such function) or not allowed: no invite.
    if (error) return null
    grantId = data
  } catch {
    return null
  }
  if (typeof grantId !== 'string' || !grantId) return null
  const { data: row } = await db.from('task_viewers')
    .select('id, task_id, principal_type, principal_id, invited_by')
    .eq('id', grantId).eq('tenant_id', tenantId).maybeSingle()
  if (!row) return null
  return {
    id: String(row.id), task_id: String(row.task_id), principal_type: row.principal_type as ViewerPrincipalType,
    principal_id: String(row.principal_id), invited_by: row.invited_by ? String(row.invited_by) : null,
    inherited: String(row.task_id) !== taskId,
  }
}

/* ── TASK VISIBILITY: who may SEE a task ───────────────────────────────────
 *
 * The one read rule, enforced twice with the same branches: in the database
 * (RLS tasks_select and the task child tables, task_view_access,
 * task_visible_ids — supabase/migrations/20270202110000_task_read_scope.sql)
 * and in the app (canViewTask below; filterVisibleTaskIds for service-role
 * reads made on someone's behalf). A person sees a task of a workspace they
 * are an active member of when any of these holds:
 *   1. task oversight there: tasks.view_all, tasks.manage_queue or
 *      tasks.complete_any (Owner / Admin / Manager by default). A workspace
 *      that wants everyone to see every task gives its Member role
 *      tasks.view_all — there is no other "open" mode;
 *   2. they are its assignee or its assigner;
 *   3. they are in the manager chain of its assignee or a collaborator;
 *   4. they are a collaborator;
 *   5. they are a member of its assigned team (claimed or not);
 *   6. they were invited to view it (task_viewers; a parent's invite with
 *      include_subtasks counts);
 *   7. they manage its workflow (explicit Edit grant, lib/workflow-grants);
 *   8. one of its parent tasks (5 levels) is visible to them by 1–7.
 * Everyone who may action a task (decideTaskAction) can therefore see it. A
 * peer — same workspace, none of the above — cannot. Unassigned tasks are
 * seen by oversight holders, workflow managers and the assigner.
 * Credentials with no person behind them (tenant API keys, the engine) are
 * bounded by their permissions, not by this rule.
 */

export const TASK_OVERSIGHT_PERMISSIONS = ['tasks.view_all', 'tasks.manage_queue', COMPLETE_ANY_PERMISSION] as const

/** Branch 1: holds task oversight (permissions null = an unrestricted internal context). */
export function hasTaskOversight(permissions: ReadonlySet<string> | null): boolean {
  return TASK_OVERSIGHT_PERMISSIONS.some((p) => hasPermission(permissions, p))
}

/**
 * Read access to a task (TASK VISIBILITY above): anyone who can reach it
 * (canReachTask — assignee, collaborator, the assignee's managers, a manager
 * of the workflow, the assigner, tasks.view_all, or the parent of a subtask
 * they can reach), task oversight, a member of its assigned team, or an
 * invited viewer. Reads only — writes keep canReachTask.
 */
export async function canViewTask(db: any, params: { tenantId: string; taskId: string; actorId: string | null; permissions: ReadonlySet<string> | null }): Promise<boolean> {
  if (hasTaskOversight(params.permissions)) return true
  if (await canReachTask(db, params)) return true
  if (params.actorId && await isAssignedTeamMember(db, params.tenantId, params.actorId, params.taskId)) return true
  return Boolean(await findTaskViewerGrant(db, params.tenantId, params.actorId, params.taskId))
}

/** Branch 5: a member of the task's assigned team, whether or not someone has claimed it. */
async function isAssignedTeamMember(db: any, tenantId: string, userId: string, taskId: string): Promise<boolean> {
  const { data: task } = await db.from('tasks').select('assigned_team_id')
    .eq('id', taskId).eq('tenant_id', tenantId).is('deleted_at', null).maybeSingle()
  if (!task?.assigned_team_id) return false
  const { data: member } = await db.from('user_teams').select('user_id')
    .eq('team_id', task.assigned_team_id).eq('user_id', userId).maybeSingle()
  return Boolean(member)
}

/**
 * The ids among `taskIds` this person may see (TASK VISIBILITY), for reads
 * made with the service role on their behalf (user-bound API keys, MCP).
 * Oversight holders see them all; without a person (`userId` null) the
 * caller's permissions decide, so the ids come back unchanged. One
 * set-based query (task_visible_ids); fails closed.
 */
export async function filterVisibleTaskIds(db: any, params: { userId: string | null; permissions: ReadonlySet<string> | null; taskIds: string[] }): Promise<Set<string>> {
  const ids = [...new Set(params.taskIds.filter(Boolean).map(String))]
  if (!ids.length) return new Set()
  if (!params.userId || hasTaskOversight(params.permissions)) return new Set(ids)
  const { data, error } = await db.rpc('task_visible_ids', { p_user_id: params.userId, p_task_ids: ids })
  if (error || !Array.isArray(data)) return new Set()
  return new Set((data as unknown[]).map((row) => String(typeof row === 'object' && row !== null ? Object.values(row)[0] : row)))
}

/** Who may invite viewers to a task and remove them. */
export type ViewerManageBasis = 'assignee' | 'assigner' | 'manager' | 'workflow_manager' | 'admin' | 'credential'

export type ViewerManageDecision =
  | { allowed: true; basis: ViewerManageBasis }
  | { allowed: false; status: 403; code: 'forbidden'; message: string }

/**
 * Invite viewers / remove them (pure): the people who can act on the task —
 * the assignee or a collaborator, a member of the assigned team (team task),
 * the assigner (who created / assigned it), anyone in the assignee's manager
 * chain, a manager of the workflow, or an admin (tasks.complete_any; also a
 * credential with no person behind it). An invited viewer cannot invite
 * others (an invite is never one of these facts).
 */
export function decideViewerManagement(input: {
  actorId: string | null
  permissions: ReadonlySet<string> | null
  facts: TaskActorFacts
  assignerId?: string | null
}): ViewerManageDecision {
  const { actorId, permissions, facts } = input
  if (!actorId) {
    if (hasPermission(permissions, COMPLETE_ANY_PERMISSION)) return { allowed: true, basis: 'credential' }
    return { allowed: false, status: 403, code: 'forbidden', message: `Forbidden: inviting viewers needs a signed-in person (or the '${COMPLETE_ANY_PERMISSION}' permission)` }
  }
  if (facts.isAssignee || facts.isTeamMember) return { allowed: true, basis: 'assignee' }
  if (input.assignerId && input.assignerId === actorId) return { allowed: true, basis: 'assigner' }
  if (facts.managedAssigneeId) return { allowed: true, basis: 'manager' }
  if (facts.isWorkflowManager === true) return { allowed: true, basis: 'workflow_manager' }
  if (hasPermission(permissions, COMPLETE_ANY_PERMISSION)) return { allowed: true, basis: 'admin' }
  return {
    allowed: false, status: 403, code: 'forbidden',
    message: 'Forbidden: only the people working on this task (assignee, collaborators, the assigner, their managers, a manager of the workflow or an admin) can invite viewers',
  }
}

/**
 * May this person comment on the task (pure)? Everyone who may change it
 * (tasks.complete on a task they can reach — the earlier rule), and invited
 * viewers (they read and comment; nothing else).
 */
export function decideTaskComment(input: { permissions: ReadonlySet<string> | null; reachable: boolean; viewer: boolean }): boolean {
  if (input.reachable && hasPermission(input.permissions, 'tasks.complete')) return true
  if (input.viewer) return hasPermission(input.permissions, 'tasks.view_own') || hasPermission(input.permissions, 'tasks.view_all')
  return false
}

/** Load the task and apply decideViewerManagement (throws TaskAuthzError). */
export async function authorizeViewerManagement(db: any, params: {
  tenantId: string
  taskId: string
  actorId: string | null
  permissions: ReadonlySet<string> | null
  columns?: string
}): Promise<{ task: AuthzTask & Record<string, any>; basis: ViewerManageBasis }> {
  const columns = params.columns ? `${AUTHZ_TASK_COLUMNS}, assigner_id, title, ${params.columns}` : `${AUTHZ_TASK_COLUMNS}, assigner_id, title`
  const { data: task, error } = await db.from('tasks').select(columns)
    .eq('id', params.taskId).eq('tenant_id', params.tenantId).is('deleted_at', null).maybeSingle()
  if (error) throw new Error(error.message)
  if (!task) throw new TaskAuthzError(404, 'not_found', 'Task not found')
  const facts = await loadTaskActorFacts(db, task, params.actorId)
  const decision = decideViewerManagement({ actorId: params.actorId, permissions: params.permissions, facts, assignerId: task.assigner_id ?? null })
  if (!decision.allowed) {
    // Someone who can't even see the task gets 404 (no probing).
    if (params.actorId && !(await canViewTask(db, { tenantId: params.tenantId, taskId: params.taskId, actorId: params.actorId, permissions: params.permissions }))) {
      throw new TaskAuthzError(404, 'not_found', 'Task not found')
    }
    throw new TaskAuthzError(decision.status, decision.code, decision.message)
  }
  return { task, basis: decision.basis }
}
