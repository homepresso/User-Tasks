'use server'

import { privilegedDb } from '@/lib/providers/db/user-scoped'
import { createClient, getCachedUser } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { kickQueueProcessor } from '@/lib/process-queue'
import { getUserPermissions, requirePermission } from '@/lib/permissions-server'
import { resolveRedirectInviteRole } from '@/lib/invitation-roles'
import { ensureTenantInvitation, INVITABLE_ROLES } from '@/lib/invitations'
import { QUEUE_TASK_COLUMNS, queueFactsFromTask, type QueueTaskFacts } from '@/lib/tasks/queue-rules'
import { acceptanceForAssignee, decideAcceptanceForAssignees } from '@/lib/tasks/queue-rules-server'
import { blockedFromTask, delegatedTitle, delegationDb, recordDelegatedAssignments, routeAssignee, routeAssignees, runStarterOf } from '@/lib/tasks/delegation-server'

import { createActorServiceClient, createServiceClient } from '@/lib/cron-auth'
import { syncRuleVoters } from '@/lib/tasks/task-rules-sweep'
/** Task-table and notification writes: end users hold no write grant on them (migration 20270130140000), so they run with the service role after this file's checks — carrying the acting user for the task triggers — always scoped to the task's workspace. */
const taskWriter = (actorId: string | null | undefined) => createActorServiceClient(actorId) as any


export async function respondToTask(
  taskId: string,
  action: 'accepted' | 'held' | 'rejected',
  comment?: string
): Promise<{ success: true } | { success: false; error: string }> {
  // Expected failures come back as { success: false, error } — production
  // builds hide the message of a thrown server-action error.
  await requirePermission('tasks.complete')
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) return { success: false, error: 'You are signed out. Sign in again and retry.' }

  // Require comment for hold/reject
  if ((action === 'held' || action === 'rejected') && !comment?.trim()) {
    return { success: false, error: 'A comment is required when holding or rejecting a task' }
  }

  // Get the task to verify ownership and get assigner info
  const { data: task } = await supabase
    .from('tasks')
    .select('id, title, status, tenant_id, assigner_id, assignee_id, acceptance_status, assignment_mode')
    .eq('id', taskId)
    .single()

  if (!task) return { success: false, error: 'Task not found' }

  const isCollaborative = (task as any).assignment_mode === 'collaborative'
  const now = new Date().toISOString()

  if (isCollaborative) {
    // Update the user's row in task_assignees. Verify membership first —
    // previously a non-member's response silently no-opped and still
    // reported success.
    const { data: membership } = await (supabase as any)
      .from('task_assignees')
      .select('id')
      .eq('task_id', taskId)
      .eq('user_id', user.id)
      .maybeSingle()
    if (!membership) return { success: false, error: 'Only the people assigned to this task can accept or decline it.' }

    await taskWriter(user.id)
      .from('task_assignees')
      .update({
        acceptance_status: action,
        acceptance_comment: comment?.trim() || null,
        accepted_at: action === 'accepted' ? now : null,
      })
      .eq('tenant_id', String((task as any).tenant_id))
      .eq('task_id', taskId)
      .eq('user_id', user.id)
  } else {
    // Verify ownership for single/individual tasks
    if ((task as any).assignee_id !== user.id) return { success: false, error: 'Only the person assigned to this task can accept or decline it.' }

    const updates: Record<string, any> = {
      acceptance_status: action,
      acceptance_comment: comment?.trim() || null,
    }
    if (action === 'accepted') {
      updates.accepted_at = now
      // Parity with the v1 API: accepting starts the task (never regress a
      // task that has already moved further along).
      const currentStatus = String((task as any).status ?? '')
      if (['todo', 'draft', 'blocked', ''].includes(currentStatus)) updates.status = 'in_progress'
    }
    if (action === 'rejected') updates.status = 'cancelled'

    await taskWriter(user.id).from('tasks').update(updates as any).eq('id', taskId).eq('tenant_id', String((task as any).tenant_id))
  }

  // Record lifecycle event
  await privilegedDb(supabase).from('lifecycle_events').insert({
    tenant_id: (task as any).tenant_id,
    task_id: taskId,
    event_type: `task_${action}`,
    actor_id: user.id,
    metadata: { action, comment: comment?.trim() || null },
  } as any)

  // Get user display name for notification
  const { data: profile } = await supabase
    .from('users')
    .select('display_name')
    .eq('id', user.id)
    .single()
  const displayName = (profile as any)?.display_name || 'Someone'

  // Notify the assigner
  const assignerId = (task as any).assigner_id
  if (assignerId) {
    const actionLabel = action === 'accepted' ? 'accepted' : action === 'held' ? 'put on hold' : 'rejected'
    await taskWriter(user.id).from('notifications').insert({
      user_id: assignerId,
      tenant_id: (task as any).tenant_id,
      type: `task_${action}`,
      title: `Task ${actionLabel}`,
      body: `${displayName} has ${actionLabel} "${(task as any).title}"${comment ? `: "${comment.trim()}"` : ''}`,
      task_id: taskId,
    } as any)
  }

  revalidatePath('/tasks')
  revalidatePath('/tasks/assigned')
  revalidatePath(`/tasks/${taskId}`)

  // Kick the workflow queue (acceptance changes may trigger task_submitted workflows)
  kickQueueProcessor()

  return { success: true }
}

export async function rerouteTask(
  taskId: string,
  action: 'redirect' | 'escalate',
  options: {
    targetUserId?: string
    targetUserIds?: string[]
    targetEmail?: string
    targetEmails?: string[]
    inviteIfNeeded?: boolean
    inviteRole?: (typeof INVITABLE_ROLES)[number]
    comment?: string
  } = {}
) {
  await requirePermission('tasks.complete')
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) throw new Error('Not authenticated')

  const normalizedEmail = options.targetEmail?.toLowerCase().trim() || null
  const comment = options.comment?.trim() || null

  if (!options.targetUserId && !normalizedEmail) {
    throw new Error(action === 'redirect' ? 'Choose a user or enter an email to redirect this task' : 'Choose a user to escalate this task')
  }

  const { data: task } = await supabase
    .from('tasks')
    .select(`id, tenant_id, assigner_id, assignee_id, allow_reassign, allow_escalate, allow_delegate, workflow_run_id, acceptance_status, ${QUEUE_TASK_COLUMNS}`)
    .eq('id', taskId)
    .single()

  if (!task) throw new Error('Task not found')
  const isCollaborative = (task as any).assignment_mode === 'collaborative'
  if (isCollaborative) {
    const { data: membership } = await (supabase as any)
      .from('task_assignees')
      .select('id')
      .eq('task_id', taskId)
      .eq('user_id', user.id)
      .maybeSingle()
    if (!membership?.id) throw new Error('You are not an assignee on this task')
  } else if ((task as any).assignee_id !== user.id) {
    throw new Error('You are not the assignee')
  }

  if (action === 'redirect' && (task as any).allow_reassign !== true) {
    throw new Error('Redirect is not enabled for this task')
  }
  if (action === 'escalate' && (task as any).allow_escalate === false) {
    throw new Error('Escalation is not enabled for this task')
  }

  const metadata = ((task as any).metadata ?? {}) as Record<string, any>
  const taskActions = ((metadata.task_actions ?? {}) as Record<string, any>)
  const allowInviteOnRedirect = action === 'redirect' && taskActions.allow_invite_on_redirect === true
  // Redirecting needs only tasks.complete: the role is the task's configured one unless the
  // caller may invite (team.invite), and Admin / Owner need team.change_roles.
  const redirectPerms = await getUserPermissions()
  const inviteRoleResult = resolveRedirectInviteRole({ requested: options.inviteRole, configured: taskActions.invite_role, has: (p) => redirectPerms.has(p) })
  if (!inviteRoleResult.ok) throw new Error(inviteRoleResult.error)
  const inviteRole = inviteRoleResult.role
  const redirectAssignmentMode = taskActions.redirect_assignment_mode === 'many' ? 'many' : 'single'
  const redirectRecipientLimitMode = taskActions.redirect_recipient_limit_mode === 'capped' ? 'capped' : 'unlimited'
  const redirectRecipientLimit = redirectRecipientLimitMode === 'capped'
    ? Math.max(1, Number(taskActions.redirect_recipient_limit ?? 1))
    : null

  // The recipient's queue rules decide Queued (pending) or added (accepted).
  const queueFacts: QueueTaskFacts = queueFactsFromTask(task as any, { assignedBy: user.id, origins: [action === 'escalate' ? 'escalation' : 'redirect'] })

  const targetUserIds = new Set<string>([
    ...(options.targetUserId ? [options.targetUserId] : []),
    ...(options.targetUserIds ?? []),
  ].filter(Boolean))
  const targetEmails = Array.from(new Set([
    ...(normalizedEmail ? [normalizedEmail] : []),
    ...((options.targetEmails ?? []).map((email) => email.toLowerCase().trim()).filter(Boolean)),
  ]))
  let targetUserId = options.targetUserId ?? null
  let targetEmail = normalizedEmail

  if (action === 'redirect' && redirectAssignmentMode === 'many') {
    const requestedRecipientCount = targetUserIds.size + targetEmails.length
    if (redirectRecipientLimitMode === 'capped' && redirectRecipientLimit !== null && requestedRecipientCount > redirectRecipientLimit) {
      throw new Error(`You can redirect this task to up to ${redirectRecipientLimit} people`)
    }

    const resolvedUsers: { id: string; email: string | null; display_name?: string | null }[] = []
    for (const userId of targetUserIds) {
      const lookup: any = (supabase as any)
        .from('users')
        .select('id, email, display_name')
        .eq('id', userId)
        .eq('tenant_id' as any, (task as any).tenant_id)
        .maybeSingle()
      const { data } = await lookup
      if (data?.id) resolvedUsers.push(data)
    }

    const inviteResults: Array<{ email: string; invitationId: string | null; emailSent: boolean; emailError: string | null }> = []
    for (const email of targetEmails) {
      const lookup: any = (supabase as any)
        .from('users')
        .select('id, email, display_name')
        .eq('tenant_id' as any, (task as any).tenant_id)
        .eq('email', email)
        .maybeSingle()
      const { data } = await lookup
      if (data?.id) {
        if (!resolvedUsers.some(u => u.id === data.id)) resolvedUsers.push(data)
        continue
      }
      if (allowInviteOnRedirect && options.inviteIfNeeded !== false) {
        const inviteResult = await ensureTenantInvitation({
          supabase,
          tenantId: (task as any).tenant_id,
          email,
          invitedBy: user.id,
          role: inviteRole,
        })
        inviteResults.push({
          email,
          invitationId: inviteResult.invitationId,
          emailSent: inviteResult.emailSent,
          emailError: inviteResult.emailError ?? null,
        })
      } else {
        throw new Error(`No tenant user found for ${email}`)
      }
    }

    if (resolvedUsers.length === 0) {
      return {
        success: true,
        invited: inviteResults.length > 0,
        redirected: false,
        message: 'Invitations sent. The task stays with you until at least one target user becomes available.',
        invitations: inviteResults,
      }
    }

    // Out of office / delegation: each person picked may have delegated their tasks.
    const routingDb = await delegationDb(supabase)
    const routing = await routeAssignees(routingDb, {
      tenantId: String((task as any).tenant_id), userIds: resolvedUsers.map((target) => target.id),
      facts: { ...queueFacts, assignment: 'collaborative' }, actorId: user.id,
      allowDelegate: (task as any).allow_delegate !== false, blockedIds: blockedFromTask(task as any, [await runStarterOf(routingDb, task as any)]),
    })
    if (routing.moves.length) {
      const extra = routing.ids.filter((id) => !resolvedUsers.some((u) => u.id === id))
      const { data: extraUsers } = extra.length ? await (routingDb as any).from('users').select('id, email, display_name').in('id', extra) : { data: [] }
      const byId = new Map<string, { id: string; email: string | null; display_name?: string | null }>([...resolvedUsers, ...((extraUsers ?? []) as any[])].map((u) => [String(u.id), u]))
      resolvedUsers.splice(0, resolvedUsers.length, ...routing.ids.map((id) => byId.get(id)).filter((u): u is { id: string; email: string | null; display_name?: string | null } => Boolean(u)))
    }
    const recipientDecisions = await decideAcceptanceForAssignees(supabase, {
      tenantId: String((task as any).tenant_id),
      assigneeIds: resolvedUsers.map((target) => target.id),
      facts: { ...queueFacts, assignment: 'collaborative' },
    })
    const acceptanceFor = (userId: string) => recipientDecisions.get(userId) ?? 'pending'
    await taskWriter(user.id).from('tasks').update({
      assignment_mode: 'collaborative',
      assignee_id: resolvedUsers[0].id,
      acceptance_status: acceptanceFor(resolvedUsers[0].id),
    } as any).eq('id', taskId).eq('tenant_id', String((task as any).tenant_id))
    // Diff instead of delete-all: retained assignees keep their acceptance
    // state (the previous wipe reset everyone to pending on every redirect).
    const { data: existingAssignees } = await (supabase as any)
      .from('task_assignees')
      .select('user_id')
      .eq('task_id', taskId)
    const existingIds = new Set(((existingAssignees ?? []) as any[]).map((row) => String(row.user_id)))
    const nextIds = new Set(resolvedUsers.map((target) => String(target.id)))
    const removedIds = [...existingIds].filter((id) => !nextIds.has(id))
    if (removedIds.length > 0) {
      await taskWriter(user.id).from('task_assignees').delete().eq('tenant_id', String((task as any).tenant_id)).eq('task_id', taskId).in('user_id', removedIds)
    }
    const newAssignees = resolvedUsers.filter((target) => !existingIds.has(String(target.id)))
    if (newAssignees.length > 0) {
      await taskWriter(user.id).from('task_assignees').insert(
        newAssignees.map((target) => ({
          tenant_id: (task as any).tenant_id,
          task_id: taskId,
          user_id: target.id,
          role: existingIds.size === 0 && target.id === resolvedUsers[0].id ? 'lead' : 'collaborator',
          ...(acceptanceFor(target.id) === 'accepted'
            ? { acceptance_status: 'accepted', accepted_at: new Date().toISOString() }
            : { acceptance_status: 'pending', accepted_at: null }),
        }))
      )
    }
    // Task rules: the redirected people take the redirecting person's place, or count as themselves.
    await syncRuleVoters(createServiceClient() as any, taskId, { added: newAssignees.map((target) => String(target.id)), removed: removedIds, redirectedFrom: user.id })

    for (const target of resolvedUsers) {
      await taskWriter(user.id).from('notifications').insert({
        user_id: target.id,
        tenant_id: (task as any).tenant_id,
        type: 'task_assigned',
        title: `Redirected: ${(task as any).title}`,
        body: comment || 'You have been added to a redirected collaborative task.',
        task_id: taskId,
      } as any)
    }

    if (routing.moves.length) await recordDelegatedAssignments(routingDb, { tenantId: String((task as any).tenant_id), taskId, title: (task as any).title, moves: routing.moves, actorId: user.id })

    await privilegedDb(supabase).from('lifecycle_events').insert({
      tenant_id: (task as any).tenant_id,
      task_id: taskId,
      actor_id: user.id,
      event_type: 'task_redirected',
      metadata: {
        redirect_assignment_mode: 'many',
        to_user_ids: resolvedUsers.map(u => u.id),
        invited_emails: inviteResults.map(i => i.email),
        comment,
      },
    } as any)

    revalidatePath('/tasks')
    revalidatePath('/tasks/assigned')
    revalidatePath(`/tasks/${taskId}`)
    kickQueueProcessor()

    return {
      success: true,
      invited: inviteResults.length > 0,
      redirected: true,
      redirectAssignmentMode: 'many',
      redirectRecipientLimitMode,
      redirectRecipientLimit,
      targetUserIds: resolvedUsers.map(u => u.id),
      targetUserNames: resolvedUsers.map(u => u.display_name ?? u.email ?? u.id),
      invitations: inviteResults,
      message: inviteResults.length > 0
        ? 'Task redirected to multiple users and invitations sent where needed.'
        : 'Task redirected to multiple users.',
    }
  }

  if (!targetUserId && targetEmail) {
    const targetUserLookup: any = (supabase as any)
      .from('users')
      .select('id, email')
      .eq('tenant_id' as any, (task as any).tenant_id)
      .eq('email', targetEmail)
      .maybeSingle()
    const { data: existingUser } = await targetUserLookup

    if (existingUser?.id) {
      targetUserId = existingUser.id
      targetEmail = existingUser.email ?? targetEmail
    } else if (allowInviteOnRedirect && options.inviteIfNeeded !== false) {
      const inviteResult = await ensureTenantInvitation({
        supabase,
        tenantId: (task as any).tenant_id,
        email: targetEmail,
        invitedBy: user.id,
        role: inviteRole,
      })

      await privilegedDb(supabase).from('lifecycle_events').insert({
        tenant_id: (task as any).tenant_id,
        task_id: taskId,
        event_type: 'comment_added',
        actor_id: user.id,
        metadata: {
          action: 'redirect_invite_sent',
          target_email: targetEmail,
          invite_role: inviteRole,
          invitation_id: inviteResult.invitationId,
          comment,
        },
      } as any)

      revalidatePath('/tasks')
      revalidatePath('/tasks/assigned')
      revalidatePath(`/tasks/${taskId}`)

      return {
        success: true,
        invited: true,
        redirected: false,
        targetEmail,
        invitationId: inviteResult.invitationId,
        emailSent: inviteResult.emailSent,
        emailError: inviteResult.emailError ?? null,
        message: 'Invitation sent. The task stays with you until that person joins the organisation.',
      }
    } else {
      throw new Error('No tenant user found for that email')
    }
  }

  if (!targetUserId) {
    throw new Error(`A target user is required to ${action} this task`)
  }

  const targetUserByIdLookup: any = (supabase as any)
    .from('users')
    .select('id, email, display_name')
    .eq('id', targetUserId)
    .eq('tenant_id' as any, (task as any).tenant_id)
    .maybeSingle()
  const { data: pickedUser } = await targetUserByIdLookup

  if (!pickedUser?.id) throw new Error('Target user not found in this organisation')
  // Out of office / delegation: the person picked may have delegated their tasks.
  const singleRoutingDb = await delegationDb(supabase)
  const singleRoute = await routeAssignee(singleRoutingDb, {
    tenantId: String((task as any).tenant_id), userId: String(pickedUser.id), facts: queueFacts, actorId: user.id,
    allowDelegate: (task as any).allow_delegate !== false, blockedIds: blockedFromTask(task as any, [await runStarterOf(singleRoutingDb, task as any)]),
  })
  let targetUser = pickedUser
  if (singleRoute.move && singleRoute.userId) {
    const { data: delegateUser } = await (singleRoutingDb as any).from('users').select('id, email, display_name').eq('id', singleRoute.userId).maybeSingle()
    if (delegateUser?.id) targetUser = delegateUser
  }

  await taskWriter(user.id).from('tasks').update({
    assignee_id: targetUser.id,
    acceptance_status: await acceptanceForAssignee(supabase, targetUser.id, queueFacts, undefined, { tenantId: String((task as any).tenant_id) }),
  } as any).eq('id', taskId).eq('tenant_id', String((task as any).tenant_id))

  await taskWriter(user.id).from('notifications').insert({
    user_id: targetUser.id,
    tenant_id: (task as any).tenant_id,
    type: action === 'escalate' ? 'task_escalated' : 'task_assigned',
    title: singleRoute.move && targetUser.id !== pickedUser.id
      ? await delegatedTitle(singleRoutingDb, singleRoute.move, String((task as any).title))
      : action === 'escalate' ? `Escalated: ${(task as any).title}` : `Redirected: ${(task as any).title}`,
    body: comment || `This task has been ${action === 'escalate' ? 'escalated' : 'redirected'} to you.`,
    task_id: taskId,
  } as any)
  if (singleRoute.move && targetUser.id !== pickedUser.id) {
    await recordDelegatedAssignments(singleRoutingDb, { tenantId: String((task as any).tenant_id), taskId, title: (task as any).title, moves: [singleRoute.move], actorId: user.id })
  }

  await privilegedDb(supabase).from('lifecycle_events').insert({
    tenant_id: (task as any).tenant_id,
    task_id: taskId,
    actor_id: user.id,
    event_type: action === 'escalate' ? 'task_escalated' : 'task_redirected',
    metadata: {
      to_user_id: targetUser.id,
      target_email: targetUser.email ?? targetEmail,
      comment,
    },
  } as any)

  revalidatePath('/tasks')
  revalidatePath('/tasks/assigned')
  revalidatePath(`/tasks/${taskId}`)

  kickQueueProcessor()

  return {
    success: true,
    invited: false,
    redirected: true,
    targetUserId: targetUser.id,
    targetEmail: targetUser.email ?? targetEmail,
    targetUserName: targetUser.display_name ?? null,
  }
}

/** Session context in the task's own workspace (the unified view can open any of the user's tenants). */
async function sessionContextForTask(taskId: string) {
  const supabase = await createClient()
  const { data: task } = await supabase.from('tasks').select('id, tenant_id').eq('id', taskId).is('deleted_at', null).maybeSingle()
  if (!task) throw new Error('Task not found')
  const { fromSession } = await import('@/lib/services/context')
  return fromSession({ tenantId: String(task.tenant_id) })
}

function revalidateTask(taskId: string) {
  revalidatePath('/tasks')
  revalidatePath('/tasks/assigned')
  revalidatePath('/tasks/team')
  revalidatePath(`/tasks/${taskId}`)
}

/**
 * Submit a response to a workflow-generated task (lib/services/task-actions.ts):
 * the assignee, or a manager acting on behalf with a note. For single-response
 * tasks this completes immediately; multi-response tasks record the response
 * and evaluate the completion rule.
 */
export async function completeWorkflowTask(
  taskId: string,
  outcome: string,
  outcomeNotes?: string,
  values?: Record<string, unknown>,
  options: { buttonId?: string | null; onBehalf?: boolean; onBehalfNote?: string | null } = {},
) {
  await requirePermission('tasks.complete')
  const ctx = await sessionContextForTask(taskId)
  const { completeWorkflowTaskAction } = await import('@/lib/services/task-actions')
  let result
  try {
    result = await completeWorkflowTaskAction(ctx, taskId, {
      outcome,
      notes: outcomeNotes ?? null,
      values: values ?? null,
      buttonId: options.buttonId ?? null,
      onBehalf: options.onBehalf === true,
      onBehalfNote: options.onBehalfNote ?? null,
    }, { via: 'ui', notifyAssigner: true })
  } catch (error) {
    const { isServiceError } = await import('@/lib/services/context')
    if (isServiceError(error)) return { success: false as const, status: 'error' as const, error: error.message, code: error.code }
    throw error
  }

  if (result.status === 'invalid') {
    return { success: false as const, status: 'invalid' as const, errors: result.errors }
  }
  revalidateTask(taskId)
  if (result.status === 'waiting') {
    return { success: true as const, status: 'waiting' as const, responses: result.responses, needed: result.needed, onBehalfOf: result.on_behalf_of }
  }
  // The task IS completed even when the resume fails — report both facts so
  // the UI can tell the user instead of silently succeeding.
  return {
    success: true as const, status: 'completed' as const, outcome: result.outcome, responses: result.responses,
    workflowResumed: result.workflow_resumed, workflowError: result.workflow_error, runId: result.run_id,
    resumed: result.workflow_resumed ? 'queued' as const : null, onBehalfOf: result.on_behalf_of,
  }
}

/** Save a workflow task's draft form values (assignee, or a manager on behalf). */
export async function saveWorkflowTaskDraft(taskId: string, values: Record<string, unknown>, options: { onBehalf?: boolean; onBehalfNote?: string | null } = {}) {
  await requirePermission('tasks.complete')
  const ctx = await sessionContextForTask(taskId)
  const { saveWorkflowTaskValues } = await import('@/lib/services/task-actions')
  const { isServiceError } = await import('@/lib/services/context')
  try {
    const saved = await saveWorkflowTaskValues(ctx, taskId, values, options)
    revalidatePath(`/tasks/${taskId}`)
    return saved
  } catch (error) {
    if (isServiceError(error)) return { success: false as const, errors: { _form: error.message } }
    throw error
  }
}

/**
 * Reassign a report's open task to another of the actor's reports or to
 * themselves (the manager view). lib/services/manager-tasks.ts.
 */
export async function reassignReportTask(taskId: string, targetUserId: string, comment?: string | null) {
  await requirePermission('tasks.assign')
  const ctx = await sessionContextForTask(taskId)
  const { reassignReportTask: reassign } = await import('@/lib/services/manager-tasks')
  const { isServiceError } = await import('@/lib/services/context')
  try {
    const result = await reassign(ctx, taskId, { target_user_id: targetUserId, comment: comment ?? null })
    revalidateTask(taskId)
    return { success: true as const, ...result }
  } catch (error) {
    if (isServiceError(error)) return { success: false as const, error: error.message }
    throw error
  }
}
/**
 * A task form's button (task metadata `form_buttons`, set when the step's
 * form has a button bar): Save draft saves the values; Submit / outcome
 * buttons complete the task (Submit with the step's first outcome, an
 * outcome button with its outcome) and then run the button's actions —
 * workflows started on the server for the assignee, the message / success
 * screen / redirect returned for the browser. The button is read from the
 * task, never from the request. A second click on a completed task is
 * refused without side effects.
 */
export async function completeTaskWithFormButton(
  taskId: string,
  buttonId: string,
  values?: Record<string, unknown>,
  outcomeNotes?: string,
  options: { onBehalf?: boolean; onBehalfNote?: string | null } = {},
) {
  await requirePermission('tasks.complete')
  const supabase = await createClient()
  const { data: task } = await supabase.from('tasks').select('id, tenant_id, status, available_outcomes, metadata').eq('id', taskId).maybeSingle()
  if (!task) throw new Error('Task not found')
  const meta = (task.metadata ?? {}) as Record<string, unknown>
  const { normalizeFormButtons, isSubmittingButton } = await import('@/lib/forms/buttons')
  // An in-form Submit button presses the bar's Submit (the defaults when the step stored none).
  const { submittingButtonKeys } = await import('@/lib/forms/form-state')
  const { normalizeTaskFields } = await import('@/lib/task-field-schema')
  if (!Array.isArray(meta.form_buttons) && !submittingButtonKeys(normalizeTaskFields(meta.fields)).length) return { success: false as const, error: 'This task has no form buttons' }
  const button = normalizeFormButtons(meta.form_buttons).find((b) => b.id === buttonId)
  if (!button) return { success: false as const, error: 'That button is not on this form' }
  if (task.status === 'completed' || task.status === 'cancelled') return { success: false as const, error: 'This task is already closed' }

  if (button.kind === 'draft') {
    const saved = await saveWorkflowTaskDraft(taskId, values ?? {}, options)
    if (!saved.success) return { success: false as const, status: 'invalid' as const, errors: saved.errors }
    const { planButtonEffects } = await import('@/lib/forms/buttons')
    return { success: true as const, status: 'saved' as const, effects: planButtonEffects(button, { values: values ?? {} }) }
  }
  if (!isSubmittingButton(button)) return { success: false as const, error: `"${button.label}" does not submit the form` }

  const outcomes = (task.available_outcomes ?? []) as string[]
  const outcome = button.kind === 'outcome' ? (button.outcome ?? button.label) : (outcomes[0] ?? 'completed')
  if (outcomes.length && !outcomes.includes(outcome)) return { success: false as const, error: `"${outcome}" is not an outcome of this task` }

  const result = await completeWorkflowTask(taskId, outcome, outcomeNotes, values, { buttonId: button.id, ...options })
  if (!result.success) return result

  // The button's actions run with the values as stored (validated) on the task.
  const [{ fromSession }, { createServiceClient }, { runButtonActions }] = await Promise.all([
    import('@/lib/services/context'),
    import('@/lib/cron-auth'),
    import('@/lib/services/form-submissions'),
  ])
  const db = createServiceClient()
  const { data: after } = await db.from('tasks').select('metadata').eq('id', taskId).eq('tenant_id', task.tenant_id).maybeSingle()
  const stored = (((after?.metadata ?? {}) as Record<string, unknown>).template_values ?? {}) as Record<string, unknown>
  const ctx = await fromSession({ tenantId: String(task.tenant_id) })
  const formRef = (meta.form_ref ?? {}) as { form_id?: string; name?: string }
  const { normalizeTaskFields: fieldsOf } = await import('@/lib/task-field-schema')
  const { runs, effects, table_changes } = await runButtonActions(ctx, db, {
    button,
    values: stored,
    form: { id: formRef.form_id ?? taskId, name: formRef.name ?? 'Task form' },
    submissionId: null,
    taskId,
    fields: fieldsOf(meta.fields),
    layout: meta.form_layout,
  })
  return { ...result, effects, runs, table_changes }
}

/**
 * Invite someone into a task: add people as collaborators (task_assignees),
 * keeping everyone already on it. Allowed for the task's assignee (or a
 * collaborator) when the task allows several people — allow_reassign and
 * metadata.task_actions.redirect_assignment_mode "many" — within its
 * recipient cap (everyone on the task counts). Emails of people not yet in
 * the organisation get an invitation when allow_invite_on_redirect is on
 * (invite them into the task once they've joined). A single-assignee task
 * becomes collaborative with its assignee as lead (their acceptance kept).
 * Each new person's queue rules decide Queued (pending) or added (accepted).
 */
export async function inviteToTask(
  taskId: string,
  options: { userIds?: string[]; emails?: string[]; comment?: string } = {},
) {
  await requirePermission('tasks.complete')
  const supabase = await createClient()
  const user = await getCachedUser()
  if (!user) throw new Error('Not authenticated')
  const comment = options.comment?.trim() || null
  const requestedIds = Array.from(new Set((options.userIds ?? []).map(String).filter(Boolean)))
  const requestedEmails = Array.from(new Set((options.emails ?? []).map((e) => e.toLowerCase().trim()).filter(Boolean)))
  if (!requestedIds.length && !requestedEmails.length) throw new Error('Choose someone to invite')
  if (requestedIds.length + requestedEmails.length > 50) throw new Error('Invite at most 50 people at a time')

  const { data: task } = await supabase
    .from('tasks')
    .select(`id, status, tenant_id, assignee_id, acceptance_status, accepted_at, allow_reassign, allow_delegate, workflow_run_id, ${QUEUE_TASK_COLUMNS}`)
    .eq('id', taskId)
    .single()
  if (!task) throw new Error('Task not found')
  const t = task as any
  if (t.status === 'completed' || t.status === 'cancelled') throw new Error('This task is already closed')

  const { data: existingRows } = await (supabase as any)
    .from('task_assignees').select('user_id').eq('task_id', taskId)
  const existingIds = new Set(((existingRows ?? []) as any[]).map((row) => String(row.user_id)))
  const isCollaborative = t.assignment_mode === 'collaborative'
  if (isCollaborative ? !existingIds.has(user.id) : t.assignee_id !== user.id) {
    throw new Error(isCollaborative ? 'You are not an assignee on this task' : 'You are not the assignee')
  }

  const { redirectSettings } = await import('@/lib/tasks/quick-actions')
  const settings = redirectSettings(t.metadata)
  if (t.allow_reassign !== true || settings.mode !== 'many') throw new Error('Inviting people is not enabled for this task')
  if (requestedEmails.length && !settings.allowEmail) throw new Error('Inviting by email is not enabled for this task')
  const invitePerms = await getUserPermissions()
  const inviteRoleResult = resolveRedirectInviteRole({ configured: t.metadata?.task_actions?.invite_role, has: (p) => invitePerms.has(p) })
  if (!inviteRoleResult.ok) throw new Error(inviteRoleResult.error)
  const inviteRole = inviteRoleResult.role

  // People in the task's workspace; unknown emails get an organisation invitation.
  const tenantId = String(t.tenant_id)
  const resolved = new Map<string, { id: string; name: string }>()
  for (const userId of requestedIds) {
    const { data } = await (supabase as any).from('users').select('id, email, display_name').eq('id', userId).eq('tenant_id', tenantId).maybeSingle()
    if (!data?.id) throw new Error('That person is not in this organisation')
    resolved.set(String(data.id), { id: String(data.id), name: data.display_name ?? data.email ?? 'Someone' })
  }
  const invitations: Array<{ email: string; emailSent: boolean; emailError: string | null }> = []
  for (const email of requestedEmails) {
    const { data } = await (supabase as any).from('users').select('id, email, display_name').eq('tenant_id', tenantId).eq('email', email).maybeSingle()
    if (data?.id) { resolved.set(String(data.id), { id: String(data.id), name: data.display_name ?? data.email ?? email }); continue }
    const inviteResult = await ensureTenantInvitation({ supabase, tenantId, email, invitedBy: user.id, role: inviteRole })
    invitations.push({ email, emailSent: inviteResult.emailSent, emailError: inviteResult.emailError ?? null })
  }

  // Out of office / delegation: each person invited may have delegated their tasks.
  const inviteRoutingDb = await delegationDb(supabase)
  const inviteRouting = await routeAssignees(inviteRoutingDb, {
    tenantId, userIds: [...resolved.keys()],
    facts: { ...queueFactsFromTask(t, { assignedBy: user.id, origins: ['invite'] }), assignment: 'collaborative' }, actorId: user.id,
    allowDelegate: t.allow_delegate !== false, blockedIds: blockedFromTask(t, [await runStarterOf(inviteRoutingDb, t)]),
  })
  if (inviteRouting.moves.length) {
    const { data: delegates } = await (inviteRoutingDb as any).from('users').select('id, email, display_name').in('id', inviteRouting.moves.map((m) => m.to))
    const delegateById = new Map(((delegates ?? []) as any[]).map((d) => [String(d.id), d]))
    for (const move of inviteRouting.moves) {
      resolved.delete(move.from)
      const d = delegateById.get(move.to)
      if (d) resolved.set(move.to, { id: move.to, name: d.display_name ?? d.email ?? 'Someone' })
    }
  }
  const current = new Set<string>([...existingIds, ...(t.assignee_id ? [String(t.assignee_id)] : [])])
  const added = [...resolved.values()].filter((p) => !current.has(p.id))
  if (settings.limit !== null && current.size + added.length > settings.limit) {
    throw new Error(`This task can have up to ${settings.limit} people`)
  }

  if (added.length) {
    const now = new Date().toISOString()
    if (!isCollaborative) {
      await taskWriter(user.id).from('tasks').update({ assignment_mode: 'collaborative' } as any).eq('id', taskId).eq('tenant_id', tenantId)
      if (t.assignee_id && !existingIds.has(String(t.assignee_id))) {
        const leadStatus = t.acceptance_status ?? 'accepted'
        await taskWriter(user.id).from('task_assignees').insert({
          tenant_id: tenantId, task_id: taskId, user_id: t.assignee_id, role: 'lead',
          acceptance_status: leadStatus, accepted_at: leadStatus === 'accepted' ? (t.accepted_at ?? now) : null,
        })
      }
    }
    const decisions = await decideAcceptanceForAssignees(supabase, {
      tenantId,
      assigneeIds: added.map((p) => p.id),
      facts: { ...queueFactsFromTask(t, { assignedBy: user.id, origins: ['invite'] }), assignment: 'collaborative' },
    })
    await taskWriter(user.id).from('task_assignees').insert(added.map((p) => {
      const accepted = decisions.get(p.id) === 'accepted'
      return {
        tenant_id: tenantId, task_id: taskId, user_id: p.id, role: 'collaborator',
        acceptance_status: accepted ? 'accepted' : 'pending', accepted_at: accepted ? now : null,
      }
    }))
    // Task rules: people invited later count by their own groups (or not at all).
    await syncRuleVoters(createServiceClient() as any, taskId, { added: added.map((p) => p.id), removed: [] })
    for (const p of added) {
      await taskWriter(user.id).from('notifications').insert({
        user_id: p.id, tenant_id: tenantId, type: 'task_assigned',
        title: `Invited: ${t.title}`,
        body: comment || 'You have been invited to collaborate on this task.',
        task_id: taskId,
      } as any)
    }
  }

  const addedIds = new Set(added.map((p) => p.id))
  const inviteMoves = inviteRouting.moves.filter((m) => addedIds.has(m.to))
  if (inviteMoves.length) await recordDelegatedAssignments(inviteRoutingDb, { tenantId, taskId, title: t.title, moves: inviteMoves, actorId: user.id })

  await privilegedDb(supabase).from('lifecycle_events').insert({
    tenant_id: tenantId, task_id: taskId, actor_id: user.id, event_type: 'assigned',
    metadata: { action: 'collaborators_invited', added_user_ids: added.map((p) => p.id), invited_emails: invitations.map((i) => i.email), comment },
  } as any)

  revalidateTask(taskId)
  kickQueueProcessor()
  return {
    success: true as const,
    addedNames: added.map((p) => p.name),
    invitations,
    message: added.length
      ? `Added ${added.map((p) => p.name).join(', ')} to the task${invitations.length ? '; invitations sent to the rest' : ''}.`
      : invitations.length
        ? 'Invitation sent. Invite them into the task once they’ve joined the organisation.'
        : 'Everyone you chose is already on this task.',
  }
}
