/**
 * The Agent publishes and starts workflows for the signed-in person (server
 * only): "send everyone in my team a task" ends with the tasks sent, without
 * leaving the chat.
 *
 * Three entry points, one path:
 *
 *  - workflows_run_now (write): publish (when needed) and start ONE run of
 *    an existing workflow the person names.
 *  - workflows_create with `run_now: true` (withRunNow): one card for
 *    "create, publish and start now", when the request clearly asked for
 *    the tasks to go out. Without run_now, workflows_create is unchanged: an
 *    inactive draft (and, for a manual workflow the person may run, buttons
 *    offering to publish and run it).
 *  - build_plan with `run_now: { workflow: <item key> }` (withPlanRunNow):
 *    the plan card gets its own line "Then publish and start “X” now: sends
 *    tasks to …"; after the whole plan is built that workflow is published
 *    and started.
 *
 * Both go through the SAME service functions as the workflow editor, the Run
 * dialog and /api/v1 — publishWorkflow / setWorkflowActive
 * (lib/services/workflows) and startWorkflow (lib/services/workflow-start) —
 * with the chat request's own session context, so the graph validation, the
 * workflows.activate permission, row-level security, package and extension
 * licensing gates, input validation, version pinning, audit and the engine
 * behave identically. Nothing here writes to the engine or the queue.
 *
 * Rules kept here:
 *
 *  - Confirmation: both tools are mode 'write'. The engine never runs a
 *    write in the turn that asks for it: the turn stops with a card, and the
 *    tool runs only when the person's next REQUEST carries their decision
 *    for that exact pending call (lib/assistants/engine.ts). Text from the
 *    model, a tool result or a screen can never be that decision. The card
 *    says what happens now: the workflow, that it is published and started
 *    at once, who receives which task, and the run inputs.
 *  - The ticket: every card here carries a server-signed ticket (HMAC with
 *    the internal signing key, lib/config/signing) over the workspace, the
 *    person, the call id, an expiry and the exact action — for an existing
 *    workflow its id, what would be published / switched on, the published
 *    version or a hash of the draft graph, and the inputs; for a create or a
 *    plan, its arguments. The panel returns it with the decision and the
 *    tool recomputes it from the database before acting: a confirmation for
 *    another workflow, a graph or inputs changed since the card, another
 *    person or call, or an expired card starts nothing.
 *  - As the person: workflows.activate is checked for the card and again by
 *    the services when it runs; the workflow is read with the person's
 *    session (their workspace only).
 *  - Never activates a schedule or event trigger. Publishing or switching
 *    on such a workflow turns on something that keeps running: that stays
 *    in the editor, and the tool says so — checked for the card AND again
 *    on the stored workflow right before publishing. A workflow of that
 *    kind that is ALREADY published and switched on can be started once by
 *    hand, as its Run button allows (components/automations/run-workflow-dialog
 *    runDisabledReason): the card says it is a one-off run that changes
 *    neither the trigger nor the schedule.
 *  - On behalf: the context carries via 'agent' — the publish audit row has
 *    the person as actor and `agent: true`; the run records started_by (the
 *    person) and started_via 'agent'; an `execute` audit row is added for
 *    the start.
 *  - The result is the run's real state, read back after the start (status,
 *    error, the tasks that exist and who holds them) — never what was
 *    expected.
 *  - A bound on starts per person (RUN_LIMIT), on top of the chat's own
 *    limits: every start already needs its own confirmed request.
 */
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { currentSigningKey, signingKeys } from '@/lib/config/signing'
import { canonicalJson } from '@/lib/workflow-initiator'
import { rateLimit } from '@/lib/rate-limit'
import { getDb, hasPerm, isServiceError, requirePerm, type ServiceContext } from '@/lib/services/context'
import { canAccessObject } from '@/lib/services/object-access'
import { audit } from '@/lib/services/_shared'
import { publishWorkflow, setWorkflowActive } from '@/lib/services/workflows'
import { startWorkflow } from '@/lib/services/workflow-start'
import { governancePublishBlock, governanceSteps } from '@/lib/services/workflow-governance'
import { loadRunTasksForRun } from '@/lib/services/run-tasks'
import { deriveInputFields, formatInputErrors, validateWorkflowInputs, type WorkflowInputField } from '@/lib/workflow-inputs'
import { validateWorkflow } from '@/lib/workflow-validation'
import { isTriggerNodeType } from '@/lib/workflow-schema'
import { ToolPrecheck, type AssistantToolDef, type ConfirmEnv, type ToolEnv, type ToolOutcome } from '../engine'
import { ASSIGNED_FOR_TESTING_NOTE, assigneeNameLookup, assignmentCardParts, describeAssignee, resolveMeAssignee, type AssignmentDeps } from '../assignment'
import type { ConfirmCard } from '../types'

/* eslint-disable @typescript-eslint/no-explicit-any -- workflow rows and tool arguments are JSON */

export const WORKFLOW_RUN_TOOL = 'workflows_run_now'
/** workflows_create: publish the new workflow and start one run once the person confirms. */
export const RUN_NOW_ARG = 'run_now'
/** workflows_create with run_now: the run's input values. */
export const RUN_VARIABLES_ARG = 'run_variables'
/** The permission the editor's Publish and Run need (lib/services/workflows, workflow-start). */
export const RUN_PERMISSION = 'workflows.activate'
/** Starts through the Agent per person: every one is confirmed, and no more than this many in the window. */
export const RUN_LIMIT = { max: 10, windowMs: 10 * 60_000 }
export const DRAFT_LINE = /^Saved as an inactive draft/
/** A card's ticket is good for this long (the panel expires an unanswered card after an hour too). */
export const TICKET_TTL_MS = 60 * 60_000
export const TICKET_REFUSED = 'This confirmation does not match what would run now: the workflow, its steps or the inputs changed after the card was shown, or the card expired or was not confirmed by you. Nothing was published or started. Call the tool again to show the person a fresh card.'
export const NO_PERMISSION = 'You don\'t have permission to publish or run workflows (the “Activate workflows” permission). Someone with that permission, or an admin, can publish and run it.'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface WorkflowRunDeps {
  /** The chat request's own context: the signed-in person, their session client, their permissions. */
  ctx: ServiceContext
  /** Names of people and teams for the card (tenant-filtered). */
  db: SupabaseClient
  /** Test seams (default: the real services). */
  publish?: typeof publishWorkflow
  setActive?: typeof setWorkflowActive
  start?: typeof startWorkflow
  runTasks?: typeof loadRunTasksForRun
  limit?: typeof rateLimit
  now?: () => number
}

/* ── The ticket: a card bound to its exact action ── */

const sha256 = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex')

function ticketMac(key: Buffer, ctx: ServiceContext, toolCallId: string, expires: number, action: string): string {
  return createHmac('sha256', key).update(['assistant_run_ticket', ctx.tenantId, ctx.actorId ?? '', toolCallId, String(expires), action].join('\n')).digest('hex')
}

/** A ticket for `action` (a hash of exactly what the card shows will happen), for this person and this call. */
export function issueTicket(deps: WorkflowRunDeps, toolCallId: string | undefined, action: string): string {
  const key = currentSigningKey()?.key
  if (!key) throw new Error('Workflows can\'t be started from the chat on this server: it has no internal signing key (WORKFLOW_SIGNING_SECRET or ENCRYPTION_KEY), so a confirmation can\'t be bound to its action. Tell the person to run it from the workflow\'s page.')
  if (!toolCallId) throw new Error('This confirmation can\'t be shown here (no call to bind it to).')
  const expires = (deps.now ?? Date.now)() + TICKET_TTL_MS
  return `v1.${expires}.${ticketMac(key, deps.ctx, toolCallId, expires, action)}`
}

/** Is `ticket` the one issued for this person, this call and this exact action, and still in time? */
export function ticketMatches(deps: WorkflowRunDeps, env: Pick<ToolEnv, 'toolCallId' | 'ticket'> | undefined, action: string): boolean {
  const m = /^v1\.(\d{10,16})\.([0-9a-f]{64})$/.exec(String(env?.ticket ?? ''))
  if (!m || !env?.toolCallId) return false
  const expires = Number(m[1])
  const now = (deps.now ?? Date.now)()
  if (!Number.isFinite(expires) || expires < now || expires > now + TICKET_TTL_MS + 60_000) return false
  const given = Buffer.from(m[2], 'hex')
  let ok = false
  for (const { key } of signingKeys()) {
    const expected = Buffer.from(ticketMac(key, deps.ctx, env.toolCallId, expires, action), 'hex')
    if (expected.length === given.length && timingSafeEqual(expected, given)) ok = true
  }
  return ok
}

const parse = (v: unknown): any => {
  if (typeof v !== 'string') return v
  try { return JSON.parse(v) } catch { return undefined }
}
const objectOf = (v: unknown): Record<string, any> => {
  const p = parse(v)
  return p && typeof p === 'object' && !Array.isArray(p) ? p : {}
}
const listOf = (v: unknown): any[] => {
  const p = parse(v)
  return Array.isArray(p) ? p : []
}
const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message) || fallback
const workflowHref = (id: string) => `/automations/${id}`
const runHref = (id: string) => `/automations/runs/${id}`

/** "a schedule trigger", "a form submitted trigger"… */
function triggerLabel(type: string): string {
  const t = type.replace(/_/g, ' ').trim() || 'unknown'
  return `${/^[aeiou]/i.test(t) ? 'an' : 'a'} ${t} trigger`
}

/** Why a workflow with a schedule / event trigger is not published or switched on from the chat. */
export function notManualMessage(name: string, triggerType: string, id?: string | null): string {
  return `“${name}” starts on ${triggerLabel(triggerType)}, not a manual one. From the chat I never publish or switch on a workflow with a schedule or an event trigger: that turns on something that keeps running, so it is done in the workflow editor${id ? ` (${workflowHref(id)})` : ''}, where its trigger settings are reviewed. (Once it is published and switched on there, I can start a one-off run of it.) Nothing was published or started.`
}

/** The type of a schedule / event trigger node among `nodes` (null: none — only a manual trigger, or no trigger node). */
function otherTrigger(nodes: any[]): string | null {
  const node = nodes.find((n) => typeof n?.type === 'string' && n.type !== 'manual' && isTriggerNodeType(n.type))
  return node ? String(node.type) : null
}

/** The agent's context: the person's own, marked as acting through the Agent (audit `agent: true`). */
const agentContext = (ctx: ServiceContext): ServiceContext => ({ ...ctx, via: 'agent' })

interface RunPlan {
  workflow: { id: string; name: string }
  /** The draft is published first (never published, or publish_draft with unpublished changes). */
  publish: boolean
  /** Published but switched off: it is switched on first (manual triggers only). */
  activate: boolean
  /** The published version that runs when nothing is published now. */
  versionNumber: number | null
  /** Unpublished draft changes that this run does NOT include. */
  draftBehind: boolean
  /** A live workflow with a schedule / event trigger, started once by hand: that trigger's type (null: a manual workflow). */
  oneOff: string | null
  /** The definition that will run. */
  nodes: any[]
  fields: WorkflowInputField[]
  values: Record<string, unknown>
  /** Exactly what a confirmed start does (the ticket binds the card to it). */
  action: string
}

/**
 * What a confirmed start would do, from the stored workflow — read as the
 * person. Throws when it may not be done from the chat (not found, a
 * schedule / event trigger that would be activated, missing inputs). Used
 * for the card and again when it runs.
 */
/** The editor's publish gate (validateWorkflow) on steps about to be published: problems in plain words. */
export function publishGateProblems(rawNodes: unknown, triggerType: unknown): string[] {
  let nodes: unknown = rawNodes
  if (typeof nodes === 'string') { try { nodes = JSON.parse(nodes) } catch { nodes = [] } }
  const v = validateWorkflow(listOf(nodes), triggerType ? String(triggerType) : undefined)
  return v.nodeErrors.flatMap((n) => n.errors.map((e) => `${n.nodeLabel || n.nodeId}: ${e}`))
}

const gateMessage = (name: string, problems: string[], fix: string) => `“${name}” can't be published yet — the workflow editor would block it on ${problems.length === 1 ? 'this step problem' : `these ${problems.length} step problems`}: ${problems.slice(0, 8).join('; ')}${problems.length > 8 ? '; …' : ''}. ${fix} Nothing was published or started.`

async function planRun(ctx: ServiceContext, workflowId: string, variables: Record<string, unknown>, options: { publishDraft?: boolean } = {}): Promise<RunPlan> {
  if (!UUID.test(workflowId)) throw new Error('Pass the workflow\'s id as workflow_id (look it up by name with workflows_list).')
  const db = getDb(ctx) as any
  // Object grants and the Personal builder scope (lib/services/object-access.ts).
  if (!(await canAccessObject(ctx, 'workflow', workflowId, 'execute'))) throw new Error('Can\'t find that workflow in this workspace (or you can\'t see it).')
  const { data: wf, error } = await db.from('workflows')
    .select('id, name, trigger_type, trigger_config, is_active, published_version_id, has_unpublished_changes, nodes, edges, user_variables')
    .eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error || !wf) throw new Error('Can\'t find that workflow in this workspace (or you can\'t see it).')
  const name = String(wf.name ?? 'Untitled')
  let version: any = null
  if (wf.published_version_id) {
    const { data } = await db.from('workflow_versions')
      .select('id, version_number, trigger_type, nodes, user_variables')
      .eq('id', wf.published_version_id).eq('tenant_id', ctx.tenantId).maybeSingle()
    version = data ?? null
  }
  const publish = !version || (options.publishDraft === true && wf.has_unpublished_changes === true)
  const activate = !publish && wf.is_active !== true
  const source = publish ? wf : version
  const nodes = listOf(source.nodes)
  // A schedule / event trigger anywhere in sight: the draft's (what a publish snapshots, and the row the schedulers
  // read), the published version's (what runs), or a trigger node of that kind in either graph.
  const typeOf = (t: unknown) => (t === undefined || t === null || String(t) === 'manual' ? null : String(t))
  const nonManual = typeOf(wf.trigger_type) ?? typeOf(version?.trigger_type) ?? otherTrigger([...listOf(wf.nodes), ...nodes]) ?? (wf.trigger_type ? null : 'unknown')
  // Never published or switched on from here. Already live: one run by hand, as its Run button allows — nothing about it changes.
  if (nonManual && (publish || activate)) throw new Error(notManualMessage(name, nonManual, String(wf.id)))
  if (publish) {
    const problems = publishGateProblems(wf.nodes, wf.trigger_type)
    if (problems.length) throw new ToolPrecheck(gateMessage(name, problems, 'Fix them with workflows_update (or tell the person to fix them in the editor), then call again.'), { node_errors: problems })
  }
  // Governance steps (roles, retention changes): never from the chat for someone who couldn't publish them.
  const governanceBlock = governancePublishBlock(ctx.permissions, nodes)
  if (governanceBlock) throw new Error(`${governanceBlock} ${GOVERNANCE_AGENT_NOTE}`)
  const fields = deriveInputFields(source.user_variables)
  const checked = validateWorkflowInputs(fields, variables)
  if (!checked.ok) {
    throw new ToolPrecheck(`“${name}” needs these inputs before it can run: ${formatInputErrors(checked.errors)}. Ask the person for them, then call again with the values.`, {
      inputs: fields.map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required, ...(f.options ? { options: f.options } : {}) })),
    })
  }
  return {
    workflow: { id: String(wf.id), name },
    publish,
    activate,
    versionNumber: publish ? null : Number(version.version_number ?? 0) || null,
    draftBehind: !publish && wf.has_unpublished_changes === true,
    oneOff: nonManual,
    nodes,
    fields,
    values: checked.values,
    action: sha256({
      tool: WORKFLOW_RUN_TOOL, workflow_id: String(wf.id), publish, activate,
      // What runs: the immutable published version, or the draft exactly as it would be published.
      version_id: publish ? null : String(version.id),
      draft: publish ? sha256({ trigger_type: wf.trigger_type ?? null, trigger_config: wf.trigger_config ?? null, nodes: wf.nodes ?? [], edges: wf.edges ?? [], user_variables: wf.user_variables ?? [] }) : null,
      values: checked.values,
    }),
  }
}

const show = (v: unknown): string => {
  if (v === null || v === undefined || v === '') return '(empty)'
  const text = typeof v === 'object' ? JSON.stringify(v) : String(v)
  return text.length > 120 ? `${text.slice(0, 120)}…` : text
}

/** "Input Amount: 250" lines for the values a run starts with. */
function inputLines(fields: readonly WorkflowInputField[], values: Record<string, unknown>): string[] {
  const label = new Map(fields.map((f) => [f.key, f.label]))
  return Object.entries(values).filter(([k]) => !k.endsWith('_count') || label.has(k)).slice(0, 12)
    .map(([k, v]) => `Input ${label.get(k) ?? k}: ${show(v)}`)
}

export const GOVERNANCE_AGENT_NOTE = 'Nothing was published or started. Tell the person; do not try another way to make this change.'

/** Red card line for steps that change who can do what (roles, retention). */
export function governanceWarnings(nodes: unknown): string[] {
  const steps = governanceSteps(nodes)
  if (!steps.length) return []
  const names = steps.slice(0, 5).map((s) => `“${s.label}”`).join(', ')
  return [`Changes access in this workspace: ${names}${steps.length > 5 ? ` and ${steps.length - 5} more` : ''} ${steps.length === 1 ? 'grants, removes or changes' : 'grant, remove or change'} roles or retention policies as soon as the run reaches ${steps.length === 1 ? 'it' : 'them'}. The Owner role is never changed by a workflow.`]
}

export const STARTED_BY_LINE = 'Started in your name, through the Agent (recorded on the run and in the audit log)'

/** Who receives which task, as the workflow write cards say it ("Assignee of “Step”: Name"). */
async function recipientParts(nodes: any[], deps: AssignmentDeps): Promise<{ lines: string[]; warnings: string[] }> {
  const parts = await assignmentCardParts('workflows_create', { nodes }, deps)
  const tasks = nodes.filter((n) => n?.type === 'user_task').length
  const lines = parts.lines.map((l) => l.replace('the person who started the workflow', 'you (you start this run)'))
  if (!tasks) lines.push('This workflow has no User Tasks: nobody is sent a task')
  else if (tasks > 1) lines.push('Tasks further along go out when the run reaches them')
  const emails = nodes.filter((n) => n?.type === 'send_email').map((n) => `“${String(n.label ?? 'Send email')}”${n.config?.to ? ` to ${show(n.config.to)}` : ''}`)
  if (emails.length) lines.push(`Also sends email: ${emails.slice(0, 5).join(', ')}${emails.length > 5 ? ` and ${emails.length - 5} more` : ''}`)
  return { lines, warnings: parts.warnings.map(testingNote) }
}

/** "change before publishing" makes no sense on a card that publishes. */
const testingNote = (w: string) => (w === ASSIGNED_FOR_TESTING_NOTE ? 'Assigned to you for testing: the task comes to you' : w)

export interface RunReport {
  workflow: { id: string; name: string; href: string }
  published: { version_number: number } | null
  started: boolean
  run: { id: string | null; status: string; href: string | null; started_by: string | null; started_via: string | null; error?: string } | null
  /** The tasks that exist for the run now (read back from the run). */
  tasks: Array<{ step: string; title: string; assigned_to: string[]; status: string; href: string | null }>
  /** User Task steps with no task yet. */
  tasks_not_created: string[]
  error?: string
  /** Where it stopped: rate_limit, plan, confirmation, publish, activate, start or run. */
  failed_at?: string
  note: string
}

/**
 * Publish (when needed) and start one run, as the person, through the
 * services; then read the run back. Never throws: a failure is in the
 * report, with what did and did not happen.
 */
export async function publishAndRun(
  deps: WorkflowRunDeps, workflowId: string, variables: Record<string, unknown>,
  options: {
    publishDraft?: boolean
    /**
     * What binds this start to the person's click: 'ticket' — env.ticket must be the one issued for this exact plan
     * (workflows_run_now); 'create' — the caller already verified its own card's ticket over the arguments this workflow
     * was just created from (workflows_create / build_plan with run_now).
     */
    confirmedBy: 'ticket' | 'create'
  },
  env?: ToolEnv,
): Promise<RunReport> {
  const ctx = agentContext(deps.ctx)
  const report: RunReport = { workflow: { id: workflowId, name: '', href: workflowHref(workflowId) }, published: null, started: false, run: null, tasks: [], tasks_not_created: [], note: '' }
  const fail = (stage: string, error: unknown, note: string): RunReport => ({
    ...report, error: messageOf(error, 'It failed'), failed_at: stage,
    note: `${note} Tell the person exactly this, with the error. Do not say tasks were sent.`,
  })
  const state = () => `${report.published ? `It was published as version ${report.published.version_number}` : 'Nothing was published'}${report.started ? '' : ' and no run was started'}.`

  const hit = await (deps.limit ?? rateLimit)(`assistant:run:${ctx.tenantId}:${ctx.actorId}`, RUN_LIMIT)
  if (!hit.ok) {
    const minutes = Math.max(1, Math.ceil((hit.retryAfterMs ?? RUN_LIMIT.windowMs) / 60_000))
    return fail('rate_limit', new Error(`Too many workflow runs started through the Agent (at most ${RUN_LIMIT.max} in ${RUN_LIMIT.windowMs / 60_000} minutes). Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}, or run it from the workflow's page.`), 'Nothing was published and no run was started.')
  }

  let plan: RunPlan
  try {
    requirePerm(ctx, RUN_PERMISSION)
    plan = await planRun(ctx, workflowId, variables, options)
  } catch (error) {
    return fail('plan', isServiceError(error) && error.code === 'forbidden' ? new Error(NO_PERMISSION) : error, 'Nothing was published and no run was started.')
  }
  report.workflow.name = plan.workflow.name
  // The click was for exactly this: the same workflow, graph, version and inputs the card showed, by this person, in time.
  if (options.confirmedBy !== 'create' && !ticketMatches(deps, env, plan.action)) {
    return fail('confirmation', new Error(TICKET_REFUSED), 'Nothing was published and no run was started.')
  }
  // Just created by this same confirmed call: it can only be published here, never a workflow that was already live.
  if (options.confirmedBy === 'create' && !plan.publish) {
    return fail('plan', new Error('The workflow is not the new draft this confirmation created.'), 'Nothing was published and no run was started.')
  }

  if (plan.publish) {
    try {
      const published = await (deps.publish ?? publishWorkflow)(ctx, workflowId, 'Published by the Agent to run it now')
      report.published = { version_number: published.version_number }
      // One chip for a workflow created and published in the same confirmed step (its "Created … (draft)" chip is dropped).
      env?.emit({ type: 'changed', kind: 'workflow_published', id: workflowId, title: plan.workflow.name, href: workflowHref(workflowId), action: options.confirmedBy === 'create' ? 'created' : 'updated' })
    } catch (error) {
      return fail('publish', error, 'The workflow could not be published, so no run was started (it is still a draft).')
    }
  } else if (plan.activate) {
    try {
      await (deps.setActive ?? setWorkflowActive)(ctx, workflowId, true)
    } catch (error) {
      return fail('activate', error, 'The workflow could not be switched on, so no run was started.')
    }
  }

  let started: Awaited<ReturnType<typeof startWorkflow>>
  try {
    // Synchronous: the run goes as far as its first wait (a User Task) in this request, so its real state can be read back.
    started = await (deps.start ?? startWorkflow)(ctx, { workflow_id: workflowId, variables: plan.values, async: false }, { via: 'agent' })
  } catch (error) {
    return fail('start', error, `${state()} The run could not be started.`)
  }
  const runId = 'run_id' in started && started.run_id ? String(started.run_id) : null
  report.started = true
  report.run = { id: runId, status: 'status' in started ? String(started.status) : 'queued', href: runId ? runHref(runId) : null, started_by: ctx.actorId, started_via: 'agent', ...('error' in started && started.error ? { error: String(started.error) } : {}) }

  // The run as it is now (the person's own read), and its tasks with who holds them.
  let runRow: any = null
  if (runId) {
    const { data } = await (getDb(ctx) as any).from('workflow_runs')
      .select('id, workflow_id, version_id, status, error, started_by, started_via').eq('id', runId).eq('tenant_id', ctx.tenantId).maybeSingle()
    runRow = data ?? null
    if (runRow) {
      report.run = { ...report.run, status: String(runRow.status ?? report.run.status), started_by: runRow.started_by ?? null, started_via: runRow.started_via ?? null, ...(runRow.error ? { error: String(runRow.error) } : {}) }
    }
    env?.emit({ type: 'changed', kind: 'workflow_run', id: runId, title: `run of “${plan.workflow.name}”`, href: runHref(runId), action: 'created' })
    await audit(ctx, {
      objectType: 'workflow', objectId: workflowId, action: 'execute',
      summary: `Started a run of "${plan.workflow.name}" through the Agent`,
      metadata: { run_id: runId, started_via: 'agent', status: report.run.status },
    }).catch(() => {})
  }
  let tasksError: string | null = null
  if (runRow) {
    try {
      const tasks = await (deps.runTasks ?? loadRunTasksForRun)(ctx, { id: runId!, workflow_id: workflowId, version_id: runRow.version_id ?? null })
      report.tasks = tasks.map((t) => ({
        step: t.step_name,
        title: t.title ?? t.step_name,
        assigned_to: t.assignees.length ? t.assignees.map((a) => a.name) : t.team ? [`team ${t.team}`] : [],
        status: t.unassigned ? 'waiting, unassigned' : t.status,
        href: t.href,
      }))
      const made = new Set(tasks.map((t) => t.node_id).filter(Boolean))
      report.tasks_not_created = plan.nodes.filter((n) => n?.type === 'user_task' && !made.has(String(n.id))).map((n) => String(n.label ?? n.config?.task_title ?? n.id))
    } catch (error) {
      tasksError = messageOf(error, 'the tasks could not be read')
    }
  }

  const status = report.run.status
  if (status === 'failed' || report.run.error) {
    return { ...report, error: report.run.error ?? 'The run failed', failed_at: 'run', note: `${state()} The run started but FAILED: say so with the error and link the run. Report only the tasks listed in \`tasks\` as created${report.tasks.length ? '' : ' (none were)'}.` }
  }
  const waiting = report.tasks_not_created.length
    ? ` These User Tasks have NOT been created${status === 'completed' ? ' and the run has ended, so they will not be' : ' yet (the run creates them when it reaches them)'}: ${report.tasks_not_created.join(', ')} — say so; do not say they were sent.`
    : ''
  report.note = [
    runId ? `Run ${runId} is ${status}${status === 'waiting_for_event' ? ' (started, now waiting for its open task(s) to be completed)' : ''}: link it ([the run](${runHref(runId)})).` : `The run was handed to the queue (status ${status}); its tasks could not be read yet — say so and point to the workflow's runs.`,
    report.published ? `Published as version ${report.published.version_number}.` : '',
    tasksError ? `The run's tasks could not be read (${tasksError}): say that you could not confirm which tasks were created.` : report.tasks.length ? 'Report the tasks exactly as listed in `tasks` (title → who holds it), nothing else.' : 'NO task exists for this run: say so plainly.',
    waiting,
  ].filter(Boolean).join(' ')
  return report
}

const outcomeOf = (report: RunReport): ToolOutcome => ({ result: report, ok: !report.error })

/** workflows_run_now: publish (when needed) and start one run of a manual workflow, behind its card. */
export function workflowRunTool(deps: WorkflowRunDeps): AssistantToolDef {
  const names: AssignmentDeps = { meId: String(deps.ctx.actorId ?? ''), names: assigneeNameLookup(deps.db, deps.ctx.tenantId) }
  const argsOf = (args: Record<string, any>) => ({ id: String(args.workflow_id ?? '').trim(), variables: objectOf(args.variables), publishDraft: args.publish_draft === true })
  return {
    name: WORKFLOW_RUN_TOOL,
    requires: { anyOf: [RUN_PERMISSION] },
    description: 'Publish (when needed) and start ONE run of a workflow now, in the person\'s name — its tasks go out to real people. Shows a confirmation card (the workflow, that it is published and started at once, who receives which task, the inputs); nothing happens until the person confirms it. A never-published manual workflow is published first; pass publish_draft: true to publish unpublished draft changes first (otherwise the published version runs). A workflow with a schedule or event trigger is never published or switched on here (that is done in the editor); one that is already published and switched on can be started once — a one-off run that changes neither its trigger nor its schedule. The result is the run\'s real state: its id, status, the tasks created and who holds them, or the error — report exactly that.',
    parameters: {
      type: 'object',
      properties: {
        workflow_id: { type: 'string', description: 'The workflow\'s id (workflows_list { query } finds it by name)' },
        variables: { type: 'object', description: 'Input values keyed by input name, when the workflow declares inputs' },
        publish_draft: { type: 'boolean', description: 'Publish the draft\'s unpublished changes before running (default false: the published version runs)' },
      },
      required: ['workflow_id'],
    },
    mode: 'write',
    label: () => 'Publishing and starting the workflow',
    confirm: async (args, cenv?: ConfirmEnv): Promise<Omit<ConfirmCard, 'tool_call_id' | 'tool'>> => {
      if (!hasPerm(deps.ctx, RUN_PERMISSION)) throw new Error(NO_PERMISSION)
      const a = argsOf(args)
      const plan = await planRun(deps.ctx, a.id, a.variables, { publishDraft: a.publishDraft })
      const who = await recipientParts(plan.nodes, names)
      return {
        title: `${plan.publish ? 'Publish and run' : 'Run'} “${plan.workflow.name}” ${plan.oneOff ? 'once, now' : 'now'}`,
        ticket: issueTicket(deps, cenv?.toolCallId, plan.action),
        lines: [
          ...(plan.publish ? ['Publishes the current draft as the live version'] : plan.versionNumber ? [`Runs published version ${plan.versionNumber}`] : []),
          ...(plan.activate ? ['Switches the workflow on (it is switched off)'] : []),
          ...(plan.oneOff ? [`A one-off run: this workflow normally starts on ${triggerLabel(plan.oneOff)}. Its trigger and schedule are not changed, and it keeps starting on its own as before`] : []),
          'Starts one run as soon as you confirm: its tasks go out now',
          ...who.lines,
          ...inputLines(plan.fields, plan.values),
          STARTED_BY_LINE,
        ],
        warnings: [
          ...(plan.draftBehind ? ['The draft has unpublished changes: they are NOT part of this run'] : []),
          ...(plan.oneOff ? ['The run starts without the data its usual trigger provides (a submitted form, a changed row, an event), unless you gave it as inputs'] : []),
          ...governanceWarnings(plan.nodes),
          ...who.warnings,
        ],
        confirm_label: plan.publish ? 'Publish and run' : 'Run now',
      }
    },
    run: async (args, env) => {
      const a = argsOf(args)
      return outcomeOf(await publishAndRun(deps, a.id, a.variables, { publishDraft: a.publishDraft, confirmedBy: 'ticket' }, env))
    },
  }
}

/** The trigger a workflows_create call would save (its trigger_type, else its trigger node's type). */
function createTriggerType(args: Record<string, any>): string {
  const def = objectOf(args.definition)
  const nodes = listOf(args.nodes).length ? listOf(args.nodes) : listOf(def.nodes)
  const other = otherTrigger(nodes)
  if (other) return other
  return String(args.trigger_type ?? def.trigger_type ?? nodes.find((n) => n?.type === 'manual')?.type ?? '')
}

const createdId = (payload: any): string | null => {
  const id = payload?.workflow?.id ?? payload?.id ?? payload?.workflow_id
  return typeof id === 'string' && UUID.test(id) ? id : null
}

/** Arguments without the run options (what the wrapped tool sees). */
const strip = (args: Record<string, any>) => {
  const rest = { ...args }
  delete rest[RUN_NOW_ARG]
  delete rest[RUN_VARIABLES_ARG]
  return rest
}

/**
 * An env that holds back the "Created … (draft)" chips of new workflows: one
 * that is then published in the same confirmed step gets a single
 * "Created and published" chip instead (publishAndRun); `release` shows the
 * held chips of every workflow that stayed a draft.
 */
function holdDraftChips(env: ToolEnv): { env: ToolEnv; release: (publishedId: string | null) => void } {
  const held: Array<Parameters<ToolEnv['emit']>[0]> = []
  return {
    env: { ...env, emit: (e) => { if (e.type === 'changed' && e.kind === 'workflow' && e.action === 'created') held.push(e); else env.emit(e) } },
    release: (publishedId) => { for (const e of held.splice(0)) if (!(publishedId && e.type === 'changed' && e.id === publishedId)) env.emit(e) },
  }
}

const refused = (extra: Record<string, unknown> = {}): ToolOutcome => ({ result: { error: TICKET_REFUSED, created: false, ...extra }, ok: false })

/**
 * workflows_create with `run_now`: one card for "create, publish and start
 * now"; confirmed, the draft is created exactly as before and then goes
 * through publishAndRun. `create` is the workflows_create tool as built for
 * the request (assignees already resolved and listed on its card).
 */
export function withRunNow(create: AssistantToolDef, deps: WorkflowRunDeps): AssistantToolDef {
  if (create.name !== 'workflows_create' || create.mode !== 'write') return create
  const canRun = hasPerm(deps.ctx, RUN_PERMISSION)
  const schema = create.parameters as any
  const actionOf = (args: Record<string, any>) => sha256({ tool: 'workflows_create', args })
  return {
    ...create,
    description: `${create.description}\n\nrun_now: true publishes the new workflow and starts one run as soon as the person confirms the card (manual trigger only) — use it ONLY when they asked for the tasks to go out / the workflow to run now; otherwise leave it out (an inactive draft).`.slice(0, 1024),
    parameters: {
      ...schema,
      properties: {
        ...(schema?.properties ?? {}),
        [RUN_NOW_ARG]: { type: 'boolean', description: 'true ONLY when the person asked for the tasks to go out or the workflow to run now: once they confirm the card, the new workflow is published and one run is started at once (manual trigger only). Leave out to save an inactive draft.' },
        [RUN_VARIABLES_ARG]: { type: 'object', description: 'With run_now: input values for the run, keyed by input name' },
      },
    },
    label: (args) => (args?.[RUN_NOW_ARG] === true ? `Creating, publishing and starting${args.name ? ` “${String(args.name).slice(0, 60)}”` : ' the workflow'}` : create.label(args)),
    confirm: async (args, cenv?: ConfirmEnv) => {
      const base = create.confirm ?? (async (a: Record<string, any>) => ({ title: create.label(a), lines: [], warnings: [] }))
      if (args?.[RUN_NOW_ARG] !== true) return base(strip(args), cenv)
      if (!canRun) throw new Error(`${NO_PERMISSION} Call workflows_create again without run_now to save it as a draft, and tell the person.`)
      const name = String(args.name ?? 'Untitled')
      const trigger = createTriggerType(args)
      if (trigger !== 'manual') throw new Error(`${notManualMessage(name, trigger || 'unknown')} Call workflows_create again without run_now: it is saved as an inactive draft for the person to publish in the editor.`)
      const gate = publishGateProblems(args.nodes ?? objectOf(args.definition).nodes, trigger)
      if (gate.length) throw new ToolPrecheck(gateMessage(name, gate, 'Fix the steps and call workflows_create again (or without run_now to save it as a draft).'), { node_errors: gate })
      const fields = deriveInputFields(listOf(args.user_variables).length ? listOf(args.user_variables) : listOf(objectOf(args.definition).user_variables))
      const checked = validateWorkflowInputs(fields, objectOf(args[RUN_VARIABLES_ARG]))
      if (!checked.ok) throw new ToolPrecheck(`The run needs these inputs: ${formatInputErrors(checked.errors)}. Ask the person, then call again with ${RUN_VARIABLES_ARG}.`, { inputs: fields.map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required })) })
      const createNodes = listOf(args.nodes).length ? listOf(args.nodes) : listOf(objectOf(args.definition).nodes)
      const governanceBlock = governancePublishBlock(deps.ctx.permissions, createNodes)
      if (governanceBlock) throw new Error(`${governanceBlock} Call workflows_create again without run_now to save it as a draft for an admin to review and publish, and tell the person.`)
      const card = await base(strip(args), cenv)
      const tasks = card.lines.some((l) => l.startsWith('Assignee of '))
      return {
        ...card,
        title: `Create, publish and run workflow “${name}” now`,
        ticket: issueTicket(deps, cenv?.toolCallId, actionOf(args)),
        lines: [
          ...card.lines.filter((l) => !DRAFT_LINE.test(l)).map((l) => l.replace('the person who started the workflow', 'you (you start this run)')),
          ...inputLines(fields, checked.values),
          `Published and started as soon as you confirm: one run${tasks ? ', and its tasks go out now to the assignees above' : ' (it has no User Tasks, so nobody is sent a task)'}`,
          STARTED_BY_LINE,
        ],
        warnings: [...governanceWarnings(createNodes), ...card.warnings.map(testingNote)],
        confirm_label: 'Create, publish and run',
      }
    },
    run: async (args, env) => {
      const runNow = args?.[RUN_NOW_ARG] === true
      // The click was for exactly these arguments (this workflow, these steps and assignees, these inputs), or nothing is created.
      if (runNow && !ticketMatches(deps, env, actionOf(args))) return refused()
      const chips = runNow ? holdDraftChips(env) : null
      const outcome = await create.run(strip(args), chips?.env ?? env)
      const payload: any = outcome.result
      const failed = outcome.ok === false || !payload || typeof payload !== 'object' || payload.error
      const id = failed ? null : createdId(payload)
      if (failed || !runNow) chips?.release(null)
      if (failed) return outcome
      if (!runNow) {
        // A draft the person may run: offer it (their click is their next message; the run still gets its own card).
        if (canRun && id && createTriggerType(args) === 'manual') {
          const name = String(payload?.workflow?.name ?? args.name ?? 'the workflow')
          env.emit({
            type: 'choice', id: `${env.toolCallId}:run`,
            question: 'Saved as an inactive draft — nothing has run and no tasks have gone out. Publish it and run it now?',
            options: [
              { label: 'Publish and run now', reply: `Publish the workflow “${name}” and run it now.` },
              { label: 'Keep it as a draft', reply: 'Keep it as a draft for now.' },
            ],
          })
          return { ...outcome, result: { ...payload, next: `Saved as an inactive DRAFT: nothing has run and no tasks have gone out — say so. The person sees "Publish and run now" / "Keep it as a draft" buttons; call ${WORKFLOW_RUN_TOOL} (they confirm on its card) only when they choose to run it.` } }
        }
        return outcome
      }
      if (!id) {
        chips!.release(null)
        return { result: { ...payload, run: { started: false, error: 'The workflow was created, but its id was not returned, so it was not published or started.' } }, ok: false }
      }
      const report = await publishAndRun(deps, id, objectOf(args[RUN_VARIABLES_ARG]), { confirmedBy: 'create' }, env)
      chips!.release(report.published ? id : null)
      return {
        ...outcome,
        // The create step's own "is_active: false" is no longer true once it was published.
        result: {
          ...payload,
          ...(report.published && payload.workflow && typeof payload.workflow === 'object' ? { workflow: { ...payload.workflow, is_active: true } } : {}),
          // "Change the assignee before publishing" no longer applies once it is published.
          ...(report.published && payload.assignment_note ? { assignment_note: `These User Tasks are assigned to the person themself, for testing: ${Array.isArray(payload.assigned_for_testing) ? payload.assigned_for_testing.join(', ') : ''}. Say that those tasks came to them.` } : {}),
          created: true, run: report, note: report.error ? `The workflow was CREATED (it exists${report.published ? ', published' : ' as a draft'}), but: ${report.note}` : report.note,
        },
        ok: !report.error,
      }
    },
  }
}

export const PLAN_DRAFTS_LINE = /^Workflows are saved as inactive drafts/
const PLAN_RUN_HINT = 'run_now { workflow: <item key> }: ONLY when the person asked for it to be sent / run now — after the build, that manual-trigger workflow is published and one run started (its own line on the card).'

/** Who a workflow's User Tasks go to, by name, in step order and without repeats ("Olivia Chen, Marcus Reid"). */
async function recipientNames(args: Record<string, any>, deps: AssignmentDeps): Promise<string[]> {
  const resolved = resolveMeAssignee('workflows_create', args, deps.meId)
  const def = objectOf(resolved.definition)
  const nodes = (listOf(resolved.nodes).length ? listOf(resolved.nodes) : listOf(def.nodes)).filter((n) => n?.type === 'user_task')
  const configs = nodes.map((n) => (n.config && typeof n.config === 'object' ? n.config : {}))
  const ids = (key: string) => [...new Set(configs.map((c) => c[key]).filter((v) => typeof v === 'string' && v && !v.includes('{{')))] as string[]
  const names = await deps.names({ users: [...new Set([deps.meId, ...ids('assignee_id')])], teams: ids('team_id') }).catch(() => ({ users: new Map<string, string>(), teams: new Map<string, string>() }))
  return [...new Set(configs.map((c) => describeAssignee(c, names, deps.meId).replace('the person who started the workflow', 'you')))]
}

/**
 * build_plan with `run_now: { workflow: <item key>, variables? }`: the plan
 * card lists the run as its own line; once the WHOLE plan is built, that
 * workflow (manual trigger) is published and started through publishAndRun.
 * A plan that pauses or fails starts nothing. `plan` is build_plan as built
 * for the request.
 */
export function withPlanRunNow(plan: AssistantToolDef, deps: WorkflowRunDeps): AssistantToolDef {
  if (plan.name !== 'build_plan' || plan.mode !== 'write' || !hasPerm(deps.ctx, RUN_PERMISSION)) return plan
  const names: AssignmentDeps = { meId: String(deps.ctx.actorId ?? ''), names: assigneeNameLookup(deps.db, deps.ctx.tenantId) }
  const schema = plan.parameters as any
  const actionOf = (args: Record<string, any>) => sha256({ tool: 'build_plan', args })
  const target = (args: Record<string, any>) => {
    const run = objectOf(args[RUN_NOW_ARG])
    const key = String(run.workflow ?? '').trim()
    const item = listOf(args.items).find((it) => it?.kind === 'workflow' && String(it?.key ?? '') === key) ?? null
    return { key, item, variables: objectOf(run.variables) }
  }
  const wants = (args: Record<string, any>) => args?.[RUN_NOW_ARG] !== undefined && args[RUN_NOW_ARG] !== null && args[RUN_NOW_ARG] !== false
  return {
    ...plan,
    description: `${String(plan.description).slice(0, 1023 - PLAN_RUN_HINT.length)} ${PLAN_RUN_HINT}`,
    parameters: {
      ...schema,
      properties: {
        ...(schema?.properties ?? {}),
        [RUN_NOW_ARG]: {
          type: 'object',
          description: 'ONLY when the person asked for the tasks to go out or the process to run now: after every item is built, publish this plan\'s manual-trigger workflow and start one run of it. The plan card lists it as its own line. Leave out to keep everything a draft.',
          properties: {
            workflow: { type: 'string', description: 'The key of the plan\'s workflow item to publish and start (manual trigger only)' },
            variables: { type: 'object', description: 'Input values for the run, keyed by input name' },
          },
          required: ['workflow'],
        },
      },
    },
    confirm: async (args, cenv?: ConfirmEnv) => {
      const base = plan.confirm ?? (async (a: Record<string, any>) => ({ title: plan.label(a), lines: [], warnings: [] }))
      if (!wants(args)) return base(strip(args), cenv)
      const t = target(args)
      if (!t.item) throw new Error(`run_now.workflow must be the key of a workflow item of this plan (got "${t.key}"). Fix it, or leave run_now out to keep everything a draft.`)
      const name = String(t.item.name ?? t.item.args?.name ?? 'Untitled')
      const itemArgs = objectOf(t.item.args)
      const trigger = createTriggerType(itemArgs)
      if (trigger !== 'manual') throw new Error(`${notManualMessage(name, trigger || 'unknown')} Call build_plan again without run_now: the plan's workflows are saved as inactive drafts for the person to publish in the editor.`)
      // Plan references ({{ref:…}}) are filled in at build time: checked with stand-ins, not as missing values.
      const rawNodes = itemArgs.nodes ?? objectOf(itemArgs.definition).nodes
      const standIns = JSON.stringify(typeof rawNodes === 'string' ? (() => { try { return JSON.parse(rawNodes) } catch { return [] } })() : rawNodes ?? [])
        .replace(/\{\{\s*ref:[A-Za-z0-9_-]+\.id\s*\}\}/g, '00000000-0000-4000-8000-000000000001')
        .replace(/\{\{\s*ref:[A-Za-z0-9_-]+\.(?:name|source)\s*\}\}/g, 'Plan item')
      const gate = publishGateProblems(standIns, trigger)
      if (gate.length) throw new ToolPrecheck(gateMessage(name, gate, 'Fix that workflow item and call build_plan again (or leave run_now out to keep everything a draft).'), { node_errors: gate })
      const fields = deriveInputFields(listOf(itemArgs.user_variables).length ? listOf(itemArgs.user_variables) : listOf(objectOf(itemArgs.definition).user_variables))
      const checked = validateWorkflowInputs(fields, t.variables)
      if (!checked.ok) throw new ToolPrecheck(`The run needs these inputs: ${formatInputErrors(checked.errors)}. Ask the person, then call again with run_now.variables.`, { inputs: fields.map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required })) })
      const planNodes = listOf(itemArgs.nodes).length ? listOf(itemArgs.nodes) : listOf(objectOf(itemArgs.definition).nodes)
      const governanceBlock = governancePublishBlock(deps.ctx.permissions, planNodes)
      if (governanceBlock) throw new Error(`${governanceBlock} Call build_plan again without run_now to keep everything a draft for an admin to review and publish, and tell the person.`)
      const card = await base(strip(args), cenv)
      const who = await recipientNames(itemArgs, names)
      return {
        ...card,
        ticket: issueTicket(deps, cenv?.toolCallId, actionOf(args)),
        lines: [
          ...card.lines.map((l) => (PLAN_DRAFTS_LINE.test(l) ? 'Any other workflow is saved as an inactive draft; forms, tables and rules as new items — nothing existing is changed' : l)),
          `Then publish and start “${name}” now: ${who.length ? `sends tasks to ${who.join(', ')}` : 'it has no User Tasks, so nobody is sent a task'}`,
          ...inputLines(fields, checked.values),
          STARTED_BY_LINE,
        ],
        warnings: [...governanceWarnings(planNodes), ...card.warnings.map(testingNote)],
        confirm_label: 'Build all and run',
      }
    },
    run: async (args, env) => {
      if (!wants(args)) return plan.run(strip(args), env)
      if (!ticketMatches(deps, env, actionOf(args))) return refused()
      const t = target(args)
      const chips = holdDraftChips(env)
      const outcome = await plan.run(strip(args), chips.env)
      const r: any = outcome.result
      const made = Array.isArray(r?.created) ? r.created.find((c: any) => c?.kind === 'workflow' && String(c?.key ?? '') === t.key) : null
      if (outcome.ok === false || r?.status !== 'completed' || !made?.id) {
        chips.release(null)
        const why = r?.status === 'completed' ? 'its workflow was not created' : `the build ${r?.status === 'paused' ? 'paused' : 'did not finish'}`
        return {
          ...outcome,
          result: { ...(r && typeof r === 'object' ? r : {}), run: { started: false, published: null, error: `Nothing was published or started, because ${why}.` }, note: `${String(r?.note ?? '')} NOTHING was published or started (${why}): say so. When the build is complete, call ${WORKFLOW_RUN_TOOL} for the workflow — the person confirms that on its own card.`.trim() },
          ok: false,
        }
      }
      const report = await publishAndRun(deps, String(made.id), t.variables, { confirmedBy: 'create' }, env)
      chips.release(report.published ? String(made.id) : null)
      return {
        ...outcome,
        result: { ...r, run: report, note: `Summarise what was built with links, grouped by section, and list any warnings. Then the run of “${report.workflow.name || made.name}”: ${report.error ? `everything was BUILT, but: ${report.note}` : report.note}` },
        ok: !report.error,
      }
    },
  }
}

/**
 * The chat request's hook (lib/assistants/chat.ts): with workflows.activate,
 * workflows_run_now is offered and workflows_create / build_plan take
 * run_now. Without it nothing is added (the instructions tell the model to
 * say why).
 */
export function withWorkflowRunTools(tools: AssistantToolDef[], deps: WorkflowRunDeps): AssistantToolDef[] {
  if (!deps.ctx.actorId || !hasPerm(deps.ctx, RUN_PERMISSION) || !hasPerm(deps.ctx, 'workflows.view')) return tools
  const out = tools.map((t) => withPlanRunNow(withRunNow(t, deps), deps))
  if (!out.some((t) => t.name === WORKFLOW_RUN_TOOL)) out.push(workflowRunTool(deps))
  return out
}
