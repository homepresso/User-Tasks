/**
 * App rules' server actions (lib/apps/rules.ts): "Call an API reference",
 * "Look up / create / update data table rows", "Start a workflow" and "Act on
 * a workflow task" (lib/services/workflow-task-actions.ts) — one
 * audited, rate-limited endpoint (POST /api/v1/apps/{id}/actions, the MCP
 * apps_run_rule_action tool, the CLI `apps actions run`).
 *
 * Security model:
 *  - The action is read from the SAVED app by rule id and action path
 *    (page rules: the page's saved layout; app rules: the app's settings) —
 *    never from the request. Object ids (the reference, table, workflow)
 *    come only from that saved config.
 *  - The request carries only the values of the action's declared template
 *    slots (a slot holding a fixed value uses the saved value) (serverSlots: reference inputs, column values, a row id, filter
 *    values, workflow inputs), each text and capped; anything else is
 *    ignored. Like a button press, a person could have produced the event,
 *    so conditions are not re-judged — every action is governed by the
 *    viewer's own rights instead:
 *  - Governance is re-checked per action, exactly as the page is presented:
 *    the viewer must be able to open the app (and the page); viewers
 *    (read-only app role) never run writes or workflow starts; data table
 *    steps run with the viewer's permissions and RLS (data.view to read,
 *    data.manage_rows to write, a credential's table allowlist); a workflow
 *    starts as the viewer (workflows.activate, View workflows). An API
 *    reference runs with the WORKSPACE connection, so — as for Card view
 *    API sources — it needs View integrations, or a designer with Manage
 *    references must have turned on "Allow app viewers" (audited at save);
 *    only read-only references; only declared inputs reach the request.
 *  - The action's output path and columns (R1) are applied here, from the
 *    saved rule: what it didn't pick is never returned.
 *  - Rate limited per person (APP_ACTION_RATE); a repeated idempotency key
 *    replays the result; every run is audited (app, rule, action, object).
 */

import { isSensitiveMarker } from '@/lib/workflow-secrets'
import { actionAt, isServerAction, leafActionSchema, mapRuleOutput, outputOf, projectServerResult, resolveSlots, serverSlots, type AppRule, type RuleAction } from '@/lib/apps/rules'
import { INSTANCE_RECORD_DATASETS } from '@/lib/instance-admin/schema'
import { readInstanceDataset, requireInstanceAdmin, runInstanceAction } from './instance-admin'
import { buttonObjects, buttonShown, ruleActionAllowed, ruleActionBinding, OBJECT_KINDS, type ObjectKind } from '@/lib/apps/governance'
import { EMPTY_ACTION_BUTTON } from '@/lib/apps/button-rules'
import { conditionTerm, DataTableQueryError, isConditionGroup, type DataTableColumnType, type DataTableCondition, type DataTableConditionGroup } from '@/lib/forms/data-table'
import { isPlainObject } from '@/lib/utils/guards'
import { promptTextLength, retypeListValue } from '@/lib/apps/prompt-values'
import { richTextAllow, sanitizeRichText } from '@/lib/forms/rich-text'
import { getDb, rateSubject, requirePerm, ServiceError, type ServiceContext } from './context'
import { audit } from './_shared'
import { requireObjectAccess } from './object-access'
import { requireOwnSourceAccess } from './object-access-forms'
import { fixedInputNames } from '@/lib/integrations/identity-trust'
import type { PreviewOptions } from './apps'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows and responses */

export const APP_ACTION_RATE = { max: 60, windowMs: 60_000 } as const
const REPLAY_TTL_MS = 10 * 60 * 1000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_RESULT_BYTES = 256 * 1024
export const APP_REFERENCE_TIMEOUT_MS = 10_000

export interface AppActionInput {
  /** Page rules: the page (id or slug); app rules: null / omitted. */
  page?: string | null
  rule_id: string
  /** The action's place in the rule ("then.2", "then.1.then.0", "on_error.0"). */
  path: string
  /** Values of the action's declared template slots ({ "inputs.customer": "…" }). */
  values?: Record<string, unknown> | null
  idempotency_key: string
  /** Editors previewing the draft (and / or as a lower app role): run the DRAFT's rule. Everyone else runs the published rule. */
  preview?: PreviewOptions | null
}

export interface AppActionResult {
  type: RuleAction['type']
  result: unknown
  replayed?: boolean
}

/** Test seams. */
export const appActionDeps = {
  executeReference: async (opts: any) => (await import('@/lib/reference-executor')).executeReference(opts),
  startWorkflow: async (ctx: ServiceContext, input: any) => (await import('./workflow-start')).startWorkflow(ctx, input, { via: 'ui' }),
  loadRule: async (ctx: ServiceContext, app: string, page: string | null, ruleId: string, preview?: PreviewOptions | null) => (await import('./apps')).loadRuleForAction(ctx, app, page, ruleId, preview ?? undefined),
  facts: async (ctx: ServiceContext, db: any, viewer: any, ids: Record<ObjectKind, string[]>) => (await import('./app-access')).objectFactsFor(ctx, db, viewer, ids),
  rateLimit: async (key: string) => (await import('@/lib/rate-limit')).rateLimit(key, APP_ACTION_RATE),
  cache: async () => (await import('@/lib/providers/cache')).getCacheStore().catch(() => null),
}

/** The request's slot values for an action: declared template slots only, as text, capped; fixed values come from the saved rule. */
export function slotValues(action: RuleAction, given: Record<string, unknown> | null | undefined, limits?: ReadonlyMap<string, PromptCheck>): Record<string, string> {
  const out: Record<string, string> = {}
  const src = isPlainObject(given) ? given : {}
  for (const { slot, template } of serverSlots(action)) {
    // A fixed value in the saved rule is used as saved: only template slots take the browser's value.
    if (!template.includes('{{')) { out[slot] = template.slice(0, 2000); continue }
    const v = src[slot]
    // A slot that is exactly {{prompt.<field>}} with a max_length over 2,000 keeps up to that many characters.
    const m = limits ? /^\{\{\s*prompt\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(template.trim()) : null
    // A bulk row action's selected rows ({{event.selected.ids}} / .rows) keep up to 20,000 characters of JSON.
    const cap = /event\.selected\.(ids|rows)/.test(template) ? 20_000 : slotCap(m ? limits?.get(m[1]) : undefined)
    out[slot] = v === null || v === undefined ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, cap)
  }
  return out
}

/** The saved rule's prompt fields that need a server check: a max_length, or rich text (name → field). */
export type PromptCheck = { max_length?: number; kind?: string; output?: string; colors?: unknown[]; tables?: boolean }
export function promptLimits(rule: { then?: readonly unknown[] } | null | undefined): Map<string, PromptCheck> {
  const out = new Map<string, PromptCheck>()
  const visit = (list: readonly unknown[] | undefined) => {
    for (const a of list ?? []) {
      const x = a as { type?: string; fields?: Array<{ name: string } & PromptCheck>; then?: unknown[]; else?: unknown[] }
      if (x?.type === 'prompt') for (const f of x.fields ?? []) if (typeof f.max_length === 'number' || f.kind === 'rich_text') out.set(f.name, { max_length: f.max_length, kind: f.kind, output: f.output, colors: f.colors, tables: f.tables })
      if (x?.type === 'confirm') { visit(x.then); visit(x.else) }
    }
  }
  visit(rule?.then)
  return out
}

/** The longest raw value a prompt slot keeps: its limit + 1 (to see an overflow); rich text HTML room for its markup. */
function slotCap(f: PromptCheck | undefined): number {
  if (!f) return 2000
  if (f.kind === 'rich_text') return Math.min(200_000, Math.max(20_000, (f.max_length ?? 20_000) * 9))
  return Math.max(2000, (f.max_length ?? 0) + 1)
}

/**
 * Server checks of {{prompt.<field>}} slots (the dialog is never trusted):
 * over max_length (rich text: its text) is refused; rich text sent as HTML
 * is sanitised with the rich text allowlist.
 */
export function checkPromptLimits(action: RuleAction, values: Record<string, string>, limits: ReadonlyMap<string, PromptCheck>): Record<string, string> {
  if (!limits.size) return values
  const out = { ...values }
  for (const { slot, template } of serverSlots(action)) {
    for (const m of template.matchAll(/\{\{\s*prompt\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g)) {
      const f = limits.get(m[1])
      // A slot that is exactly the token is the value itself; mixed text may add its own words.
      if (!f || template.trim() !== m[0]) continue
      if (f.max_length && promptTextLength(f, out[slot] ?? '') > f.max_length) throw ServiceError.validation(`"${m[1]}" is longer than ${f.max_length.toLocaleString('en-US')} characters`)
      if (f.kind === 'rich_text' && f.output !== 'markdown' && out[slot]) out[slot] = sanitizeRichText(out[slot], richTextAllow(f))
    }
  }
  return out
}

/**
 * A slot that is exactly {{prompt.<list field>}}: its JSON re-typed by the
 * saved prompt's columns (numbers, true / false, dates) — the server keeps
 * the typing whatever the browser sent.
 */
export function retypePromptLists(rule: { then?: readonly unknown[] } | null | undefined, action: RuleAction, values: Record<string, string>): Record<string, string> {
  const lists = new Map<string, Array<{ name: string; kind?: string }>>()
  const visit = (list: readonly unknown[] | undefined) => {
    for (const a of list ?? []) {
      const x = a as { type?: string; fields?: Array<{ name: string; kind?: string; columns?: Array<{ name: string; kind?: string }> }>; then?: unknown[]; else?: unknown[] }
      if (x?.type === 'prompt') for (const f of x.fields ?? []) if (f.kind === 'list' && f.columns?.length) lists.set(f.name, f.columns)
      if (x?.type === 'confirm') { visit(x.then); visit(x.else) }
    }
  }
  visit(rule?.then)
  if (!lists.size) return values
  const out = { ...values }
  for (const { slot, template } of serverSlots(action)) {
    const m = /^\{\{\s*prompt\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}$/.exec(template.trim())
    const cols = m ? lists.get(m[1]) : undefined
    if (cols && typeof out[slot] === 'string') out[slot] = retypeListValue(out[slot], cols)
  }
  return out
}

const prefixed = (values: Record<string, string>, prefix: string) => Object.fromEntries(Object.entries(values).filter(([k]) => k.startsWith(`${prefix}.`)).map(([k, v]) => [k.slice(prefix.length + 1), v]))

export async function runAppRuleAction(ctx: ServiceContext, appKey: string, input: AppActionInput): Promise<AppActionResult> {
  if (typeof input.idempotency_key !== 'string' || input.idempotency_key.length < 8 || input.idempotency_key.length > 100) throw ServiceError.validation('idempotency_key must be 8-100 characters')
  if (ctx.authKind === 'anonymous') throw ServiceError.forbidden('Apps are not available on a public form')
  const loaded = await appActionDeps.loadRule(ctx, appKey, input.page ?? null, String(input.rule_id ?? ''), input.preview ?? null)
  const action = actionAt(loaded.rule, String(input.path ?? ''))
  if (!action || !isServerAction(action)) throw ServiceError.notFound('That rule has no server action at that position')

  // Governance, as the page is presented to this viewer.
  const binding = ruleActionBinding(action, '')
  const ids = Object.fromEntries(OBJECT_KINDS.map((k) => [k, [] as string[]])) as Record<ObjectKind, string[]>
  if (binding) ids[binding.kind].push(binding.id)
  // A page rule answering one button: that button must be one this viewer gets (positions can't be borrowed —
  // pressing one button never runs another button's rule), with the objects it and its rules use.
  const w = loaded.rule.when
  const button = loaded.layout && w.type === 'button_click' && w.widget && w.button !== null && w.button !== undefined && w.button !== EMPTY_ACTION_BUTTON ? { widget: w.widget, index: w.button } : null
  if (button) for (const o of buttonObjects(loaded.layout!, button.widget, button.index)) if (!ids[o.kind].includes(o.id)) ids[o.kind].push(o.id)
  // Independent reads at once (one round trip instead of three): the object facts, the rate limit, the replay cache.
  const replayKey = `app-rule:done:${loaded.app.id}:${loaded.page?.id ?? 'app'}:${loaded.rule.id}:${input.path}:${rateSubject(ctx)}:${input.idempotency_key}`
  const storeP = appActionDeps.cache()
  const [facts, hit, store] = await Promise.all([
    appActionDeps.facts(ctx, loaded.db, loaded.viewer, ids),
    appActionDeps.rateLimit(`app-rule:${ctx.tenantId}:${rateSubject(ctx)}`),
    storeP,
  ])
  const previousP = store ? store.get(replayKey).catch(() => null) : Promise.resolve(null)
  if (button && !buttonShown(loaded.layout!, button.widget, button.index, facts, loaded.role, loaded.viewer)) throw ServiceError.forbidden('That button isn’t available to you')
  if (!ruleActionAllowed(action, facts, loaded.role)) {
    throw ServiceError.forbidden(loaded.role === 'viewer' && (binding?.action || action.type === 'task_action') ? 'Your app role is read-only: ask for contributor access' : action.type === 'call_reference' ? 'This API reference is only available to people with integration access' : 'You don’t have access to what this action uses')
  }

  if (!hit.ok) throw new ServiceError('rate_limited', 'Too many requests — wait a moment and try again', { status: 429, details: { retry_after_ms: hit.retryAfterMs } })

  const previous = await previousP
  if (previous) { try { return { ...(JSON.parse(previous) as AppActionResult), replayed: true } } catch { /* run again */ } }

  const limits = promptLimits(loaded.rule)
  const sent = checkPromptLimits(action, slotValues(action, input.values, limits), limits)
  const values = retypePromptLists(loaded.rule, action, sent)
  // The output's path and columns (from the SAVED rule) apply here: fields the designer didn't pick never reach the browser.
  const result = projectServerResult(action, await execute(ctx, loaded, action, values, Boolean(input.preview)))
  let size = 0
  try { size = JSON.stringify(result ?? null).length } catch { size = Infinity }
  if (size > MAX_RESULT_BYTES) throw ServiceError.validation('The result is too large for an app rule (keep part of it: a path or columns in “Store the output in”, or a lower limit)')
  const out: AppActionResult = { type: action.type, result: result ?? null }
  void audit(ctx, {
    objectType: 'app', objectId: loaded.app.id, action: 'execute',
    summary: `App rule "${loaded.rule.name || loaded.rule.id}" (${loaded.page ? `page "${loaded.page.title}"` : 'app'}) ran ${action.type.replace(/_/g, ' ')}`,
    metadata: { rule_id: loaded.rule.id, path: input.path, action: action.type, page_id: loaded.page?.id ?? null, object_id: binding?.id ?? null, app_role: loaded.role },
  })
  if (store) await store.set(replayKey, JSON.stringify(out), REPLAY_TTL_MS).catch(() => undefined)
  return out
}

type Loaded = Awaited<ReturnType<typeof appActionDeps.loadRule>>

async function execute(ctx: ServiceContext, loaded: Loaded, action: RuleAction, values: Record<string, string>, preview = false): Promise<unknown> {
  if (action.type === 'instance_read' || action.type === 'instance_action') {
    // The clicker is checked below; the rule itself must be vouched for by an instance admin (pen test F-3).
    const { assertAppVouchedForInstance } = await import('./instance-admin/authoring')
    await assertAppVouchedForInstance(ctx.tenantId, loaded.app.id, preview)
  }
  switch (action.type) {
    case 'call_reference': return callReference(ctx, action, values)
    case 'table_lookup': return lookupRows(ctx, action, values)
    case 'table_create': {
      requirePerm(ctx, 'data.manage_rows')
      await tableAllowed(ctx, action.table_id, true)
      const { getDataTable, upsertRows } = await import('./data-tables')
      await getDataTable(ctx, action.table_id)
      const [created] = await upsertRows(ctx, action.table_id, [{ data: prefixed(values, 'values') }])
      void audit(ctx, { objectType: 'data_table', objectId: action.table_id, action: 'create', summary: `App rule "${loaded.rule.name || loaded.rule.id}" added a row`, metadata: { app_id: loaded.app.id, rule_id: loaded.rule.id, row_id: created.row_id } })
      return { id: created.row_id, row_id: created.row_id, ...(isPlainObject(created.row?.data) ? created.row.data : {}) }
    }
    case 'table_update': {
      requirePerm(ctx, 'data.manage_rows')
      await tableAllowed(ctx, action.table_id, true)
      const rowId = values.row_id?.trim() ?? ''
      if (!UUID_RE.test(rowId)) throw ServiceError.validation('Update a row: the row id is missing or not an id')
      const { updateRow } = await import('./data-tables')
      const row = await updateRow(ctx, action.table_id, rowId, prefixed(values, 'values'))
      void audit(ctx, { objectType: 'data_table', objectId: action.table_id, action: 'update', summary: `App rule "${loaded.rule.name || loaded.rule.id}" updated a row`, metadata: { app_id: loaded.app.id, rule_id: loaded.rule.id, row_id: rowId } })
      return { id: rowId, row_id: rowId, ...(isPlainObject((row as any)?.data) ? (row as any).data : {}) }
    }
    case 'start_workflow': {
      // Background (lib/apps/optimistic.ts): started without holding the request; a signed ticket for the run status endpoint.
      // Without a signing key (no ticket can be issued) it waits, as before.
      if ((action as { run?: string }).run === 'background' && (await import('@/lib/config/signing')).currentSigningKey()) {
        const names = ((action as { result_variables?: string[] }).result_variables ?? []).slice(0, 10)
        const started: any = await appActionDeps.startWorkflow(ctx, { workflow_id: action.workflow_id, variables: { ...prefixed(values, 'inputs'), app_id: loaded.app.id, app_rule_id: loaded.rule.id }, background: true })
        const run = { run_id: started?.run_id || null, job_id: started?.job_id || null }
        const { signRunTicket } = await import('./app-run-status')
        return { started: true, background: true, ...run, status: run.run_id ? 'running' : 'queued', ticket: signRunTicket(ctx, run, names) }
      }
      const wait = (action as { wait?: boolean }).wait === true || (action as { run?: string }).run === 'background'
      const started: any = await appActionDeps.startWorkflow(ctx, { workflow_id: action.workflow_id, variables: { ...prefixed(values, 'inputs'), app_id: loaded.app.id, app_rule_id: loaded.rule.id }, async: !wait })
      if (!wait) return { started: true, ...(started?.job_id ? { job_id: started.job_id } : {}), ...(started?.run_id ? { run_id: started.run_id } : {}) }
      // Waited: the run's status and only the run variables the rule names (so it can branch on a result code).
      const names = ((action as { result_variables?: string[] }).result_variables ?? []).slice(0, 10)
      let picked: Record<string, unknown> = {}
      if (started?.run_id && names.length) {
        const { data: run } = await (ctx.supabase as any).from('workflow_runs').select('variables').eq('id', started.run_id).eq('tenant_id', ctx.tenantId).maybeSingle()
        const vars = isPlainObject(run?.variables) ? run.variables as Record<string, unknown> : {}
        // A sensitive variable is never read back (its marker → null): a reveal reaction shows it once instead.
        picked = Object.fromEntries(names.filter((n) => n in vars).map((n) => [n, isSensitiveMarker(vars[n]) ? null : vars[n]]))
      }
      return { started: true, run_id: started?.run_id ?? null, status: started?.status ?? null, ...(started?.error ? { error: String(started.error).slice(0, 500) } : {}), ...picked }
    }
    case 'task_action': {
      // As the viewer, through the task screen's service and authorisation (lib/services/workflow-task-actions.ts).
      const { resolvedFromSlots } = await import('@/lib/tasks/task-action-config')
      const { runWorkflowTaskAction } = await import('./workflow-task-actions')
      return runWorkflowTaskAction(ctx, action, resolvedFromSlots(action, values), { kind: 'app', id: loaded.app.id, name: (loaded.app as { name?: string | null }).name ?? null, rule: loaded.rule.id })
    }
    case 'instance_read': {
      // Instance admins only: anyone else gets the access message (403).
      const params = Object.fromEntries(Object.entries(prefixed(values, 'params')).filter(([, v]) => v.trim() !== ''))
      const page = await readInstanceDataset(ctx, action.dataset, params, { via: 'app', refusal: 'forbidden' })
      return INSTANCE_RECORD_DATASETS.has(action.dataset) ? page.rows[0] ?? null : page.rows
    }
    case 'instance_action': {
      // Instance admins only; needs a reason; recorded in the instance trail and in the workspace's own audit log.
      const inputs = Object.fromEntries(Object.entries(prefixed(values, 'inputs')).filter(([, v]) => v.trim() !== ''))
      const admin = await requireInstanceAdmin(ctx, { kind: 'action', via: 'app', refusal: 'forbidden' })
      return runInstanceAction(ctx, action.action, inputs, { via: 'app', admin })
    }
    default: throw ServiceError.validation('Not a server action')
  }
}

/* ── Designer test (R1: pick a path / columns from a real answer) ───── */

export const APP_RULE_TEST_RATE = { max: 20, windowMs: 60_000 } as const

export interface AppRuleTestResult {
  /** The answer (trimmed sample), before the output's path / columns. */
  result: unknown
  /** What "Store the output in" would keep (path, columns, trimmed). */
  stored: unknown
  notice: string | null
}

/**
 * The Rules dialog's Test on "Call an API reference" / "Look up data table
 * rows": runs the read as the designer (an editor of the app) with sample
 * values for its templates ({ "event": { "row": { "id": "…" } }, "var": {…} }),
 * so they can pick the part and the columns to keep. Nothing is written:
 * only read-only references and table reads; the designer's own rights
 * (Test integrations + their grant on the reference's integration; View on
 * the table, RLS); rate limited.
 */
export async function testAppRuleAction(ctx: ServiceContext, appKey: string, input: { action: unknown; sample?: Record<string, unknown> | null }): Promise<AppRuleTestResult> {
  if (ctx.authKind === 'anonymous') throw ServiceError.forbidden('Apps are not available on a public form')
  const { loadApp } = await import('./apps')
  await loadApp(ctx, appKey, 'edit')
  const parsed = leafActionSchema.safeParse(input.action)
  if (!parsed.success) throw ServiceError.validation(`The step is not complete: ${parsed.error.issues[0]?.message ?? 'check it'}`)
  const action = parsed.data
  if (action.type !== 'call_reference' && action.type !== 'table_lookup') throw ServiceError.validation('Test runs a “Call an API reference” or “Look up data table rows” step')
  const hit = await appActionDeps.rateLimit(`app-rule-test:${ctx.tenantId}:${rateSubject(ctx)}`)
  if (!hit.ok) throw new ServiceError('rate_limited', 'Too many tests — wait a moment and try again', { status: 429, details: { retry_after_ms: hit.retryAfterMs } })
  const sample = isPlainObject(input.sample) ? input.sample : {}
  const part = (k: string) => (isPlainObject(sample[k]) ? sample[k] as Record<string, unknown> : {})
  const values = resolveSlots(action, { param: part('param'), var: part('var'), sys: part('sys') as never, filter: part('filter'), event: part('event') })
  let raw: unknown
  if (action.type === 'call_reference') {
    requirePerm(ctx, 'integrations.test')
    raw = await callReference(ctx, action, values)
  } else {
    raw = await lookupRows(ctx, action, values)
  }
  const { trimSample } = await import('@/lib/response-schema')
  const out = outputOf(action)
  return {
    result: trimSample(raw),
    stored: out ? trimSample(mapRuleOutput(raw, { ...out, mode: undefined })) : null,
    notice: Array.isArray(raw) ? `${raw.length} item${raw.length === 1 ? '' : 's'} returned` : null,
  }
}

async function tableAllowed(ctx: ServiceContext, tableId: string, write = false): Promise<void> {
  const allow = ctx.resourceScopes?.table_ids ?? []
  if (allow.length && !allow.includes(tableId)) throw ServiceError.forbidden('Forbidden: this credential is not allowed to access that table')
  // Object grants: the viewer's own (View to read, Edit to write) — apps never widen table access.
  await requireObjectAccess(ctx, 'data_table', tableId, write ? 'edit' : 'view')
}

async function callReference(ctx: ServiceContext, action: Extract<RuleAction, { type: 'call_reference' }>, values: Record<string, string>): Promise<unknown> {
  const { serviceRoleClient } = await import('./_shared')
  const db = await serviceRoleClient(ctx)
  const { data: ref, error } = await (db as any).from('integration_references').select('id, inputs, request_config').eq('tenant_id', ctx.tenantId).eq('id', action.reference_id).maybeSingle()
  if (error) throw new ServiceError('internal', 'Could not load the API reference')
  if (!ref) throw ServiceError.notFound('The rule’s API reference no longer exists')
  // Object grants on the reference's integration: the viewer's own (Execute).
  await requireOwnSourceAccess(ctx, db, { source: 'reference', reference_id: action.reference_id })
  const { referenceChangesData } = await import('@/lib/integrations/reference-changes')
  if (referenceChangesData(ref)) throw ServiceError.validation('This API reference changes data — app rules only call read-only references')
  const declared = new Set(((Array.isArray(ref.inputs) ? ref.inputs : []) as any[]).map((i) => String(i?.name ?? i?.key ?? '')).filter(Boolean))
  const inputs = Object.fromEntries(Object.entries(prefixed(values, 'inputs')).filter(([k]) => declared.has(k)).map(([k, v]) => [k, v.slice(0, 400)]))
  let data: unknown
  try {
    const { newTraceId } = await import('@/lib/trace')
    const response: any = await appActionDeps.executeReference({
      supabase: db, referenceId: action.reference_id, inputValues: inputs, timeout: APP_REFERENCE_TIMEOUT_MS, expectedTenantId: ctx.tenantId,
      caller: { traceId: newTraceId(), callerType: 'app_widget', callerId: ctx.actorId ?? null }, readOnly: true,
      // The viewer is the signed-in person. A template slot's value comes from the browser, so only
      // inputs the designer saved as fixed values may choose who the call acts as (Firebase as_uid …).
      actor: ctx.actorId ? { userId: ctx.actorId } : null,
      inputTrust: { fixed: fixedInputNames(action.inputs) },
    })
    if ((response?.status ?? 200) >= 400) throw Object.assign(new Error(`status ${response.status}`), { status: response.status })
    const { unwrapExecutorResult } = await import('@/lib/response-collections')
    data = unwrapExecutorResult(response?.data)
  } catch (e: any) {
    if (e?.name === 'ReadOnlyReferenceError') throw ServiceError.validation('This API reference changes data — app rules only call read-only references')
    if (e?.status === 404) throw ServiceError.notFound('The service found nothing for these values')
    if (/abort|timed? ?out/i.test(String(e?.message ?? ''))) throw new ServiceError('internal', 'The service took too long — try again', { status: 504 })
    throw new ServiceError('internal', 'The service is not available right now', { status: 502 })
  }
  const { readResultPath } = await import('@/lib/forms/reference-results')
  return action.results_path ? readResultPath(data, action.results_path) : data
}

/** A resolved condition group (slot values in place) as one PostgREST logic tree. */
export function lookupFilter(group: DataTableConditionGroup | null | undefined, values: Record<string, string>, types: Record<string, DataTableColumnType>): string | null {
  if (!group?.conditions.length) return null
  const term = (c: DataTableCondition, slot: string) => {
    const column = c.column.replace(/^row\./, '')
    try { return conditionTerm(column, column === 'row_id' || column === 'id' ? 'text' : types[column] ?? 'text', c.operator, values[slot] ?? '') } catch (e) { if (e instanceof DataTableQueryError) return 'id.is.null'; throw e }
  }
  const parts = group.conditions.map((c, i) => {
    if (isConditionGroup(c as DataTableCondition | DataTableConditionGroup)) {
      const g = c as DataTableConditionGroup
      const inner = g.conditions.map((d, j) => term(d as DataTableCondition, `filter.${i}.${j}`))
      return inner.length ? `${g.match === 'any' ? 'or' : 'and'}(${inner.join(',')})` : null
    }
    return term(c as DataTableCondition, `filter.${i}`)
  }).filter(Boolean)
  return parts.length ? `${group.match === 'any' ? 'or' : 'and'}(${parts.join(',')})` : null
}

async function lookupRows(ctx: ServiceContext, action: Extract<RuleAction, { type: 'table_lookup' }>, values: Record<string, string>): Promise<unknown> {
  requirePerm(ctx, 'data.view')
  await tableAllowed(ctx, action.table_id)
  const { getDataTable } = await import('./data-tables')
  await getDataTable(ctx, action.table_id)
  // The viewer's own client: RLS and their table scope apply.
  const db = getDb(ctx) as any
  const { tableColumnTypes, friendlyDbError } = await import('./form-data-table')
  const types = await tableColumnTypes(db, ctx.tenantId, action.table_id)
  let q = db.from('custom_table_rows').select('id, data, created_at').eq('tenant_id', ctx.tenantId).eq('table_id', action.table_id)
  if (action.row_id) {
    const rowId = values.row_id?.trim() ?? ''
    if (!UUID_RE.test(rowId)) return action.limit === 1 ? null : []
    q = q.eq('id', rowId)
  }
  const where = lookupFilter(action.filter as DataTableConditionGroup | null | undefined, values, types)
  if (where) q = q.or(where)
  const { data, error } = await q.order('created_at', { ascending: true }).limit(action.limit)
  if (error) throw friendlyDbError(error)
  const rows = ((data ?? []) as any[]).map((r) => ({ ...(isPlainObject(r.data) ? r.data : {}), id: String(r.id), row_id: String(r.id) }))
  return action.limit === 1 ? rows[0] ?? null : rows
}

export type { AppRule }
