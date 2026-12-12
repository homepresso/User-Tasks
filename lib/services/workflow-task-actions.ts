/**
 * "Workflow task" actions from apps and forms (lib/tasks/task-action-config.ts):
 * find the open workflow task a record's run is waiting on, then complete it
 * with an outcome and mapped field values, claim it, or reassign it.
 *
 * Security model (no privilege escalation):
 *  - The config (workflow, step, run variable, operation, which fields are
 *    mapped) comes only from the SAVED app rule / form button; the browser
 *    sends only the values of its template slots (the record id, the
 *    outcome text, field values…) — exactly like any other server rule action.
 *  - The task is acted on as the viewer, through the one implementation the
 *    task screen and POST /api/v1/tasks/{id}/action use:
 *    completeWorkflowTaskAction (tasks.complete; lib/task-authz.ts: the
 *    assignee or a member of its team, a manager / workflow manager acting on
 *    behalf with a note, the break-glass holder), claimTask (members of the
 *    task's team / group) and assignTask (the reassign rules). The app role,
 *    the app's editors and the form's author lend nothing.
 *  - Finding the task reads tenant-scoped rows with the service-role client,
 *    but only to choose an id: nothing about a task is returned unless the
 *    viewer was allowed to act on it (the authorisation runs first), and the
 *    refusal message is the task screen's.
 *  - Mapped values must be fields the task itself declares (not read-only, a
 *    type an action can fill); then the usual field validation
 *    (mergeTaskFieldValuesChecked: types, options, required) applies.
 *  - Every action is audited (the task's own history records the response).
 */

import {
  mapTaskValues, noTaskResult, OPEN_TASK_STATUSES, pickTargetTask, taskActionProblems, taskFitsTarget,
  type DeclaredTaskField, type TaskActionConfig, type TaskActionResolved, type TaskActionResult, type TaskCandidate,
} from '@/lib/tasks/task-action-config'
import { isPlainObject } from '@/lib/utils/guards'
import { requirePerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { audit } from './_shared'

/* eslint-disable @typescript-eslint/no-explicit-any -- task rows are untyped here */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
/** Runs of one record looked at (newest first) and open tasks considered. */
export const TASK_TARGET_LIMITS = { runs: 25, tasks: 50 } as const
const CANDIDATE_COLUMNS = 'id, status, assignee_id, assigned_team_id, workflow_id, workflow_step_id, workflow_run_id, created_at, is_workflow_task, event_id'

/** Where the action was configured (audit). */
export interface TaskActionSource { kind: 'app' | 'form'; id: string; name?: string | null; rule?: string | null }

/** Test seams. */
export const taskActionDeps = {
  db: async (ctx: ServiceContext): Promise<AnySupabaseClient> => (await import('./_shared')).serviceRoleClient(ctx),
  teams: async (db: AnySupabaseClient, tenantId: string, userId: string): Promise<string[]> => (await import('./home')).myTeams(db, tenantId, userId),
  complete: async (ctx: ServiceContext, taskId: string, input: any) => (await import('./task-actions')).completeWorkflowTaskAction(ctx, taskId, input, { via: ctx.source === 'api' ? 'api' : ctx.source === 'mcp' ? 'mcp' : 'ui', notifyAssigner: true }),
  claim: async (ctx: ServiceContext, taskId: string) => (await import('./home')).claimTask(ctx, taskId),
  assign: async (ctx: ServiceContext, taskId: string, input: { target_user_id: string; reason: string | null }) => (await import('./task-ownership')).assignTask(ctx, taskId, { ...input, via: ctx.source === 'api' ? 'api' : ctx.source === 'mcp' ? 'mcp' : 'ui' }),
  kick: async () => { (await import('@/lib/process-queue')).kickQueueProcessor() },
}

/**
 * The open task the config points at for these values (null: none). Runs of
 * the workflow whose variable matches (newest first), then their open tasks
 * at the step; of several, the viewer's own, else their team's, else the oldest.
 */
export async function findTargetTask(ctx: ServiceContext, db: AnySupabaseClient, config: TaskActionConfig, resolved: Pick<TaskActionResolved, 'target_value' | 'task_id'>): Promise<(TaskCandidate & Record<string, any>) | null> {
  const target = config.target
  let rows: any[] = []
  if (target.by === 'task_id') {
    const id = resolved.task_id.trim()
    if (!UUID_RE.test(id)) return null
    const { data, error } = await (db as any).from('tasks').select(CANDIDATE_COLUMNS)
      .eq('tenant_id', ctx.tenantId).eq('id', id).is('deleted_at', null).maybeSingle()
    if (error) throw new ServiceError('internal', 'Could not look the task up')
    if (!data || !data.is_workflow_task || !taskFitsTarget(data, target)) return null
    rows = [data]
  } else {
    const value = resolved.target_value.trim()
    if (!value) return null
    // The record's runs: workflow_runs.variables contains { <variable>: <value> } (GIN index), newest first.
    const { data: runs, error: runsError } = await (db as any).from('workflow_runs').select('id')
      .eq('tenant_id', ctx.tenantId).eq('workflow_id', target.workflow_id)
      .contains('variables', { [target.variable]: value })
      .order('started_at', { ascending: false }).limit(TASK_TARGET_LIMITS.runs)
    if (runsError) throw new ServiceError('internal', 'Could not look the workflow runs up')
    const runIds = ((runs ?? []) as any[]).map((r) => String(r.id)).filter((id) => UUID_RE.test(id))
    if (!runIds.length) return null
    let q = (db as any).from('tasks').select(CANDIDATE_COLUMNS)
      .eq('tenant_id', ctx.tenantId).in('workflow_run_id', runIds).eq('is_workflow_task', true)
      .is('deleted_at', null).is('parent_task_id', null).in('status', [...OPEN_TASK_STATUSES])
    if (target.step) q = q.eq('workflow_step_id', target.step)
    const { data, error } = await q.order('created_at', { ascending: true }).limit(TASK_TARGET_LIMITS.tasks)
    if (error) throw new ServiceError('internal', 'Could not look the tasks up')
    rows = (data ?? []) as any[]
  }
  if (!rows.length) return null
  const teams = ctx.actorId ? await taskActionDeps.teams(db, ctx.tenantId, ctx.actorId).catch(() => [] as string[]) : []
  return pickTargetTask(rows, { userId: ctx.actorId ?? null, teams })
}

/** A person of this workspace by user id or email (reassign). */
async function workspacePerson(ctx: ServiceContext, db: AnySupabaseClient, who: string): Promise<string> {
  const v = who.trim()
  if (UUID_RE.test(v)) return v
  if (!EMAIL_RE.test(v)) throw ServiceError.validation('Reassign: give the person as a user id or an email address')
  const { data: users } = await (db as any).from('users').select('id').ilike('email', v.replace(/[%_\\]/g, (m) => `\\${m}`)).is('deleted_at', null).limit(5)
  const ids = ((users ?? []) as any[]).map((u) => String(u.id))
  if (!ids.length) throw ServiceError.validation(`Reassign: nobody in this workspace has the email ${v}`)
  const { data: member } = await (db as any).from('user_memberships').select('user_id').eq('tenant_id', ctx.tenantId).eq('is_active', true).in('user_id', ids).limit(1).maybeSingle()
  if (!member?.user_id) throw ServiceError.validation(`Reassign: nobody in this workspace has the email ${v}`)
  return String(member.user_id)
}

/** The task's declared fields (metadata.fields, normalised). */
async function declaredFields(db: AnySupabaseClient, ctx: ServiceContext, taskId: string): Promise<DeclaredTaskField[]> {
  const { data } = await (db as any).from('tasks').select('metadata').eq('tenant_id', ctx.tenantId).eq('id', taskId).maybeSingle()
  const meta = isPlainObject(data?.metadata) ? data.metadata as Record<string, unknown> : {}
  const { normalizeTaskFields } = await import('@/lib/task-field-schema')
  return normalizeTaskFields(meta.fields) as unknown as DeclaredTaskField[]
}

/**
 * Run one configured workflow task action as the viewer. Returns the result
 * ({ status, found, task_id, … }); throws a ServiceError on refusal, invalid
 * values, or when no task matches and `if_none` is "fail".
 */
export async function runWorkflowTaskAction(ctx: ServiceContext, config: TaskActionConfig, resolved: TaskActionResolved, source: TaskActionSource): Promise<TaskActionResult> {
  if (ctx.authKind === 'anonymous' || !ctx.actorId) throw ServiceError.forbidden('Workflow tasks are actioned by a signed-in person')
  requirePerm(ctx, 'tasks.complete')
  const problems = taskActionProblems(config)
  if (problems.length) throw ServiceError.validation(`The workflow task action is not complete: ${problems[0]}`)
  if (config.operation === 'complete' && !resolved.outcome) throw ServiceError.validation('Choose the outcome to complete the task with')

  const db = await taskActionDeps.db(ctx)
  const task = await findTargetTask(ctx, db, config, resolved)
  if (!task) {
    if ((config.if_none ?? 'message') === 'fail') throw ServiceError.notFound((config.none_message || '').trim() || 'There is no open workflow task for this record')
    return noTaskResult(config)
  }
  const taskId = String(task.id)
  const where = `${source.kind === 'app' ? 'App' : 'Form'} "${source.name ?? source.id}"${source.rule ? ` (rule ${source.rule})` : ''}`

  if (config.operation === 'claim') {
    await taskActionDeps.claim(ctx, taskId)
    void audit(ctx, { objectType: source.kind, objectId: source.id, action: 'execute', summary: `${where} claimed a workflow task`, metadata: { task_id: taskId, operation: 'claim', rule_id: source.rule ?? null } })
    return { status: 'claimed', found: true, task_id: taskId }
  }

  if (config.operation === 'reassign') {
    const person = await workspacePerson(ctx, db, resolved.assign_to)
    await taskActionDeps.assign(ctx, taskId, { target_user_id: person, reason: resolved.comment || null })
    void audit(ctx, { objectType: source.kind, objectId: source.id, action: 'execute', summary: `${where} reassigned a workflow task`, metadata: { task_id: taskId, operation: 'reassign', assignee_id: person, rule_id: source.rule ?? null } })
    return { status: 'assigned', found: true, task_id: taskId }
  }

  // complete: only the task's own fields; typed; nothing written when one is wrong.
  const mapped = Object.keys(resolved.values).length ? mapTaskValues(resolved.values, await declaredFields(db, ctx, taskId)) : { values: {}, errors: {} }
  if (Object.keys(mapped.errors).length) throw ServiceError.validation(`The task's values: ${Object.values(mapped.errors).join('; ')}`)
  if (config.claim_first && !task.assignee_id && task.assigned_team_id) await taskActionDeps.claim(ctx, taskId)
  const note = resolved.on_behalf_note || resolved.comment || null
  const result: any = await taskActionDeps.complete(ctx, taskId, {
    outcome: resolved.outcome,
    notes: resolved.comment || null,
    values: Object.keys(mapped.values).length ? mapped.values : null,
    onBehalf: config.on_behalf === true,
    onBehalfNote: config.on_behalf ? note : null,
  })
  if (result?.status === 'invalid') throw ServiceError.validation(`The task's values: ${Object.values(result.errors ?? {}).join('; ') || 'not valid'}`)
  await taskActionDeps.kick().catch(() => undefined)
  void audit(ctx, { objectType: source.kind, objectId: source.id, action: 'execute', summary: `${where} completed a workflow task (${resolved.outcome})`, metadata: { task_id: taskId, operation: 'complete', outcome: resolved.outcome, fields: Object.keys(mapped.values), rule_id: source.rule ?? null, acted_as: result?.acted_as ?? null } })
  if (result?.status === 'waiting') return { status: 'waiting', found: true, task_id: taskId, outcome: resolved.outcome, responses: result.responses, needed: result.needed }
  return { status: 'completed', found: true, task_id: taskId, outcome: result?.outcome ?? resolved.outcome, run_id: result?.run_id ?? null }
}

/* ── Builder: a workflow's User Task steps ───────────────────────────── */

export interface WorkflowTaskStep {
  id: string
  label: string
  outcomes: string[]
  fields: Array<{ key: string; label: string; type: string; required: boolean; options?: string[] }>
}

/**
 * A workflow's User Task steps for the "Workflow task" action builder: each
 * step's outcomes and the fields an action may fill (from the step's own
 * fields or its linked form). The viewer's own access to the workflow (RLS).
 */
export async function workflowTaskSteps(ctx: ServiceContext, workflowId: string): Promise<{ steps: WorkflowTaskStep[]; variables: string[] }> {
  if (!UUID_RE.test(workflowId)) return { steps: [], variables: [] }
  const { getDb } = await import('./context')
  const db = getDb(ctx) as any
  const { data: workflow } = await db.from('workflows').select('id, nodes, user_variables').eq('id', workflowId).maybeSingle()
  if (!workflow) return { steps: [], variables: [] }
  const { resolveRuntimeForm } = await import('./forms')
  const { MAPPABLE_TASK_FIELD_TYPES } = await import('@/lib/tasks/task-action-config')
  const steps: WorkflowTaskStep[] = []
  for (const node of (Array.isArray(workflow.nodes) ? workflow.nodes : []) as any[]) {
    if (node?.type !== 'user_task' || !isPlainObject(node.config)) continue
    const config = node.config as Record<string, any>
    const form = await resolveRuntimeForm(db, ctx.tenantId, config).catch(() => null)
    const fields = ((form?.fields ?? []) as any[])
      .filter((f) => f && typeof f.key === 'string' && !f.read_only && MAPPABLE_TASK_FIELD_TYPES.has(String(f.type)))
      .slice(0, 80)
      .map((f) => ({ key: String(f.key), label: String(f.label || f.key), type: String(f.type), required: f.required === true, ...(Array.isArray(f.options) && f.options.length ? { options: f.options.slice(0, 50).map(String) } : {}) }))
    steps.push({ id: String(node.id), label: String(node.label || config.title || 'User Task'), outcomes: (Array.isArray(config.outcomes) ? config.outcomes : []).map(String).slice(0, 20), fields })
  }
  const variables = (Array.isArray(workflow.user_variables) ? workflow.user_variables : []).map((v: any) => String(v?.name ?? '')).filter(Boolean).slice(0, 100)
  return { steps, variables }
}
