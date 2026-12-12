/**
 * Submitting reusable forms: the standalone page (/f/<id>), the REST / MCP
 * submit endpoints and task forms; the submissions list / detail / CSV; the
 * button behaviours that have effects; and the "Form submitted" trigger.
 *
 * Permissions and attribution:
 *  - Submitting needs forms.submit (all system roles by default). The form
 *    is read from the workspace (latest version); the values are validated
 *    on the server like a task's (types, required, rules, people, lookups
 *    re-checked against their source) — never trusted from the client.
 *  - A button's "Start workflow" was configured by the form's author, who
 *    needed workflows.activate to add it (lib/services/forms). It runs as a
 *    system action in the form's workspace, attributed to the submitter
 *    (the run's `workflow_started_by`, `workflow_started_via` = form, an
 *    audit entry on the form), async on the queue — the submitter needs no
 *    workflow permission. "Form submitted" runs are attributed the same way.
 *  - Reads: everyone sees their own submissions; forms.edit sees all of the
 *    workspace's (the same rule as the form_submissions RLS policy).
 *  - Idempotent: a repeated `idempotency_key` returns the first
 *    submission's result instead of submitting again (double-click).
 *
 * Every submission (task forms included) is a form_submissions row — which
 * the event stream picks up as `form.submitted` — and queues the active
 * workflows whose "Form submitted" trigger names the form.
 */

import { repeatingDerivedValues } from '@/lib/forms/repeating-section'
import { describeSignature } from '@/lib/forms/media-fields'
import { isSurveyType, surveyCsvColumns } from '@/lib/forms/survey/controls'
import { controlValueText } from '@/lib/forms/control-text'
import { richTextPlainText, richTextTextKey } from '@/lib/forms/rich-text'
import { mergeTaskFieldValuesChecked } from '@/lib/forms/task-values'
import { choiceGroupKeys, sectionIncludedKeys } from '@/lib/forms/sections'
import { FORM_PARAMS_KEY, paramsFromQuery, formParamsMessage, hasFormContext, includedContextSchema, includedFormContext, layoutFormParams, serverFormContext, stripFormContext } from '@/lib/forms/form-params'
import { normalizeFormDefinition } from '@/lib/forms/definition'
import { layoutDataTarget } from '@/lib/forms/data-target'
import {
  interpolateButtonText, isSubmittingButton, normalizeFormButtons, planButtonEffects, resolveInputTemplate, safeRedirectUrl, TARGET_RETURN_URL,
  type ButtonEffects, type FormAction, type FormButton,
} from '@/lib/forms/buttons'
import { afterSubmitActions } from '@/lib/forms/form-rules'
import { runSubmittedServerSteps, type SubmittedStepResult } from './form-rule-actions'
import { applySubmittedPage } from '@/lib/forms/submitted-page'
import { buildFormSubmittedPayload, readFormSubmittedConfig, triggerMatchesButton, FORM_SUBMITTED_TRIGGER } from '@/lib/forms/submitted-trigger'
import { lookupItemKey, lookupLabelKey } from '@/lib/forms/lookup'
import { attachmentNames, attachmentsCountKey } from '@/lib/forms/attachments'
import { childListPaths, listCountKey, listDerivedValues, nestedRowsAt, rawListRows, type ListRow } from '@/lib/forms/list-field'
import { valueFields, type TaskFieldDef } from '@/lib/task-field-schema'
import { isPlainObject } from '@/lib/utils/guards'
import { hasPerm, isAnonymous, requirePerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { applyPage, audit, dbError, serviceRoleClient, type Page } from './_shared'
import { scopeAllowedIdsWith } from './object-access'
import { redirectPolicy, resolveThemeOverrides } from './forms'
import { withQueuedInitiator } from '@/lib/workflow-initiator'
import type { TableChangesSummary } from '@/lib/forms/table-changes'
import { buildSubmissionMeta, submissionMetaFromRow, submissionReference, urlParamsOf, type SubmissionMeta, type SubmissionSurface } from '@/lib/forms/submission-meta'
import { holdsNestedSignatures, mapNestedSignatures } from '@/lib/forms/signature-cells'
import { customOutputSiblingKeys } from '@/lib/forms/custom-controls/output'
import { chunked, keysetAll } from '@/lib/jobs/keyset-pages'
import { limitValue } from '@/lib/limits/state'
import { csvCell as writeCsvCell } from '@/lib/csv-writer'

/* eslint-disable @typescript-eslint/no-explicit-any -- tables are not in the generated Database types */

const SUBMISSION_COLUMNS = 'id, form_id, form_version, form_name, source, task_id, button_id, outcome, submitted_by, values, result, created_at'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface SubmitFormInput {
  values?: Record<string, unknown> | null
  /** The button pressed (default: the first submitting button). */
  button_id?: string | null
  /** Same key → the same submission (double-click / retries). */
  idempotency_key?: string | null
  /** The form's parameters by name ({{param.<name>}}; else `values.__form_params`): re-validated, required ones enforced. */
  params?: Record<string, unknown> | null
  /** The form's variables by name ({{var.<name>}}; else `values.__form_vars`): declared names only, typed, bounded. */
  variables?: Record<string, unknown> | null
  /** Forms with a data target (lib/forms/data-target.ts): the record's version the page opened (an ETag), for the provider's concurrency check. */
  target_version?: string | null
}

export interface StartedRun {
  workflow_id: string
  workflow_name?: string | null
  job_id?: string
  status: 'queued' | 'failed'
  error?: string
}

export interface SubmitFormResult {
  submission: { id: string; created_at: string; form_id: string; form_version: number | null; button_id: string | null; outcome: string | null; reference?: string | null }
  effects: ButtonEffects
  runs: StartedRun[]
  /** "For each changed row" rules that ran: per-row results and the summary text. */
  table_changes?: TableChangesSummary[]
  /** True when the idempotency key matched an earlier submission. */
  replayed?: boolean
  /** Forms with a data target: the record the provider wrote. */
  data_target?: { label: string; record: { id: string; label: string | null; url: string | null }; version: string | null }
}

/* ── Loading the form ────────────────────────────────────────────────── */

async function loadForm(db: AnySupabaseClient, tenantId: string, formId: string) {
  if (!UUID_RE.test(formId)) throw ServiceError.notFound('Form not found')
  const { data, error } = await (db as any).from('forms').select('id, name, description, fields, layout, theme, buttons, header, version').eq('id', formId).eq('tenant_id', tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Form not found')
  return data as Record<string, any>
}

/**
 * The form as its standalone page draws it: definition, resolved theme,
 * buttons (defaults when none are stored) and header. forms.submit.
 */
export async function getSubmittableForm(ctx: ServiceContext, formId: string, options: { query?: Record<string, string | string[] | undefined> | null } = {}) {
  requirePerm(ctx, 'forms.submit')
  const db = await serviceRoleClient(ctx)
  const row = await loadForm(db, ctx.tenantId, formId)
  const def = normalizeFormDefinition(row)
  // A data target (lib/forms/data-target.ts): the provider loads the record the URL parameters name and refreshes external field properties.
  const { prepareFormTarget } = await import('./form-targets')
  const params = options.query && layoutDataTarget(def.layout) ? paramsFromQuery(layoutFormParams(def.layout), options.query) : null
  // Public links never reach the provider (their submissions are refused for bound forms).
  const prepared = isAnonymous(ctx) ? { fields: def.fields, state: null } : await prepareFormTarget(ctx, { id: String(row.id), name: String(row.name), version: Number(row.version), fields: def.fields, layout: def.layout }, params, 'render')
  return {
    id: String(row.id),
    name: String(row.name),
    description: (row.description ?? null) as string | null,
    version: Number(row.version),
    fields: prepared.fields,
    layout: def.layout,
    theme_overrides: await resolveThemeOverrides(db, ctx.tenantId, def.theme),
    buttons: normalizeFormButtons(def.buttons ?? null),
    header: def.header ?? null,
    target: prepared.state,
  }
}

/* ── Button actions with effects ─────────────────────────────────────── */

/** A context for the system actions a form performs on behalf of its submitter. */
function systemContext(ctx: ServiceContext, db: AnySupabaseClient): ServiceContext {
  return { db, supabase: db, tenantId: ctx.tenantId, actorId: ctx.actorId, permissions: null, authKind: 'job', source: 'job' }
}

/**
 * Run a button's "Start workflow" actions (in order) and plan what the user
 * sees. Inputs map form values (`{{field}}`, `{{form.field}}`, lookups'
 * `{{field_item}}`) to the workflow's inputs; each run is queued with the
 * submitter as `workflow_started_by` (signed) and `form_submission_id`. A failed
 * start is reported (and audited), not thrown — the submission stands.
 */
export async function runButtonActions(
  ctx: ServiceContext,
  db: AnySupabaseClient,
  input: {
    button: FormButton; values: Record<string, unknown>; form: { id: string; name: string }; submissionId: string | null; taskId?: string | null; fields?: TaskFieldDef[]; layout?: unknown
    /** The submission's parameters / variables (reserved entries) for {{param.x}} / {{var.x}} in what is shown. */
    context?: Record<string, unknown>
    /** The submission metadata the started workflows get as {{submission.*}} (server-built; a task form's is built here). */
    submission?: SubmissionMeta
    /** The data target's "back" page for {{target.return_url}} redirects (provider-vetted). */
    targetReturnUrl?: string | null
    /** The record's values ({{target.<name>}}) for workflow inputs and texts. */
    targetContext?: Record<string, unknown>
  },
): Promise<{ runs: StartedRun[]; effects: ButtonEffects; table_changes: TableChangesSummary[]; rule_steps: SubmittedStepResult[] }> {
  // Form rules on "After submit" (this button or any) add their actions after the button's own (lib/forms/form-rules.ts).
  input = { ...input, button: withAfterSubmitRules(input.button, input.layout, input.values) }
  // Anonymous submissions: server steps run only when the author ticked "Allow for anonymous".
  // Workflow task actions never run for anonymous visitors (a task is actioned by a person).
  if (isAnonymous(ctx)) input = { ...input, button: { ...input.button, actions: (input.button.actions ?? []).filter((a) => a.type !== 'task_action' && ((a.type !== 'start_workflow' && a.type !== 'apply_table_changes') || a.allow_anonymous === true)) } }
  const runs: StartedRun[] = []
  const tableChanges: TableChangesSummary[] = []
  const actions = input.button.actions ?? []
  // "For each changed row" rules run first, in order, so their summary can
  // feed the workflows started after them ({{table_changes_summary}}).
  for (const [index, action] of actions.entries()) {
    if (action.type !== 'apply_table_changes' || !action.table_changes) continue
    const { runTableChanges } = await import('./form-table-changes')
    const owner = input.submissionId ? `submit:${input.submissionId}` : input.taskId ? `task:${input.taskId}:${input.button.id}` : null
    if (!owner) continue
    try {
      const { anonymousStepContext } = await import('./form-rule-actions')
      tableChanges.push(await runTableChanges(anonymousStepContext(ctx), {
        config: action.table_changes,
        fields: input.fields ?? [],
        values: input.values,
        idempotencyKey: `${owner}:${index}`,
        origin: 'submit',
        form: { id: input.form.id, name: input.form.name },
        taskId: input.taskId ?? null,
        submissionId: input.submissionId,
      }))
    } catch (error) {
      const message = error instanceof ServiceError ? error.message : 'The table changes could not be applied'
      tableChanges.push({ field: action.table_changes.field, target: action.table_changes.target, total: 0, succeeded: 0, failed: 1, skipped: 0, by_kind: { added: 0, updated: 0, deleted: 0 }, results: [], text: message, stopped: true })
    }
  }
  // After-submit data writes (rules marked server_steps — "Map to data event"): the submission is accepted and
  // stored by now, so a refused one never writes. Forms without such rules run nothing here.
  let ruleSteps: SubmittedStepResult[] = []
  if (input.fields && input.layout) {
    ruleSteps = await runSubmittedServerSteps(ctx, {
      fields: input.fields, layout: input.layout, values: input.values, buttonId: input.button.id,
      form: input.form, taskId: input.taskId ?? null, submissionId: input.submissionId,
    })
  }
  const tableSummary = tableChanges.map((t) => t.text).join('; ')
  const starts = actions.filter((a) => a.type === 'start_workflow' && a.workflow_id)
  if (starts.length) {
    const { startWorkflow } = await import('./workflow-start')
    const sys = systemContext(ctx, db)
    const meta = input.submission ?? buildSubmissionMeta({
      id: input.submissionId, submitted_at: new Date().toISOString(), submitter: await submitter(db, ctx.actorId),
      form: { id: input.form.id, name: input.form.name, version: null }, source: input.taskId ? 'task' : isAnonymous(ctx) ? 'anonymous' : 'page',
      button_id: input.button.id, outcome: input.button.kind === 'outcome' ? (input.button.outcome ?? input.button.label) : null, task_id: input.taskId ?? null,
    })
    for (const action of starts) {
      const scope = { values: input.values, extras: { submission_id: input.submissionId, task_id: input.taskId ?? null, table_changes: tableChanges, table_changes_summary: tableSummary, target: input.targetContext ?? {} } }
      const variables: Record<string, unknown> = {}
      for (const [name, template] of Object.entries(action.inputs ?? {})) variables[name] = resolveInputTemplate(template, scope)
      try {
        const result = await startWorkflow(sys, {
          workflow_id: action.workflow_id!,
          variables: { ...variables, form_submission_id: input.submissionId, form_id: input.form.id },
          async: true,
        }, { via: isAnonymous(ctx) ? 'anonymous' : 'form', filesVerified: true, submission: meta })
        runs.push({ workflow_id: action.workflow_id!, workflow_name: action.workflow_name ?? null, job_id: result.mode === 'async' ? result.job_id : undefined, status: 'queued' })
        void audit(ctx, {
          objectType: 'form', objectId: input.form.id, action: 'execute',
          summary: `Form "${input.form.name}" started workflow "${action.workflow_name ?? action.workflow_id}"`,
          metadata: { workflow_id: action.workflow_id, job_id: result.mode === 'async' ? result.job_id : null, submission_id: input.submissionId, task_id: input.taskId ?? null, on_behalf_of: ctx.actorId },
        })
      } catch (error) {
        const message = error instanceof ServiceError ? error.message : 'The workflow could not be started'
        runs.push({ workflow_id: action.workflow_id!, workflow_name: action.workflow_name ?? null, status: 'failed', error: message })
        void audit(ctx, {
          objectType: 'form', objectId: input.form.id, action: 'execute',
          summary: `Form "${input.form.name}" could not start workflow "${action.workflow_name ?? action.workflow_id}"`,
          metadata: { workflow_id: action.workflow_id, error: message, submission_id: input.submissionId },
        })
      }
    }
  }
  // Workflow task actions (lib/tasks/task-action-config.ts): act on the record's open task as the submitter.
  const taskNotes = await runFormTaskActions(ctx, actions, { values: input.values, extras: { submission_id: input.submissionId, task_id: input.taskId ?? null, table_changes_summary: tableSummary, target: input.targetContext ?? {} } }, input.form)
  const queued = runs.filter((r) => r.job_id).map((r) => r.job_id!.slice(0, 8))
  const shownScope = {
    values: { ...input.values, ...(input.context ?? {}) },
    extras: { run_reference: queued.join(', '), submission_id: input.submissionId ? input.submissionId.slice(0, 8) : '', table_changes_summary: tableSummary, target: input.targetContext ?? {} },
    targetReturnUrl: input.targetReturnUrl ?? null,
  }
  // The form's Submitted page when no redirect / close / button screen decides (never for task forms).
  const effects = applySubmittedPage(planButtonEffects(input.button, shownScope, redirectPolicy()), {
    layout: input.layout, fields: input.fields, scope: shownScope, surface: input.taskId ? 'task' : 'page',
  })
  // The rules' summaries ("3 rows updated, 1 failed"), unless the author turned them off.
  const rules = actions.filter((a) => a.type === 'apply_table_changes' && a.table_changes)
  rules.forEach((a, i) => {
    const summary = tableChanges[i]
    if (summary && a.table_changes?.show_summary !== false && (summary.total || summary.failed)) effects.messages.unshift({ text: summary.text, tone: summary.failed ? 'info' : 'success' })
  })
  for (const r of ruleSteps.filter((x) => x.error)) effects.messages.push({ text: `Your answers were saved, but "${r.rule_name}" could not write everything: ${r.error}`, tone: 'info' })
  effects.messages.push(...taskNotes)
  const failed = runs.filter((r) => r.status === 'failed')
  if (failed.length) effects.messages.push({ text: `${failed.length === 1 ? 'A follow-up workflow' : `${failed.length} follow-up workflows`} could not be started: ${failed.map((r) => r.error).join('; ')}`, tone: 'info' })
  return { runs, effects, table_changes: tableChanges, rule_steps: ruleSteps }
}

/**
 * A form button's "Act on a workflow task" actions, after the submission is
 * stored, as the person who submits (lib/services/workflow-task-actions.ts —
 * the task screen's authorisation). Never fails the submission: what could
 * not be done (and "no open task" when set to show a message) becomes a note.
 */
export async function runFormTaskActions(ctx: ServiceContext, actions: readonly FormAction[], scope: Parameters<typeof resolveInputTemplate>[1], form: { id: string; name: string }): Promise<Array<{ text: string; tone: 'success' | 'info' }>> {
  const list = actions.filter((a) => a.type === 'task_action' && a.task_action)
  if (!list.length || isAnonymous(ctx) || ctx.authKind === 'anonymous' || !ctx.actorId) return []
  const { resolveTaskAction } = await import('@/lib/tasks/task-action-config')
  const { runWorkflowTaskAction } = await import('./workflow-task-actions')
  const notes: Array<{ text: string; tone: 'success' | 'info' }> = []
  for (const action of list) {
    const config = action.task_action!
    try {
      const result = await runWorkflowTaskAction(ctx, config, resolveTaskAction(config, (t) => resolveInputTemplate(t, scope)), { kind: 'form', id: form.id, name: form.name })
      if (result.message) notes.push({ text: result.message, tone: 'info' })
    } catch (error) {
      const message = error instanceof ServiceError ? error.message : 'The workflow task could not be updated'
      notes.push({ text: `Your answers were saved, but the workflow task was not updated: ${message}`, tone: 'info' })
    }
  }
  return notes
}

/** The button with the After-submit rules' actions appended (conditions judged on the stored values). */
export function withAfterSubmitRules(button: FormButton, layout: unknown, values: Record<string, unknown>): FormButton {
  const extra = afterSubmitActions(layout, button.id, values) as unknown as FormAction[]
  return extra.length ? { ...button, actions: [...(button.actions ?? []), ...extra] } : button
}

/* ── The "Form submitted" trigger ────────────────────────────────────── */

/**
 * Queue the active workflows whose `form_submitted` trigger names this form
 * (and, when it filters, this button / outcome). Published versions' nodes
 * decide; the run starts on that version. Never throws.
 */
export async function enqueueFormSubmittedWorkflows(db: AnySupabaseClient, tenantId: string, payload: Record<string, unknown>, via: 'form' | 'anonymous' = 'form'): Promise<number> {
  try {
    // Every active form-triggered workflow (ids only), then the nodes of just
    // those whose deciding definition (published version, else the draft)
    // names this form: the database filters on the trigger node. Before,
    // each submission read every form-triggered workflow's draft AND
    // published nodes in full (all of them, cut at 1,000) and filtered here.
    const rows = await keysetAll<{ id: string; published_version_id: string | null }>(() => (db as any).from('workflows')
      .select('id, published_version_id').eq('tenant_id', tenantId).eq('is_active', true).eq('trigger_type', FORM_SUBMITTED_TRIGGER))
    if (!rows.length) return 0
    // A JSON string: supabase-js sends an array value as a Postgres array literal, not JSON.
    const naming = JSON.stringify([{ type: FORM_SUBMITTED_TRIGGER, config: { form_id: String(payload.form_id ?? '') } }])
    const versionIds = rows.map((w) => w.published_version_id).filter((id): id is string => Boolean(id))
    const draftIds = rows.filter((w) => !w.published_version_id).map((w) => w.id)
    const versionNodes = new Map<string, unknown>()
    const draftNodes = new Map<string, unknown>()
    for (const ids of chunked(versionIds)) {
      const { data: versions, error } = await (db as any).from('workflow_versions').select('id, nodes').in('id', ids).contains('nodes', naming)
      if (error) throw new Error(error.message)
      for (const v of (versions ?? []) as any[]) versionNodes.set(v.id, v.nodes)
    }
    for (const ids of chunked(draftIds)) {
      const { data: drafts, error } = await (db as any).from('workflows').select('id, nodes').eq('tenant_id', tenantId).in('id', ids).contains('nodes', naming)
      if (error) throw new Error(error.message)
      for (const w of (drafts ?? []) as any[]) draftNodes.set(w.id, w.nodes)
    }
    const jobs: Array<{ workflow_id: string; trigger_type: string; trigger_data: Record<string, unknown> }> = []
    for (const wf of rows) {
      const nodes = (wf.published_version_id ? versionNodes.get(wf.published_version_id) : draftNodes.get(wf.id)) as any[]
      const trigger = (Array.isArray(nodes) ? nodes : []).find((n) => n?.type === FORM_SUBMITTED_TRIGGER)
      if (!trigger) continue
      const config = readFormSubmittedConfig(trigger.config)
      if (config.form_id !== payload.form_id) continue
      if (!triggerMatchesButton(config, { button_id: payload.form_button as string | null, outcome: payload.form_outcome as string | null })) continue
      // The submitter starts the run (payload.submitted_by is the server's, never the client's).
      const triggerData = { _version_id: wf.published_version_id ?? null, ...payload }
      jobs.push({
        workflow_id: wf.id,
        trigger_type: FORM_SUBMITTED_TRIGGER,
        trigger_data: withQueuedInitiator(triggerData, { tenantId, workflowId: wf.id }, { userId: via === 'anonymous' ? null : typeof payload.submitted_by === 'string' ? payload.submitted_by : null, via }),
      })
    }
    if (!jobs.length) return 0
    const { error } = await (db as any).rpc('enqueue_workflow_batch', { p_tenant_id: tenantId, p_jobs: jobs })
    if (error) {
      for (const job of jobs) {
        await (db as any).rpc('enqueue_workflow', { p_workflow_id: job.workflow_id, p_tenant_id: tenantId, p_task_id: null, p_trigger_type: job.trigger_type, p_trigger_data: job.trigger_data, p_priority: 0, p_delay_seconds: 0 })
      }
    }
    const { kickQueueProcessor } = await import('@/lib/process-queue')
    kickQueueProcessor()
    return jobs.length
  } catch (error) {
    console.warn('[forms] form_submitted trigger enqueue failed:', error instanceof Error ? error.message : error)
    return 0
  }
}

async function submitter(db: AnySupabaseClient, userId: string | null, tenantId?: string): Promise<{ id: string | null; name: string | null; email: string | null; manager_id?: string | null }> {
  if (!userId) return { id: null, name: null, email: null, manager_id: null }
  const { data } = await (db as any).from('users').select('id, display_name, email').eq('id', userId).maybeSingle()
  // The submitter's manager (reporting lines) → {{submitted_by_manager_id}} ("The person's manager approves").
  const { managerOf } = await import('./form-wizard-policy')
  const manager = tenantId ? await managerOf(db, tenantId, userId).catch(() => null) : null
  return { id: userId, name: data?.display_name ?? null, email: data?.email ?? null, manager_id: manager }
}

/** Values stored for a submission: the form's value fields (and lookups' items, attachments' counts, rich text's plain text, optional sections' `<key>_included`, choice groups' `<key>`), nothing else. */
export function storedValues(fields: TaskFieldDef[], values: Record<string, unknown>, layout: unknown = null): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of [...sectionIncludedKeys(layout), ...choiceGroupKeys(layout)]) if (Object.prototype.hasOwnProperty.call(values, key)) out[key] = values[key]
  for (const field of valueFields(fields)) {
    if (Object.prototype.hasOwnProperty.call(values, field.key)) out[field.key] = values[field.key]
    if (field.type === 'lookup' && Object.prototype.hasOwnProperty.call(values, lookupItemKey(field.key))) out[lookupItemKey(field.key)] = values[lookupItemKey(field.key)]
    if (field.type === 'lookup' && !Object.prototype.hasOwnProperty.call(out, lookupLabelKey(field.key)) && Object.prototype.hasOwnProperty.call(values, lookupLabelKey(field.key))) out[lookupLabelKey(field.key)] = values[lookupLabelKey(field.key)]
    if (field.type === 'attachments' && Object.prototype.hasOwnProperty.call(values, attachmentsCountKey(field.key))) out[attachmentsCountKey(field.key)] = values[attachmentsCountKey(field.key)]
    // List fields: `<key>_count` and the totals, recomputed from the rows (never as sent).
    if (field.type === 'list' && Object.prototype.hasOwnProperty.call(values, field.key)) Object.assign(out, listDerivedValues(field.key, field.list, values[field.key]))
    // Repeating sections: `<key>_count` and the totals, recomputed from the items.
    if (field.type === 'repeating_section' && Object.prototype.hasOwnProperty.call(values, field.key)) Object.assign(out, repeatingDerivedValues(field.key, field.repeating_section, values[field.key]))
    // Rich text: `<key>_text`, the plain text, recomputed from the (sanitised) value.
    if (field.type === 'rich_text' && Object.prototype.hasOwnProperty.call(values, field.key)) out[richTextTextKey(field.key)] = richTextPlainText(values[field.key])
    // Custom control outputs: the whole value and the extras beside the main output.
    for (const key of customOutputSiblingKeys(field)) if (Object.prototype.hasOwnProperty.call(values, key)) out[key] = values[key]
  }
  return out
}

/* ── Submitting ──────────────────────────────────────────────────────── */

function presentSubmission(row: Record<string, any>): SubmitFormResult['submission'] {
  return { id: row.id, created_at: row.created_at, form_id: row.form_id, form_version: row.form_version ?? null, button_id: row.button_id ?? null, outcome: row.outcome ?? null, reference: submissionReference(row.id) }
}

/** The form, its definition and the pressed (submitting) button: forms.submit. */
/**
 * A "Save to …" action's expression mappings (source field → template) resolved on
 * the server: {{field}} / {{form.x}} values, {{user.id|email|name}} (the submitter),
 * {{today}}, or a fixed text. One whole placeholder keeps its raw value.
 */
async function saveTargetValues(ctx: ServiceContext, db: AnySupabaseClient, templates: Record<string, string>, values: Record<string, unknown>, target: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  let user: { id: string; email: string | null; name: string | null } | null = null
  if (ctx.actorId) {
    const { data } = await (db as any).from('users').select('id, email, display_name').eq('id', ctx.actorId).maybeSingle()
    if (data) user = { id: String(data.id), email: data.email ?? null, name: data.display_name ?? data.email ?? null }
  }
  const scope = { values, extras: { user, target, today: new Date().toISOString().slice(0, 10), now: new Date().toISOString() } }
  const out: Record<string, unknown> = {}
  for (const [source, template] of Object.entries(templates)) out[source] = resolveInputTemplate(template, scope)
  return out
}

async function loadSubmission(ctx: ServiceContext, formId: string, input: { button_id?: string | null }) {
  requirePerm(ctx, 'forms.submit')
  const db = await serviceRoleClient(ctx)
  const row = await loadForm(db, ctx.tenantId, formId)
  const def = normalizeFormDefinition(row)
  const buttons = normalizeFormButtons(def.buttons ?? null)
  const button = input.button_id ? buttons.find((b) => b.id === input.button_id) : buttons.find(isSubmittingButton)
  if (!button) throw ServiceError.validation(`The form has no button "${String(input.button_id).slice(0, 40)}"`)
  if (!isSubmittingButton(button)) throw ServiceError.validation(`"${button.label}" does not submit the form`)
  return { db, row, def, button }
}

/**
 * The submission's parameters and variables (lib/forms/form-params.ts), re-validated against the
 * saved declarations: a missing required parameter or a refused value stops the submission.
 * Returns the reserved entries the checks resolve {{param.x}} / {{var.x}} with, and what the
 * author marked "Include in submission".
 */
function submissionContext(layout: unknown, fields: TaskFieldDef[], input: Pick<SubmitFormInput, 'values' | 'params' | 'variables'>) {
  if (!hasFormContext(layout)) return { entries: {}, included: {} }
  const context = serverFormContext(layout, { values: input.values, params: input.params, variables: input.variables })
  const params = layoutFormParams(layout)
  const message = formParamsMessage(params, context)
  if (message) throw ServiceError.validation(message, { fields: Object.fromEntries([...context.missing.map((n) => [n, 'Required parameter']), ...Object.entries(context.errors)]) })
  return { entries: context.entries, included: includedFormContext(layout, context, fields.map((f) => f.key)) }
}

/** The parameters / variables as reserved entries ({{param.x}} / {{var.x}} in the texts the person sees after submitting). */
function shownContext(layout: unknown, input: Pick<SubmitFormInput, 'values' | 'params' | 'variables'>): Record<string, unknown> {
  if (!hasFormContext(layout)) return {}
  return serverFormContext(layout, { values: input.values, params: input.params, variables: input.variables }).entries
}

/** The form's URL query parameters as the server parses them (declared `source: url` ones only). */
function requestUrlParams(layout: unknown, input: Pick<SubmitFormInput, 'values' | 'params' | 'variables'>): Record<string, unknown> {
  if (!hasFormContext(layout)) return {}
  return urlParamsOf(layout, serverFormContext(layout, { values: input.values, params: input.params, variables: input.variables }).params)
}

/** Validate like a task: types, required, rules, people, lookups and attachments (scoped to this form + submitter). */
async function checkSubmissionValues(ctx: ServiceContext, db: AnySupabaseClient, formId: string, fields: TaskFieldDef[], raw: unknown, layout: unknown = null, input: Pick<SubmitFormInput, 'params' | 'variables'> = {}, buttonId: string | null = null): Promise<Record<string, unknown>> {
  const { formLookupScope, lookupSubject } = await import('./form-lookup')
  const scope = formLookupScope(formId, lookupSubject(ctx))
  // Anonymous: values of sources / pickers the visitor can't use are dropped before any check (no existence oracle).
  const sent = isAnonymous(ctx) ? (await import('./anonymous-forms')).anonymousSubmittableValues(fields, isPlainObject(raw) ? raw : {}, ctx.anonymous.uploads.enabled) : isPlainObject(raw) ? raw : {}
  const context = submissionContext(layout, fields, { values: sent, ...input })
  // The layout: fields on a hidden step / tab are not required (every visible field is still checked).
  const { errors, templateValues } = await mergeTaskFieldValuesChecked(db, ctx.tenantId, { fields, template_values: {}, form_layout: layout }, { ...stripFormContext(sent), ...context.entries }, {
    taskId: scope,
    files: { kind: 'form', formId, actorId: ctx.actorId, uploadSession: ctx.anonymous?.uploadSession ?? null },
    ctx,
    contextFromValues: true,
    buttonIds: buttonId ? [buttonId] : null,
    ruleTarget: { form_id: formId },
  })
  if (Object.keys(errors).length) throw ServiceError.validation(`Invalid field values: ${Object.values(errors).join('; ')}`, { fields: errors })
  return { ...storedValues(fields, templateValues, layout), ...context.included }
}

/**
 * Submit a reusable form (standalone page, REST, MCP): forms.submit, the
 * values validated on the server, one form_submissions row, the button's
 * workflows started for the submitter, the "Form submitted" trigger fired.
 */
export async function submitForm(ctx: ServiceContext, formId: string, input: SubmitFormInput, options: {
  source?: 'standalone' | 'api' | 'anonymous'
  /** The Run dialog's submissions are stored as standalone; this marks them (`result.surface`, `submission.source`). Set by the server action, never the request. */
  surface?: 'run_dialog'
  /** Anonymous submissions: { ip_hash, user_agent } for abuse review (lib/services/anonymous-forms.ts). */
  anonymousMeta?: Record<string, unknown>
} = {}): Promise<SubmitFormResult> {
  // An anonymous context submits its own link's form, as 'anonymous', and nothing else does.
  const anonymous = isAnonymous(ctx)
  if (anonymous && ctx.anonymous!.formId !== formId) throw ServiceError.notFound('Form not found')
  if ((options.source === 'anonymous') !== anonymous) throw ServiceError.forbidden('Forbidden: anonymous submissions come from a public form link')
  if (anonymous && options.surface) throw ServiceError.forbidden('Forbidden: anonymous submissions come from a public form link')
  const { db, row, def, button } = await loadSubmission(ctx, formId, input)
  const key = typeof input.idempotency_key === 'string' && input.idempotency_key.trim() ? input.idempotency_key.trim().slice(0, 100) : null
  if (key && key.length < 8) throw ServiceError.validation('idempotency_key must be 8-100 characters')

  if (key) {
    const replay = await findReplay(db, ctx, key, formId)
    if (replay) return replay
  }

  // A data target (lib/forms/data-target.ts): signed-in submitters only; the provider's current field properties (options …) are what the values are checked against.
  const targetLayout = layoutDataTarget(def.layout)
  if (targetLayout && anonymous) throw ServiceError.forbidden(`This form writes to ${targetLayout.label ?? 'an external system'} and can't be submitted from a public link`)
  const targets = targetLayout ? await import('./form-targets') : null
  const targetForm = { id: formId, name: String(row.name), version: Number(row.version ?? 0) || null, fields: def.fields, layout: def.layout }
  const targetParams = isPlainObject(input.params) ? input.params : isPlainObject(input.values) ? (input.values as Record<string, unknown>)[FORM_PARAMS_KEY] : null
  // The provider's current field properties, and the record's own values ({{target.<name>}}, read on the server).
  let targetContext: Record<string, unknown> = {}
  if (targets) { const prepared = await targets.prepareFormTarget(ctx, targetForm, targetParams, 'submit'); targetForm.fields = prepared.fields; targetContext = prepared.context ?? {} }
  const values = await checkSubmissionValues(ctx, db, formId, targetForm.fields, input.values, def.layout, input, button.id)
  // Wizard forms: the response window and "one response per person" (lib/services/form-wizard-policy).
  const { assertWizardResponsePolicy, insertSubmissionRow, ONE_RESPONSE_MESSAGE } = await import('./form-wizard-policy')
  const { singleResponse } = await assertWizardResponsePolicy(db, ctx.tenantId, formId, anonymous ? null : ctx.actorId)
  // The record is written first: when the provider refuses (validation, a conflict) nothing is stored.
  // Bindings with `writes: 'rules'` write only through the button's visible "Save to …" action, exactly as it says (older bindings: every submit writes).
  const saveAction = button.actions?.find((a) => a.type === 'save_target') ?? null
  const writes = Boolean(targetLayout) && (targetLayout?.writes === 'rules' ? Boolean(saveAction) : true)
  let written: Awaited<ReturnType<NonNullable<typeof targets>['submitFormTarget']>> = null
  let notWrittenReturnUrl: string | null = null
  if (targets && writes) {
    const extra = saveAction?.values ? await saveTargetValues(ctx, db, saveAction.values, values, targetContext) : undefined
    written = await targets.submitFormTarget(ctx, targetForm, values, {
      params: targetParams,
      // "Overwrite" ignores the version read when the form opened (no conflict check).
      version: saveAction?.conflict === 'overwrite' ? null : input.target_version ?? null,
      ...(saveAction ? { action: { operation: saveAction.operation ?? null, conflict: saveAction.conflict ?? 'refuse', extra, options: saveAction.options } } : {}),
    })
  } else if (targets) {
    // Nothing is written: "back to the record" still works (the provider names it when the record opens).
    notWrittenReturnUrl = (await targets.prepareFormTarget(ctx, targetForm, targetParams, 'render').catch(() => null))?.state?.return_url ?? null
  }

  // "One response per person": stored flagged, so a racing second response hits the unique index (refused).
  const { data: inserted, error, duplicateResponse } = await insertSubmissionRow<Record<string, any>>(db, {
    tenant_id: ctx.tenantId,
    form_id: formId,
    form_version: row.version ?? null,
    form_name: row.name,
    source: options.source ?? 'standalone',
    button_id: button.id,
    outcome: button.kind === 'outcome' ? (button.outcome ?? button.label) : null,
    submitted_by: anonymous ? null : ctx.actorId,
    values,
    idempotency_key: key,
    ...(anonymous ? { anonymous_meta: options.anonymousMeta ?? {} } : {}),
  }, SUBMISSION_COLUMNS, { singleResponse })
  if (error?.code === '23505' && key) {
    const replay = await findReplay(db, ctx, key, formId)
    if (replay) return replay
  }
  if (duplicateResponse) throw ServiceError.forbidden(ONE_RESPONSE_MESSAGE)
  if (error || !inserted) throw dbError(error, 'Failed to store the submission')
  // The uploads are the submission's now (no longer pending).
  const { attachmentIdsIn, bindFormFiles } = await import('./form-files')
  await bindFormFiles(db, ctx.tenantId, attachmentIdsIn(def.fields, values), { submissionId: inserted.id })
  // Sent: the submitter's saved draft of this form goes (lib/services/form-drafts.ts).
  const { clearDraftAfterSubmit } = await import('./form-drafts')
  await clearDraftAfterSubmit(db, ctx.tenantId, ctx.actorId, formId)

  const who = await submitter(db, ctx.actorId, ctx.tenantId)
  const surface: SubmissionSurface = options.surface ?? (inserted.source === 'api' ? 'api' : inserted.source === 'anonymous' ? 'anonymous' : 'page')
  const payload = buildFormSubmittedPayload({
    form: { id: formId, name: row.name, version: row.version ?? null },
    fields: def.fields,
    values,
    submission: { id: inserted.id, created_at: inserted.created_at, source: inserted.source, button_id: inserted.button_id, outcome: inserted.outcome },
    submitter: who,
    surface,
    url_params: requestUrlParams(def.layout, input),
    layout: def.layout,
  })
  const { runs, effects, table_changes, rule_steps } = await runButtonActions(ctx, db, { button, values, form: { id: formId, name: row.name }, submissionId: inserted.id, fields: def.fields, layout: def.layout, context: shownContext(def.layout, input), submission: payload.submission as SubmissionMeta, targetReturnUrl: written?.returnUrl ?? notWrittenReturnUrl, targetContext })
  if (written) {
    payload.data_target = { label: written.label, record: written.record }
    if (written.message) effects.messages = [{ text: written.message, tone: 'success' }, ...effects.messages]
  }
  const triggered = await enqueueFormSubmittedWorkflows(db, ctx.tenantId, payload, anonymous ? 'anonymous' : 'form')
  const dataTarget = written ? { label: written.label, record: written.record, version: written.version } : null
  await (db as any).from('form_submissions').update({ result: { runs, effects, triggered, ...(options.surface ? { surface: options.surface } : {}), ...(table_changes.length ? { table_changes } : {}), ...(rule_steps.length ? { rule_steps } : {}), ...(dataTarget ? { data_target: dataTarget } : {}) } }).eq('id', inserted.id).eq('tenant_id', ctx.tenantId)
  return { submission: presentSubmission(inserted), effects, runs, ...(table_changes.length ? { table_changes } : {}), ...(dataTarget ? { data_target: dataTarget } : {}) }
}

/**
 * "Delete record" (a delete button of a form bound to a data target): the
 * provider deletes the external record the URL parameters name, then the
 * button's message / redirect ({{target.return_url}}) / close are planned.
 * Signed-in members with forms.submit only; nothing is stored in UserTasks
 * (the deletion is audited).
 */
export async function deleteFormRecord(ctx: ServiceContext, formId: string, input: { button_id?: string | null; params?: Record<string, unknown> | null; target_version?: string | null }): Promise<{ effects: ButtonEffects; data_target: { label: string; record: { id: string; label: string | null } | null } }> {
  requirePerm(ctx, 'forms.submit')
  if (isAnonymous(ctx)) throw ServiceError.forbidden('Forbidden: deleting a record needs a signed-in member')
  const db = await serviceRoleClient(ctx)
  const row = await loadForm(db, ctx.tenantId, formId)
  const def = normalizeFormDefinition(row)
  const buttons = normalizeFormButtons(def.buttons ?? null)
  const button = buttons.find((b) => b.kind === 'delete' && (!input.button_id || b.id === input.button_id))
  if (!button) throw ServiceError.validation('This form has no Delete button')
  if (!layoutDataTarget(def.layout)) throw ServiceError.validation('Only forms bound to an external record can delete it')
  const { deleteFormTargetRecord } = await import('./form-targets')
  const removed = await deleteFormTargetRecord(ctx, { id: formId, name: String(row.name), version: Number(row.version ?? 0) || null, fields: def.fields, layout: def.layout }, { params: input.params ?? null, version: input.target_version ?? null })
  const scope = { values: {}, extras: {}, targetReturnUrl: removed.returnUrl }
  const effects = planButtonEffects(button, scope, redirectPolicy())
  if (removed.message) effects.messages = [{ text: removed.message, tone: 'success' }, ...effects.messages]
  await audit(ctx, { objectType: 'form', objectId: formId, action: 'delete', summary: `Form "${row.name}" deleted ${removed.record ? `"${removed.record.label ?? removed.record.id}"` : 'a record'} in ${removed.label}`, metadata: { button_id: button.id, record: removed.record } })
  return { effects, data_target: { label: removed.label, record: removed.record } }
}

/** A log line of a test submission (what the real one would have done). */
export interface TestSubmissionLog { level: 'info' | 'warn'; message: string; metadata?: Record<string, unknown> }

/**
 * A designer TEST submission of a form (the Test runner's form start): the
 * same permission, button and value checks as submitForm and the payload
 * the "Form submitted" trigger would get — with `form_source` = 'test' and a
 * `test-…` submission id — but nothing happens: no form_submissions row (so
 * no `form.submitted` event), no other workflow's trigger fired, no button
 * "Start workflow" run. What the button would do is described in `logs`.
 * `trigger` is the tested workflow's trigger config: a button it does not
 * listen to is refused (a real submission would not start the workflow).
 */
export async function planTestSubmission(ctx: ServiceContext, formId: string, input: { values?: Record<string, unknown> | null; button_id?: string | null; params?: Record<string, unknown> | null; variables?: Record<string, unknown> | null }, trigger: { button_ids?: string[] } = {}): Promise<{ payload: Record<string, unknown>; logs: TestSubmissionLog[]; effects: ButtonEffects }> {
  const { db, row, def, button } = await loadSubmission(ctx, formId, input)
  if (!triggerMatchesButton(trigger, { button_id: button.id, outcome: button.kind === 'outcome' ? (button.outcome ?? button.label) : null })) {
    throw ServiceError.validation(`A real "${button.label}" submission would not start this workflow: its trigger only listens to ${trigger.button_ids!.map((b) => `"${b}"`).join(', ')}`)
  }
  const values = await checkSubmissionValues(ctx, db, formId, def.fields, input.values, def.layout, input, button.id)
  const who = await submitter(db, ctx.actorId)
  const submissionId = `test-${crypto.randomUUID()}`
  const payload = buildFormSubmittedPayload({
    form: { id: formId, name: row.name, version: row.version ?? null },
    fields: def.fields,
    values,
    submission: { id: submissionId, created_at: new Date().toISOString(), source: 'test', button_id: button.id, outcome: button.kind === 'outcome' ? (button.outcome ?? button.label) : null },
    submitter: who,
    url_params: requestUrlParams(def.layout, input),
    layout: def.layout,
  })
  const scope = { values, extras: { run_reference: '(test run)', submission_id: 'test' } }
  const logs: TestSubmissionLog[] = [{
    level: 'info',
    message: `Test submission of "${row.name}" with "${button.label}": nothing is stored, no other workflow is triggered, no form.submitted event`,
    metadata: { form: payload.form, form_button: payload.form_button, form_version: payload.form_version },
  }]
  const policy = redirectPolicy()
  for (const action of withAfterSubmitRules(button, def.layout, values).actions ?? []) {
    if (action.type === 'start_workflow') {
      const inputs: Record<string, unknown> = {}
      for (const [name, template] of Object.entries(action.inputs ?? {})) inputs[name] = resolveInputTemplate(template, scope)
      logs.push({ level: 'info', message: `Would start workflow "${action.workflow_name ?? action.workflow_id}" (not started in a test)`, metadata: { workflow_id: action.workflow_id, inputs } })
    } else if (action.type === 'message') {
      logs.push({ level: 'info', message: `Would show the message "${interpolateButtonText(action.text, scope)}"` })
    } else if (action.type === 'success_screen') {
      const text = interpolateButtonText(action.text, scope)
      logs.push({ level: 'info', message: `Would show the success screen "${interpolateButtonText(action.title, scope)}"${text ? `: ${text}` : ''}` })
    } else if (action.type === 'redirect' && action.url === TARGET_RETURN_URL) {
      logs.push({ level: 'info', message: 'Would go back to where the record lives (the data target\'s return page)' })
    } else if (action.type === 'redirect') {
      const url = safeRedirectUrl(action.url, policy)
      logs.push(url ? { level: 'info', message: `Would redirect to ${url}` } : { level: 'warn', message: `Would not redirect: "${action.url ?? ''}" is not an allowed address` })
    } else if (action.type === 'close') {
      logs.push({ level: 'info', message: 'Would close the form' })
    } else if (action.type === 'task_action' && action.task_action) {
      const { describeTaskAction } = await import('@/lib/tasks/task-action-config')
      logs.push({ level: 'info', message: `Would ${describeTaskAction(action.task_action).replace(/^./, (c) => c.toLowerCase())} (not done in a test)` })
    } else if (action.type === 'apply_table_changes' && action.table_changes) {
      const { previewTableChanges } = await import('./form-table-changes')
      const { describePlannedOp } = await import('@/lib/forms/table-changes')
      const { plan, summary } = previewTableChanges(action.table_changes, def.fields, values)
      logs.push({ level: 'info', message: `Would apply table changes (not applied in a test): ${summary.text}`, metadata: { field: action.table_changes.field, target: action.table_changes.target, ops: plan.ops.slice(0, 20).map((op) => describePlannedOp(op, action.table_changes!)) } })
    }
  }
  const shownScope = { ...scope, values: { ...values, ...shownContext(def.layout, input) } }
  const effects = applySubmittedPage(planButtonEffects(withAfterSubmitRules(button, def.layout, values), shownScope, policy), { layout: def.layout, fields: def.fields, scope: shownScope })
  if (effects.success_screen?.source === 'form') logs.push({ level: 'info', message: `Would show the Submitted page "${effects.success_screen.title}"` })
  else if (!(button.actions ?? []).length) logs.push({ level: 'info', message: 'Would stay on the form, cleared, with "Submitted."' })
  return { payload, logs, effects }
}

async function findReplay(db: AnySupabaseClient, ctx: ServiceContext, key: string, formId: string): Promise<SubmitFormResult | null> {
  const { data } = await (db as any).from('form_submissions').select(SUBMISSION_COLUMNS).eq('tenant_id', ctx.tenantId).eq('idempotency_key', key).maybeSingle()
  if (!data) return null
  if (data.form_id !== formId || (data.submitted_by ?? null) !== (ctx.actorId ?? null) || (data.source === 'anonymous') !== isAnonymous(ctx)) throw ServiceError.conflict('That idempotency key was used for another submission')
  const result = isPlainObject(data.result) ? data.result : {}
  return {
    submission: presentSubmission(data),
    effects: (isPlainObject(result.effects) ? result.effects : { messages: [] }) as ButtonEffects,
    runs: Array.isArray(result.runs) ? result.runs as StartedRun[] : [],
    ...(Array.isArray(result.table_changes) ? { table_changes: result.table_changes as TableChangesSummary[] } : {}),
    replayed: true,
  }
}

/**
 * A task form linked to a reusable form was completed (every surface goes
 * through recordTaskResponse): record the submission and fire the trigger.
 * Never throws — the task completion stands.
 */
export async function recordTaskFormSubmission(db: AnySupabaseClient, input: {
  tenantId: string
  task: Record<string, any>
  userId: string | null
  outcome: string | null
  values: Record<string, unknown>
  buttonId?: string | null
}): Promise<{ submission_id: string } | null> {
  try {
    const meta = (input.task.metadata ?? {}) as Record<string, any>
    const ref = isPlainObject(meta.form_ref) ? meta.form_ref : null
    const formId = typeof ref?.form_id === 'string' ? ref.form_id : null
    if (!formId) return null
    const fields = normalizeFormDefinition({ fields: meta.fields }).fields
    // Parameters / variables marked "Include in submission" were stored beside the fields (lib/services/tasks).
    const included = Object.fromEntries(includedContextSchema(meta.form_layout, fields.map((f) => f.key)).filter((c) => Object.prototype.hasOwnProperty.call(input.values, c.key)).map((c) => [c.key, input.values[c.key]]))
    const values = { ...storedValues(fields, input.values, meta.form_layout), ...included }
    const { data: inserted, error } = await (db as any).from('form_submissions').insert({
      tenant_id: input.tenantId,
      form_id: formId,
      form_version: Number.isInteger(ref?.version) ? ref!.version : null,
      form_name: String(ref?.name ?? 'Form'),
      source: 'task',
      task_id: input.task.id,
      button_id: input.buttonId ?? null,
      outcome: input.outcome,
      submitted_by: input.userId,
      values,
    }).select(SUBMISSION_COLUMNS).single()
    if (error || !inserted) {
      // The form may have been deleted since the task was created.
      if (error && error.code !== '23503') console.warn('[forms] task form submission not recorded:', error.message)
      return null
    }
    const { attachmentIdsIn, bindFormFiles } = await import('./form-files')
    await bindFormFiles(db, input.tenantId, attachmentIdsIn(fields, values), { submissionId: inserted.id, taskId: input.task.id })
    const who = await submitter(db, input.userId)
    const payload = buildFormSubmittedPayload({
      form: { id: formId, name: inserted.form_name, version: inserted.form_version },
      fields,
      values,
      submission: { id: inserted.id, created_at: inserted.created_at, source: 'task', task_id: input.task.id, button_id: inserted.button_id, outcome: inserted.outcome },
      submitter: who,
      layout: meta.form_layout,
    })
    await enqueueFormSubmittedWorkflows(db, input.tenantId, payload)
    return { submission_id: inserted.id }
  } catch (error) {
    console.warn('[forms] task form submission failed:', error instanceof Error ? error.message : error)
    return null
  }
}

/* ── Reads ───────────────────────────────────────────────────────────── */

export interface SubmissionFilters {
  form_id?: string
  submitted_by?: string
  button_id?: string
  source?: 'standalone' | 'task' | 'api' | 'anonymous'
  since?: string
  until?: string
}

/** since / until must be a date or date-time (a 400, not a database error, otherwise). */
function dateFilter(name: string, value: string): string {
  const text = String(value).trim()
  if (!/^\d{4}-\d{2}-\d{2}/.test(text) || Number.isNaN(Date.parse(text))) {
    throw ServiceError.validation(`${name} must be an ISO date or date-time (e.g. 2026-11-01 or 2026-11-01T09:00:00Z)`)
  }
  return text
}

/**
 * A Personal builder (lib/asset-scope.ts) with forms.edit sees their own
 * submissions plus those of the forms they own or hold a View grant on: a PostgREST `or` filter. null = no extra filter. Resolved before the
 * query is built (an async function must not return the thenable builder).
 */
async function submissionScope(ctx: ServiceContext): Promise<string | null> {
  if (!hasPerm(ctx, 'forms.edit')) return null
  // View (not Submit alone) on a form reads other people's submissions to it.
  const readable = await scopeAllowedIdsWith(ctx, 'form', ['can_view', 'can_edit', 'can_delete'])
  if (!readable) return null
  const allowed = [...readable].filter((id) => UUID_RE.test(id))
  const parts = [
    ...(ctx.actorId && UUID_RE.test(ctx.actorId) ? [`submitted_by.eq.${ctx.actorId}`] : []),
    ...(allowed.length ? [`form_id.in.(${allowed.join(',')})`] : []),
  ]
  return parts.length ? parts.join(',') : 'id.eq.00000000-0000-0000-0000-000000000000'
}

/** Everyone sees their own; forms.edit sees the workspace's (as the RLS policy), within `scope` (submissionScope). */
function scopedQuery(ctx: ServiceContext, db: AnySupabaseClient, columns: string, filters: SubmissionFilters, scope: string | null, count = true) {
  requirePerm(ctx, 'forms.submit')
  let query = (db as any).from('form_submissions').select(columns, count ? { count: 'exact' } : undefined).eq('tenant_id', ctx.tenantId).order('created_at', { ascending: false })
  const seeAll = hasPerm(ctx, 'forms.edit')
  if (!seeAll) {
    if (!ctx.actorId) throw ServiceError.forbidden("Forbidden: listing other people's submissions needs the 'forms.edit' permission")
    query = query.eq('submitted_by', ctx.actorId)
  } else if (scope) {
    query = query.or(scope)
  }
  if (filters.form_id) {
    if (!UUID_RE.test(filters.form_id)) throw ServiceError.validation('form_id must be a uuid')
    query = query.eq('form_id', filters.form_id)
  }
  if (filters.submitted_by) {
    if (!UUID_RE.test(filters.submitted_by)) throw ServiceError.validation('submitted_by must be a uuid')
    query = query.eq('submitted_by', filters.submitted_by)
  }
  if (filters.button_id) query = query.eq('button_id', String(filters.button_id).slice(0, 40))
  if (filters.source) query = query.eq('source', filters.source)
  if (filters.since) query = query.gte('created_at', dateFilter('since', filters.since))
  if (filters.until) query = query.lte('created_at', dateFilter('until', filters.until))
  return query
}

export async function listFormSubmissions(ctx: ServiceContext, filters: SubmissionFilters, page: Page) {
  const db = await serviceRoleClient(ctx)
  const { data, count, error } = await applyPage(scopedQuery(ctx, db, SUBMISSION_COLUMNS, filters, await submissionScope(ctx)), page)
  if (error) throw dbError(error)
  const rows = (data ?? []) as any[]
  const people = await userProfiles(db, rows.map((r) => r.submitted_by))
  const submissions = rows.map((r) => presentStored(r, people))
  return { submissions, total: (count ?? submissions.length) as number }
}

export async function getFormSubmission(ctx: ServiceContext, submissionId: string) {
  if (!UUID_RE.test(submissionId)) throw ServiceError.notFound('Submission not found')
  const db = await serviceRoleClient(ctx)
  const { data, error } = await scopedQuery(ctx, db, SUBMISSION_COLUMNS, {}, await submissionScope(ctx), false).eq('id', submissionId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Submission not found')
  return presentStored(data, await userProfiles(db, [data.submitted_by]))
}

/** A stored row as the views / API return it: the columns, the submitter's name and the submission metadata (`submission`). */
function presentStored(row: Record<string, any>, people: Map<string, { name: string | null; email: string | null }>) {
  const who = row.submitted_by ? people.get(row.submitted_by) ?? null : null
  const submission = submissionMetaFromRow(row, who)
  // Anonymous (public form link): "Anonymous" from the stored source (lib/forms/submission-meta.ts).
  if (row.source === 'anonymous') return { ...row, submitted_by_name: submission.submitted_by.name, submission }
  return { ...row, submitted_by_name: who ? (who.name || who.email || row.submitted_by) : null, submission }
}

async function userProfiles(db: AnySupabaseClient, ids: Array<string | null>): Promise<Map<string, { name: string | null; email: string | null }>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))]
  const out = new Map<string, { name: string | null; email: string | null }>()
  if (!unique.length) return out
  const { data } = await (db as any).from('users').select('id, display_name, email').in('id', unique)
  for (const u of (data ?? []) as any[]) out.set(u.id, { name: u.display_name ?? null, email: u.email ?? null })
  return out
}


/** One cell through the guarded CSV writer (lib/csv-writer.ts). */
function csvCell(value: unknown): string {
  return writeCsvCell(value)
}

/** Submissions as CSV (one column per field of the form; background job). */
export async function formSubmissionsCsv(ctx: ServiceContext, filters: SubmissionFilters): Promise<{ csv: string; rows: number; file_name: string }> {
  if (!filters.form_id) throw ServiceError.validation('Choose the form to export')
  const db = await serviceRoleClient(ctx)
  const form = await loadForm(db, ctx.tenantId, filters.form_id)
  const fields = valueFields(normalizeFormDefinition(form).fields)
  const rows: any[] = []
  // Instance limit reports.submissions_csv_max_rows (default 50,000).
  const maxRows = limitValue('reports.submissions_csv_max_rows')
  const scope = await submissionScope(ctx)
  for (let offset = 0; offset < maxRows; offset += 1000) {
    const { data, error } = await scopedQuery(ctx, db, SUBMISSION_COLUMNS, filters, scope, false).range(offset, offset + 999)
    if (error) throw dbError(error)
    rows.push(...(data ?? []))
    if ((data ?? []).length < 1000) break
  }
  const people = await userProfiles(db, rows.map((r) => r.submitted_by))
  // The submission metadata first (as {{submission.*}}), then one column per field.
  // Rich text: its plain text; a text list: one item per line; a people list: names (lib/forms/control-text.ts).
  // One column per field; survey controls by surveyCsvColumns (a matrix: one per statement, a ranking "A > B > C").
  // A List: its rows as JSON (nested Lists inside their rows) and the row count beside them; per nested List
  // (path P: `lines`, `lines_serials`) its rows under every parent row as `<key>_<P>_count`.
  const cells = fields.flatMap((f) => (isSurveyType(f.type) ? surveyCsvColumns(f) : f.type === 'list' || f.type === 'repeating_section' ? [
    // Signatures in rows / items: "Signed by … on … UTC" (as a Signature field's column), not the file object.
    { header: f.key, cell: (values: Record<string, unknown>) => (Array.isArray(values[f.key]) && (values[f.key] as unknown[]).length ? (holdsNestedSignatures(f) ? mapNestedSignatures(f, values[f.key], (_, v) => (v ? describeSignature(v, 'UTC') + ' UTC' : null)) : values[f.key]) : '') },
    { header: listCountKey(f.key), cell: (values: Record<string, unknown>) => (Array.isArray(values[f.key]) ? (values[f.key] as unknown[]).length : 0) },
    ...childListPaths(f.list).map((path) => ({ header: listCountKey(`${f.key}_${path.join('_')}`), cell: (values: Record<string, unknown>) => nestedRowsAt(rawListRows(values[f.key]) as ListRow[], path).length })),
  ] : [{ header: f.key, cell: (values: Record<string, unknown>) => (controlValueText(f, values[f.key], { csv: true }) ?? (f.type === 'attachments' ? attachmentNames(values[f.key]) : f.type === 'image' ? attachmentNames(values[f.key]) : f.type === 'signature' ? (values[f.key] ? describeSignature(values[f.key], 'UTC') + ' UTC' : '') : values[f.key])) }]))
  const header = ['submission_id', 'reference', 'submitted_at', 'submitted_by', 'submitted_by_email', 'submitted_by_id', 'form_version', 'source', 'submission_source', 'button', 'outcome', 'task_id', ...cells.map((c) => c.header)]
  const lines = [header.map(csvCell).join(',')]
  for (const r of rows) {
    const values = isPlainObject(r.values) ? r.values : {}
    const m = submissionMetaFromRow(r, r.submitted_by ? people.get(r.submitted_by) : null)
    lines.push([r.id, m.reference ?? '', r.created_at, m.submitted_by.name || m.submitted_by.email || r.submitted_by || '', m.submitted_by.email ?? '', r.submitted_by ?? '', r.form_version ?? '', r.source, m.source, r.button_id ?? '', r.outcome ?? '', r.task_id ?? '', ...cells.map((c) => c.cell(values))].map(csvCell).join(','))
  }
  const slug = String(form.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'form'
  return { csv: `${lines.join('\n')}\n`, rows: rows.length, file_name: `${slug}-submissions.csv` }
}
