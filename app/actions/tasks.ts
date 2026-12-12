'use server'

import { createClient, getCachedUser } from '@/lib/supabase/server'
import { requireSessionTenantId } from '@/lib/acting-tenant'
import { normalizeTaskFieldValue, UPDATABLE_TASK_FIELDS, validateTaskFieldValue } from '@/lib/task-fields'
import { sanitizeTaskDescription } from '@/lib/html-sanitize'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { kickQueueProcessor } from '@/lib/process-queue'
import { requirePermission } from '@/lib/permissions-server'
import { writeLifecycleEvent } from '@/lib/lifecycle-events'
import { ensureTenantInvitation } from '@/lib/invitations'
import { getServiceDb } from '@/lib/providers/db'
import { mergeTaskFieldValuesChecked } from '@/lib/forms/task-values'
import type { Json } from '@/lib/database.types'
import type { ActionResult } from '@/lib/action-result'
import { runAction } from '@/lib/actions/run-action'
import { fromSessionForTask } from '@/lib/actions/task-context'
import { fromSession } from '@/lib/services/context'
import * as tasksService from '@/lib/services/tasks'
import type { SubtaskRecord } from '@/lib/services/tasks'
import type { SubtaskInput } from '@/lib/tasks/subtask-input'
import { findRecentDuplicate } from '@/lib/recent-duplicate'
import { decideAcceptance, type QueueTaskFacts } from '@/lib/tasks/queue-rules'
import { decideAcceptanceForAssignees } from '@/lib/tasks/queue-rules-server'
import { delegatedTitle, delegationDb, recordDelegatedAssignments, routeAssignees, type DelegationMove } from '@/lib/tasks/delegation-server'
import { mapLimit } from '@/lib/media/http'

const REORDER_CONCURRENCY = 8

import { createActorServiceClient } from '@/lib/cron-auth'
/** Task-table and notification writes: end users hold no write grant on them (migration 20270130140000), so they run with the service role after this file's checks — carrying the acting user for the task triggers — always scoped to the task's workspace. */
const taskWriter = (actorId: string | null | undefined) => createActorServiceClient(actorId) as any


/** The ids of a client-supplied assignee list, each checked against the people the caller's own session can read. */
async function visibleAssigneeIds(supabase: Awaited<ReturnType<typeof createClient>>, raw: unknown): Promise<string[]> {
  if (raw == null) return []
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== 'string' || !id || id.length > 64)) throw new Error('Invalid assignees payload')
  const ids = [...new Set(raw as string[])]
  if (ids.length === 0) return []
  if (ids.length > 200) throw new Error('Assign a task to at most 200 people')
  const { data } = await supabase.from('users').select('id').in('id', ids)
  const visible = new Set(((data ?? []) as Array<{ id: string }>).map((row) => String(row.id)))
  if (ids.some((id) => !visible.has(id))) throw new Error('Assignee not found')
  return ids
}

export async function createTask(formData: FormData) {
  await requirePermission('tasks.create')
  const supabase = await createClient()

  const title = (formData.get('title') as string)?.trim()
  // Descriptions may be HTML: sanitised to the allowlist (lib/html-sanitize).
  const description = sanitizeTaskDescription(formData.get('description') as string | null)
  const priority = formData.get('priority') as string
  const dueDate = formData.get('due_date') as string
  const effort = formData.get('estimated_effort') as string
  const subtasksJson = formData.get('subtasks') as string
  const assigneeId = formData.get('assignee_id') as string
  const assigneeIdsJson = formData.get('assignee_ids') as string
  const assignmentMode = (formData.get('assignment_mode') as string) || 'single'
  const assignedTeamId = formData.get('assigned_team_id') as string
  const availableOutcomesJson = formData.get('available_outcomes') as string
  const allowRedirect = (formData.get('allow_redirect') as string) === 'true'
  const allowInviteOnRedirect = (formData.get('allow_invite_on_redirect') as string) === 'true'
  const redirectAssignmentMode = (formData.get('redirect_assignment_mode') as string) === 'many' ? 'many' : 'single'
  const redirectRecipientLimitMode = (formData.get('redirect_recipient_limit_mode') as string) === 'capped' ? 'capped' : 'unlimited'
  const redirectRecipientLimitRaw = formData.get('redirect_recipient_limit') as string

  if (!title) throw new Error('Title is required')

  // Parse client-supplied JSON up front with friendly errors (malformed
  // payloads previously threw opaque 500s mid-flow).
  const parseJson = (raw: string | null, label: string, fallback: any) => {
    if (!raw) return fallback
    try { return JSON.parse(raw) } catch { throw new Error(`Invalid ${label} payload`) }
  }
  const parsedSubtasks = parseJson(subtasksJson, 'subtasks', [])
  if (Array.isArray(parsedSubtasks)) {
    for (const subtask of parsedSubtasks) {
      if (subtask && typeof subtask.description === 'string') subtask.description = sanitizeTaskDescription(subtask.description)
    }
  }
  const parsedAvailableOutcomes = availableOutcomesJson ? parseJson(availableOutcomesJson, 'outcomes', null) : null

  const user = await getCachedUser()
  if (!user) throw new Error('Not authenticated')

  // The acting workspace (lib/acting-tenant.ts): refused for a deactivated
  // membership or a suspended workspace. create_task_with_subtasks derives the
  // same tenant from get_current_tenant_id(), which already falls back to the
  // home workspace, so no temporary workspace switch is needed.
  const createTenantId = await requireSessionTenantId(supabase)

  // assignee_ids is client JSON and the assignment writes below use the
  // service role: every id must be a person this user can see (their own
  // session, RLS) before anything is written. An unknown or foreign id would
  // otherwise put the task, and a notification carrying its title, in front
  // of someone in another workspace.
  const requestedAssigneeIds = await visibleAssigneeIds(supabase, parseJson(assigneeIdsJson, 'assignees', []))

  // A repeated submit (double click, retry) opens the task this user just
  // created (create_task_with_subtasks sets assigner_id = auth.uid()).
  const recent = await findRecentDuplicate<{ id: string }>(supabase, 'tasks', { tenant_id: createTenantId, assigner_id: user.id, title, parent_task_id: null })
  if (recent) redirect(`/tasks/${recent.id}`)

  const { data, error } = await supabase.rpc('create_task_with_subtasks', {
    p_title: title,
    p_description: description || undefined,
    p_priority: (priority as any) || 'medium',
    p_due_date: dueDate || undefined,
    p_estimated_effort: effort ? parseInt(effort) : undefined,
    p_assignee_id: assigneeId || undefined,
    p_subtasks: parsedSubtasks,
  })

  if (error) {
    throw new Error(error.message ?? 'Failed to create task')
  }

  const taskData = data as any

  // Update task with outcome config and acceptance status
  const updates: Record<string, any> = {}
  const metadata: Record<string, any> = {}
  if (parsedAvailableOutcomes) {
    updates.available_outcomes = parsedAvailableOutcomes
  }
  updates.allow_reassign = allowRedirect
  if (allowRedirect) {
    metadata.task_actions = {
      allow_invite_on_redirect: allowInviteOnRedirect,
      redirect_assignment_mode: redirectAssignmentMode,
      redirect_recipient_limit_mode: redirectAssignmentMode === 'many' ? redirectRecipientLimitMode : 'unlimited',
      redirect_recipient_limit: redirectAssignmentMode === 'many' && redirectRecipientLimitMode === 'capped'
        ? Math.max(1, Number(redirectRecipientLimitRaw || '1'))
        : null,
    }
  }
  if (Object.keys(metadata).length > 0) {
    updates.metadata = metadata
  }

  // Resolve assignee list
  let assigneeIds: string[] = requestedAssigneeIds
  // Fallback to single assignee_id
  if (assigneeIds.length === 0 && assigneeId) {
    assigneeIds = [assigneeId]
  }
  // A team task (assignment_mode 'team'): one task for the team, nobody on
  // it until a member claims it — the same semantics as Assign to… a team
  // and a workflow User Task assigned to a team (lib/services/home claimTask).
  const teamQueue = assignmentMode === 'team' && Boolean(assignedTeamId)
  // Any team id (team queue or "assign to a team's members") must be a team of this workspace:
  // it is written to the task with the service role below.
  if (assignedTeamId) {
    const { data: team } = await supabase.from('teams').select('id').eq('id', assignedTeamId).eq('tenant_id', createTenantId).maybeSingle()
    if (!team) {
        throw new Error('Team not found')
    }
  }
  if (teamQueue) assigneeIds = []
  // If team selected but no explicit user list, resolve from team
  if (!teamQueue && assigneeIds.length === 0 && assignedTeamId) {
    const { data: members } = await supabase
      .from('user_teams')
      .select('user_id')
      .eq('team_id', assignedTeamId)
    assigneeIds = members?.map((m: any) => m.user_id) ?? []
  }

  const tenantId = createTenantId
  // Queued (pending) or added (accepted): each assignee's own queue rules
  // decide (lib/tasks/queue-rules.ts); no assignee → the default rules.
  const queueFacts: QueueTaskFacts = {
    priority: priority || 'medium', source: 'manual', assigned_by_user_id: user.id, origins: ['manual', ...(assignedTeamId ? ['team'] : [])],
    form_id: null, workflow_id: null,
    assignment: assignmentMode === 'collaborative' ? 'collaborative' : assignedTeamId ? 'team' : 'individual',
    assigned_team_id: assignedTeamId || null,
    due_date: dueDate || null, title, description: description ?? null, has_attachments: false,
    is_subtask: Boolean(taskData?.task?.parent_task_id), tags: [],
  }
  // Out of office / delegation: each person may have delegated their tasks
  // (never back to you, the creator; assigning to yourself is never re-routed).
  const routingDb = await delegationDb(supabase)
  const routing = teamQueue
    ? null
    : await routeAssignees(routingDb, { tenantId, userIds: assigneeIds, facts: queueFacts, actorId: user.id, blockedIds: [user.id] })
  const delegationMoves: DelegationMove[] = routing?.moves ?? []
  if (routing) assigneeIds = routing.ids
  const delegatedFor = new Map(delegationMoves.map((m) => [m.to, m]))
  const noteTitle = async (assignee: string, fallback: string) => delegatedFor.has(assignee) ? delegatedTitle(routingDb, delegatedFor.get(assignee), title) : fallback
  const assigneeDecisions = await decideAcceptanceForAssignees(supabase, { tenantId, assigneeIds, facts: queueFacts })
  const acceptanceFor = (assignee: string | null | undefined) =>
    (assignee ? assigneeDecisions.get(assignee) : undefined) ?? decideAcceptance({ preferences: null, facts: queueFacts })
  const assignedBody = (assignee: string) =>
    acceptanceFor(assignee) === 'pending' ? `"${title}" needs your acceptance` : `"${title}" was added to your tasks`

  if (teamQueue) {
    // ─── Team task: the team's members claim it ───
    updates.assignment_mode = 'team'
    updates.assignment_type = 'team'
    updates.assignee_id = null
    updates.assigned_team_id = assignedTeamId
    updates.acceptance_status = acceptanceFor(null)
    await taskWriter(user.id).from('tasks').update(updates as any).eq('id', taskData.task.id).eq('tenant_id', tenantId)
  } else if (assignmentMode === 'individual' && assigneeIds.length > 1) {
    // ─── Individual mode: create copies ───
    const groupId = crypto.randomUUID()
    updates.assignment_mode = 'individual'
    updates.assignment_group_id = groupId
    if (assignedTeamId) updates.assigned_team_id = assignedTeamId

    const taskForAssignee = new Map<string, string>([[assigneeIds[0], taskData.task.id]])
    // Update the original task as the first copy
    updates.assignee_id = assigneeIds[0]
    updates.acceptance_status = acceptanceFor(assigneeIds[0])
    await taskWriter(user.id).from('tasks').update(updates as any).eq('id', taskData.task.id).eq('tenant_id', tenantId)

    // Create copies for remaining assignees
    for (let i = 1; i < assigneeIds.length; i++) {
      const { data: copy } = await supabase.rpc('create_task_with_subtasks', {
        p_title: title,
        p_description: description || undefined,
        p_priority: (priority as any) || 'medium',
        p_due_date: dueDate || undefined,
        p_estimated_effort: effort ? parseInt(effort) : undefined,
        p_assignee_id: assigneeIds[i],
        p_subtasks: parsedSubtasks,
      })
      if (copy) {
        const copyTask = (copy as any).task
        taskForAssignee.set(assigneeIds[i], copyTask.id)
        const copyUpdates: Record<string, any> = {
          assignment_mode: 'individual',
          assignment_group_id: groupId,
          acceptance_status: acceptanceFor(assigneeIds[i]),
        }
        if (assignedTeamId) copyUpdates.assigned_team_id = assignedTeamId
        if (availableOutcomesJson) copyUpdates.available_outcomes = updates.available_outcomes
        // accepted_at set when user accepts from queue
        await taskWriter(user.id).from('tasks').update(copyUpdates as any).eq('id', copyTask.id).eq('tenant_id', tenantId)
      }
    }

    // Notify all assignees (one insert, not one round trip per person)
    const assignedNotes = await Promise.all(assigneeIds.filter((aid) => aid !== user.id).map(async (aid) => ({
      user_id: aid, tenant_id: tenantId, type: 'task_assigned',
      title: await noteTitle(aid, 'New task assigned to you'),
      body: assignedBody(aid),
      task_id: taskForAssignee.get(aid) ?? taskData.task.id,
    })))
    if (assignedNotes.length) await taskWriter(user.id).from('notifications').insert(assignedNotes as any)
    for (const move of delegationMoves) {
      const copyId = taskForAssignee.get(move.to)
      if (copyId && tenantId) await recordDelegatedAssignments(routingDb, { tenantId, taskId: copyId, title, moves: [move], actorId: user.id })
    }
  } else if (assignmentMode === 'collaborative' && assigneeIds.length > 1) {
    // ─── Collaborative mode: one task, multiple assignees ───
    updates.assignment_mode = 'collaborative'
    updates.assignee_id = assigneeIds[0]
    updates.acceptance_status = acceptanceFor(assigneeIds[0])
    if (assignedTeamId) updates.assigned_team_id = assignedTeamId
    await taskWriter(user.id).from('tasks').update(updates as any).eq('id', taskData.task.id).eq('tenant_id', tenantId)

    // Insert task_assignees rows
    const assigneeRows = assigneeIds.map((aid, i) => ({
      tenant_id: tenantId,
      task_id: taskData.task.id,
      user_id: aid,
      role: i === 0 ? 'lead' : 'collaborator',
      ...(acceptanceFor(aid) === 'accepted'
        ? { acceptance_status: 'accepted', accepted_at: new Date().toISOString() }
        : { acceptance_status: 'pending', accepted_at: null }),
    }))
    await taskWriter(user.id).from('task_assignees').insert(assigneeRows)

    // Notify collaborators (one insert)
    const collaboratorNotes = assigneeIds.filter((aid) => aid !== user.id).map((aid) => ({
      user_id: aid, tenant_id: tenantId, type: 'task_assigned',
      title: 'Collaborative task assigned',
      body: `"${title}" — you've been added as a collaborator`,
      task_id: taskData.task.id,
    }))
    if (collaboratorNotes.length) await taskWriter(user.id).from('notifications').insert(collaboratorNotes as any)
    if (delegationMoves.length && tenantId) await recordDelegatedAssignments(routingDb, { tenantId, taskId: taskData.task.id, title, moves: delegationMoves, actorId: user.id })
  } else {
    // ─── Single assignment ───
    const singleAssignee = assigneeIds[0] || null
    updates.assignment_mode = 'single'
    updates.assignee_id = singleAssignee
    updates.acceptance_status = acceptanceFor(singleAssignee)
    if (assignedTeamId) updates.assigned_team_id = assignedTeamId
    if (Object.keys(updates).length > 0) {
      await taskWriter(user.id).from('tasks').update(updates as any).eq('id', taskData.task.id).eq('tenant_id', tenantId)
    }
    if (singleAssignee && singleAssignee !== user.id) {
      await taskWriter(user.id).from('notifications').insert({
        user_id: singleAssignee, tenant_id: tenantId, type: 'task_assigned',
        title: await noteTitle(singleAssignee, 'New task assigned to you'),
        body: assignedBody(singleAssignee),
        task_id: taskData.task.id,
      } as any)
    }
    if (delegationMoves.length && tenantId) await recordDelegatedAssignments(routingDb, { tenantId, taskId: taskData.task.id, title, moves: delegationMoves, actorId: user.id })
  }

  // Auto-invite assignees who aren't members of this tenant
  if (assigneeIds.length > 0 && tenantId) {
    // One lookup for every assignee (was one query each).
    const { data: assigneeUsers } = await supabase
      .from('users')
      .select('id, email, tenant_id')
      .in('id', [...new Set(assigneeIds)])
    for (const assigneeUser of (assigneeUsers ?? []) as Array<{ id: string; email: string | null; tenant_id: string | null }>) {
      if (assigneeUser.email && assigneeUser.tenant_id !== tenantId) {
        inviteAssigneeAsViewer(assigneeUser.email, tenantId, user.id).catch(() => {})
      }
    }
  }


  revalidatePath('/tasks')
  revalidatePath('/tasks/assigned')

  // Kick the workflow queue processor (non-blocking)
  kickQueueProcessor()


  redirect(`/tasks/${taskData.task.id}`)
}

/**
 * Invite a task's assignee who isn't a member of this workspace, as a Viewer.
 * Not exported (not a callable server action): the workspace and the inviter
 * come from the signed-in session of the task being created, and the role is
 * always viewer (governance audit 2026-11: the exported action took the
 * tenant, inviter and role — Owner included — from its caller). Runs with the
 * service role because invitations are writable only with Invite members.
 */
async function inviteAssigneeAsViewer(email: string, tenantId: string, invitedBy: string) {
  await ensureTenantInvitation({ supabase: getServiceDb() as unknown as Parameters<typeof ensureTenantInvitation>[0]['supabase'], tenantId, email, invitedBy, role: 'viewer' })
}

export async function updateTaskField(
  taskId: string,
  field: string,
  value: any
) {
  await requirePermission('tasks.complete')
  // Allowlist — this action is callable with arbitrary arguments from the
  // client, so without it any column (tenant_id, assignee_id, metadata,
  // event_id, ...) was writable by anyone with tasks.complete.
  if (!UPDATABLE_TASK_FIELDS.has(field)) {
    throw new Error(`Field "${field}" cannot be updated`)
  }
  const valueError = validateTaskFieldValue(field, value)
  if (valueError) throw new Error(valueError)
  // Only a task the person can reach (governance audit 2026-11: any task by id before).
  const ctx = await fromSessionForTask(taskId)
  await tasksService.requireTaskReach(ctx, taskId)

  const supabase = await createClient()
  if (field === 'status') {
    const { data: current } = await supabase.from('tasks').select('is_workflow_task, event_id').eq('id', taskId).maybeSingle()
    // A workflow task's status follows its workflow step (complete through the task action).
    if ((current as any)?.is_workflow_task && (current as any)?.event_id) throw new Error('A workflow task completes through its workflow step')
    if (value === 'completed') throw new Error('Complete a task with its outcome (Complete) rather than by editing its status')
  }
  const { error } = await taskWriter(ctx.actorId)
    .from('tasks')
    .update({ [field]: normalizeTaskFieldValue(field, value) } as any)
    .eq('id', taskId)
    .eq('tenant_id', ctx.tenantId)
    .select('tenant_id')
    .single()

  if (error) {
    throw new Error(error.message)
  }
  revalidatePath('/tasks')
  revalidatePath('/tasks/assigned')
  revalidatePath(`/tasks/${taskId}`)
  return { success: true }
}

/**
 * Save a draft of a task's field values (User Task `fields`) without
 * completing it. Values are validated for type only (required fields are
 * checked on completion) and merged into metadata.template_values.
 */
export async function saveTaskFieldValues(
  taskId: string,
  values: Record<string, unknown>,
  options: { onBehalf?: boolean; onBehalfNote?: string | null } = {},
): Promise<{ success: true } | { success: false; errors: Record<string, string> }> {
  await requirePermission('tasks.complete')
  const supabase = await createClient()

  const { data: task, error: loadError } = await supabase
    .from('tasks')
    .select('id, tenant_id, status, metadata, is_workflow_task, event_id')
    .eq('id', taskId)
    .is('deleted_at', null)
    .maybeSingle()
  if (loadError) throw new Error(loadError.message)
  if (!task) throw new Error('Task not found')
  // Workflow tasks: assignee only (or a manager on behalf) — the shared rule.
  if (task.is_workflow_task && task.event_id) {
    const { saveWorkflowTaskDraft } = await import('./task-queue')
    return saveWorkflowTaskDraft(taskId, values, options)
  }
  // Standard tasks: only one the person can reach.
  await tasksService.requireTaskReach(await fromSessionForTask(taskId), taskId)
  if (task.status === 'completed' || task.status === 'cancelled') {
    throw new Error('This task is closed and can no longer be edited')
  }

  const metadata = (task.metadata ?? {}) as Record<string, unknown>
  const { errors, templateValues } = await mergeTaskFieldValuesChecked(supabase, task.tenant_id, metadata, values, { partial: true, taskId })
  if (Object.keys(errors).length > 0) return { success: false, errors }

  const user = await getCachedUser()
  const { error } = await taskWriter(user?.id)
    .from('tasks')
    .update({ metadata: { ...metadata, template_values: templateValues } as Json })
    .eq('id', taskId)
    .eq('tenant_id', task.tenant_id)
  if (error) throw new Error(error.message)

  await writeLifecycleEvent({ supabase, tenantId: task.tenant_id, taskId, eventType: 'task_data_saved', actorId: user?.id ?? null, metadata: { fields: Object.keys(values) } })

  revalidatePath(`/tasks/${taskId}`)
  return { success: true }
}

export async function reorderTasks(
  taskIds: string[]
) {
  await requirePermission('tasks.assign')
  const ids = Array.isArray(taskIds) ? taskIds.filter((id) => typeof id === 'string').slice(0, 500) : []
  const ctx = await fromSession()
  // Every task must be one the person can reach, in their workspace — all checked before anything is
  // written (8 at a time: one after another, 100 tasks took ~100 sequential authorisation chains).
  await mapLimit(ids, REORDER_CONCURRENCY, (id) => tasksService.requireTaskReach(ctx, id))

  // Update sequence for each task based on new order (bounded: was one burst of up to 500 requests).
  // Service-role writer (hotfix 1bbfe596e: session clients may not write the task tables).
  await mapLimit(ids, REORDER_CONCURRENCY, (id, index) =>
    Promise.resolve(taskWriter(ctx.actorId)
      .from('tasks')
      .update({ sequence: index + 1 })
      .eq('id', id)
      .eq('tenant_id', ctx.tenantId)))
  revalidatePath('/tasks')
  revalidatePath('/tasks/assigned')
  return { success: true }
}

/*
 * Task status / comment actions for the task list and detail views (they
 * wrote to the tasks and lifecycle_events tables from the browser before).
 * They act in the task's own workspace and return { ok, error } so the UI
 * can show the failure.
 */

/** Complete a standard (non-workflow) task with an outcome and optional notes. */
export async function completeTaskWithOutcome(taskId: string, outcome: string, notes?: string | null): Promise<ActionResult<{ status: 'completed'; outcome: string }>> {
  return runAction('completeTaskWithOutcome', 'Failed to complete task', async () =>
    tasksService.completeStandardTask(await fromSessionForTask(taskId), taskId, { outcome, notes }))
}

export async function reopenTask(taskId: string): Promise<ActionResult<{ status: 'todo' }>> {
  return runAction('reopenTask', 'Failed to reopen task', async () =>
    tasksService.reopenTask(await fromSessionForTask(taskId), taskId))
}

/** Tick / untick a subtask; `logToTaskId` records the change on the root task's timeline. */
export async function setSubtaskCompleted(subtaskId: string, completed: boolean, logToTaskId?: string | null): Promise<ActionResult<{ status: string }>> {
  return runAction('setSubtaskCompleted', 'Failed to update subtask', async () =>
    tasksService.setSubtaskCompleted(await fromSessionForTask(subtaskId), subtaskId, completed, { logToTaskId }))
}

/**
 * Add a subtask to an open task — title plus optional subtitle, description,
 * estimate (minutes), due date, priority and tags. Anyone who can work on the
 * task (lib/services/tasks canAddSubtask: tasks.complete and a task the
 * person can reach), workflow tasks included.
 */
export async function addSubtask(parentTaskId: string, input: SubtaskInput): Promise<ActionResult<SubtaskRecord>> {
  return runAction('addSubtask', 'Failed to add the subtask', async () =>
    tasksService.addSubtask(await fromSessionForTask(parentTaskId), parentTaskId, input))
}

/** Edit a subtask's fields (same people as adding). */
export async function updateSubtask(subtaskId: string, input: SubtaskInput): Promise<ActionResult<SubtaskRecord>> {
  return runAction('updateSubtask', 'Failed to update the subtask', async () =>
    tasksService.updateSubtask(await fromSessionForTask(subtaskId), subtaskId, input))
}

export async function addTaskComment(taskId: string, message: string): Promise<ActionResult<{ message: string }>> {
  return runAction('addTaskComment', 'Failed to post comment', async () =>
    tasksService.addTaskComment(await fromSessionForTask(taskId), taskId, message))
}

/** Task with its subtask tree, or null when it doesn't exist / isn't visible. */
export async function getTaskTree(taskId: string): Promise<ActionResult<Awaited<ReturnType<typeof tasksService.getTaskTree>>>> {
  return runAction('getTaskTree', 'Failed to load task', async () => tasksService.getTaskTree(await fromSession(), taskId))
}
