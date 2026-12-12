/**
 * Reusable task forms and form themes: CRUD, versions, usages and the
 * runtime resolution the workflow engine uses. Shared by /api/v1/forms*,
 * /api/v1/form-themes*, the MCP forms_* / form_themes_* tools, the Forms
 * library page and the designer's server actions, config-as-code / GitHub
 * sync and packages.
 *
 * Permissions: forms.view (read), forms.edit (create / update / duplicate),
 * forms.delete. Reads use the caller's client (members can SELECT their
 * workspace's rows); the tables have no client write grants (migration
 * 20261115000000), so every write goes through here with a service-role
 * client and an explicit tenant filter.
 *
 * Versioning: every change to a form's content (fields, layout, theme)
 * bumps `version` and stores an immutable snapshot in form_versions. Name,
 * description and tag edits don't. Published workflow versions pin the
 * version they were published with (lib/forms/definition pinFormVersions);
 * workflow drafts and test runs follow the latest PUBLISHED version.
 *
 * Drafts (lib/services/form-design-drafts.ts, migration 20270110000000):
 * the designer saves into a separate working draft; this table keeps the
 * published content, which is what every read here returns unless a caller
 * with forms.edit asks for the draft (getForm { version: 'draft' }).
 * updateForm itself still publishes directly (REST PATCH, MCP forms_update,
 * config-as-code, packages, the wizard, InfoPath re-imports).
 *
 * Deleting a form (or a form theme) that a workflow still uses is refused
 * with the list of usages.
 */

import { formReferenceProblems } from './form-integrity'
import { normalizeFormDefinition, linkedFormIds, pinFormVersions, FORM_NODE_TYPES, type FormDefinition } from '@/lib/forms/definition'
import { keysetAll } from '@/lib/jobs/keyset-pages'
import {
  blockingFormThemeIssues, formatFormThemeIssues, FormThemeOverridesSchema, FormThemeRefSchema,
  parseFormThemeOverrides, type FormThemeOverrides, type FormThemeRef,
} from '@/lib/forms/form-theme'
import { compactLayoutForSave } from '@/lib/forms/layout'
import { layoutDataTarget } from '@/lib/forms/data-target'
import { fieldDefinitionProblems, fieldInputProblems, normalizeTaskFields, reservedFieldKeyProblems } from '@/lib/task-field-schema'
import { tableChangesProblem, tableChangesTargets, type TableChangesConfig } from '@/lib/forms/table-changes'
import { formRuleInputProblems, layoutFormRules } from '@/lib/forms/form-rules'
import { allActions } from '@/lib/forms/field-buttons'
import { describeAutoWired, wireListButtons } from '@/lib/forms/button-wiring'
import { buttonProblems, normalizeFormButtons, redirectAllowlistFromEnv, safeRedirectUrl, startedWorkflowIds, type RedirectPolicy } from '@/lib/forms/buttons'
import { appUrlOrLocalhost } from '@/lib/config/bootstrap'
import { formPageOf, withoutFormPageLinks } from '@/lib/forms/form-page'
import { sortAvailableForms, type AvailableForm } from '@/lib/forms/available-forms'
import { requiredParamsWithoutDefault, reservedFormContextNames } from '@/lib/forms/form-params'
import { getDb, hasPerm, requirePerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { applyPage, audit, dbError, ilikeTerm, serviceRoleClient, syncChange, type Page } from './_shared'
import { assertFormObjectsBindable } from './object-bindings'
import { applyIdFilter, deniedObjectIds, requireObjectAccess } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- tables are not in the generated Database types */

export const FORM_LIMITS = { name: 120, description: 2000, tags: 20, tag: 40, fields: 200, bytes: 256 * 1024 } as const

const COLUMNS = 'id, name, system_name, description, tags, fields, layout, theme, buttons, header, submission_retention_days, available_in_menu, retention_policy_id, legal_hold, version, created_by, updated_by, created_at, updated_at'
const LIST_COLUMNS = 'id, name, system_name, description, tags, fields, buttons, version, theme, available_in_menu, updated_at, created_at'
const THEME_COLUMNS = 'id, name, description, overrides, created_by, created_at, updated_at'

export interface FormRow {
  id: string
  name: string
  /** Friendly link name (/form/<system_name> on the workspace address); unique per workspace (lib/services/form-links). */
  system_name?: string | null
  description: string | null
  tags: string[]
  fields: unknown[]
  layout: unknown | null
  theme: FormThemeRef
  /** Button bar (null = the defaults). */
  buttons?: unknown[] | null
  /** Header (null = none). */
  header?: unknown | null
  /** Days submissions are kept (null = keep). */
  submission_retention_days?: number | null
  /** "Available forms": listed in the sidebar Forms menu of people with an explicit grant (not versioned). */
  available_in_menu?: boolean
  /** Governance (lib/services/form-governance): the retention policy governing the submissions, set with retention assign. */
  retention_policy_id?: string | null
  /** Governance: on legal hold, nothing of the form is purged or deleted. */
  legal_hold?: boolean
  version: number
  created_by?: string | null
  updated_by?: string | null
  created_at: string
  updated_at: string
}

export interface FormVersionRow {
  id: string
  form_id: string
  version: number
  name: string
  /** The note given when a draft was published (null for other versions). */
  note?: string | null
  fields: unknown[]
  layout: unknown | null
  theme: FormThemeRef
  buttons?: unknown[] | null
  header?: unknown | null
  created_by: string | null
  created_at: string
}

export interface FormThemeRow {
  id: string
  name: string
  description: string | null
  overrides: FormThemeOverrides
  created_by?: string | null
  created_at: string
  updated_at: string
}

export interface FormUsage {
  workflow_id: string
  workflow_name: string
  node_id: string
  node_label: string
  node_type: string
  /** draft: follows the latest version; published: pinned to `pinned_version`. */
  where: 'draft' | 'published'
  pinned_version: number | null
}

export interface FormInput {
  name: string
  description?: string | null
  tags?: string[] | null
  fields: unknown
  layout?: unknown
  theme?: unknown
  /** The button bar and behaviours (lib/forms/buttons.ts); null / omitted = the defaults. */
  buttons?: unknown
  /** The header (lib/forms/header.ts); null = none. */
  header?: unknown
  /** Keep submissions this many days (null = keep). */
  submission_retention_days?: number | null
  /** "Available forms": list it in the Forms menu of people given access to it (a setting: no new version). */
  available_in_menu?: boolean | null
  /**
   * Friendly link name (/form/<system_name>): a–z, 0–9 and hyphens, 3–60,
   * unique in the workspace (a setting: no new version). Omitted on create =
   * suggested from the name; a rename keeps the old name as a redirect.
   */
  system_name?: string | null
}

export type FormUpdateInput = Partial<FormInput>

export interface FormThemeInput {
  name: string
  description?: string | null
  overrides: unknown
}

export interface FormWriteOptions {
  capture?: boolean
  /** Skip the workspace's pre-publish accessibility gate (config-as-code / package imports). */
  skipAccessibilityGate?: boolean
  /** Publishing a draft: the note stored on the new version (form_versions.note). */
  versionNote?: string | null
  /**
   * Agents (MCP): a Button field that does nothing and sits next to a List
   * whose inputs match its columns (`<list>_<column>`) gets its "Add row to
   * list" rule (lib/forms/button-wiring.ts). Other dead buttons are reported
   * in `checks` either way.
   */
  wireButtons?: boolean
  /** The version the caller read (read-modify-write callers): a conflict, nothing saved, when the form is on another one. */
  expectedVersion?: number
}

/**
 * Button fields that did nothing: those wired automatically (wireButtons)
 * and those left for the author to fix (no actions, no click rule).
 */
export interface FormWriteCheck {
  auto_wired: string[]
  issues: string[]
  /** Names stored under their real name (select → choice, ">=" → gte…). */
  warnings: string[]
}

/** A check with the content warnings added (null when there is nothing to report). */
export function withContentWarnings(check: FormWriteCheck | null, warnings: string[]): FormWriteCheck | null {
  if (!warnings.length) return check
  return { auto_wired: check?.auto_wired ?? [], issues: check?.issues ?? [], warnings: [...(check?.warnings ?? []), ...warnings] }
}

/** The layout to store (rules added when `wire`) and what was found; null check = nothing to report. */
export function checkFormButtons(fields: unknown, layout: unknown, wire: boolean): { layout: unknown; check: FormWriteCheck | null } {
  if (!Array.isArray(fields)) return { layout, check: null }
  const result = wireListButtons(fields, layout, { wire })
  const check: FormWriteCheck = { auto_wired: result.auto_wired.map(describeAutoWired), issues: result.unwired.map((u) => u.message), warnings: [] }
  return { layout: result.layout, check: check.auto_wired.length || check.issues.length ? check : null }
}

/** A write tool's result fields for a button check (an agent must resolve `issues` before it finishes). */
export function buttonCheckResult(check: FormWriteCheck | null | undefined): Record<string, unknown> {
  if (!check) return {}
  return {
    ...(check.warnings.length ? { warnings: check.warnings } : {}),
    ...(check.auto_wired.length ? { auto_wired: check.auto_wired } : {}),
    ...(check.issues.length ? { issues: check.issues, note: 'Resolve every issue before you finish: each Button field needs button.actions or a button_click rule in layout.rules (forms_update with the corrected layout), or remove the button.' } : {}),
  }
}

// ── validation ──────────────────────────────────────────────────────────────

function cleanName(value: unknown, label = 'Form name'): string {
  const name = String(value ?? '').trim()
  if (!name || name.length > FORM_LIMITS.name) throw ServiceError.validation(`${label} must be between 1 and ${FORM_LIMITS.name} characters`)
  return name
}

function cleanDescription(value: unknown): string | null {
  const text = String(value ?? '').trim()
  if (text.length > FORM_LIMITS.description) throw ServiceError.validation(`Description must be at most ${FORM_LIMITS.description} characters`)
  return text || null
}

function cleanTags(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw ServiceError.validation('tags must be an array of strings')
  const tags = [...new Set(value.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean))]
  if (tags.length > FORM_LIMITS.tags || tags.some((t) => t.length > FORM_LIMITS.tag)) {
    throw ServiceError.validation(`At most ${FORM_LIMITS.tags} tags of up to ${FORM_LIMITS.tag} characters`)
  }
  return tags
}

/** Strict theme reference check (the stored value must parse). */
export function validateThemeRef(raw: unknown): FormThemeRef {
  if (raw === undefined || raw === null) return { source: 'workspace' }
  const parsed = FormThemeRefSchema.safeParse(raw)
  if (!parsed.success) throw ServiceError.validation(`Invalid form theme: ${formatFormThemeIssues(parsed.error)}`)
  if (parsed.data.source === 'custom') {
    const blocking = blockingFormThemeIssues(parsed.data.overrides)
    if (blocking.length) throw ServiceError.validation(`Form theme is not legible: ${blocking.join('; ')}`)
  }
  return parsed.data
}

export function validateThemeOverrides(raw: unknown): FormThemeOverrides {
  const parsed = FormThemeOverridesSchema.safeParse(raw ?? {})
  if (!parsed.success) throw ServiceError.validation(`Invalid form theme: ${formatFormThemeIssues(parsed.error)}`)
  const blocking = blockingFormThemeIssues(parsed.data)
  if (blocking.length) throw ServiceError.validation(`Form theme is not legible: ${blocking.join('; ')}`)
  return parsed.data
}

/**
 * Normalize and validate a definition for storage: fields (at least one
 * value-holding or display element, no definition problems), layout cleaned
 * against the keys, theme reference checked.
 */
export function validateFormContent(input: { fields: unknown; layout?: unknown; theme?: unknown; buttons?: unknown; header?: unknown }, options: { tenantId?: string } = {}): { def: FormDefinition; stored: { fields: unknown[]; layout: unknown | null; theme: FormThemeRef; buttons: unknown[] | null; header: unknown | null }; warnings: string[] } {
  if (!Array.isArray(input.fields)) throw ServiceError.validation('fields must be an array')
  // What normalizing would silently change: unknown types / events / actions / operators and duplicate keys are refused;
  // aliases (select → choice, ">=" → gte…) are stored as the real names and reported.
  const sent = sentContentProblems(input.fields, input.layout)
  if (input.fields.length > FORM_LIMITS.fields) throw ServiceError.validation(`A form can have at most ${FORM_LIMITS.fields} fields`)
  if (input.buttons !== undefined && input.buttons !== null && !Array.isArray(input.buttons)) throw ServiceError.validation('buttons must be an array')
  const theme = validateThemeRef(input.theme)
  // Reserved keys (outcome, id…; item / row / parent / index / form inside a repeating section) would be dropped silently.
  const reserved = Object.entries(reservedFieldKeyProblems(input.fields))[0]
  if (reserved) throw ServiceError.validation(`Field "${reserved[0]}": ${reserved[1]}`, { fields: Object.fromEntries([reserved]) })
  const reservedName = reservedFormContextNames(input.layout)[0]
  if (reservedName) throw ServiceError.validation(`The ${reservedName.kind} ${reservedName.problem}`)
  const def = normalizeFormDefinition({ fields: input.fields, layout: input.layout, theme, buttons: input.buttons, header: input.header })
  const editableTables = new Set(def.fields.filter((f) => f.type === 'data_table' && f.data_table?.mode === 'edit').map((f) => f.key))
  const buttonIssue = Object.entries(buttonProblems(def.buttons ?? [], { policy: redirectPolicy(), editableTables }))[0]
  if (buttonIssue) throw ServiceError.validation(`Button "${buttonIssue[0]}": ${buttonIssue[1]}`)
  // In-form Buttons: an "Open link" follows the redirect rule (app pages, the app's origin, allow-listed hosts).
  for (const field of def.fields) {
    const steps = field.type === 'button' ? allActions(field.button?.actions) : []
    const link = steps.find((a) => a.type === 'open_link' && !safeRedirectUrl(a.url, redirectPolicy()))
    if (link) throw ServiceError.validation(`Button "${field.key}": Open link must go to an app page (/…) or an allowed address`)
    for (const action of steps) {
      if (action.type !== 'apply_table_changes') continue
      const problem = tableChangesProblem(action.table_changes, editableTables)
      if (problem) throw ServiceError.validation(`Button "${field.key}": ${problem}`)
    }
  }
  if (def.header?.image === 'upload' && def.header.image_url && options.tenantId && !def.header.image_url.includes(`/form-headers/${options.tenantId}/`)) {
    throw ServiceError.validation('The header image must be an upload in this workspace')
  }
  if (def.fields.length === 0) throw ServiceError.validation('A form needs at least one field')
  const problems = fieldDefinitionProblems(def.fields)
  const first = Object.entries(problems)[0]
  if (first) throw ServiceError.validation(`Field "${first[0]}": ${first[1]}`, { fields: problems })
  const layout = def.layout ? compactLayoutForSave(def.layout, def.fields.map((f) => f.key)) : null
  const stored = { fields: def.fields as unknown[], layout, theme: def.theme, buttons: (def.buttons ?? null) as unknown[] | null, header: def.header ?? null }
  if (JSON.stringify(stored).length > FORM_LIMITS.bytes) throw ServiceError.validation('Form is too large')
  return { def, stored, warnings: sent.warnings }
}

/** Unknown field types, duplicate keys, unknown rule events / actions / operators (thrown); aliases (returned as warnings). */
export function sentContentProblems(fields: unknown, layout: unknown): { warnings: string[] } {
  const f = fieldInputProblems(fields)
  const r = formRuleInputProblems(layout, fields)
  const errors = [...f.errors, ...r.errors]
  if (errors.length) throw ServiceError.validation(errors.length === 1 ? errors[0] : `${errors.length} problems: ${errors.slice(0, 8).join('; ')}${errors.length > 8 ? '; …' : ''}`, { problems: errors })
  return { warnings: [...f.warnings, ...r.warnings] }
}

/** Redirects from form buttons: app pages, the app's origin, FORM_REDIRECT_ALLOWLIST hosts. */
export function redirectPolicy(): RedirectPolicy {
  let appOrigin: string | null = null
  try { appOrigin = new URL(appUrlOrLocalhost()).origin } catch { appOrigin = null }
  return { appOrigin, allowedHosts: redirectAllowlistFromEnv() }
}

/**
 * Starting a workflow from a button is configured by the form's author and
 * later runs for whoever submits: adding one (or pointing it at another
 * workflow) needs workflows.activate — the right to start workflows — and
 * the workflow must be in this workspace.
 */
async function assertStartableWorkflows(ctx: ServiceContext, db: AnySupabaseClient, buttons: unknown, previous: unknown) {
  const ids = startedWorkflowIds(normalizeFormButtons(buttons))
  if (!ids.length) return
  const before = new Set(startedWorkflowIds(Array.isArray(previous) ? normalizeFormButtons(previous) : null))
  const added = ids.filter((id) => !before.has(id))
  if (!added.length) return
  if (!hasPerm(ctx, 'workflows.activate')) throw ServiceError.forbidden("Forbidden: a button that starts a workflow needs the 'workflows.activate' permission")
  const { data, error } = await (db as any).from('workflows').select('id').eq('tenant_id', ctx.tenantId).in('id', added)
  if (error) throw dbError(error)
  const found = new Set(((data ?? []) as any[]).map((r) => String(r.id)))
  const missing = added.find((id) => !found.has(id))
  if (missing) throw ServiceError.validation(`The workflow ${missing} a button starts is not in this workspace`)
}

/** Every "for each changed row" rule of a definition (bar buttons' actions and in-form Buttons' steps). */
export function formTableChangeRules(fields: unknown, buttons: unknown, layout?: unknown): TableChangesConfig[] {
  const out: TableChangesConfig[] = []
  for (const r of layoutFormRules(layout)) for (const a of allActions(r.then)) if (a.type === 'apply_table_changes' && a.table_changes) out.push(a.table_changes)
  for (const b of Array.isArray(buttons) ? normalizeFormButtons(buttons) : []) for (const a of b.actions ?? []) if (a.type === 'apply_table_changes' && a.table_changes) out.push(a.table_changes)
  for (const f of normalizeTaskFields(fields)) for (const a of f.type === 'button' ? allActions(f.button?.actions) : []) if (a.type === 'apply_table_changes' && a.table_changes) out.push(a.table_changes)
  return out
}

/**
 * Data sources and write targets are configured by the form's author and
 * later run for whoever fills the form in, so pointing a form at a new one
 * needs the author's own rights: a Data table field on a data table needs
 * data.view, on an API reference integrations.view; a "for each changed
 * row" rule writing to a data table needs data.manage_rows, calling an API
 * integrations.test, starting a workflow workflows.activate. Each target
 * must be in this workspace. Unchanged targets are not re-checked.
 */
async function assertDataTargets(ctx: ServiceContext, db: AnySupabaseClient, stored: { fields: unknown; buttons: unknown; layout?: unknown }, previous: { fields: unknown; buttons: unknown; layout?: unknown } | null) {
  const collect = (def: { fields: unknown; buttons: unknown; layout?: unknown } | null) => {
    const sources = { tables: new Set<string>(), references: new Set<string>() }
    if (!def) return { ...sources, rules: tableChangesTargets([]) }
    for (const f of normalizeTaskFields(def.fields)) {
      if (f.type !== 'data_table' || !f.data_table) continue
      if (f.data_table.source === 'table' && f.data_table.table_id) sources.tables.add(f.data_table.table_id)
      if (f.data_table.source === 'reference' && f.data_table.reference_id) sources.references.add(f.data_table.reference_id)
    }
    const rules = tableChangesTargets(formTableChangeRules(def.fields, def.buttons, def.layout))
    // Form rules' server actions: the API references they call and the workflows they start.
    for (const r of layoutFormRules(def.layout)) {
      for (const a of allActions(r.then)) {
        if (a.type === 'call_reference' && a.reference_id && !rules.references.includes(a.reference_id)) rules.references.push(a.reference_id)
        if (a.type === 'start_workflow' && a.workflow_id && !rules.workflows.includes(a.workflow_id)) rules.workflows.push(a.workflow_id)
        // Data table steps (lib/forms/data-actions.ts): reads need data.view, writes data.manage_rows of the author.
        if (a.table_id && (a.type === 'table_read' || a.type === 'table_list')) sources.tables.add(a.table_id)
        if (a.table_id && (a.type === 'table_create' || a.type === 'table_update' || a.type === 'table_delete') && !rules.tables.includes(a.table_id)) rules.tables.push(a.table_id)
        // Editable table rules' "Save now" (lib/forms/row-rules.ts): writes the Data table field's table — data.manage_rows of the author.
        if ((a.type === 'commit_row' || a.type === 'delete_row') && a.commit_mode === 'save_now') {
          const table = normalizeTaskFields(def.fields).find((f) => f.key === a.field && f.type === 'data_table')?.data_table
          if (table?.source === 'table' && table.table_id && !rules.tables.includes(table.table_id)) rules.tables.push(table.table_id)
        }
      }
    }
    return { ...sources, rules }
  }
  const now = collect(stored)
  const before = collect(previous)
  const added = <T,>(a: Iterable<T>, b: Iterable<T>) => { const old = new Set(b); return [...a].filter((x) => !old.has(x)) }
  const readTables = added(now.tables, before.tables)
  const readRefs = added(now.references, before.references)
  const writeTables = added(now.rules.tables, before.rules.tables)
  const callRefs = added(now.rules.references, before.rules.references)
  const startWorkflows = added(now.rules.workflows, before.rules.workflows)
  if (readTables.length) requirePerm(ctx, 'data.view')
  if (readRefs.length) requirePerm(ctx, 'integrations.view')
  if (writeTables.length) requirePerm(ctx, 'data.manage_rows')
  if (callRefs.length) requirePerm(ctx, 'integrations.test')
  if (startWorkflows.length && !hasPerm(ctx, 'workflows.activate')) throw ServiceError.forbidden("Forbidden: a rule that starts a workflow needs the 'workflows.activate' permission")
  const exists = async (table: string, ids: string[], what: string) => {
    if (!ids.length) return
    const bad = ids.find((id) => !UUID_RE.test(id))
    if (bad) throw ServiceError.validation(`The ${what} ${bad} is not in this workspace`)
    const { data, error } = await (db as any).from(table).select('id').eq('tenant_id', ctx.tenantId).in('id', ids)
    if (error) throw dbError(error)
    const found = new Set(((data ?? []) as any[]).map((r) => String(r.id)))
    const missing = ids.find((id) => !found.has(id))
    if (missing) throw ServiceError.validation(`The ${what} ${missing} is not in this workspace`)
  }
  await exists('custom_tables', [...new Set([...readTables, ...writeTables])], 'data table')
  await exists('integration_references', [...new Set([...readRefs, ...callRefs])], 'API reference')
  await exists('workflows', startWorkflows, 'workflow')
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** PostgREST / Postgres "column does not exist" (a migration not applied yet). */
export function isMissingColumn(error: { code?: string; message?: string } | null | undefined): boolean {
  return error?.code === '42703' || error?.code === 'PGRST204' || /column .* does not exist|Could not find the '.*' column/i.test(String(error?.message ?? ''))
}

function cleanRetention(value: unknown): number | null | undefined {
  if (value === undefined) return undefined
  if (value === null || value === '') return null
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n) || n < 1 || n > 3650) throw ServiceError.validation('submission_retention_days must be between 1 and 3650 (or null to keep)')
  return n
}

function cleanAvailable(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw ServiceError.validation('available_in_menu must be true or false')
  return value
}

async function assertSavedThemeExists(db: AnySupabaseClient, tenantId: string, theme: FormThemeRef) {
  if (theme.source !== 'saved') return
  const { data, error } = await (db as any).from('form_themes').select('id').eq('id', theme.theme_id).eq('tenant_id', tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.validation('The form theme does not exist in this workspace')
}

// ── forms: reads ────────────────────────────────────────────────────────────

async function loadForm(db: AnySupabaseClient, tenantId: string, formId: string): Promise<FormRow> {
  const { data, error } = await (db as any).from('forms').select(COLUMNS).eq('id', formId).eq('tenant_id', tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Form not found')
  return data as FormRow
}

function summarize(row: any) {
  const fields = Array.isArray(row.fields) ? row.fields : []
  return {
    id: row.id as string,
    name: row.name as string,
    system_name: (row.system_name ?? null) as string | null,
    description: (row.description ?? null) as string | null,
    tags: (row.tags ?? []) as string[],
    version: row.version as number,
    field_count: fields.filter((f: any) => f?.type !== 'heading' && f?.type !== 'divider').length,
    theme_source: (row.theme?.source ?? 'workspace') as FormThemeRef['source'],
    /** The workflow whose start form this form is the page of ("Publish as form page"), if any. */
    form_page_of: formPageOf(row.buttons),
    /** "Available forms": listed in the Forms menu of people with an explicit grant. */
    available_in_menu: row.available_in_menu === true,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  }
}

export type FormSummary = ReturnType<typeof summarize> & { usage_count: number; has_draft: boolean; draft_updated_at: string | null }

export async function listForms(ctx: ServiceContext, filters: { search?: string; tag?: string } = {}, page: Page) {
  requirePerm(ctx, 'forms.view')
  const db = getDb(ctx) as any
  let query = db.from('forms').select(LIST_COLUMNS, { count: 'exact' }).eq('tenant_id', ctx.tenantId).order('updated_at', { ascending: false })
  if (filters.search?.trim()) {
    const term = ilikeTerm(filters.search)
    query = query.or(`name.ilike.%${term}%,description.ilike.%${term}%`)
  }
  if (filters.tag?.trim()) query = query.contains('tags', [filters.tag.trim().toLowerCase()])
  // Personal builder: only their own forms and the ones shared with them (lib/asset-scope.ts).
  query = applyIdFilter(query, await deniedObjectIds(ctx, 'form'))
  const { data, count, error } = await applyPage(query, page)
  if (error) throw dbError(error)
  const usage = await visibleUsages(ctx, await usageIndex(db, ctx.tenantId))
  const drafted = await (await import('./form-design-drafts')).draftedFormIds(ctx, ((data ?? []) as any[]).map((row) => String(row.id)))
  const forms: FormSummary[] = ((data ?? []) as any[]).map((row) => ({
    ...summarize(row), usage_count: (usage.get(row.id) ?? []).length,
    // "Draft changes": the form has unpublished edits (when the drafts migration is applied).
    has_draft: drafted.has(String(row.id)), draft_updated_at: drafted.get(String(row.id)) ?? null,
  }))
  return { forms, total: (count ?? forms.length) as number }
}

/**
 * The signed-in person's Forms menu ("Available forms"): forms marked
 * available_in_menu that they hold an explicit grant on (directly, through a
 * team or a role) and can submit (forms.submit), sorted by name. One RPC
 * (list_available_forms, 20261209000000) on the caller's client, so RLS
 * applies to session callers. Workspace-wide rights alone list nothing, and
 * a caller without an acting user (a tenant API key) has no menu.
 */
export async function listAvailableForms(ctx: ServiceContext): Promise<AvailableForm[]> {
  if (!ctx.actorId || !hasPerm(ctx, 'forms.submit')) return []
  const { data, error } = await (getDb(ctx) as any).rpc('list_available_forms', { p_tenant_id: ctx.tenantId, p_user_id: ctx.actorId })
  if (error) throw dbError(error)
  const rows = (data ?? []) as any[]
  // The menu opens a form without parameters: a form that needs one (required, no default) is left out.
  const { blocked, systemNames, tags } = await menuFormFacts(ctx, rows.map((row) => String(row.id)))
  return sortAvailableForms(rows.filter((row) => !blocked.has(String(row.id))).map((row) => ({
    id: String(row.id), name: String(row.name), description: (row.description ?? null) as string | null,
    system_name: systemNames.get(String(row.id)) ?? null,
    tags: tags.get(String(row.id)) ?? [],
  })))
}

/**
 * Of these forms: the ones with a required parameter that has no default
 * (lib/forms/form-params.ts: they can't open from a plain link), and every
 * form's system name (the friendly /form/<name> link on a workspace address).
 */
async function menuFormFacts(ctx: ServiceContext, ids: string[]): Promise<{ blocked: Set<string>; systemNames: Map<string, string>; tags: Map<string, string[]> }> {
  if (!ids.length) return { blocked: new Set(), systemNames: new Map(), tags: new Map() }
  const db = await serviceRoleClient(ctx)
  const { data, error } = await (db as any).from('forms').select('id, layout, system_name, tags').eq('tenant_id', ctx.tenantId).in('id', ids)
  if (error) throw dbError(error)
  const rows = (data ?? []) as any[]
  return {
    blocked: new Set(rows.filter((row) => requiredParamsWithoutDefault(row.layout).length > 0).map((row) => String(row.id))),
    systemNames: new Map(rows.filter((row) => row.system_name).map((row) => [String(row.id), String(row.system_name)])),
    tags: new Map(rows.map((row) => [String(row.id), Array.isArray(row.tags) ? (row.tags as unknown[]).map((t) => String(t).toLowerCase()).filter(Boolean) : []])),
  }
}

/**
 * A form with its usages. The content is the PUBLISHED version. Callers
 * with forms.edit also get `draft` (who last saved the working draft and
 * when, or null) and, with { version: 'draft' }, the draft's content in
 * place of the published one (`content` says which it is).
 */
export async function getForm(ctx: ServiceContext, formId: string, options: { version?: 'published' | 'draft' } = {}) {
  requirePerm(ctx, 'forms.view')
  if (options.version === 'draft') requirePerm(ctx, 'forms.edit')
  await requireObjectAccess(ctx, 'form', formId, options.version === 'draft' ? 'edit' : 'view')
  const db = getDb(ctx)
  const form = await loadForm(db, ctx.tenantId, formId)
  const usages = (await visibleUsages(ctx, await usageIndex(db, ctx.tenantId))).get(formId) ?? []
  if (!hasPerm(ctx, 'forms.edit')) return { ...form, usages }
  const drafts = await import('./form-design-drafts')
  const draft = await drafts.loadDesignDraft(ctx, formId)
  const summary = draft ? await drafts.draftSummary(ctx, draft) : null
  if (options.version === 'draft' && draft) {
    return { ...form, fields: draft.fields, layout: draft.layout, theme: draft.theme, buttons: draft.buttons, header: draft.header, usages, draft: summary, content: 'draft' as const }
  }
  return { ...form, usages, draft: summary, content: 'published' as const }
}

export async function listFormVersions(ctx: ServiceContext, formId: string, page: Page) {
  requirePerm(ctx, 'forms.view')
  await requireObjectAccess(ctx, 'form', formId)
  const db = getDb(ctx) as any
  await loadForm(db, ctx.tenantId, formId)
  const select = (columns: string) => applyPage(db.from('form_versions').select(columns, { count: 'exact' })
    .eq('tenant_id', ctx.tenantId).eq('form_id', formId).order('version', { ascending: false }), page)
  let { data, count, error } = await select('id, form_id, version, name, note, created_by, created_at')
  // Before the drafts migration form_versions has no note column.
  if (error && isMissingColumn(error)) ({ data, count, error } = await select('id, form_id, version, name, created_by, created_at'))
  if (error) throw dbError(error)
  return { versions: (data ?? []) as Array<Omit<FormVersionRow, 'fields' | 'layout' | 'theme'>>, total: (count ?? (data ?? []).length) as number }
}

export async function getFormVersion(ctx: ServiceContext, formId: string, version: number) {
  requirePerm(ctx, 'forms.view')
  await requireObjectAccess(ctx, 'form', formId)
  const db = getDb(ctx) as any
  const { data, error } = await db.from('form_versions').select('id, form_id, version, name, fields, layout, theme, buttons, header, created_by, created_at')
    .eq('tenant_id', ctx.tenantId).eq('form_id', formId).eq('version', version).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Form version not found')
  return data as FormVersionRow
}

/** Where a form is used: workflow drafts (linked nodes / start form) and active published versions (pinned). */
export async function getFormUsages(ctx: ServiceContext, formId: string): Promise<FormUsage[]> {
  requirePerm(ctx, 'forms.view')
  await requireObjectAccess(ctx, 'form', formId)
  const db = getDb(ctx)
  await loadForm(db, ctx.tenantId, formId)
  return (await visibleUsages(ctx, await usageIndex(db, ctx.tenantId))).get(formId) ?? []
}

/**
 * Usages in workflows the caller can't see (a Personal builder's form used
 * by someone else's workflow) keep counting — a used form still can't be
 * deleted — but don't name the workflow or its steps.
 */
async function visibleUsages(ctx: ServiceContext, index: Map<string, FormUsage[]>): Promise<Map<string, FormUsage[]>> {
  const hidden = await deniedObjectIds(ctx, 'workflow')
  if (!hidden.size) return index
  const out = new Map<string, FormUsage[]>()
  for (const [formId, usages] of index) {
    out.set(formId, usages.map((u) => hidden.has(String(u.workflow_id)) ? { ...u, workflow_name: 'A workflow you can’t see', node_label: 'a step', node_id: '' } : u))
  }
  return out
}

/** Workflows queued for deletion (deleteWorkflow defers the hard delete): not usages any more. */
async function deletingWorkflowIds(db: AnySupabaseClient, tenantId: string): Promise<Set<string>> {
  const { data, error } = await (db as any).from('deletion_queue').select('target_id')
    .eq('tenant_id', tenantId).eq('target_type', 'workflow').in('status', ['pending', 'processing', 'failed'])
  if (error) return new Set()
  return new Set(((data ?? []) as any[]).map((r) => String(r.target_id)))
}

/** Workflows per page of the usage index (each row carries its whole definition). */
const USAGE_PAGE = 200

/** form id → usages across the tenant's workflows (drafts + active published versions). */
async function usageIndex(db: AnySupabaseClient, tenantId: string): Promise<Map<string, FormUsage[]>> {
  const out = new Map<string, FormUsage[]>()
  const add = (formId: string, usage: FormUsage) => out.set(formId, [...(out.get(formId) ?? []), usage])
  // Every workflow and active version, in id keyset pages, the three reads
  // at once. (`.limit(5000)` was cut at the data API's 1,000 rows, so in a
  // workspace with more workflows a form could show — and be deleted — as
  // unused while a workflow past the cut still linked it.)
  const [workflows, versions, deleting] = await Promise.all([
    keysetAll<any>(() => (db as any).from('workflows').select('id, name, nodes, trigger_config').eq('tenant_id', tenantId), USAGE_PAGE).catch((error) => { throw dbError(error) }),
    keysetAll<any>(() => (db as any).from('workflow_versions').select('id, workflow_id, nodes, trigger_config').eq('tenant_id', tenantId).eq('is_active', true), USAGE_PAGE).catch((error) => { throw dbError(error) }),
    deletingWorkflowIds(db, tenantId),
  ])
  const names = new Map<string, string>()
  for (const wf of workflows) {
    if (deleting.has(String(wf.id))) continue
    names.set(wf.id, wf.name)
    collectUsages(wf.nodes, wf.trigger_config, (formId, node, pinned) => add(formId, { workflow_id: wf.id, workflow_name: wf.name, ...node, where: 'draft', pinned_version: pinned }))
  }
  for (const v of versions) {
    if (deleting.has(String(v.workflow_id))) continue
    collectUsages(v.nodes, v.trigger_config, (formId, node, pinned) => add(formId, { workflow_id: v.workflow_id, workflow_name: names.get(v.workflow_id) ?? 'Workflow', ...node, where: 'published', pinned_version: pinned }))
  }
  return out
}

function collectUsages(nodes: unknown, _triggerConfig: unknown, add: (formId: string, node: { node_id: string; node_label: string; node_type: string }, pinned: number | null) => void) {
  const byId = new Map<string, any>((Array.isArray(nodes) ? nodes : []).map((n: any) => [String(n?.id), n]))
  for (const [formId, nodeIds] of linkedFormIds(nodes)) {
    for (const nodeId of nodeIds) {
      const n = byId.get(nodeId)
      const pinned = Number.isInteger(n?.config?.form_version) ? n.config.form_version : null
      add(formId, { node_id: nodeId, node_label: String(n?.label ?? n?.type ?? ''), node_type: String(n?.type ?? '') }, pinned)
    }
  }
}

// ── forms: writes ───────────────────────────────────────────────────────────

async function insertVersion(db: AnySupabaseClient, ctx: ServiceContext, form: FormRow, note?: string | null) {
  const { error } = await (db as any).from('form_versions').insert({
    // form_versions.note arrives with the drafts migration; only a draft publish (which needs it) sets one.
    ...(note ? { note } : {}),
    tenant_id: ctx.tenantId,
    form_id: form.id,
    version: form.version,
    name: form.name,
    fields: form.fields,
    layout: form.layout,
    theme: form.theme,
    buttons: form.buttons ?? null,
    header: form.header ?? null,
    created_by: ctx.actorId,
  })
  if (error) throw dbError(error, 'Failed to store the form version')
}

export async function createForm(ctx: ServiceContext, input: FormInput, options: FormWriteOptions = {}): Promise<FormRow & { checks?: FormWriteCheck }> {
  requirePerm(ctx, 'forms.edit')
  const db = await serviceRoleClient(ctx)
  const name = cleanName(input.name)
  const buttons = checkFormButtons(input.fields, input.layout, options.wireButtons === true)
  const { def, stored, warnings } = validateFormContent({ ...input, layout: buttons.layout }, { tenantId: ctx.tenantId })
  const contentCheck = withContentWarnings(buttons.check, warnings)
  await assertSavedThemeExists(db, ctx.tenantId, stored.theme)
  await assertStartableWorkflows(ctx, db, stored.buttons, null)
  await assertDataTargets(ctx, db, stored, null)
  // Restricted tables / references / reports the form binds: only someone holding the grant binds them (lib/services/object-bindings).
  await assertFormObjectsBindable(ctx, stored)
  const refs = await formReferenceProblems(db, ctx.tenantId, stored, null)
  if (refs.errors.length) throw ServiceError.validation(refs.errors.join('; '))
  const check = withContentWarnings(contentCheck, refs.warnings)
  await (await import('./form-targets')).assertTargetBinding(ctx, stored.layout, null)
  if (!options.skipAccessibilityGate) await (await import('./form-accessibility')).assertFormAccessibility(db, ctx.tenantId, def)
  const retention = cleanRetention(input.submission_retention_days)
  const available = cleanAvailable(input.available_in_menu)
  // An explicit system name is checked; otherwise the database suggests one from the name.
  const systemName = input.system_name === undefined || input.system_name === null || input.system_name === ''
    ? undefined
    : await (await import('./form-links')).assertSystemName(db, ctx.tenantId, null, input.system_name)
  const { data, error } = await (db as any).from('forms').insert({
    tenant_id: ctx.tenantId,
    name,
    ...(systemName ? { system_name: systemName } : {}),
    description: cleanDescription(input.description),
    tags: cleanTags(input.tags),
    ...stored,
    ...(retention !== undefined ? { submission_retention_days: retention } : {}),
    ...(available !== undefined ? { available_in_menu: available } : {}),
    version: 1,
    created_by: ctx.actorId,
    updated_by: ctx.actorId,
  }).select(COLUMNS).single()
  if ((error as { code?: string } | null)?.code === '23505' && String(error?.message ?? '').includes('system_name')) {
    throw ServiceError.conflict('Another form in this workspace uses that system name.')
  }
  if (error || !data) throw dbError(error, 'Failed to create form')
  const form = data as FormRow
  await insertVersion(db, ctx, form)
  if (options.capture !== false) {
    await audit(ctx, { objectType: 'form', objectId: form.id, action: 'create', summary: `Created form "${form.name}"` })
    await syncChange(ctx, 'form', form)
  }
  await targetSaved(ctx, form, null)
  return check ? { ...form, checks: check } : form
}

/** A form bound to a data target (lib/forms/data-target.ts) was saved: the provider records what it uses. */
async function targetSaved(ctx: ServiceContext, form: FormRow, previousLayout: unknown): Promise<void> {
  if (!layoutDataTarget(form.layout) && !layoutDataTarget(previousLayout)) return
  const def = normalizeFormDefinition(form as any)
  await (await import('./form-targets')).formTargetSaved(ctx, { id: form.id, name: form.name, version: form.version, fields: def.fields, layout: def.layout }, previousLayout)
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

export async function updateForm(ctx: ServiceContext, formId: string, input: FormUpdateInput, options: FormWriteOptions = {}): Promise<FormRow & { version_changed: boolean; checks?: FormWriteCheck }> {
  requirePerm(ctx, 'forms.edit')
  await requireObjectAccess(ctx, 'form', formId, 'edit')
  const db = await serviceRoleClient(ctx)
  const existing = await loadForm(db, ctx.tenantId, formId)
  if (options.expectedVersion !== undefined && existing.version !== options.expectedVersion) {
    throw new ServiceError('conflict', `The form is now on version ${existing.version} (you read version ${options.expectedVersion}). Read it again and retry.`, { status: 409, details: { version: existing.version } })
  }
  const updates: Record<string, unknown> = {}
  if (input.name !== undefined) updates.name = cleanName(input.name)
  if (input.description !== undefined) updates.description = cleanDescription(input.description)
  if (input.tags !== undefined) updates.tags = cleanTags(input.tags)
  const retention = cleanRetention(input.submission_retention_days)
  if (retention !== undefined) updates.submission_retention_days = retention
  const available = cleanAvailable(input.available_in_menu)
  if (available !== undefined) updates.available_in_menu = available
  if (input.system_name !== undefined && input.system_name !== null && input.system_name !== (existing.system_name ?? null)) {
    updates.system_name = await (await import('./form-links')).assertSystemName(db, ctx.tenantId, formId, input.system_name)
  }
  let versionChanged = false
  let buttonCheck: FormWriteCheck | null = null
  if (input.fields !== undefined || input.layout !== undefined || input.theme !== undefined || input.buttons !== undefined || input.header !== undefined) {
    // Dead buttons: checked when the fields or the layout change (wired for agents).
    const contentLayout = input.layout !== undefined ? input.layout : existing.layout
    const buttons = input.fields !== undefined || input.layout !== undefined ? checkFormButtons(input.fields ?? existing.fields, contentLayout, options.wireButtons === true) : { layout: contentLayout, check: null }
    const { def, stored, warnings } = validateFormContent({
      fields: input.fields ?? existing.fields,
      layout: buttons.layout,
      theme: input.theme !== undefined ? input.theme : existing.theme,
      buttons: input.buttons !== undefined ? input.buttons : existing.buttons,
      header: input.header !== undefined ? input.header : existing.header,
    }, { tenantId: ctx.tenantId })
    buttonCheck = withContentWarnings(buttons.check, warnings)
    await assertSavedThemeExists(db, ctx.tenantId, stored.theme)
    await assertStartableWorkflows(ctx, db, stored.buttons, existing.buttons)
    await assertDataTargets(ctx, db, stored, { fields: existing.fields, buttons: existing.buttons, layout: existing.layout })
    await assertFormObjectsBindable(ctx, stored, existing)
    const refs = await formReferenceProblems(db, ctx.tenantId, stored, { fields: existing.fields })
    if (refs.errors.length) throw ServiceError.validation(refs.errors.join('; '))
    buttonCheck = withContentWarnings(buttonCheck, refs.warnings)
    await (await import('./form-targets')).assertTargetBinding(ctx, stored.layout, existing.layout)
    if (!sameJson(stored.fields, existing.fields) || !sameJson(stored.layout, existing.layout) || !sameJson(stored.theme, existing.theme)
      || !sameJson(stored.buttons, existing.buttons) || !sameJson(stored.header, existing.header)) {
      if (!options.skipAccessibilityGate) await (await import('./form-accessibility')).assertFormAccessibility(db, ctx.tenantId, def)
      Object.assign(updates, stored)
      updates.version = existing.version + 1
      versionChanged = true
    }
  }
  const changed = Object.entries(updates).filter(([k, v]) => !sameJson(v, (existing as any)[k])).map(([k]) => k)
  if (changed.length === 0) return { ...existing, version_changed: false, ...(buttonCheck ? { checks: buttonCheck } : {}) }
  updates.updated_by = ctx.actorId
  const { data, error } = await (db as any).from('forms').update(updates).eq('id', formId).eq('tenant_id', ctx.tenantId).eq('version', existing.version).select(COLUMNS).maybeSingle()
  if ((error as { code?: string } | null)?.code === '23505' && String(error?.message ?? '').includes('system_name')) {
    throw ServiceError.conflict('Another form in this workspace uses that system name.')
  }
  if (error) throw dbError(error, 'Failed to update form')
  if (!data) throw ServiceError.conflict('The form was changed by someone else; reload and try again')
  const form = data as FormRow
  if (versionChanged) await insertVersion(db, ctx, form, options.versionNote ?? null)
  if (options.capture !== false) {
    const changedFields = changed.filter((k) => k !== 'version')
    // Listing a form in (or removing it from) the Forms menu on its own is a toggle in the audit log.
    const availabilityOnly = changedFields.length === 1 && changedFields[0] === 'available_in_menu'
    const systemNameDiff = changedFields.includes('system_name') ? { system_name: { before: existing.system_name ?? null, after: form.system_name ?? null } } : undefined
    await audit(ctx, {
      objectType: 'form', objectId: formId, action: availabilityOnly ? 'toggle' : 'update',
      summary: availabilityOnly
        ? (form.available_in_menu ? `Listed form "${form.name}" in Available forms` : `Removed form "${form.name}" from Available forms`)
        : versionChanged ? `Updated form "${form.name}" (version ${form.version})` : `Updated form "${form.name}"`,
      metadata: { fields: changedFields, version: form.version, ...(changedFields.includes('available_in_menu') ? { available_in_menu: Boolean(form.available_in_menu) } : {}) },
      ...(systemNameDiff ? { diff: systemNameDiff } : {}),
    })
    await syncChange(ctx, 'form', form)
  }
  if (versionChanged) await targetSaved(ctx, form, existing.layout)
  return { ...form, version_changed: versionChanged, ...(buttonCheck ? { checks: buttonCheck } : {}) }
}

/** A copy is an ordinary form: a form page's link to its workflow's start form is not copied. */
export async function duplicateForm(ctx: ServiceContext, formId: string, name?: string | null): Promise<FormRow> {
  requirePerm(ctx, 'forms.edit')
  await requireObjectAccess(ctx, 'form', formId)
  const db = await serviceRoleClient(ctx)
  const source = await loadForm(db, ctx.tenantId, formId)
  const copyName = String(name ?? '').trim() || `${source.name} (copy)`.slice(0, FORM_LIMITS.name)
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- a copy reports nothing new
  const { checks: _check, ...form } = await createForm(ctx, { name: copyName, description: source.description, tags: source.tags, fields: source.fields, layout: source.layout, theme: source.theme, buttons: (withoutFormPageLinks(source.buttons) ?? null) as unknown[] | null, header: source.header ?? null, submission_retention_days: source.submission_retention_days ?? null }, { capture: false })
  await audit(ctx, { objectType: 'form', objectId: form.id, action: 'duplicate', summary: `Duplicated form "${source.name}" as "${form.name}"`, metadata: { source_id: formId } })
  await syncChange(ctx, 'form', form)
  return form
}

export async function deleteForm(ctx: ServiceContext, formId: string) {
  requirePerm(ctx, 'forms.delete')
  await requireObjectAccess(ctx, 'form', formId, 'delete')
  const db = await serviceRoleClient(ctx)
  const existing = await loadForm(db, ctx.tenantId, formId)
  const usages = (await visibleUsages(ctx, await usageIndex(db, ctx.tenantId))).get(formId) ?? []
  if (usages.length) {
    const list = [...new Set(usages.map((u) => `${u.workflow_name} › ${u.node_label}${u.where === 'published' ? ' (published)' : ''}`))]
    throw new ServiceError('conflict', `Form "${existing.name}" is used by ${list.length} step${list.length === 1 ? '' : 's'}: ${list.slice(0, 10).join('; ')}. Detach or remove it there first.`, { details: { usages } })
  }
  if (existing.legal_hold) {
    throw ServiceError.conflict(`Form "${existing.name}" is on legal hold. Release the hold in Settings → Governance (or the form's Details) before deleting it.`)
  }
  // Grants and stored files first (no foreign keys reach them); versions and submissions cascade.
  const { purgeFormForDeletion } = await import('./form-governance')
  const removed = await purgeFormForDeletion(db, ctx.tenantId, formId)
  const { error } = await (db as any).from('forms').delete().eq('id', formId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)
  await audit(ctx, {
    objectType: 'form', objectId: formId, action: 'delete', summary: `Deleted form "${existing.name}"`,
    metadata: { version: existing.version, submissions: removed.submissions, files: removed.files, grants: removed.grants },
  })
  await syncChange(ctx, 'form', existing, 'delete')
  await (await import('./form-targets')).formTargetDeleted(ctx, formId, existing.layout)
  return { deleted: true as const, id: formId }
}

/**
 * Create or update a form from a manifest asset (config apply, GitHub
 * deploy, package install). An update with different content becomes a new
 * version, so workflows pinned to an older one keep it.
 */
export async function applyFormManifest(ctx: ServiceContext, asset: Record<string, any>, existingId: string | null): Promise<FormRow> {
  const input: FormInput = {
    name: asset.name, description: asset.description ?? null, tags: asset.tags ?? [], fields: asset.fields, layout: asset.layout ?? null, theme: asset.theme ?? { source: 'workspace' },
    buttons: asset.buttons ?? null, header: asset.header ?? null,
    ...(asset.submission_retention_days !== undefined ? { submission_retention_days: asset.submission_retention_days } : {}),
    ...(typeof asset.available_in_menu === 'boolean' ? { available_in_menu: asset.available_in_menu } : {}),
  }
  // The system name travels when it is free here; otherwise the form keeps (or gets) its own.
  if (typeof asset.system_name === 'string' && asset.system_name) {
    const { systemNameAvailability } = await import('./form-links')
    if (!(await systemNameAvailability(await serviceRoleClient(ctx), ctx.tenantId, existingId, asset.system_name))) input.system_name = asset.system_name
  }
  const form = existingId
    ? await updateForm(ctx, existingId, input, { capture: false, skipAccessibilityGate: true })
    : await createForm(ctx, input, { capture: false, skipAccessibilityGate: true })
  // The retention policy travels (remapped on import); a policy that is not
  // in this workspace or does not cover forms leaves the assignment as it is.
  if (asset.retention_policy_id !== undefined) await applyManifestRetention(ctx, form, asset.retention_policy_id)
  return form
}

async function applyManifestRetention(ctx: ServiceContext, form: FormRow, policyId: unknown) {
  const wanted = typeof policyId === 'string' && policyId.trim() ? policyId.trim() : null
  if ((form.retention_policy_id ?? null) === wanted) return
  const db = await serviceRoleClient(ctx) as any
  if (wanted) {
    const { data: policy } = await db.from('retention_policies').select('id, applies_to').eq('tenant_id', ctx.tenantId).eq('id', wanted).maybeSingle()
    if (!policy || (Array.isArray(policy.applies_to) && !policy.applies_to.includes('forms'))) return
  }
  const { error } = await db.from('forms').update({ retention_policy_id: wanted, retention_applied_at: wanted ? new Date().toISOString() : null })
    .eq('tenant_id', ctx.tenantId).eq('id', form.id)
  if (error) throw dbError(error, 'Failed to apply the form retention policy')
  form.retention_policy_id = wanted
}

// ── form themes ─────────────────────────────────────────────────────────────

async function loadTheme(db: AnySupabaseClient, tenantId: string, themeId: string): Promise<FormThemeRow> {
  const { data, error } = await (db as any).from('form_themes').select(THEME_COLUMNS).eq('id', themeId).eq('tenant_id', tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Form theme not found')
  return data as FormThemeRow
}

export async function listFormThemes(ctx: ServiceContext, filters: { search?: string } = {}, page: Page) {
  requirePerm(ctx, 'forms.view')
  const db = getDb(ctx) as any
  let query = db.from('form_themes').select(THEME_COLUMNS, { count: 'exact' }).eq('tenant_id', ctx.tenantId).order('updated_at', { ascending: false })
  if (filters.search?.trim()) query = query.ilike('name', `%${ilikeTerm(filters.search)}%`)
  const { data, count, error } = await applyPage(query, page)
  if (error) throw dbError(error)
  return { form_themes: (data ?? []) as FormThemeRow[], total: (count ?? (data ?? []).length) as number }
}

export async function getFormTheme(ctx: ServiceContext, themeId: string) {
  requirePerm(ctx, 'forms.view')
  return loadTheme(getDb(ctx), ctx.tenantId, themeId)
}

export async function createFormTheme(ctx: ServiceContext, input: FormThemeInput, options: FormWriteOptions = {}): Promise<FormThemeRow> {
  requirePerm(ctx, 'forms.edit')
  const db = await serviceRoleClient(ctx)
  const { data, error } = await (db as any).from('form_themes').insert({
    tenant_id: ctx.tenantId,
    name: cleanName(input.name, 'Theme name'),
    description: cleanDescription(input.description),
    overrides: validateThemeOverrides(input.overrides),
    created_by: ctx.actorId,
  }).select(THEME_COLUMNS).single()
  if (error || !data) throw dbError(error, 'Failed to create form theme')
  const theme = data as FormThemeRow
  if (options.capture !== false) {
    await audit(ctx, { objectType: 'form_theme', objectId: theme.id, action: 'create', summary: `Created form theme "${theme.name}"` })
    await syncChange(ctx, 'form_theme', theme)
  }
  return theme
}

export async function updateFormTheme(ctx: ServiceContext, themeId: string, input: Partial<FormThemeInput>, options: FormWriteOptions = {}): Promise<FormThemeRow> {
  requirePerm(ctx, 'forms.edit')
  const db = await serviceRoleClient(ctx)
  const existing = await loadTheme(db, ctx.tenantId, themeId)
  const updates: Record<string, unknown> = {}
  if (input.name !== undefined) updates.name = cleanName(input.name, 'Theme name')
  if (input.description !== undefined) updates.description = cleanDescription(input.description)
  if (input.overrides !== undefined) updates.overrides = validateThemeOverrides(input.overrides)
  const changed = Object.entries(updates).filter(([k, v]) => !sameJson(v, (existing as any)[k])).map(([k]) => k)
  if (changed.length === 0) return existing
  const { data, error } = await (db as any).from('form_themes').update(updates).eq('id', themeId).eq('tenant_id', ctx.tenantId).select(THEME_COLUMNS).single()
  if (error || !data) throw dbError(error, 'Failed to update form theme')
  const theme = data as FormThemeRow
  if (options.capture !== false) {
    await audit(ctx, { objectType: 'form_theme', objectId: themeId, action: 'update', summary: `Updated form theme "${theme.name}"`, metadata: { fields: changed } })
    await syncChange(ctx, 'form_theme', theme)
  }
  return theme
}

/** Forms and workflow steps whose theme is this saved theme. */
async function themeUsages(db: AnySupabaseClient, tenantId: string, themeId: string): Promise<string[]> {
  const out: string[] = []
  const { data: forms, error } = await (db as any).from('forms').select('name, theme').eq('tenant_id', tenantId)
  if (error) throw dbError(error)
  for (const form of (forms ?? []) as any[]) if (form.theme?.source === 'saved' && form.theme.theme_id === themeId) out.push(`form "${form.name}"`)
  const { data: workflows, error: wfError } = await (db as any).from('workflows').select('id, name, nodes, trigger_config').eq('tenant_id', tenantId).limit(5000)
  if (wfError) throw dbError(wfError)
  const deleting = await deletingWorkflowIds(db, tenantId)
  for (const wf of (workflows ?? []) as any[]) {
    if (deleting.has(String(wf.id))) continue
    for (const node of (Array.isArray(wf.nodes) ? wf.nodes : []) as any[]) {
      if (FORM_NODE_TYPES.has(String(node?.type)) && !node?.config?.form_id && node?.config?.form_theme?.source === 'saved' && node.config.form_theme.theme_id === themeId) {
        out.push(`${wf.name} › ${node.label ?? node.type}`)
      }
      // A start form's theme lives on the trigger node (lib/forms/start-form).
      const sf = node?.config?.start_form
      if (sf?.theme?.source === 'saved' && sf.theme.theme_id === themeId) out.push(`${wf.name} › Start form`)
    }
  }
  return out
}

export async function deleteFormTheme(ctx: ServiceContext, themeId: string) {
  requirePerm(ctx, 'forms.delete')
  const db = await serviceRoleClient(ctx)
  const existing = await loadTheme(db, ctx.tenantId, themeId)
  const usages = await themeUsages(db, ctx.tenantId, themeId)
  if (usages.length) {
    throw new ServiceError('conflict', `Form theme "${existing.name}" is used by ${usages.slice(0, 10).join('; ')}. Pick another theme there first.`, { details: { usages } })
  }
  const { error } = await (db as any).from('form_themes').delete().eq('id', themeId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)
  await audit(ctx, { objectType: 'form_theme', objectId: themeId, action: 'delete', summary: `Deleted form theme "${existing.name}"` })
  await syncChange(ctx, 'form_theme', existing, 'delete')
  return { deleted: true as const, id: themeId }
}

export async function applyFormThemeManifest(ctx: ServiceContext, asset: Record<string, any>, existingId: string | null): Promise<FormThemeRow> {
  const input: FormThemeInput = { name: asset.name, description: asset.description ?? null, overrides: asset.overrides ?? {} }
  if (!existingId) return createFormTheme(ctx, input, { capture: false })
  return updateFormTheme(ctx, existingId, input, { capture: false })
}

// ── runtime (engine; service-role client, no permission checks) ─────────────

export interface ResolvedRuntimeForm extends FormDefinition {
  form_id: string | null
  form_name: string | null
  version: number | null
  /** Concrete overrides (saved themes resolved), null = workspace theme. */
  theme_overrides: FormThemeOverrides | null
}

/** A saved / custom theme reference → concrete overrides (null = inherit). */
export async function resolveThemeOverrides(db: AnySupabaseClient, tenantId: string, ref: FormThemeRef): Promise<FormThemeOverrides | null> {
  if (ref.source === 'custom') return ref.overrides
  if (ref.source !== 'saved') return null
  const { data } = await (db as any).from('form_themes').select('overrides').eq('id', ref.theme_id).eq('tenant_id', tenantId).maybeSingle()
  return parseFormThemeOverrides(data?.overrides) ?? null
}

/**
 * The form a step uses at run time: the linked form (its pinned version
 * inside a published snapshot, else the latest), falling back to the cached
 * copy on the node when the form is gone; otherwise the node's own form.
 */
export async function resolveRuntimeForm(db: AnySupabaseClient, tenantId: string, config: Record<string, any>, options: { useDraft?: boolean } = {}): Promise<ResolvedRuntimeForm> {
  const own = normalizeFormDefinition({ fields: config?.fields, layout: config?.form_layout, theme: config?.form_theme, buttons: config?.form_buttons, header: config?.form_header })
  let resolved: ResolvedRuntimeForm = { ...own, form_id: null, form_name: null, version: null, theme_overrides: null }
  const formId = typeof config?.form_id === 'string' ? config.form_id : null
  if (formId) {
    const pinned = Number.isInteger(config?.form_version) ? Number(config.form_version) : null
    let row: any = null
    if (pinned) {
      const { data } = await (db as any).from('form_versions').select('name, fields, layout, theme, buttons, header, version').eq('tenant_id', tenantId).eq('form_id', formId).eq('version', pinned).maybeSingle()
      row = data
    }
    if (!row) {
      const { data } = await (db as any).from('forms').select('name, fields, layout, theme, buttons, header, version').eq('tenant_id', tenantId).eq('id', formId).maybeSingle()
      row = data
      // A designer test run with "Use form drafts": the working draft, when there is one (never a pinned step).
      if (row && options.useDraft) {
        const { data: draft, error } = await (db as any).from('form_design_drafts').select('fields, layout, theme, buttons, header').eq('tenant_id', tenantId).eq('form_id', formId).maybeSingle()
        if (!error && draft) row = { ...row, ...draft }
      }
    }
    if (row) {
      resolved = { ...normalizeFormDefinition(row), form_id: formId, form_name: row.name, version: row.version, theme_overrides: null }
    } else {
      resolved = { ...own, form_id: formId, form_name: typeof config?.form_name === 'string' ? config.form_name : null, version: null, theme_overrides: null }
    }
  }
  resolved.theme_overrides = await resolveThemeOverrides(db, tenantId, resolved.theme)
  return resolved
}

/** form id → current version, for pinning at publish. */
export async function currentFormVersions(db: AnySupabaseClient, tenantId: string, formIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!formIds.length) return out
  const { data, error } = await (db as any).from('forms').select('id, version').eq('tenant_id', tenantId).in('id', formIds)
  if (error) throw dbError(error)
  for (const row of (data ?? []) as any[]) out.set(row.id, row.version)
  return out
}

/**
 * Nodes for a published snapshot: linked steps pinned to their form's
 * current version (trigger_config passes through unchanged). Called by both
 * publish paths (lib/services/workflows publishWorkflow, the designer's
 * publish action). The draft itself is left unpinned (follows the latest).
 */
export async function pinWorkflowForms(db: AnySupabaseClient, tenantId: string, nodes: unknown, triggerConfig: unknown): Promise<{ nodes: unknown; trigger_config: unknown }> {
  const ids = [...linkedFormIds(nodes).keys()]
  if (!ids.length) return { nodes, trigger_config: triggerConfig }
  const versions = await currentFormVersions(db, tenantId, ids)
  return { nodes: pinFormVersions(nodes, versions), trigger_config: triggerConfig }
}

const MAX_SOURCE_ROWS = 2000

/**
 * Choice fields with `options_source` get their options from the data table
 * column (distinct values, in row order, at most 500) — the snapshot the
 * task is validated against. Fields whose table is missing keep their own
 * options.
 */
export async function resolveOptionSources<T extends { options?: string[]; options_source?: { table_id: string; column: string } }>(db: AnySupabaseClient, tenantId: string, fields: T[]): Promise<T[]> {
  const sourced = fields.filter((f) => f.options_source)
  if (!sourced.length) return fields
  const byTable = new Map<string, string[]>()
  for (const field of sourced) {
    const { table_id, column } = field.options_source!
    if (!byTable.has(table_id)) byTable.set(table_id, [])
    byTable.get(table_id)!.push(column)
  }
  const values = new Map<string, string[]>()
  for (const [tableId, columns] of byTable) {
    const { data } = await (db as any).from('custom_table_rows').select('data').eq('tenant_id', tenantId).eq('table_id', tableId).order('created_at').limit(MAX_SOURCE_ROWS)
    for (const column of columns) {
      const seen = new Set<string>()
      for (const row of (data ?? []) as any[]) {
        const v = row?.data?.[column]
        if (v === null || v === undefined || v === '' || typeof v === 'object') continue
        seen.add(String(v).trim())
        if (seen.size >= 500) break
      }
      values.set(`${tableId}:${column}`, [...seen].filter(Boolean))
    }
  }
  return fields.map((field) => {
    if (!field.options_source) return field
    const options = values.get(`${field.options_source.table_id}:${field.options_source.column}`)
    return options && options.length ? { ...field, options } : field
  })
}
