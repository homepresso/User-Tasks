/**
 * The Agent: one chat request, prepared and run for the signed-in person
 * (server only). /api/assistants/chat authenticates and streams; this module
 * decides everything else, on EVERY request (nothing is trusted from the
 * browser's history or its idea of what is available):
 *
 *  1. availability (a key configured AND the Agent on AND the person allowed)
 *     — 403 otherwise;
 *  2. burst rate limit (per person / per workspace) and the workspace's
 *     limits (messages per person per day, monthly cost cap) — 429;
 *  3. the provider connection (decrypted key / integration) — or, with no
 *     provider of the workspace's own, the UserTasks trial (lib/assistants/trial.ts:
 *     metered, on by default for a workspace with nothing saved);
 *  4. the CURRENT screen's untrusted context and the tools for it, filtered
 *     by the person's permissions and the Agent's tool groups:
 *       form help      a fillable form on screen → get_form,
 *                      get_validation_problems, propose_field_values
 *                      (forms.submit; never on a form that opted out; never submit);
 *       task help      a task on screen (RLS) → get_task_history,
 *                      draft_comment, suggest_outcome + its form's tools;
 *                      on every screen: task_get_form, and — while "Let the
 *                      Agent complete tasks" is on — task_complete /
 *                      task_respond / task_save_form_values (each behind a
 *                      confirmation card, the app's own rules:
 *                      lib/assistants/tools/task-actions.ts);
 *       building help  everywhere: the MCP read tools the person's view
 *                      permissions allow, and for builders the write tools
 *                      (confirmed, drafts only) + ask_where_to_build when an
 *                      item of a buildable kind is open; with
 *                      workflows.activate, publishing and starting a manual
 *                      workflow (workflows_run_now, workflows_create's
 *                      run_now: confirmed, the editor's own services —
 *                      lib/assistants/tools/workflow-run.ts);
 *       admin help     everywhere, for people with an admin permission: the
 *                      admin read tools (settings, access, audit, usage,
 *                      health) and confirmed admin writes, each with its own
 *                      permission; secrets, SSO, the workspace address,
 *                      billing and the Agent's own settings are never tools
 *                      (lib/assistants/tools/admin.ts);
 *  5. the turn (lib/assistants/engine.ts) and its usage record.
 *
 * The person's Agent profile (lib/assistants/profiles.ts: the first that
 * names them and applies on this screen's area; none → the Default profile)
 * chooses the model, thinking level, help groups (still narrowed by
 * permissions), the instructions appended after ours, and the limits; the
 * usage row records it (model_rule).
 *
 * The conversation spans screens: the history may mention items from other
 * screens; the instructions tell the model to look them up by name.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { rateLimit } from '@/lib/rate-limit'
import { technicalSummary } from '@/lib/agents/errors'
import { reportAgentError } from '@/lib/agents/error-trigger-dispatch'
import { htmlToPlainText } from '@/lib/html-sanitize'
import type { ServiceContext } from '@/lib/services/context'
import { resolveThinkingLevel, type ThinkingLevel } from '@/lib/agents/reasoning'
import { resolveAvailability, SAFETY_MAX_REQUEST_STEPS } from './config'
import { DEFAULT_TURN_LIMITS, modelAcceptsImages, runAssistantTurn, toolRequirementProblem, type AssistantToolDef, type ToolAccess, type TurnLimits, type TurnResult } from './engine'
import { formForModel, sanitizeSnapshot } from './form-values'
import { appScreenForModel, sanitizeAppScreen, sanitizeFocus, screenSubject } from './screen-context'
import { AssistantLimitError, checkAssistantLimits, recordAssistantUsage } from './limits'
import { assistantInstructions } from './prompts'
import { AssistantConfigError, connectionForProfile, loadAssistantSettings, type AssistantConnection } from './settings'
import { TRIAL_PROVIDER, assistantTrialMeter, effectiveAssistantSettings, profileUsesTrial, trialConnection } from './trial'
import type { ModelCallMeter } from '@/lib/agent-executor'
import { matchProfile, profileApiReferences, profileLimits, profileTaskActions, profileTools, screenArea, withProfileInstructions } from './profiles'
import { formTools } from './tools/form'
import { openItemOf, whereToBuildTool } from './tools/choice'
import { askUserTool } from './tools/ask-user'
import { withAssignmentTools } from './assignment'
import { processTool, type ProcessTarget } from './tools/process'
import { timelineTool } from './tools/timeline'
import { taskForModel, taskTools, type TaskContext, type TaskEvent } from './tools/task'
import { ADMIN_WRITE_TOOLS } from './admin-policy'
import { ADMIN_AREAS, ASSISTANT_CAPABILITIES, formAssistantSetting, type AdminArea, type AssistantCapability, type AssistantEvent, type ChatRequest, type DesignerContext } from './types'
import { limitValue } from '@/lib/limits/state'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

export class AssistantRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly retryAfterMs?: number) {
    super(message)
    this.name = 'AssistantRequestError'
  }
}

/**
 * Per-request limits by the turn's main tool group (building makes bigger
 * things). No token cap by default (maxTokens 0): the workspace's monthly
 * cost cap is the guard; an admin can set one in Settings → Agent → Limits
 * (limits.max_request_tokens), and the turn then stops resumably before it.
 */
export const CAPABILITY_LIMITS: Record<AssistantCapability, TurnLimits> = {
  form: { ...DEFAULT_TURN_LIMITS, maxIterations: 6, maxTokens: 0, maxOutputTokens: 2048, timeoutMs: 120_000 },
  task: { ...DEFAULT_TURN_LIMITS, maxIterations: 6, maxTokens: 0, maxOutputTokens: 2048, timeoutMs: 120_000 },
  designer: { ...DEFAULT_TURN_LIMITS, maxIterations: 16, maxTokens: 0, maxOutputTokens: 16_384, timeoutMs: 240_000 },
}

const ADMIN_WRITE_SET = new Set<string>(ADMIN_WRITE_TOOLS)

/**
 * Burst limits per process / cache store (on top of the workspace's daily /
 * monthly limits): instance limits agents.assistant_messages_per_*_per_minute
 * (defaults 20 and 120; per workspace).
 */
export const BURST = {
  perActorPerMinute: (tenantId?: string | null) => limitValue('agents.assistant_messages_per_actor_per_minute', { tenantId }),
  perTenantPerMinute: (tenantId?: string | null) => limitValue('agents.assistant_messages_per_workspace_per_minute', { tenantId }),
}

export interface PreparedTurn {
  /** The turn's main tool group (recorded on the usage row): task, else form, else designer. */
  capability: AssistantCapability
  connection: AssistantConnection
  /** The Agent profile that chose the configuration (null: the Default profile); recorded on the usage row. */
  profile: { id: string; name: string } | null
  /** The UserTasks trial's meter when the turn runs on the trial (every model call reserves / settles credit). */
  meter?: ModelCallMeter | null
  instructions: string
  context: Record<string, unknown> | null
  tools: AssistantToolDef[]
  /** The person the tools act for (every tool's `requires` is checked against it again in the engine). */
  access?: ToolAccess
  limits: TurnLimits
}

export interface ChatDeps {
  /** Service-role client (settings, usage, MCP tools as the person). */
  serviceDb: SupabaseClient
  fetchImpl?: typeof fetch
  /** Test seam: skip the burst limiter. */
  skipBurst?: boolean
}

export function parseChatRequest(body: unknown): ChatRequest {
  const b = body && typeof body === 'object' ? body as Record<string, any> : {}
  // The first release's per-assistant `capability` is accepted and ignored (tools follow the screen).
  const capability = ASSISTANT_CAPABILITIES.includes(b.capability) ? b.capability as AssistantCapability : null
  const context = b.context && typeof b.context === 'object' ? b.context : {}
  const str = (v: unknown, n = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null)
  const designer = context.designer && typeof context.designer === 'object' ? context.designer : null
  const areas: DesignerContext['area'][] = ['workflow', 'form', 'data', 'decision_table', 'extensibility', 'general', 'report', 'agent', 'integration', 'email_template', 'page', 'app']
  const decision = b.decision && typeof b.decision === 'object' && typeof b.decision.tool_call_id === 'string'
    ? { tool_call_id: String(b.decision.tool_call_id).slice(0, 100), approved: b.decision.approved === true, ...(typeof b.decision.ticket === 'string' && b.decision.ticket.length <= 400 ? { ticket: b.decision.ticket } : {}) }
    : null
  const screen = context.screen && typeof context.screen === 'object' ? context.screen : null
  const adminArea = context.admin && typeof context.admin === 'object' && (ADMIN_AREAS as readonly string[]).includes(context.admin.area) ? context.admin.area as AdminArea : null
  return {
    capability,
    messages: Array.isArray(b.messages) ? b.messages : [],
    context: {
      form_id: str(context.form_id),
      task_id: str(context.task_id),
      form: context.form ?? null,
      designer: designer ? {
        area: areas.includes(designer.area) ? designer.area : 'general',
        item_id: str(designer.item_id),
        item_name: str(designer.item_name),
        dirty: designer.dirty === true,
        summary: str(designer.summary, 4_000),
      } : null,
      screen: screen && str(screen.label) ? { label: str(screen.label)!, path: str(screen.path, 300) } : null,
      admin: adminArea ? { area: adminArea } : null,
      // What the person is looking at (lib/assistants/screen-context.ts): untrusted, capped here.
      app_screen: sanitizeAppScreen(context.app_screen),
      focus: sanitizeFocus(context.focus),
    },
    decision,
  }
}

async function loadTask(ctx: ServiceContext, serviceDb: SupabaseClient, taskId: string): Promise<TaskContext> {
  // As the person: RLS decides whether they can see it.
  const session = ctx.db ?? ctx.supabase
  const { data: task } = await (session as any).from('tasks')
    .select('id, tenant_id, title, description, status, priority, due_date, available_outcomes, assignee_id, assigner_id, is_workflow_task, metadata')
    .eq('id', taskId).is('deleted_at', null).maybeSingle()
  if (!task) throw new AssistantRequestError('Task not found', 404, 'not_found')
  const { describeTaskAccess } = await import('@/lib/task-authz')
  const [access, people] = await Promise.all([
    describeTaskAccess(serviceDb, { tenantId: ctx.tenantId, taskId, actorId: ctx.actorId!, permissions: ctx.permissions }),
    (async () => {
      const ids = [task.assignee_id, task.assigner_id].filter(Boolean)
      if (!ids.length) return new Map<string, string>()
      const { data } = await (session as any).from('users').select('id, display_name, email').in('id', ids)
      return new Map(((data ?? []) as any[]).map((u) => [String(u.id), String(u.display_name || u.email || 'Someone')]))
    })(),
  ])
  let onBehalfName: string | null = null
  if (access?.onBehalfOf) {
    const { data } = await (session as any).from('users').select('display_name, email').eq('id', access.onBehalfOf).maybeSingle()
    onBehalfName = data ? String(data.display_name || data.email) : null
  }
  const outcomes = Array.isArray(task.available_outcomes) ? (task.available_outcomes as unknown[]).map(String).filter(Boolean).slice(0, 20) : []
  return {
    id: String(task.id),
    title: String(task.title ?? ''),
    description: task.description ? htmlToPlainText(task.description) : null,
    status: String(task.status ?? ''),
    priority: task.priority ?? null,
    due_date: task.due_date ?? null,
    outcomes,
    assignee: task.assignee_id ? people.get(String(task.assignee_id)) ?? null : null,
    assigner: task.assigner_id ? people.get(String(task.assigner_id)) ?? null : null,
    mode: access?.mode ?? 'none',
    closed: access?.closed ?? true,
    on_behalf_of: onBehalfName,
    workflow_task: Boolean(task.is_workflow_task),
  }
}

async function taskHistory(ctx: ServiceContext, taskId: string): Promise<TaskEvent[]> {
  const { listTaskEvents } = await import('@/lib/services/activity')
  const events = await listTaskEvents(ctx, taskId, 40)
  return events.map((e) => ({
    type: String(e.event_type ?? ''),
    by: e.actor?.display_name ?? null,
    at: String(e.created_at ?? ''),
    message: typeof e.metadata?.message === 'string' ? e.metadata.message.slice(0, 2_000) : null,
    outcome: typeof e.metadata?.outcome === 'string' ? e.metadata.outcome : null,
  }))
}

/** Everything the turn needs, or an AssistantRequestError (403 not available, 429 limits, 400 config). */
export async function prepareAssistantTurn(ctx: ServiceContext, request: ChatRequest, deps: ChatDeps): Promise<PreparedTurn> {
  if (!ctx.actorId || !ctx.permissions) throw new AssistantRequestError('Not signed in', 401, 'unauthorized')
  const db = deps.serviceDb
  // The workspace's own settings, or (no provider of its own, cloud) the UserTasks trial.
  const effective = await effectiveAssistantSettings(db, ctx.tenantId, await loadAssistantSettings(db, ctx.tenantId))
  const row = effective.row
  const settings = effective.availability
  if (!row || !settings?.usable) throw new AssistantRequestError('The Agent is not set up in this workspace', 403, 'not_configured')

  // Availability for this person (and the form / task's form on screen).
  const { availabilityUser } = await import('@/lib/services/assistants')
  const user = await availabilityUser(db as any, ctx.tenantId, ctx.actorId, ctx.permissions)
  // The person's profile on this screen's area (first match; none → the Default profile).
  const area = screenArea({ taskId: request.context?.task_id, formId: request.context?.form_id, form: request.context?.form, designer: request.context?.designer, path: request.context?.screen?.path })
  const profile = matchProfile(row.agent.profiles, { userId: ctx.actorId, roleIds: user.roleIds, teamIds: user.teamIds }, area)
  const limits = profileLimits(row.limits, profile)
  let formSetting = null as ReturnType<typeof formAssistantSetting>
  let formKnown = false
  const taskId = request.context?.task_id ?? null
  const formId = taskId ? null : request.context?.form_id ?? null
  if (formId) {
    const { data } = await (db as any).from('forms').select('layout').eq('id', formId).eq('tenant_id', ctx.tenantId).maybeSingle()
    if (data) { formKnown = true; formSetting = formAssistantSetting(data.layout) }
  }
  const base = resolveAvailability(settings, user, { area })
  if (!base.agent) throw new AssistantRequestError('The Agent is not available to you', 403, 'not_available')
  let task: TaskContext | null = null
  if (taskId && base.task) {
    task = await loadTask(ctx, db, taskId)
    const { data } = await (db as any).from('tasks').select('metadata').eq('id', taskId).eq('tenant_id', ctx.tenantId).maybeSingle()
    formKnown = true
    formSetting = formAssistantSetting(data?.metadata?.form_layout)
  }
  const availability = resolveAvailability(settings, user, { formKnown, formSetting, area })

  // Limits: bursts first (cheap), then the workspace's daily / monthly limits.
  if (!deps.skipBurst) {
    const actor = await rateLimit(`assistant:actor:${ctx.tenantId}:${ctx.actorId}`, { max: BURST.perActorPerMinute(ctx.tenantId), windowMs: 60_000 })
    if (!actor.ok) throw new AssistantRequestError('Too many Agent messages — wait a moment and try again.', 429, 'rate_limited', actor.retryAfterMs)
    const tenant = await rateLimit(`assistant:tenant:${ctx.tenantId}`, { max: BURST.perTenantPerMinute(ctx.tenantId), windowMs: 60_000 })
    if (!tenant.ok) throw new AssistantRequestError('The workspace\'s Agent is busy — try again shortly.', 429, 'rate_limited', tenant.retryAfterMs)
  }
  try {
    await checkAssistantLimits(db, ctx.tenantId, ctx.actorId, limits, undefined, profile ? { id: profile.id, name: profile.name, monthly_cost_cap: profile.limits.monthly_cost_cap } : null)
  } catch (error) {
    if (error instanceof AssistantLimitError) throw new AssistantRequestError(error.message, 429, error.code)
    throw error
  }

  // The person's model: their profile's, else the workspace default (resolved here, every request).
  let connection: AssistantConnection
  let meter: ModelCallMeter | null = null
  const ruleThinking: ThinkingLevel | null = profile?.thinking_level ?? null
  if (effective.trial && profileUsesTrial(profile)) {
    // The trial: its model and output cap whatever the profile names; the key only in this connection's headers.
    meter = assistantTrialMeter(db, ctx.tenantId)
    if (!meter) throw new AssistantRequestError('The Agent is not set up in this workspace', 403, 'not_configured')
    connection = trialConnection()
  } else {
    try {
      connection = await connectionForProfile(db, row, profile)
      const baseUrl = profile ? (profile.connection === 'key' ? profile.base_url : profile.connection === 'default' && row.key_source === 'key' ? row.base_url : null) : row.key_source === 'key' ? row.base_url : null
      if (baseUrl) {
        const { validateBaseUrl } = await import('@/lib/services/assistants')
        await validateBaseUrl(baseUrl)
      }
    } catch (error) {
      if (error instanceof AssistantConfigError) throw new AssistantRequestError(error.message, 400, 'config')
      if ((error as any)?.name === 'ServiceError') throw new AssistantRequestError((error as Error).message, 400, 'config')
      throw error
    }
  }

  // A form opted out of form help is not read at all (its values never reach the model).
  const snapshot = availability.form_read ? sanitizeSnapshot(request.context?.form) : null
  const tools: AssistantToolDef[] = []
  const groups: AssistantCapability[] = []
  const context: Record<string, unknown> = {}
  const screen = request.context?.screen
  if (screen) context.screen = { label: screen.label, path: screen.path ?? null }
  // What is open on the screen beyond its main item: an app page's values, record, selections and tabs; a row drawer, a run.
  const appScreen = request.context?.app_screen ?? null
  if (appScreen) context.app_screen = appScreenForModel(appScreen)
  const subject = screenSubject(screen?.path, request.context?.focus ?? null)
  if (subject) context.screen_items = subject

  if (task) {
    groups.push('task')
    tools.push(...taskTools(task, snapshot, () => taskHistory(ctx, task!.id), { canPropose: availability.form }))
    context.task = taskForModel(task)
    context.task_form = availability.form_read ? formForModel(snapshot) : 'Form help is turned off for this task\'s form'
  } else if (taskId) {
    context.task = 'A task is open, but task help is not available to this person'
  } else if (formId || request.context?.form) {
    if (availability.form_read && snapshot) {
      groups.push('form')
      tools.push(...formTools(snapshot, { canEdit: availability.form && !snapshot.read_only }))
      context.form = formForModel(snapshot)
    } else {
      context.form = formKnown && !availability.form_read ? 'A form is open; form help is turned off for this form' : 'A form is open; form help is not available'
    }
  }

  const d = request.context?.designer
  const openItem = openItemOf(d ?? null)
  if (d) {
    context.builder = {
      area: d.area,
      open_item: openItem ? { kind: openItem.kind, id: openItem.id, name: openItem.name, unsaved_changes_in_editor: d.dirty === true } : null,
      ...(d.summary ? { outline: d.summary } : {}),
    }
  }
  // One MCP server bound to the person, shared by building and admin help.
  let personServer: { server: import('@/lib/mcp/server').McpToolServer; mcpCtx: import('@/lib/mcp/server').McpContext } | null = null
  const serverForPerson = async () => {
    if (personServer) return personServer
    const [{ createMcpServer }, { personMcpContext }] = await Promise.all([import('@/lib/mcp/server'), import('./tools/designer')])
    const mcpCtx = personMcpContext({ tenantId: ctx.tenantId, userId: ctx.actorId!, permissions: ctx.permissions!, serviceDb: db })
    personServer = { server: createMcpServer(mcpCtx), mcpCtx }
    return personServer
  }
  // Items the person edits through a grant alone (an Edit grant on a workflow / form, an app's editors): the Agent helps there too.
  let grants: ReadonlySet<import('@/lib/services/design-access').DesignGrantKind> = new Set()
  if (profileTools(settings.agent.tools, profile).designer) {
    const { designerTools, allowedDesignerToolNames } = await import('./tools/designer')
    const { designGrantKinds } = await import('@/lib/services/design-access')
    const { hasPerm } = await import('@/lib/services/context')
    const needsGrants = !['workflows.edit', 'forms.edit', 'apps.manage'].every((p) => hasPerm(ctx, p))
    if (needsGrants) grants = await designGrantKinds(db, ctx.tenantId, ctx.actorId).catch(() => new Set())
    if (allowedDesignerToolNames(ctx.permissions, grants).length) {
      const [{ server, mcpCtx }, { fromMcpContext }] = await Promise.all([serverForPerson(), import('@/lib/services/context')])
      // Sharing a packaged solution to the community gallery: only where this instance accepts submissions.
      const gallery = await import('@/lib/services/gallery-community')
      const galleryShare = gallery.communityGalleryEnabled() ? async (file: { name: string; bytes: Uint8Array }, listing: unknown) => {
        const { data: me } = await (db as any).from('users').select('email').eq('id', ctx.actorId).maybeSingle()
        return gallery.submitCommunityPackage({ id: ctx.actorId!, email: me?.email ?? null, tenantId: ctx.tenantId }, { file, listing })
      } : undefined
      const designer = designerTools({ server, permissions: ctx.permissions, grants, area: d?.area ?? null, galleryShare, svc: fromMcpContext(mcpCtx) })
      tools.push(...designer)
      const canWrite = designer.some((t) => t.mode === 'write')
      groups.push('designer')
      if (canWrite && openItem) tools.push(whereToBuildTool(openItem))
      context.building = canWrite ? 'The person can build: write tools are available (each confirmed first, saved as drafts).' : 'Read-only: the person can look things up but not build or change anything.'
    }
  }

  // An InfoPath template attached in this conversation: offer to import it (forms.edit).
  {
    const { infopathTools } = await import('./tools/infopath')
    tools.push(...infopathTools(ctx, request.messages))
  }

  // Admin help: every tool needs its own permission; excluded tools never exist.
  let adminOn = false
  let adminCanChange = false
  if (availability.admin) {
    const { adminTools, allowedAdminToolNames } = await import('./tools/admin')
    if (allowedAdminToolNames(ctx.permissions).length) {
      const [{ server, mcpCtx }, { fromMcpContext }] = await Promise.all([serverForPerson(), import('@/lib/services/context')])
      const taken = new Set(tools.map((t) => t.name))
      const admin = adminTools({ server, permissions: ctx.permissions, svc: fromMcpContext(mcpCtx) }).filter((t) => !taken.has(t.name))
      tools.push(...admin)
      adminOn = admin.length > 0
      adminCanChange = admin.some((t) => t.mode === 'write')
      const area = request.context?.admin?.area ?? null
      context.admin = {
        ...(area ? { page: area } : {}),
        access: adminCanChange ? 'The person can make some admin changes: each admin write tool offered is one they hold the permission for (each confirmed first).' : 'Read-only admin help: explain settings, access, audit and usage; no admin changes.',
      }
    }
  }

  // Reading what the app page on screen shows, as the person (lib/assistants/tools/read-screen.ts): every screen with an app page.
  let readScreen = false
  if (appScreen) {
    const { readScreenTool } = await import('./tools/read-screen')
    tools.push(readScreenTool(ctx, appScreen))
    readScreen = true
  }

  // Questions with answer buttons (every screen), and who User Tasks go to when building (lib/assistants/tools/ask-user.ts, assignment.ts).
  tools.push(askUserTool())
  // The Agent's own people / team reads: the person's RLS client with AGENT_TOOLS_USER_CLIENT=1 (lib/assistants/tool-db.ts).
  const { agentReadDb } = await import('./tool-db')
  const readDb = agentReadDb(ctx, db)
  tools.splice(0, tools.length, ...withAssignmentTools(tools, { db: readDb, tenantId: ctx.tenantId, meId: ctx.actorId, permissions: ctx.permissions }))

  // Publishing and starting manual workflows for the person (lib/assistants/tools/workflow-run.ts): with building help, for
  // people who hold workflows.activate — workflows_run_now, and workflows_create's run_now (one card: create, publish, start).
  // Each behind its confirmation card, through the same services as the editor's Publish and Run, as the person (this session).
  let runWorkflows: 'yes' | 'no_permission' | null = null
  if (groups.includes('designer')) {
    const { withWorkflowRunTools, WORKFLOW_RUN_TOOL } = await import('./tools/workflow-run')
    tools.splice(0, tools.length, ...withWorkflowRunTools(tools, { ctx, db }))
    runWorkflows = tools.some((t) => t.name === WORKFLOW_RUN_TOOL) ? 'yes' : 'no_permission'
  }

  // "What happens next?": the process behind a task, a form, the open workflow or a run page — from the workflow itself.
  const runMatch = String(screen?.path ?? '').match(/^\/(?:automations|home)\/runs\/([0-9a-f-]{36})/i)
  const processTarget: ProcessTarget | null = task?.workflow_task ? { kind: 'task', taskId: task.id }
    : runMatch ? { kind: 'run', runId: runMatch[1] }
    : formId && !taskId ? { kind: 'form', formId }
    : openItem?.kind === 'workflow' ? { kind: 'workflow', workflowId: openItem.id }
    : null
  if (processTarget) tools.push(processTool({ db, tenantId: ctx.tenantId, userId: ctx.actorId, permissions: ctx.permissions, ctx }, processTarget))
  // "What's happened on this request?": its timeline (lib/assistants/tools/timeline.ts) — any open task, a run page or a timeline page.
  const timelineRun = runMatch?.[1] ?? String(screen?.path ?? '').match(/^\/timeline\/([0-9a-f-]{36})/i)?.[1] ?? null
  const timelineTarget = task ? { taskId: task.id } : timelineRun ? { runId: timelineRun } : null
  if (timelineTarget) tools.push(timelineTool(ctx, timelineTarget))

  // Task assignment (take ownership / reassign / claim, each confirmed; lib/assistants/tools/task-assign.ts):
  // with task help, and on the screens where waiting work is managed (process view, My tasks / My team, Home, the queue).
  const assignScreen = /^\/(?:tasks(?:\/|$)|home(?:\/|$)|automations\/(?:runs|queue)(?:\/|$))/.test(String(screen?.path ?? ''))
  if (availability.task && ctx.permissions?.has('tasks.complete') !== false && (task || assignScreen)) {
    const { taskAssignTools } = await import('./tools/task-assign')
    const taken = new Set(tools.map((t) => t.name))
    tools.push(...taskAssignTools({ ctx, taskId: task?.id ?? null, readDb }).filter((t) => !taken.has(t.name)))
    // Break a task into subtasks (confirmed; lib/assistants/tools/task-subtasks.ts).
    const { taskSubtaskTools } = await import('./tools/task-subtasks')
    tools.push(...taskSubtaskTools({ ctx, taskId: task?.id ?? null }).filter((t) => !taken.has(t.name)))
  }

  // Task forms and task actions (lib/assistants/tools/task-actions.ts), on every screen with task help: reading a task's form
  // (task_get_form) always; completing / responding / saving values (each confirmed) while "Let the Agent complete tasks" is
  // on for the person's profile and they hold tasks.complete. find_active_tasks finds a task by name anywhere.
  let taskActions: 'act' | 'read' | null = null
  if (availability.task) {
    const canAct = profileTaskActions(settings.agent.task_actions, profile) && ctx.permissions?.has('tasks.complete') !== false
    const { taskActionTools } = await import('./tools/task-actions')
    const taken = new Set(tools.map((t) => t.name))
    tools.push(...taskActionTools({ ctx, taskId: task?.id ?? null, canAct, db }).filter((t) => !taken.has(t.name)))
    if (canAct && !taken.has('find_active_tasks')) {
      const { taskAssignTools } = await import('./tools/task-assign')
      tools.push(...taskAssignTools({ ctx, taskId: task?.id ?? null, readDb }).filter((t) => t.name === 'find_active_tasks'))
    }
    taskActions = canAct ? 'act' : 'read'
  }

  // API references (Settings → Agent → API references, per profile; off by default — lib/assistants/tools/api-references.ts):
  // list + read-only calls, and with read_write confirmed calls that change data — always as the person (integrations.test,
  // the integration's Execute grant; executeReference checks both on every call).
  const apiMode = profileApiReferences(settings.agent.api_references, profile)
  let apiReferences: 'off' | 'read' | 'read_write' | 'no_permission' = apiMode
  if (apiMode !== 'off') {
    const { hasPerm } = await import('@/lib/services/context')
    if (!hasPerm(ctx, 'integrations.test')) apiReferences = 'no_permission'
    else {
      const [{ mcpCtx }, { fromMcpContext }, { apiReferenceTools }] = await Promise.all([serverForPerson(), import('@/lib/services/context'), import('./tools/api-references')])
      const taken = new Set(tools.map((t) => t.name))
      tools.push(...apiReferenceTools({ ctx: fromMcpContext(mcpCtx), mode: apiMode }).filter((t) => !taken.has(t.name)))
    }
  }

  // Who the Agent is helping (from the session, never the chat): "my tasks" / "my team" resolve without asking.
  let personBlock = ''
  if (ctx.actorId) {
    try {
      const { loadPersonContext, personContextBlock } = await import('./person-context')
      personBlock = personContextBlock(await loadPersonContext(db, ctx.tenantId, ctx.actorId))
    } catch { /* the Agent still works without it */ }
  }

  // One central check (lib/assistants/engine.ts ToolRequirement): every tool declares what it needs; a tool the person
  // may not use — or one that declares nothing — is never offered (the engine checks again before a card and a run).
  const access: ToolAccess = { permissions: ctx.permissions, grants }
  const offered = tools.filter((t) => {
    const problem = toolRequirementProblem(t, access)
    if (problem && !t.requires) console.warn(`[assistants] tool ${t.name} left out: ${problem}`)
    return !problem
  })
  tools.splice(0, tools.length, ...offered)

  const capability: AssistantCapability = groups.includes('task') ? 'task' : groups.includes('form') ? 'form' : 'designer'
  return {
    capability,
    // Thinking level: the profile's → the help group's → the default card's → the provider's default.
    connection: { ...connection, thinking: resolveThinkingLevel({ rule: ruleThinking, group: row.agent.thinking_levels?.[capability], base: row.agent.thinking_level }) },
    profile: profile ? { id: profile.id, name: profile.name } : null,
    meter,
    // The profile's instructions only ever come AFTER ours (and say ours win).
    instructions: withProfileInstructions([assistantInstructions({ groups, openItem: Boolean(openItem), canBuild: tools.some((t) => t.mode === 'write' && !ADMIN_WRITE_SET.has(t.name) && !t.name.startsWith('task_') && t.name !== 'workflows_run_now' && !t.name.startsWith('api_reference')), runWorkflows, apps: tools.some((t) => t.name === 'apps_apply_spec'), admin: adminOn ? { canChange: adminCanChange } : null, taskActions, apiReferences, readScreen: readScreen && tools.some((t) => t.name === 'read_screen') }), personBlock].filter(Boolean).join('\n\n'), profile),
    context: Object.keys(context).length ? context : null,
    tools,
    access,
    limits: { ...(groups.includes('designer') || adminOn ? CAPABILITY_LIMITS.designer : CAPABILITY_LIMITS[capability]), maxTokens: limits.max_request_tokens || 0, maxIterations: Math.min(SAFETY_MAX_REQUEST_STEPS, (limits as { max_request_steps?: number }).max_request_steps || SAFETY_MAX_REQUEST_STEPS) },
  }
}

/** The usage row's note for a resumable stop: "stopped: step limit (24 steps)" / "stopped: token budget (…)". */
export function stopReasonNote(reason: 'budget' | 'steps', limits: Partial<TurnLimits> | undefined): string {
  return reason === 'steps' ? `stopped: step limit${limits?.maxIterations ? ` (${limits.maxIterations} steps)` : ''}` : `stopped: token budget${limits?.maxTokens ? ` (${limits.maxTokens} tokens)` : ''}`
}

/** Run the prepared turn, record its usage, return the result. */
export async function runPreparedTurn(ctx: ServiceContext, prepared: PreparedTurn, request: ChatRequest, deps: ChatDeps & { onEvent: (e: AssistantEvent) => void; signal?: AbortSignal; conversationId?: string | null }): Promise<TurnResult> {
  const result = await runAssistantTurn({
    connection: prepared.connection,
    instructions: prepared.instructions,
    context: prepared.context,
    history: request.messages,
    tools: prepared.tools,
    decision: request.decision,
    limits: prepared.limits,
    vision: modelAcceptsImages(prepared.connection.provider, prepared.connection.model),
    onEvent: deps.onEvent,
    signal: deps.signal,
    fetchImpl: deps.fetchImpl,
    meter: prepared.meter ?? null,
    access: prepared.access ?? null,
  })
  if (result.failure || result.retries) {
    // Telemetry: provider failures and retries (sanitised: code, provider, status, request id, attempts — never the body or keys).
    const d = result.failure?.details
    console.warn(`[assistants] provider ${result.failure ? `failure ${result.failure.code}` : 'recovered'} (${prepared.connection.provider}${d?.status ? ` HTTP ${d.status}` : ''}${d?.request_id ? ` request ${d.request_id}` : ''}; ${result.retries ?? 0} retr${result.retries === 1 ? 'y' : 'ies'})`)
  }
  // A final failure (after the retries; never a stop) starts the workspace's Agent error workflows (source system_agent).
  if (result.status === 'failed') {
    const view = result.failure
    await reportAgentError(deps.serviceDb, {
      tenantId: ctx.tenantId, source: 'system_agent',
      code: view?.code ?? 'unknown', message: view?.message ?? 'Something went wrong while the Agent was working.',
      summary: view ? technicalSummary(view) : 'unknown',
      provider: view?.details.provider ?? prepared.connection.provider, model: prepared.connection.model,
      profileId: prepared.profile?.id ?? null, profileName: prepared.profile?.name ?? null,
      conversationId: deps.conversationId ?? null, userId: ctx.actorId ?? null,
      attempts: view?.details.attempts ?? null, requestId: view?.details.request_id ?? null,
    })
  }
  // A request that never got a model answer or ran a tool (a stale decision, or a provider failure after its retries) is not usage.
  if (result.llmCalls || result.toolCalls) await recordAssistantUsage(deps.serviceDb, {
    tenantId: ctx.tenantId,
    userId: ctx.actorId,
    capability: prepared.capability,
    // A trial turn is recorded (and priced) as the trial: its own price table, never the workspace's overrides.
    provider: prepared.connection.trial ? TRIAL_PROVIDER : prepared.connection.provider,
    model: prepared.connection.model,
    modelRule: prepared.profile?.id ?? null,
    status: result.status,
    usage: result.usage,
    llmCalls: result.llmCalls,
    toolCalls: result.toolCalls,
    usageMissing: result.usageMissing,
    // A resumable stop is recorded as such (status stays completed: the work so far is kept).
    error: result.failure ? `${result.error} [${result.failureDetail ?? result.failure.code}]` : result.error ?? (result.stopReason ? stopReasonNote(result.stopReason, prepared.limits) : null),
  })
  return result
}
