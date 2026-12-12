/**
 * Starting workflows by hand: the input schema of a workflow and the start
 * itself. Shared by POST /api/v1/workflows/start, GET /api/v1/workflows/{id}/inputs,
 * the MCP workflows_start / workflows_inputs_get tools and the Run dialog's
 * server action, so every surface validates inputs the same way.
 *
 * Inputs come from the published version's user_variables (the draft's while
 * the workflow was never published — runs then use the draft too). Required
 * inputs are enforced and values coerced to their types (400 with per-field
 * `details` otherwise); a workflow without declared inputs accepts any
 * variables, as before. Starting needs workflows.activate, reading the
 * schema workflows.view.
 *
 * The run's `workflow_started_by` is the context's user (the signed-in user,
 * an API key's / OAuth token's user, a tenant key's creator) and
 * `workflow_started_via` its channel (ui / api / cli / mcp, or the caller's
 * `via` — a form button passes `form`); start variables never set them.
 * Queued starts carry the initiator signed (lib/workflow-initiator).
 *
 * `submission` (lib/forms/submission-meta.ts) is reserved: a value in the
 * start variables is dropped; a form button passes the server-built one,
 * and a workflow with a designed start form gets one built here (no stored
 * row: id / reference empty; source run_dialog from the Run dialog, api
 * otherwise).
 */

import { requirePerm, ServiceError, type ServiceContext } from './context'
import { requireObjectAccess } from './object-access'
import { dbError, serviceRoleClient } from './_shared'
import { QueuedRunTimeoutError, startRun, type RunOutcome } from '@/lib/processing/dispatch'
import { initiatorFromContext, stripInitiatorVariables, withQueuedInitiator, type StartedVia } from '@/lib/workflow-initiator'
import { kickQueueProcessor } from '@/lib/process-queue'
import { startFormKind } from '@/lib/forms/workflow-start-form'
import { buildSubmissionMeta, stripSubmissionMeta, withSubmissionMeta, type SubmissionMeta } from '@/lib/forms/submission-meta'
import { normalizeFormLayout } from '@/lib/forms/layout'
import { parseFormThemeRef } from '@/lib/forms/form-theme'
import { resolveThemeOverrides } from './forms'
import {
  deriveInputFields,
  formatInputErrors,
  validateWorkflowInputs,
  type WorkflowInputSchema,
} from '@/lib/workflow-inputs'

/* eslint-disable @typescript-eslint/no-explicit-any -- workflow rows are untyped here */

function requireWorkflowScope(ctx: ServiceContext, workflowId: string) {
  const allow = ctx.resourceScopes?.workflow_ids
  if (allow?.length && !allow.includes(workflowId)) {
    throw ServiceError.forbidden('This API key is not allowed to start that workflow')
  }
}

/** A task a run is started on must be one of the caller's tenant (the engine reads it with a service-role client). */
async function requireTenantTask(ctx: ServiceContext, taskId: string) {
  const { data: task, error } = await (ctx.supabase as any).from('tasks')
    .select('id').eq('id', taskId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error && !/invalid input syntax/i.test(error.message ?? '')) throw dbError(error)
  if (!task) throw ServiceError.notFound('Task not found')
}

interface LoadedWorkflow {
  schema: WorkflowInputSchema
  publishedVersionId: string | null
  /** The trigger is a designed start form (its runs carry {{submission.*}}). */
  startForm: boolean
}

async function loadWorkflowInputs(ctx: ServiceContext, workflowId: string): Promise<LoadedWorkflow> {
  requireWorkflowScope(ctx, workflowId)
  // Personal builder: their own workflows and the ones shared with them only (lib/asset-scope.ts).
  await requireObjectAccess(ctx, 'workflow', workflowId, 'view')
  // One round trip: the workflow with its published version embedded (by the published_version_id foreign key);
  // a database that can't embed it answers the plain select, and the version is read on its own.
  const base = 'id, name, is_active, published_version_id, user_variables, nodes'
  const select = (columns: string) => (ctx.supabase as any).from('workflows').select(columns).eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  let { data: workflow, error } = await select(`${base}, published:workflow_versions!workflows_published_version_id_fkey(id, version_number, user_variables, nodes)`)
  if (error && !/invalid input syntax/i.test(error.message ?? '')) ({ data: workflow, error } = await select(base))
  if (error && !/invalid input syntax/i.test(error.message ?? '')) throw dbError(error)
  if (!workflow) throw ServiceError.notFound('Workflow not found')

  const publishedVersionId: string | null = workflow.published_version_id ?? null
  let version: { id: string; version_number: number | null; user_variables: unknown; nodes: unknown } | null = null
  const embedded = workflow.published && !Array.isArray(workflow.published) && workflow.published.id === publishedVersionId ? workflow.published : null
  if (embedded) version = embedded
  else if (publishedVersionId) {
    const { data, error: versionError } = await (ctx.supabase as any).from('workflow_versions')
      .select('id, version_number, user_variables, nodes').eq('id', publishedVersionId).maybeSingle()
    if (versionError) throw dbError(versionError)
    version = data ?? null
  }

  return {
    publishedVersionId,
    startForm: startFormKind(version ? version.nodes : workflow.nodes) === 'start_form',
    schema: {
      workflow_id: workflow.id,
      workflow_name: workflow.name ?? '',
      is_active: Boolean(workflow.is_active),
      published: Boolean(publishedVersionId),
      source: version ? 'published' : 'draft',
      version_id: version?.id ?? null,
      version_number: version?.version_number ?? null,
      fields: deriveInputFields(version ? version.user_variables : workflow.user_variables),
      start_form: await resolveStartForm(ctx, version ? version.nodes : workflow.nodes, deriveInputFields(version ? version.user_variables : workflow.user_variables).map((f) => f.key)),
    },
  }
}

/** The trigger node's `start_form` (form designer): grid against the input keys, theme resolved to overrides. */
async function resolveStartForm(ctx: ServiceContext, nodes: unknown, keys: string[]): Promise<WorkflowInputSchema['start_form']> {
  const trigger = (Array.isArray(nodes) ? nodes : []).find((n: any) => n?.config?.start_form)
  const stored = (trigger as any)?.config?.start_form
  if (!stored) return null
  const layout = normalizeFormLayout(stored.layout, keys)
  let theme = null
  try {
    theme = await resolveThemeOverrides(ctx.supabase, ctx.tenantId, parseFormThemeRef(stored.theme))
  } catch { theme = null }
  return layout || theme ? { layout, theme: theme as Record<string, unknown> | null } : null
}

/** A designed start form's submission metadata: the starter, now, the workflow's version (nothing is stored). */
async function startFormSubmission(ctx: ServiceContext, schema: WorkflowInputSchema, via: StartedVia): Promise<SubmissionMeta> {
  let profile: { display_name?: string | null; email?: string | null } | null = null
  if (ctx.actorId) {
    const db = await serviceRoleClient(ctx)
    const { data } = await (db as any).from('users').select('display_name, email').eq('id', ctx.actorId).maybeSingle()
    profile = data ?? null
  }
  return buildSubmissionMeta({
    id: null,
    submitted_at: new Date().toISOString(),
    submitter: { id: ctx.actorId ?? null, name: profile?.display_name ?? null, email: profile?.email ?? null },
    form: { id: null, name: `${schema.workflow_name || 'Workflow'} (start form)`, version: schema.version_number ?? null },
    source: via === 'ui' ? 'run_dialog' : via === 'test' ? 'test' : 'api',
  })
}

/** The input form of a workflow (fields from the published version, else the draft). */
export async function getWorkflowInputs(ctx: ServiceContext, workflowId: string): Promise<WorkflowInputSchema> {
  requirePerm(ctx, 'workflows.view')
  return (await loadWorkflowInputs(ctx, workflowId)).schema
}

export interface StartWorkflowInput {
  workflow_id: string
  variables?: Record<string, unknown> | null
  async?: boolean
  /**
   * Start now without holding the request (app actions' run "background"):
   * web mode runs it in this process after the response (next/server after),
   * answering as soon as the run row exists; queue mode hands it to the
   * workers. Either way the caller gets the run id (or the job id) at once.
   */
  background?: boolean
  task_id?: string | null
  priority?: number | null
}

export type StartWorkflowResult =
  | { mode: 'async'; job_id: string; run_id?: string; workflow_id: string; published_version_id: string | null; warnings?: string[] }
  | {
      mode: 'sync'; run_id: string | null; status: string; node_results: Record<string, unknown>; error?: string
      workflow_id: string; published_version_id: string | null; warnings?: string[]
    }

/**
 * Start a run of an active workflow on its published version (the draft when
 * never published). Async enqueues it (priority 0-100), sync runs it now.
 */
export async function startWorkflow(ctx: ServiceContext, input: StartWorkflowInput, options: {
  via?: StartedVia
  /** Attachments values were built by the server already (a form button's Start workflow, from the stored submission). */
  filesVerified?: boolean
  /** The submission metadata a form button's start carries ({{submission.*}}); server-built, never from the request. */
  submission?: SubmissionMeta
} = {}): Promise<StartWorkflowResult> {
  requirePerm(ctx, 'workflows.activate')
  // Personal builder: running someone else's workflow needs a Run (Execute) grant on it.
  if (!options.submission) await requireObjectAccess(ctx, 'workflow', input.workflow_id, 'execute')
  const { schema, publishedVersionId, startForm } = await loadWorkflowInputs(ctx, input.workflow_id)
  if (!schema.is_active) throw ServiceError.validation('Workflow is not active')

  const checked = validateWorkflowInputs(schema.fields, stripSubmissionMeta(stripInitiatorVariables(input.variables)))
  if (!checked.ok) {
    throw ServiceError.validation(`Invalid workflow inputs: ${formatInputErrors(checked.errors)}`,
      checked.errors.map((e) => ({ path: `body.variables.${e.field}`, field: e.field, message: e.message })))
  }
  // Attachments inputs: rebuilt from the upload records (this person's
  // uploads to this workflow's start form, or file ids from the API).
  const attachmentInputs = schema.fields.filter((f) => f.type === 'attachments')
  if (attachmentInputs.length && !options.filesVerified) {
    const { resolveAttachmentValues } = await import('./form-files')
    const defs = attachmentInputs.map((f) => ({ key: f.key, label: f.label, type: 'attachments' as const, ...(f.required ? { required: true } : {}), ...(f.attachments ? { attachments: f.attachments } : {}) }))
    const db = await serviceRoleClient(ctx)
    const resolved = await resolveAttachmentValues(db, ctx.tenantId, defs, checked.values, { kind: 'start', workflowId: input.workflow_id, actorId: ctx.actorId })
    if (Object.keys(resolved.errors).length) {
      throw ServiceError.validation(`Invalid workflow inputs: ${Object.entries(resolved.errors).map(([k, m]) => `${k}: ${m}`).join('; ')}`,
        Object.entries(resolved.errors).map(([field, message]) => ({ path: `body.variables.${field}`, field, message })))
    }
    for (const field of attachmentInputs) {
      if (checked.values[field.key] === undefined && resolved.values[field.key] !== undefined && !(resolved.values[field.key] as unknown[]).length) continue
      Object.assign(checked.values, { [field.key]: resolved.values[field.key], [`${field.key}_count`]: resolved.values[`${field.key}_count`] })
    }
  }
  const warnings = checked.warnings.length ? { warnings: checked.warnings } : {}
  if (input.task_id) await requireTenantTask(ctx, input.task_id)
  const priority = Math.max(0, Math.min(Math.round(input.priority ?? 50), 100))
  const initiator = initiatorFromContext(ctx, options.via)
  const meta = options.submission ?? (startForm ? await startFormSubmission(ctx, schema, initiator.via) : null)
  if (meta) Object.assign(checked.values, withSubmissionMeta({}, meta))

  if (input.async) {
    // enqueue_workflow is service-role only (20261118000000): the
    // workflows.activate check above is the gate.
    const db = await serviceRoleClient(ctx)
    const { data: jobId, error } = await (db as any).rpc('enqueue_workflow', {
      p_workflow_id: input.workflow_id,
      p_tenant_id: ctx.tenantId,
      p_task_id: input.task_id ?? null,
      p_trigger_type: 'api',
      p_trigger_data: withQueuedInitiator({ ...checked.values, _version_id: publishedVersionId }, { tenantId: ctx.tenantId, workflowId: input.workflow_id }, initiator),
      p_priority: priority,
      p_delay_seconds: 0,
    })
    if (error) throw new ServiceError('internal', `Failed to enqueue: ${error.message}`)
    kickQueueProcessor()
    return { mode: 'async', job_id: String(jobId), workflow_id: input.workflow_id, published_version_id: publishedVersionId, ...warnings }
  }

  if (input.background) {
    const started = await startInBackground({
      workflowId: input.workflow_id, tenantId: ctx.tenantId, taskId: input.task_id ?? null, variables: checked.values,
      versionId: publishedVersionId ?? null, initiator, priority: Math.max(priority, 90),
    })
    // Inline (web mode): the run id and no queue job (job_id ""); queue mode: the job (its run id comes later).
    return { mode: 'async', job_id: started.job_id ?? '', ...(started.run_id ? { run_id: started.run_id } : {}), workflow_id: input.workflow_id, published_version_id: publishedVersionId, ...warnings }
  }

  // Synchronous: in this process, or (processing on separate workers) on a
  // worker while this request waits for the result, bounded.
  let result: RunOutcome
  try {
    result = await startRun({
      workflowId: input.workflow_id,
      tenantId: ctx.tenantId,
      taskId: input.task_id ?? null,
      variables: checked.values,
      versionId: publishedVersionId ?? null,
      initiator,
      priority: Math.max(priority, 90),
    })
  } catch (e) {
    if (e instanceof QueuedRunTimeoutError) {
      throw new ServiceError('internal', e.message, { status: 504, details: { job_id: e.jobId, timed_out: true } })
    }
    throw new ServiceError('internal', `Workflow execution failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  return {
    mode: 'sync',
    run_id: result.run_id ?? null,
    status: result.status,
    node_results: result.node_results,
    ...(result.error ? { error: result.error } : {}),
    workflow_id: input.workflow_id,
    published_version_id: publishedVersionId,
    ...warnings,
  }
}

/**
 * Run id of a queued start once the queue worker picked it up (null while it
 * is still queued). The Run dialog polls this briefly to link to the run.
 */
export async function queuedRunId(ctx: ServiceContext, jobId: string): Promise<{ status: string; run_id: string | null } | null> {
  // run_id is written as soon as the worker creates the run (attachRun); result.run_id when the job completes.
  let { data, error } = await (ctx.supabase as any).from('workflow_queue')
    .select('status, result, run_id').eq('id', jobId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) {
    // Before migration 20270124090000 (no run_id column): the completed result only.
    ({ data } = await (ctx.supabase as any).from('workflow_queue')
      .select('status, result').eq('id', jobId).eq('tenant_id', ctx.tenantId).maybeSingle())
  }
  if (!data) return null
  const runId = data.run_id ?? (data.result && typeof data.result === 'object' ? (data.result as any).run_id ?? null : null)
  return { status: String(data.status), run_id: runId ? String(runId) : null }
}

/**
 * A run started without holding the request. Web mode: the engine runs in
 * this process — kept alive past the response by next/server `after()` — and
 * this resolves as soon as its run row exists (no queue, no kick, no claim);
 * its outcome is registered for the run status endpoint (lib/apps/run-registry.ts),
 * which a long-polling page on this instance hears at once. Queue mode (or
 * outside a request scope with workers): an engine-call job, its id.
 */
export async function startInBackground(input: { workflowId: string; tenantId: string; taskId: string | null; variables: Record<string, unknown>; versionId: string | null; initiator: ReturnType<typeof initiatorFromContext>; priority: number }): Promise<{ run_id: string | null; job_id: string | null }> {
  const { handsOff } = await import('@/lib/processing/dispatch')
  if (await handsOff()) {
    const outcome = await startRun({ ...input, wait: false })
    return { run_id: outcome.run_id ?? null, job_id: outcome.queued?.job_id ?? null }
  }
  const { trackRun } = await import('@/lib/apps/run-registry')
  let created: (id: string | null) => void = () => undefined
  const runCreated = new Promise<string | null>((resolve) => { created = resolve })
  // onRunCreated may come before startRun returns: the registry entry is added once `run` exists.
  const run: Promise<RunOutcome> = startRun({ ...input, onRunCreated: (id) => { created(id); queueMicrotask(() => trackRun(id, run)) } })
  // The run's own errors after its row exists belong to the run (it records them); before it, to this start.
  const early = run.then((o) => { created(o.run_id ?? null); return o.run_id ?? null })
  void run.catch(() => undefined)
  try {
    const { after } = await import('next/server')
    after(() => run.catch(() => undefined))
  } catch {
    // Outside a request scope (scripts, tests): the promise runs on its own.
  }
  const runId = await Promise.race([runCreated, early])
  return { run_id: runId, job_id: null }
}
