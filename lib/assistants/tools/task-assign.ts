/**
 * The Agent's task assignment tools (server side): take ownership,
 * (re)assign to a person or team, claim a queued team / group task. Offered
 * with task help (a task on screen) and on the screens where people manage
 * waiting work (a run's process view, My tasks / My team, Home's tracker,
 * the queue page).
 *
 * Every change is a WRITE tool: the engine shows a confirmation card (the
 * task, who has it now → who will, the reason) and runs it only after the
 * person confirms. The tools call the same services as the UI with the
 * person's own ServiceContext, so the same rules apply
 * (lib/task-authz.ts decideTaskAssignment; lib/services/home claimTask):
 * the assignee redirects when the step allows it, managers and workflow
 * managers reassign, admins (tasks.complete_any) take or reassign anything,
 * unassigned tasks go to admins and workflow managers, team members claim.
 * Audit, task history, notifications and the process view follow.
 *
 * Completing, approving, declining and responding are separate confirmed
 * tools (./task-actions.ts).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AssistantToolDef } from '../engine'
import type { ServiceContext } from '@/lib/services/context'
import { serviceRoleClient } from '@/lib/services/_shared'
import { authorizeTaskAssignment, canViewTask } from '@/lib/task-authz'
import { assignTask, takeTaskOwnership } from '@/lib/services/task-ownership'
import { listActiveTasks } from '@/lib/services/active-tasks'
import { claimTask } from '@/lib/services/home'
import { assignableDirectory } from '../assignment'
import { reassignTargetScope, requireReassignTarget } from '@/lib/services/task-reassign-targets'

/* eslint-disable @typescript-eslint/no-explicit-any -- tool arguments are JSON */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const TASK_ASSIGN_TOOLS = ['find_active_tasks', 'task_assign_targets', 'task_take_ownership', 'task_assign', 'task_claim'] as const

export interface TaskAssignDeps {
  /** The signed-in person (their permissions; the services re-check everything). */
  ctx: ServiceContext
  /** The task on screen (task help): the default task_id. */
  taskId?: string | null
  /** The client for the people / team look-up (lib/assistants/tool-db.ts agentReadDb); default the service client. */
  readDb?: SupabaseClient
}

interface TaskFacts { id: string; title: string; who: string; status: string }

async function loadFacts(ctx: ServiceContext, taskId: string): Promise<TaskFacts> {
  const db = await serviceRoleClient(ctx) as any
  const { data: task } = await db.from('tasks').select('id, title, status, assignee_id, assigned_team_id')
    .eq('id', taskId).eq('tenant_id', ctx.tenantId).is('deleted_at', null).maybeSingle()
  if (!task) throw new Error('Task not found')
  let who = 'Unassigned'
  if (task.assignee_id) {
    const { data: u } = await db.from('users').select('display_name, email').eq('id', task.assignee_id).maybeSingle()
    who = String(u?.display_name || u?.email || 'Someone')
  } else if (task.assigned_team_id) {
    const { data: t } = await db.from('teams').select('name').eq('id', task.assigned_team_id).eq('tenant_id', ctx.tenantId).maybeSingle()
    who = `${t?.name ?? 'A'} team`
  }
  return { id: String(task.id), title: String(task.title ?? 'Task'), who, status: String(task.status ?? '') }
}

async function nameOf(ctx: ServiceContext, kind: 'user' | 'team', id: string): Promise<string> {
  const db = await serviceRoleClient(ctx) as any
  if (kind === 'team') {
    const { data } = await db.from('teams').select('name').eq('id', id).eq('tenant_id', ctx.tenantId).maybeSingle()
    if (!data) throw new Error('That team is not in this workspace — look it up with task_assign_targets')
    return `${data.name} team`
  }
  const { data: member } = await db.from('user_memberships').select('user_id, is_active').eq('tenant_id', ctx.tenantId).eq('user_id', id).maybeSingle()
  if (!member || member.is_active === false) throw new Error('That person is not a member of this workspace — look them up with task_assign_targets')
  const { data } = await db.from('users').select('display_name, email').eq('id', id).maybeSingle()
  return String(data?.display_name || data?.email || 'Someone')
}

const reasonOf = (args: Record<string, any>) => (typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim().slice(0, 2000) : null)

/** Throws the service's refusal as a plain Error (the engine shows it to the model instead of a card). */
async function precheck(ctx: ServiceContext, taskId: string, action: 'take' | 'assign') {
  const db = await serviceRoleClient(ctx)
  try {
    return await authorizeTaskAssignment(db, { tenantId: ctx.tenantId, taskId, actorId: ctx.actorId, permissions: ctx.permissions, action })
  } catch (error) {
    throw new Error((error as Error)?.message || 'Not allowed')
  }
}

export function taskAssignTools({ ctx, taskId = null, readDb }: TaskAssignDeps): AssistantToolDef[] {
  const agentCtx: ServiceContext = { ...ctx, via: 'agent' }
  const taskIdOf = (args: Record<string, any>): string => {
    const id = typeof args.task_id === 'string' && args.task_id.trim() ? args.task_id.trim() : taskId
    if (!id || !UUID.test(id)) throw new Error(taskId ? 'Unknown task id' : 'Give task_id (find it with find_active_tasks)')
    return id
  }
  const taskIdProp = { type: 'string', description: taskId ? 'The task (default: the task on screen)' : 'The task id (from find_active_tasks)' }
  const changed = (id: string, title: string) => ({ type: 'changed' as const, kind: 'task', id, title, href: `/tasks/${id}`, action: 'updated' as const })

  return [
    {
      name: 'find_active_tasks',
      requires: { anyOf: ['tasks.view_own', 'tasks.view_all'] },
      description: 'List open tasks waiting for people that the person can see (is_mine marks the signed-in person\'s own; mine_only lists just theirs) (their own, their reports\', workflows they manage; everything for admins), with who has each, how long it has waited, and whether the person may take ownership or reassign it. Use it to find a task id by title.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Part of the task title' }, unassigned_only: { type: 'boolean' }, mine_only: { type: 'boolean', description: 'Only tasks assigned to the signed-in person' } }, required: [] },
      mode: 'read',
      label: () => 'Looking up active tasks',
      run: async (args) => {
        const page = await listActiveTasks(ctx, { search: typeof args.query === 'string' ? args.query.slice(0, 200) : '', unassigned: args.unassigned_only === true, ...(args.mine_only === true && ctx.actorId ? { assignee: ctx.actorId } : {}), pageSize: 20 })
        return {
          result: {
            tasks: page.tasks.map((t) => ({
              id: t.id, title: t.title, workflow: t.workflow?.name ?? null,
              is_mine: Boolean(ctx.actorId && t.assignee?.id === ctx.actorId),
              with: t.assignee?.name ?? (t.team ? `${t.team.name} team` : t.state === 'claim' ? 'queue (claimable)' : 'unassigned'),
              state: t.state, waiting_since: t.waiting_since, due: t.due_date, sla: t.sla,
              can_take_ownership: t.can_take_ownership, can_reassign: t.can_reassign,
            })),
            total: page.total,
          },
        }
      },
    },
    {
      name: 'task_assign_targets',
      requires: { anyOf: ['tasks.complete'] },
      description: 'People (active members of this workspace) and teams a task can be assigned to, with their ids — only who the person may pick (without "View members": themselves, their own teams, and for a task the people already on it and their reports). Use it before task_assign, and offer the likely choices to the person as ask_user buttons when it is unclear who should get the task.',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Part of a name or email' }, task_id: { type: 'string', description: taskId ? 'The task being reassigned (default: the task on screen)' : 'The task being reassigned (adds the people already on it)' } }, required: [] },
      mode: 'read',
      label: () => 'Looking up people and teams',
      run: async (args) => {
        // Only who the person may see (the app's people pickers): team.view_members, else themselves and their own teams.
        const query = typeof args.query === 'string' ? args.query : ''
        const dir = await assignableDirectory(readDb ?? await serviceRoleClient(ctx) as any, { tenantId: ctx.tenantId, meId: ctx.actorId ?? '', permissions: ctx.permissions, query })
        // For a task, the same list as the app's Reassign dialog (lib/services/task-reassign-targets.ts): also the people on it and the person's reports.
        const forTask = typeof args.task_id === 'string' && UUID.test(args.task_id.trim()) ? args.task_id.trim() : taskId
        let people = dir.people
        if (!dir.all_members && forTask && UUID.test(forTask)) {
          const db = await serviceRoleClient(ctx)
          const visible = await canViewTask(db, { tenantId: ctx.tenantId, taskId: forTask, actorId: ctx.actorId ?? null, permissions: ctx.permissions })
          const scope = visible ? await reassignTargetScope(ctx, db, { id: forTask }) : null
          const extra = scope && !scope.all ? [...scope.userIds].filter((id) => !people.some((p) => p.id === id)) : []
          if (extra.length) {
            const { data } = await (db as any).from('users').select('id, display_name').in('id', extra.slice(0, 200)).is('deleted_at', null)
            const q = query.trim().toLowerCase()
            const more = ((data ?? []) as any[]).map((u) => ({ id: String(u.id), name: String(u.display_name || 'Someone'), email: null as string | null }))
              .filter((u) => !q || u.name.toLowerCase().includes(q))
            people = [...people, ...more].sort((a, b) => a.name.localeCompare(b.name))
          }
        }
        return {
          result: {
            people: people.slice(0, 15).map((u) => ({ ...u, is_you: u.id === ctx.actorId })),
            teams: dir.teams.slice(0, 15),
            ...(dir.all_members ? {} : { note: forTask ? 'Only the person, their own teams, the people already on this task and their reports can be picked (no "View members" permission): ask them who should get it by name.' : 'Only the person and their own teams are listed (no "View members" permission): ask them who should get it by name.' }),
          },
        }
      },
    },
    {
      name: 'task_take_ownership',
      requires: { anyOf: ['tasks.complete'] },
      description: 'Assign a task to the person themselves ("assign it to me", "take this task"). Allowed for an unassigned task when they are an admin or a manager of its workflow, and for a task of someone in their reporting chain. Shown as a confirmation card first.',
      parameters: { type: 'object', properties: { task_id: taskIdProp, reason: { type: 'string', description: 'Why (recorded in the history)' } }, required: [] },
      mode: 'write',
      label: () => 'Taking ownership of the task',
      confirm: async (args) => {
        const id = taskIdOf(args)
        const [facts, access] = await Promise.all([loadFacts(ctx, id), precheck(ctx, id, 'take')])
        const reason = reasonOf(args)
        return {
          title: `Take ownership of “${facts.title}”`,
          lines: [`From: ${facts.who}`, 'To: you (accepted, so you can act on it now)', ...(reason ? [`Reason: ${reason}`] : [])],
          warnings: access.unassigned ? ['This task had nobody assigned. The change is audited and shown in the task history.'] : ['The current assignee is notified. The change is audited and shown in the task history.'],
          confirm_label: 'Take ownership',
        }
      },
      run: async (args, env) => {
        const id = taskIdOf(args)
        const result = await takeTaskOwnership(agentCtx, id, { reason: reasonOf(args), via: 'agent' })
        env.emit(changed(id, result.title))
        return { result: { ...result, note: 'Done: the task is now assigned to the person. Complete it only if they explicitly ask (task_complete, confirmed).' } }
      },
    },
    {
      name: 'task_assign',
      requires: { anyOf: ['tasks.complete'] },
      description: 'Assign or reassign a task to a person or a team, with a reason. Allowed for the assignee when the task allows redirecting, anyone in the assignee\'s manager chain, a manager of the workflow, and admins; unassigned tasks for admins and workflow managers. Give assignee_user_id OR team_id (ids from task_assign_targets). If it is unclear who should get it, ask first with ask_user (buttons for the likely people / teams, allow_other) — never guess. Shown as a confirmation card first.',
      parameters: {
        type: 'object',
        properties: {
          task_id: taskIdProp,
          assignee_user_id: { type: 'string', description: 'The person\'s user id' },
          team_id: { type: 'string', description: 'The team\'s id (instead of a person)' },
          reason: { type: 'string', description: 'Why it is being reassigned (shown to the new assignee)' },
        },
        required: [],
      },
      mode: 'write',
      label: () => 'Reassigning the task',
      confirm: async (args) => {
        const id = taskIdOf(args)
        const userId = typeof args.assignee_user_id === 'string' && UUID.test(args.assignee_user_id) ? args.assignee_user_id : null
        const teamId = !userId && typeof args.team_id === 'string' && UUID.test(args.team_id) ? args.team_id : null
        if (!userId && !teamId) throw new Error('Give assignee_user_id or team_id (look them up with task_assign_targets; ask the person with ask_user if unclear)')
        const selfAssign = userId === ctx.actorId
        const [facts, access, to] = await Promise.all([loadFacts(ctx, id), precheck(ctx, id, selfAssign ? 'take' : 'assign'), nameOf(ctx, userId ? 'user' : 'team', (userId ?? teamId)!)])
        // Who may be picked (the same narrowing the service applies on run).
        if (!selfAssign) {
          try { await requireReassignTarget(ctx, await serviceRoleClient(ctx), { id }, { userId, teamId }) } catch (error) { throw new Error((error as Error)?.message || 'Not allowed') }
        }
        const reason = reasonOf(args)
        return {
          title: `Reassign “${facts.title}”`,
          lines: [`From: ${facts.who}`, `To: ${selfAssign ? 'you' : to}`, `Reason: ${reason ?? '(none given)'}`],
          warnings: [`${selfAssign ? 'You take ownership' : `${to} is notified`}; the change is audited and shown in the task history and process view${access.basis === 'admin' ? ' (as an admin)' : ''}.`],
          confirm_label: 'Reassign',
        }
      },
      run: async (args, env) => {
        const id = taskIdOf(args)
        const userId = typeof args.assignee_user_id === 'string' && UUID.test(args.assignee_user_id) ? args.assignee_user_id : null
        const teamId = !userId && typeof args.team_id === 'string' && UUID.test(args.team_id) ? args.team_id : null
        const result = await assignTask(agentCtx, id, { target_user_id: userId, target_team_id: teamId, reason: reasonOf(args), via: 'agent' })
        env.emit(changed(id, result.title))
        return { result: { ...result, note: 'Done: the task is reassigned and the new assignee notified.' } }
      },
    },
    {
      name: 'task_claim',
      requires: { anyOf: ['tasks.complete'] },
      description: 'Claim a queued team or directory-group task for the person (they must be in that team / group). Shown as a confirmation card first.',
      parameters: { type: 'object', properties: { task_id: taskIdProp }, required: [] },
      mode: 'write',
      label: () => 'Claiming the task',
      confirm: async (args) => {
        const id = taskIdOf(args)
        // The card names the task and its holder: only for a task the person can see (as a claim's team / group member can).
        const visible = await canViewTask(await serviceRoleClient(ctx), { tenantId: ctx.tenantId, taskId: id, actorId: ctx.actorId ?? null, permissions: ctx.permissions })
        if (!visible) throw new Error('Task not found')
        const facts = await loadFacts(ctx, id)
        return { title: `Claim “${facts.title}”`, lines: [`From: ${facts.who}`, 'To: you'], warnings: ['Other members of the team stop seeing it in their queue.'], confirm_label: 'Claim' }
      },
      run: async (args, env) => {
        const id = taskIdOf(args)
        const facts = await loadFacts(ctx, id)
        const result = await claimTask(agentCtx, id)
        env.emit(changed(id, facts.title))
        return { result: { ...result, note: 'Claimed: the task is now the person\'s.' } }
      },
    },
  ]
}
