import { z } from 'zod'
import { INSTANCE_ACTIONS, INSTANCE_DATASETS } from '@/lib/instance-admin/schema'
import { DATA_TABLE_OPERATORS, isConditionGroup, type DataTableCondition, type DataTableConditionGroup } from '@/lib/forms/data-table'
import { ruleConditionsMet, ruleValue } from '@/lib/forms/form-rules'
import { LABEL_LIMITS } from '@/lib/forms/label-field'
import { projectResult } from '@/lib/forms/action-outputs'
import { paramMapSchema } from './params'
import { openModeSchema, promptSchema } from './schema-base'
import { normalizeAddressValue } from '@/lib/address/types'
import { widgetsRaising } from './widget-events'
import { optimisticSchema, RUN_MODES, runFailure, type OptimisticConfig } from './optimistic'
import { taskActionShape, taskActionSlots, taskActionProblems, describeTaskAction } from '@/lib/tasks/task-action-config'
import { MAX_MEMORY_VALUE_BYTES, VAR_NAME_RE, resolveTemplate, ruleScopeOf, templateRefs, withinBudget, type AppScope, type VarType } from './variables'

/**
 * App rules (pure, isomorphic; __tests__/apps-rules.test.ts):
 *
 *   When [trigger]  →  If [conditions]  →  Then [actions, in order]
 *
 * The same shape as form rules (lib/forms/form-rules.ts): conditions are
 * the form rules' condition groups (AND / OR, one nested level) judged by
 * the same evaluator, values are the same templates ({{var.x}},
 * {{event.row.id}}) and expressions ({{= … }}, lib/forms/label-field.ts).
 *
 * Stored on a page's layout (`layout.rules`, page rules) and on the app
 * (`settings.rules`, app rules — they run on every page). Every id-bearing
 * slot uses the reference walker's key names (lib/apps/references.ts).
 *
 * Triggers (`RULE_TRIGGERS`) carry a payload read as {{event.*}}:
 *   page_loaded        event.page
 *   page_refreshed     event.page, event.at (the app header's Refresh: after every widget on the page read again)
 *   variable_changed   event.name, event.value, event.previous (when.variable: "var.x" / "param.x")
 *   filter_changed     event.filter, event.value, event.previous
 *   button_click       event.index, event.label (when.widget, when.button)
 *   row_click          event.value, event.row.<column> (event.row.id), event.label, event.column / event.cell (grids, tables)
 *   card_click         event.value, event.card.id / key / title / subtitle / description / image / badge / footer,
 *                      event.card.<key> and <field>_text, event.row.<column> (lib/apps/card-click.ts)
 *   segment_click      event.value, event.label, event.count, event.series, event.group_by, event.interval (charts), event.row_key / event.column_key (pivot, heatmap)
 *   tab_changed        event.tab, event.label
 *   form_submitted     event.form_id, event.submission_id, event.values.<field> (when.form_id)
 *   panel_closed       event.kind, event.id
 *   timer              event.at (when.interval_s ≥ 30, only while the page is visible)
 *   reference_returned event.reference_id, event.result (after a "Call an API reference" action)
 *   reply_sent         event.index (0 Send, 1–3 its extra actions), event.label, event.reply.text / html / files
 *                      (a conversation widget's reply box — lib/apps/conversation-reply.ts; when.button picks the variant)
 *   run_finished       event.run_id, event.status, event.ok, event.message, event.error, event.result.<variable>,
 *                      event.widget / event.index / event.label (the button, row action or reply that started it), event.rule
 *                      (a background run started by this page ended — lib/apps/optimistic.ts; when.widget / when.button narrow it)
 *   component_event    event.name, event.detail(.<key>), event.value (a Custom component widget raised a declared
 *                      event through its sandboxed bridge — lib/apps/custom-component.ts; when.widget / when.event narrow it)
 *
 * Controls (R1): an Input widget is bound to a variable; set_control fills
 * an Input (its variable), a Heading or Rich text widget (its text);
 * read_control returns a control's value (Input, Heading / Rich text, the
 * last clicked row / card / segment / tab of a widget) for its output.
 *
 * Actions (`ACTION_TYPES`) run in order; each may store its result in a
 * variable (`result_var`), and later actions read the previous result as
 * {{result}} and every result as {{results.<n>}}. Browser actions run in the
 * page runtime; SERVER actions (call_reference, table_lookup, table_create,
 * table_update, start_workflow) go through one audited, rate-limited
 * endpoint (POST /api/v1/apps/{id}/actions — lib/services/app-rule-actions.ts),
 * which reads the action from the SAVED app by rule id and path and takes
 * only the values of its declared template slots from the browser
 * (`serverSlots`).
 *
 * Errors: per action `on_error` — stop (default: the rule stops), continue,
 * or run (the rule's `on_error_actions`, then stop); {{error.message}}.
 * Cascades (a variable change firing a rule that changes another…) nest at
 * most APP_RULE_LIMITS.chain deep.
 */

export const APP_RULE_LIMITS = { rules: 50, actions: 20, nested: 10, values: 10, chain: LABEL_LIMITS.chain, timerMin: 30, timerMax: 3600, timers: 5, conditions: 20, debug: 60 } as const

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Must be a UUID')
const slug = z.string().regex(/^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/)
const widgetId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/i)
const filterId = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)
const varName = z.string().regex(VAR_NAME_RE, 'A variable name')
/** A value: text with {{placeholders}}, or an expression {{= … }}. */
const tpl = z.string().max(2000)
const tplMap = (max: number) => z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/), tpl).refine((r) => Object.keys(r).length <= max, `At most ${max} values`)

/* ── Triggers ────────────────────────────────────────────────────────── */

export const RULE_TRIGGERS = [
  'page_loaded', 'variable_changed', 'filter_changed', 'button_click', 'row_click', 'card_click', 'segment_click', 'tab_changed',
  'form_submitted', 'panel_closed', 'timer', 'reference_returned', 'row_action', 'reply_sent', 'page_refreshed', 'run_finished',
  'component_event',
] as const
export type RuleTrigger = (typeof RULE_TRIGGERS)[number]
export const TRIGGER_LABELS: Record<RuleTrigger, string> = {
  page_loaded: 'Page loaded', variable_changed: 'Parameter or variable changes', filter_changed: 'Filter changed', button_click: 'Button clicked',
  row_click: 'List / grid row clicked', card_click: 'Card clicked', segment_click: 'Chart segment clicked', tab_changed: 'Tab changed',
  form_submitted: 'Form submitted', panel_closed: 'Panel closed', timer: 'Timer (every …)', reference_returned: 'API reference returned',
  row_action: 'Grid row action (each selected row)',
  reply_sent: 'Conversation reply sent',
  page_refreshed: 'Page refreshed (Refresh button)',
  run_finished: 'Background run finished',
  component_event: 'Custom component event',
}
/** What each trigger carries as {{event.*}} (builder hints, docs). */
export const TRIGGER_PAYLOAD: Record<RuleTrigger, string[]> = {
  page_loaded: ['event.page'], variable_changed: ['event.name', 'event.value', 'event.previous'], filter_changed: ['event.filter', 'event.value', 'event.previous'],
  button_click: ['event.widget', 'event.index', 'event.label'], row_click: ['event.widget', 'event.value', 'event.row.id', 'event.row.<column>', 'event.label', 'event.column', 'event.cell', 'event.count'],
  card_click: ['event.widget', 'event.value', 'event.card.id', 'event.card.key', 'event.card.title', 'event.card.subtitle', 'event.card.description', 'event.card.image', 'event.card.badge', 'event.card.footer', 'event.card.<key>', 'event.card.<field>_text', 'event.row.id', 'event.row.<column>', 'event.label'], segment_click: ['event.widget', 'event.value', 'event.label', 'event.count', 'event.series', 'event.group_by', 'event.interval', 'event.row_key', 'event.column_key'], tab_changed: ['event.widget', 'event.tab', 'event.label'],
  form_submitted: ['event.form_id', 'event.submission_id', 'event.values.<field>'], panel_closed: ['event.kind', 'event.id'], timer: ['event.at'],
  reference_returned: ['event.reference_id', 'event.result'],
  row_action: ['event.widget', 'event.index', 'event.label', 'event.value', 'event.row.id', 'event.row.<column>', 'event.count', 'event.position', 'event.selected.ids', 'event.selected.rows', 'event.selected.count'],
  reply_sent: ['event.widget', 'event.index', 'event.label', 'event.reply.text', 'event.reply.html', 'event.reply.files'],
  page_refreshed: ['event.page', 'event.at'],
  run_finished: ['event.run_id', 'event.status', 'event.ok', 'event.message', 'event.error', 'event.result.<variable>', 'event.widget', 'event.index', 'event.label', 'event.rule'],
  component_event: ['event.widget', 'event.name', 'event.value', 'event.detail', 'event.detail.<key>'],
}

export const triggerSchema = z.object({
  type: z.enum(RULE_TRIGGERS),
  /** button / row / card / segment / tab / form widget: only this widget (empty: any). */
  widget: widgetId.nullable().optional(),
  /** button_click: only this button (index in the widget's buttons / tiles); row_action: only this grid row action; reply_sent: 0 Send, 1–3 its extra actions. */
  button: z.number().int().min(0).max(23).nullable().optional(),
  /** variable_changed: "var.<name>" or "param.<name>". */
  variable: z.string().regex(/^(var|param)\.[A-Za-z_][A-Za-z0-9_]{0,39}$/).nullable().optional(),
  /** filter_changed: only this filter. */
  filter: filterId.nullable().optional(),
  /** form_submitted: only this form (any form the app opened, in any mode). */
  form_id: uuid.nullable().optional(),
  /** reference_returned: only this API reference. */
  reference_id: uuid.nullable().optional(),
  /** timer: every N seconds (30–3600), only while the page is visible. */
  interval_s: z.number().int().min(APP_RULE_LIMITS.timerMin).max(APP_RULE_LIMITS.timerMax).nullable().optional(),
  /** component_event: only this event name (one the component declares; empty: any). */
  event: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/).nullable().optional(),
}).strict()
export type RuleTriggerConfig = z.output<typeof triggerSchema>

/* ── Conditions (the form rules' condition groups) ───────────────────── */

const conditionSchema = z.object({ column: z.string().min(1).max(600), operator: z.enum(DATA_TABLE_OPERATORS as [string, ...string[]]), value: tpl.optional() }).strict()
const innerGroup = z.object({ match: z.enum(['all', 'any']), conditions: z.array(conditionSchema).max(APP_RULE_LIMITS.conditions) }).strict()
export const conditionGroupSchema = z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(z.union([conditionSchema, innerGroup])).max(APP_RULE_LIMITS.conditions) }).strict()

/* ── Actions ─────────────────────────────────────────────────────────── */

export const ON_ERROR = ['stop', 'continue', 'run'] as const
export const MESSAGE_DISPLAYS = ['toast', 'banner', 'dialog'] as const
export type MessageDisplay = (typeof MESSAGE_DISPLAYS)[number]
/** A path into a result: data.customer, items[0].name (as results_path). */
const resultPath = z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/, 'A path like data.customer or items[0].name')
const columnKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/, 'A column name: letters, numbers and _')
export const OUTPUT_MODES = ['replace', 'append'] as const
export const MAX_OUTPUT_COLUMNS = 40
/**
 * Where an action's result goes (R1): a variable, optionally only part of
 * the result (`path`), and for a list the columns to keep, each from a path
 * in the item ({ name: "customer.name", total: "amount" }) — a list
 * variable of rows; for one object, a record of those columns. `append`
 * adds the rows to the list variable's current rows. Server actions apply
 * path and columns on the server, from the saved rule.
 */
export const ruleOutputSchema = z.object({
  var: varName,
  path: resultPath.nullable().optional(),
  columns: z.record(columnKey, resultPath).refine((r) => Object.keys(r).length <= MAX_OUTPUT_COLUMNS, `At most ${MAX_OUTPUT_COLUMNS} columns`).nullable().optional(),
  mode: z.enum(OUTPUT_MODES).optional(),
}).strict()
export type RuleOutput = z.output<typeof ruleOutputSchema>

/** Where an action's result goes: `output`, else the older `result_var` (read as output { var }), else nowhere. */
export function outputOf(a: { output?: RuleOutput | null; result_var?: string | null }): RuleOutput | null {
  if (a.output?.var) return a.output
  return a.result_var ? { var: a.result_var } : null
}

/** Does the output keep only part of the result (path / columns) — applied on the server for server actions. */
export function outputProjects(o: RuleOutput | null | undefined): boolean {
  return !!o && (!!o.path || !!(o.columns && Object.keys(o.columns).length))
}

/**
 * An action's result → what its output stores (pure): the part at `path`,
 * a list of rows of the picked `columns` (or one record of them), and in
 * `append` mode the variable's current rows first (at most 200 rows).
 * `projected`: the server already applied path and columns (server actions).
 */
export function mapRuleOutput(result: unknown, output: RuleOutput, opts: { current?: unknown; projected?: boolean } = {}): unknown {
  let value = opts.projected ? result : projectResult(result, output.path, output.columns)
  if (output.mode === 'append') {
    const base = Array.isArray(opts.current) ? opts.current : opts.current === null || opts.current === undefined || opts.current === '' ? [] : [opts.current]
    const add = Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]
    value = [...base, ...add].slice(-200)
  }
  return value
}

/**
 * An action with its output set (the designer's one writer of the new
 * shape): `output` as given (empty path / columns / replace mode left out);
 * a plain "store it in x" also keeps `result_var` so a version that only
 * reads result_var still stores it. `null` clears both.
 */
export function setActionOutput<T extends { output?: RuleOutput | null; result_var?: string | null }>(a: T, next: RuleOutput | null): T {
  const { output: _o, result_var: _r, ...rest } = a
  void _o; void _r
  if (!next?.var) return rest as T
  const columns = next.columns && Object.keys(next.columns).length ? next.columns : null
  const clean: RuleOutput = { var: next.var, ...(next.path ? { path: next.path } : {}), ...(columns ? { columns } : {}), ...(next.mode === 'append' ? { mode: 'append' as const } : {}) }
  return { ...rest, output: clean, ...(outputProjects(clean) || clean.mode ? {} : { result_var: clean.var }) } as T
}

/** A server action's result with its output's path and columns applied (on the server, from the SAVED rule): fields it didn't pick never reach the browser. */
export function projectServerResult(action: { output?: RuleOutput | null; result_var?: string | null }, result: unknown): unknown {
  const o = outputOf(action)
  return o && outputProjects(o) ? projectResult(result, o.path, o.columns) : result
}

/** Instant feedback of a write (lib/apps/optimistic.ts): changes shown at once (rolled back when it fails) and the toast shown while it runs. */
const instant = {
  optimistic: optimisticSchema.nullable().optional(),
  pending_message: tpl.nullable().optional(),
}

const common = {
  /** stop: the rule stops (default); continue: go on; run: the rule's on-error actions, then stop. */
  on_error: z.enum(ON_ERROR).optional(),
  /** Store this action's result in a variable (declared on the page or the app). Older form of `output: { var }` — still read. */
  result_var: varName.nullable().optional(),
  /** Store this action's result (or part of it, or columns of a list) in a variable (R1). Wins over result_var. */
  output: ruleOutputSchema.nullable().optional(),
  note: z.string().max(200).nullable().optional(),
  /**
   * Run this action only when these conditions hold (judged when it is
   * reached, so they can read the previous action's {{result.*}}): e.g. a
   * confirm when result.result_code equals over_capacity. Skipped otherwise.
   */
  when: conditionGroupSchema.nullable().optional(),
}

export const openTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('form'), form_id: uuid, params: paramMapSchema }).strict(),
  z.object({ kind: z.literal('page'), page_slug: slug, params: paramMapSchema, filters: tplMap(8).optional(), /** A page of another app (its slug). */ app: slug.optional() }).strict(),
  z.object({ kind: z.literal('report'), report_id: uuid }).strict(),
  z.object({ kind: z.literal('record'), table_id: uuid, row_id: tpl.nullable().optional() }).strict(),
  z.object({ kind: z.literal('workflow'), workflow_id: uuid }).strict(),
  z.object({ kind: z.literal('url'), url: tpl }).strict(),
])
export type OpenTargetConfig = z.output<typeof openTargetSchema>

const leafActions = [
  z.object({ type: z.literal('set_variable'), ...common, values: z.array(z.object({ name: varName, value: tpl }).strict()).min(1).max(APP_RULE_LIMITS.values) }).strict(),
  z.object({ type: z.literal('set_filter'), ...common, filter: filterId, value: tpl }).strict(),
  z.object({ type: z.literal('clear_filters'), ...common, filters: z.array(filterId).max(8).default([]) }).strict(),
  z.object({ type: z.literal('open_target'), ...common, target: openTargetSchema, open_mode: openModeSchema.nullable().optional(), title: tpl.nullable().optional() }).strict(),
  z.object({ type: z.literal('close_panel'), ...common, all: z.boolean().default(false) }).strict(),
  z.object({ type: z.literal('navigate'), ...common, page_slug: slug, params: paramMapSchema, filters: tplMap(8).optional(), /** A page of another app (its slug), opened with the viewer's own access. */ app: slug.optional() }).strict(),
  z.object({ type: z.literal('refresh'), ...common, widgets: z.array(widgetId).max(60).default([]) }).strict(),
  z.object({ type: z.literal('set_visibility'), ...common, widgets: z.array(widgetId).min(1).max(60), visible: z.enum(['show', 'hide', 'toggle']) }).strict(),
  z.object({ type: z.literal('set_enabled'), ...common, widget: widgetId, button: z.number().int().min(0).max(23).nullable().optional(), enabled: z.boolean() }).strict(),
  z.object({
    type: z.literal('message'), ...common, text: tpl.min(1), tone: z.enum(['info', 'success', 'warning', 'danger']).default('info'),
    /** toast (default): a short note at the bottom; banner: a strip at the top of the page until dismissed; dialog: a box with OK. */
    display: z.enum(MESSAGE_DISPLAYS).optional(),
    /** Banner / dialog heading (templates). */
    title: tpl.nullable().optional(),
  }).strict(),
  /** Put a value into a control: an Input widget (its variable), a Heading / Rich text widget (its text), or a page filter widget. */
  z.object({ type: z.literal('set_control'), ...common, widget: widgetId, value: tpl }).strict(),
  /** Read a control's current value (an Input widget's value, a Heading / Rich text widget's text, the last clicked value of a list or chart) — store it with output. */
  z.object({ type: z.literal('read_control'), ...common, widget: widgetId }).strict(),
  z.object({
    type: z.literal('call_reference'), ...common, reference_id: uuid,
    /** Declared reference inputs only: { input name → value template }. */
    inputs: tplMap(20).default({}),
    /** Path to the part of the response to keep (e.g. data.customer). */
    results_path: z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/).nullable().optional(),
    /** A designer with Manage references lets app viewers without integration access run it (audited). */
    allow_viewers: z.boolean().default(false),
  }).strict(),
  z.object({ type: z.literal('table_lookup'), ...common, table_id: uuid, row_id: tpl.nullable().optional(), filter: conditionGroupSchema.nullable().optional(), limit: z.number().int().min(1).max(50).default(1) }).strict(),
  z.object({ type: z.literal('table_create'), ...common, table_id: uuid, values: tplMap(50).default({}), ...instant }).strict(),
  z.object({ type: z.literal('table_update'), ...common, table_id: uuid, row_id: tpl.min(1), values: tplMap(50).default({}), ...instant }).strict(),
  z.object({
    type: z.literal('start_workflow'), ...common, workflow_id: uuid, inputs: tplMap(30).default({}),
    /** Wait for the run (bounded) and return its status and `result_variables` as the result ({{result.<name>}}), to branch on. Default: queued, at once. */
    wait: z.boolean().optional(),
    /** With wait or run background: the run variables returned (others never reach the browser). */
    result_variables: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)).max(10).optional(),
    /**
     * background: the server starts the run and answers at once (a signed run
     * ticket); the rest of the rule runs when the run ends, with this action's
     * result being the finished run's ({{results.<n>.status}}, result variables).
     * The page stays usable meanwhile; the outcome also shows after navigating
     * away (the action tray) and raises "Background run finished".
     */
    run: z.enum(RUN_MODES).optional(),
    ...instant,
  }).strict(),
  /**
   * Act on an open workflow task (lib/tasks/task-action-config.ts): complete it with an outcome and mapped
   * field values, claim it, or reassign it — found by workflow + step + the record's run variable, or by a
   * task id. Runs as the viewer through the task screen's service and authorisation (lib/services/workflow-task-actions.ts).
   */
  z.object({ type: z.literal('task_action'), ...common, ...taskActionShape }).strict(),
  /** The built-in "UserTasks instance" source: read a record or a list (instance admins only; others get an access message). */
  z.object({ type: z.literal('instance_read'), ...common, dataset: z.enum(INSTANCE_DATASETS), params: tplMap(10).default({}) }).strict(),
  /** An instance admin's on-behalf action (instance admins only; needs a reason; audited in both trails). */
  z.object({ type: z.literal('instance_action'), ...common, action: z.enum(INSTANCE_ACTIONS), inputs: tplMap(10).default({}) }).strict(),
  z.object({ type: z.literal('copy'), ...common, text: tpl.min(1) }).strict(),
  /** Ask for values in a small dialog: each field's value goes into the (page / app) variable of its name; Cancel stops the rule. */
  z.object({ type: z.literal('prompt'), ...common, ...promptSchema.shape }).strict(),
  z.object({ type: z.literal('download_report'), ...common, report_id: uuid }).strict(),
  /**
   * Show a run's one-time secret (lib/services/workflow-run-secrets.ts) in a
   * dialog with Copy, once: from a button's on_result reveal (the run started
   * by the button). The value is never a rule result, a debug entry, a toast
   * or a variable.
   */
  z.object({ type: z.literal('reveal_secret'), ...common, run_id: tpl.min(1), variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), title: tpl.default('Copy it now'), message: tpl.default(''), snippet: z.string().max(400).nullable().optional(), copy_label: z.string().max(40).nullable().optional() }).strict(),
  /** Placeholder the server sends instead of an action this viewer can't use (positions are kept); does nothing. */
  z.object({ type: z.literal('noop'), ...common }).strict(),
] as const

export const leafActionSchema = z.discriminatedUnion('type', [...leafActions])
export const confirmActionSchema = z.object({
  type: z.literal('confirm'), ...common,
  title: tpl.min(1), message: tpl.default(''), confirm_label: z.string().max(40).nullable().optional(),
  then: z.array(leafActionSchema).max(APP_RULE_LIMITS.nested).default([]),
  else: z.array(leafActionSchema).max(APP_RULE_LIMITS.nested).default([]),
}).strict()
export const ruleActionSchema = z.discriminatedUnion('type', [...leafActions, confirmActionSchema])
export type RuleAction = z.output<typeof ruleActionSchema>
export type LeafAction = z.output<typeof leafActionSchema>
export type RuleActionType = RuleAction['type']

export const ACTION_TYPES: RuleActionType[] = ['set_variable', 'set_control', 'read_control', 'set_filter', 'clear_filters', 'open_target', 'close_panel', 'navigate', 'refresh', 'set_visibility', 'set_enabled', 'message', 'confirm', 'prompt', 'call_reference', 'table_lookup', 'table_create', 'table_update', 'start_workflow', 'task_action', 'instance_read', 'instance_action', 'copy', 'download_report']
export const ACTION_LABELS: Record<RuleActionType, string> = {
  set_variable: 'Set variable(s)', set_filter: 'Set a page filter', clear_filters: 'Clear filters', open_target: 'Open (form, page, report, record, workflow, URL)',
  close_panel: 'Close panel', navigate: 'Go to page', refresh: 'Refresh widgets', set_visibility: 'Show / hide widgets', set_enabled: 'Enable / disable a button',
  message: 'Show a message (toast, banner or dialog)', confirm: 'Ask to confirm (then / otherwise)', prompt: 'Ask for values (a small dialog)', call_reference: 'Call an API reference', table_lookup: 'Look up data table rows',
  set_control: 'Set a control’s value', read_control: 'Read a control’s value',
  table_create: 'Create a data table row', table_update: 'Update a data table row', start_workflow: 'Start a workflow', task_action: 'Act on a workflow task (complete, claim, reassign)', instance_read: 'Read UserTasks instance data (instance admins)', instance_action: 'Act on a workspace’s behalf (instance admins)', copy: 'Copy to clipboard', download_report: 'Download report (CSV)', reveal_secret: 'Reveal a one-time secret from the run',
  noop: 'Not available',
}
export const ACTION_GROUPS: Array<{ label: string; types: RuleActionType[] }> = [
  { label: 'Tell or ask the person', types: ['message', 'confirm', 'prompt'] },
  { label: 'Values & controls', types: ['set_variable', 'set_control', 'read_control', 'set_filter', 'clear_filters'] },
  { label: 'Open & navigate', types: ['open_target', 'close_panel', 'navigate'] },
  { label: 'Page', types: ['refresh', 'set_visibility', 'set_enabled', 'copy', 'download_report'] },
  { label: 'Data & integrations (server)', types: ['call_reference', 'table_lookup', 'table_create', 'table_update'] },
  { label: 'Workflow (server)', types: ['start_workflow', 'task_action'] },
  { label: 'UserTasks instance (instance admins)', types: ['instance_read', 'instance_action'] },
]
export const SERVER_ACTIONS: ReadonlySet<RuleActionType> = new Set(['call_reference', 'table_lookup', 'table_create', 'table_update', 'start_workflow', 'task_action', 'instance_read', 'instance_action'])
export const isServerAction = (a: { type: string }) => SERVER_ACTIONS.has(a.type as RuleActionType)
/** Actions that change data or start work: contributors and editors only (viewers are read-only). */
export const WRITE_ACTIONS: ReadonlySet<RuleActionType> = new Set(['table_create', 'table_update', 'start_workflow', 'task_action', 'instance_action'])

export const appRuleSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/),
  name: z.string().trim().max(80).nullable().optional(),
  description: z.string().trim().max(2000).nullable().optional(),
  enabled: z.boolean().default(true),
  when: triggerSchema,
  if: conditionGroupSchema.nullable().optional(),
  then: z.array(ruleActionSchema).max(APP_RULE_LIMITS.actions).default([]),
  /** Run when an action with on_error "run" fails. */
  on_error_actions: z.array(leafActionSchema).max(APP_RULE_LIMITS.nested).default([]),
}).strict()
export type AppRule = z.output<typeof appRuleSchema>
export type AppRuleInput = z.input<typeof appRuleSchema>

export const rulesSchema = z.array(appRuleSchema).max(APP_RULE_LIMITS.rules).superRefine((list, ctx) => {
  const seen = new Set<string>()
  for (const r of list) { if (seen.has(r.id)) ctx.addIssue({ code: 'custom', message: `Rule id ${r.id} appears more than once` }); seen.add(r.id) }
})

/** A stored rule that could not be read (saved by a newer version, or damaged) — reported, never silently lost. */
export interface UnreadableRule { index: number; id: string | null; name: string | null; reason: string }

/**
 * Stored rules → the valid ones, and the ones that could not be read with
 * why (a rule saved by a newer version with keys this one doesn't know, a
 * duplicate id, entries past the limit). Never throws.
 */
export function readRules(raw: unknown): { rules: AppRule[]; unreadable: UnreadableRule[] } {
  if (raw === undefined || raw === null) return { rules: [], unreadable: [] }
  if (!Array.isArray(raw)) return { rules: [], unreadable: [{ index: 0, id: null, name: null, reason: 'The stored rules are not a list' }] }
  const seen = new Set<string>()
  const rules: AppRule[] = []
  const unreadable: UnreadableRule[] = []
  raw.forEach((entry, index) => {
    const o = entry && typeof entry === 'object' ? entry as { id?: unknown; name?: unknown } : {}
    const id = typeof o.id === 'string' ? o.id.slice(0, 40) : null
    const name = typeof o.name === 'string' ? o.name.slice(0, 80) : null
    if (index >= APP_RULE_LIMITS.rules) { unreadable.push({ index, id, name, reason: `More than ${APP_RULE_LIMITS.rules} rules` }); return }
    const parsed = appRuleSchema.safeParse(entry)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const where = issue?.path.length ? `${issue.path.join('.')}: ` : ''
      const unknown = issue?.code === 'unrecognized_keys' ? `unknown setting ${(issue as { keys?: string[] }).keys?.map((k) => `“${k}”`).join(', ')} (saved by a newer version?)` : issue?.message ?? 'not a rule'
      unreadable.push({ index, id, name, reason: `${where}${unknown}` })
      return
    }
    if (seen.has(parsed.data.id)) { unreadable.push({ index, id, name, reason: `Rule id ${parsed.data.id} appears more than once` }); return }
    seen.add(parsed.data.id)
    rules.push(parsed.data)
  })
  return { rules, unreadable }
}

/** Rules that could not be read, as one line each ("rule_3 (Row clicked): then.0: …"). */
export function describeUnreadable(list: readonly UnreadableRule[]): string[] {
  return list.map((u) => `${u.id ?? `Rule ${u.index + 1}`}${u.name ? ` (${u.name})` : ''}: ${u.reason}`)
}

/**
 * Stored rules → the valid ones. Rules that can't be read are left out —
 * never silently: `onUnreadable` gets them (editors see them in the Rules
 * dialog; apps_get reports them), else they are logged.
 */
export function normaliseRules(raw: unknown, onUnreadable?: (list: UnreadableRule[]) => void): AppRule[] {
  const { rules, unreadable } = readRules(raw)
  if (unreadable.length) {
    if (onUnreadable) onUnreadable(unreadable)
    else if (typeof console !== 'undefined' && process.env.NODE_ENV !== 'test') console.warn(`[apps] ${unreadable.length} rule(s) could not be read and were left out: ${describeUnreadable(unreadable).join('; ')}`)
  }
  return rules
}

export function newRuleId(taken: Iterable<string> = []): string {
  const used = new Set(taken)
  for (let i = 1; i < 1000; i++) if (!used.has(`rule_${i}`)) return `rule_${i}`
  return `rule_${Date.now().toString(36)}`
}

/* ── Addressing actions (server endpoint) ────────────────────────────── */

/** An action's place in a rule: "then.3", "then.2.then.0", "then.2.else.1", "on_error.0". */
export const ACTION_PATH_RE = /^(then\.\d{1,2}(\.(then|else)\.\d{1,2})?|on_error\.\d{1,2})$/

export function actionAt(rule: AppRule, path: string): RuleAction | null {
  if (!ACTION_PATH_RE.test(path)) return null
  const parts = path.split('.')
  if (parts[0] === 'on_error') return rule.on_error_actions[Number(parts[1])] ?? null
  const top = rule.then[Number(parts[1])]
  if (!top) return null
  if (parts.length === 2) return top
  if (top.type !== 'confirm') return null
  return (parts[2] === 'then' ? top.then : top.else)[Number(parts[3])] ?? null
}

/** Every action of a rule with its path. */
export function ruleActions(rule: AppRule): Array<{ path: string; action: RuleAction }> {
  const out: Array<{ path: string; action: RuleAction }> = []
  rule.then.forEach((a, i) => {
    out.push({ path: `then.${i}`, action: a })
    if (a.type === 'confirm') {
      a.then.forEach((b, j) => out.push({ path: `then.${i}.then.${j}`, action: b }))
      a.else.forEach((b, j) => out.push({ path: `then.${i}.else.${j}`, action: b }))
    }
  })
  rule.on_error_actions.forEach((a, i) => out.push({ path: `on_error.${i}`, action: a }))
  return out
}

/**
 * A server action's template slots: the only values the browser resolves
 * and sends (the server takes nothing else from the request). Condition
 * values of a lookup filter are addressed by position ("filter.0",
 * "filter.1.0").
 */
export function serverSlots(action: RuleAction): Array<{ slot: string; template: string }> {
  const out: Array<{ slot: string; template: string }> = []
  const map = (prefix: string, m: Record<string, string> | undefined) => { for (const [k, v] of Object.entries(m ?? {})) out.push({ slot: `${prefix}.${k}`, template: v }) }
  switch (action.type) {
    case 'call_reference': map('inputs', action.inputs); break
    case 'start_workflow': map('inputs', action.inputs); break
    case 'task_action': out.push(...taskActionSlots(action)); break
    case 'instance_read': map('params', action.params); break
    case 'instance_action': map('inputs', action.inputs); break
    case 'table_create': map('values', action.values); break
    case 'table_update': out.push({ slot: 'row_id', template: action.row_id }); map('values', action.values); break
    case 'table_lookup':
      if (action.row_id) out.push({ slot: 'row_id', template: action.row_id })
      action.filter?.conditions.forEach((c, i) => {
        if (isConditionGroup(c as DataTableCondition | DataTableConditionGroup)) (c as DataTableConditionGroup).conditions.forEach((d, j) => { if ((d as DataTableCondition).value !== undefined) out.push({ slot: `filter.${i}.${j}`, template: (d as DataTableCondition).value! }) })
        else if ((c as DataTableCondition).value !== undefined) out.push({ slot: `filter.${i}`, template: (c as DataTableCondition).value! })
      })
      break
    default: break
  }
  return out
}

/**
 * The slot values for a request: each template resolved, as text (objects as
 * JSON) — ≤ 2000 chars, except a slot that is exactly {{prompt.<field>}} or
 * carries a bulk action's selected rows: the server caps those by the saved
 * prompt's max_length / rich text room (lib/services/app-rule-actions.ts),
 * so the browser must not cut them shorter first.
 */
export function resolveSlots(action: RuleAction, scope: AppScope): Record<string, string> {
  const out: Record<string, string> = {}
  for (const { slot, template } of serverSlots(action)) {
    const v = resolveTemplate(template, scope)
    const long = /^\{\{\s*prompt\.[A-Za-z_][A-Za-z0-9_]*\s*\}\}$/.test(template.trim()) || /event\.selected\.(ids|rows)/.test(template)
    out[slot] = (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)).slice(0, long ? 200_000 : 2000)
  }
  return out
}

/* ── Matching ────────────────────────────────────────────────────────── */

export interface RuleEvent {
  type: RuleTrigger
  widget?: string | null
  button?: number | null
  /** variable_changed: "var.x" / "param.x". */
  variable?: string | null
  filter?: string | null
  form_id?: string | null
  reference_id?: string | null
  /** A click from a widget that raises it for rules naming it only (F6): rules on "any widget" don't run. */
  named?: boolean
  /**
   * Values a widget already collected inline (a conversation reply box): a
   * "prompt" action whose every field is named here takes them instead of
   * opening its dialog. The server still checks them as prompt values.
   */
  answers?: Record<string, string>
  /** One key per user action (a reply's Send): server actions send `<key>-<path>` as their idempotency key, so a repeat replays. */
  key?: string
  /** component_event: the event's name. */
  event?: string | null
  /** {{event.*}} */
  payload: Record<string, unknown>
}

/** How a rule run for an event ended (runRules' `outcomes`): ok, stopped (a prompt / confirm cancelled), or an action failed. */
export interface RuleOutcome {
  rule: string
  outcome: 'ok' | 'stop' | 'error'
  error?: string
  /** Each top-level action's result, by index ({{results.<n>}}). */
  results: unknown[]
  /**
   * A background run (start_workflow run "background") detached the rest of
   * the rule: resolves with how the rule ended once the run finished and the
   * rest ran (results then hold the finished run's result).
   */
  settled?: Promise<RuleOutcome>
}

/** Settles an action's optimistic changes (env.optimistic). */
export interface OptimisticHandle {
  /** It worked: reconcile (the target widgets read fresh). */
  done: () => void
  /** It failed: roll back, with the reason in a toast. */
  fail: (message: string) => void
}

/** Is this server result a background start (a ticket to wait on)? */
export const isBackgroundStart = (r: unknown): r is { background: true; ticket: string; run_id?: string | null; job_id?: string | null } =>
  !!r && typeof r === 'object' && (r as { background?: unknown }).background === true && typeof (r as { ticket?: unknown }).ticket === 'string'

export function ruleMatches(rule: AppRule, e: RuleEvent): boolean {
  if (!rule.enabled || rule.when.type !== e.type) return false
  const w = rule.when
  if (w.widget && e.widget !== w.widget) return false
  if (e.named && !w.widget) return false
  if ((e.type === 'button_click' || e.type === 'row_action' || e.type === 'reply_sent' || e.type === 'run_finished') && w.button !== null && w.button !== undefined && e.button !== w.button) return false
  if (e.type === 'variable_changed' && w.variable && e.variable !== w.variable) return false
  if (e.type === 'filter_changed' && w.filter && e.filter !== w.filter) return false
  if (e.type === 'form_submitted' && w.form_id && e.form_id !== w.form_id) return false
  if (e.type === 'reference_returned' && w.reference_id && e.reference_id !== w.reference_id) return false
  if (e.type === 'component_event' && w.event && e.event !== w.event) return false
  return true
}

/** Does any rule listen to this trigger (for this widget)? Widgets raise click events only when something listens; `named`: only rules that name the widget. */
export function listens(rules: readonly AppRule[], type: RuleTrigger, widget?: string | null, named = false): boolean {
  if (named) return !!widget && rules.some((r) => r.enabled && r.when.type === type && r.when.widget === widget)
  return rules.some((r) => r.enabled && r.when.type === type && (!r.when.widget || !widget || r.when.widget === widget))
}

/**
 * The record keys rules read from a widget's click: {{event.row.x}} /
 * {{event.card.x}} in any text of a rule on that trigger (for that widget or
 * any widget), and form parameters taken from the event ({ from: "event",
 * key: "row.x" | "x" }). API reference cards send these keys besides their
 * template's (lib/services/app-card-sources.ts), so a rule can use a column
 * the card doesn't show.
 */
export function eventKeysRead(rules: readonly AppRule[], type: RuleTrigger, widget: string): string[] {
  const keys = new Set<string>()
  const SKIP = new Set(['id', 'key', 'title', 'subtitle', 'description', 'image', 'badge', 'footer', 'value', 'label', 'widget'])
  const add = (k: string) => { const top = k.split('.')[0]; if (top && !SKIP.has(top) && /^[A-Za-z0-9_-]{1,80}$/.test(top)) keys.add(top) }
  for (const r of rules) {
    if (r.when.type !== type || (r.when.widget && r.when.widget !== widget)) continue
    const text = JSON.stringify(r)
    for (const m of text.matchAll(/event\.(?:row|card)\.([A-Za-z0-9_.-]+)/g)) add(m[1])
    const walk = (o: unknown): void => {
      if (!o || typeof o !== 'object') return
      if (Array.isArray(o)) { o.forEach(walk); return }
      const rec = o as Record<string, unknown>
      if (rec.from === 'event' && typeof rec.key === 'string') add(rec.key.replace(/^(row|card)\./, ''))
      Object.values(rec).forEach(walk)
    }
    walk(r.then)
    if (keys.size >= 80) break
  }
  return [...keys].slice(0, 80)
}

/** Timer rules (bounded: at most APP_RULE_LIMITS.timers per page, each ≥ 30 s). */
export function timerRules(rules: readonly AppRule[]): Array<{ rule: AppRule; ms: number }> {
  return rules.filter((r) => r.enabled && r.when.type === 'timer').slice(0, APP_RULE_LIMITS.timers)
    .map((rule) => ({ rule, ms: Math.max(APP_RULE_LIMITS.timerMin, rule.when.interval_s ?? 60) * 1000 }))
}

/** A condition's evaluation, for the debug panel. */
export function explainConditions(group: AppRule['if'], scope: AppScope): Array<{ subject: string; operator: string; left: unknown; right: unknown; met: boolean }> {
  if (!group) return []
  const rs = ruleScopeOf(scope)
  const flat: DataTableCondition[] = []
  // Groups at any depth (derived rules nest one more level: lib/apps/optimistic.ts explicitResultCondition).
  const walk = (list: ReadonlyArray<DataTableCondition | DataTableConditionGroup>) => { for (const c of list) { if (isConditionGroup(c)) walk(c.conditions as never); else flat.push(c) } }
  walk(group.conditions as never)
  return flat.map((c) => ({
    subject: c.column, operator: c.operator, left: ruleValue(c.column, rs), right: c.value !== undefined ? resolveTemplate(c.value, scope) : null,
    met: ruleConditionsMet({ match: 'all', conditions: [c] }, rs),
  }))
}

export function conditionsMet(group: AppRule['if'], scope: AppScope): boolean {
  return ruleConditionsMet((group ?? undefined) as DataTableConditionGroup | undefined, ruleScopeOf(scope))
}

/* ── The engine ──────────────────────────────────────────────────────── */

export interface DebugEntry {
  at: string
  depth: number
  kind: 'event' | 'condition' | 'action' | 'error' | 'skipped'
  rule?: string
  path?: string
  text: string
  data?: unknown
}

export interface EngineEnv {
  /** The current scope (params, variables, system variables, filters, widget state). */
  scope: () => AppScope
  /** Set a variable (page first, then app); `changed` when the value differs. Unknown names: { changed: false, error }. */
  setVariable: (name: string, value: unknown) => { changed: boolean; previous?: unknown; error?: string }
  /** A browser action; confirm resolves to true / false. */
  runClient: (action: LeafAction | Extract<RuleAction, { type: 'confirm' }>, scope: AppScope, rule: AppRule) => Promise<unknown>
  /** A server action through the app actions endpoint (`key`: the event's idempotency key, if it has one). */
  runServer: (rule: AppRule, path: string, slots: Record<string, string>, key?: string) => Promise<unknown>
  /** A control widget on the page: its type and, for an Input widget, the variable it is bound to (set_control sets it like set_variable). */
  controlOf?: (widget: string) => { type: string; variable?: string | null } | null
  /** A write's optimistic changes (lib/apps/optimistic.ts): shown at once; the handle confirms or rolls them back. */
  optimistic?: (config: OptimisticConfig, scope: AppScope, rule: AppRule, action: RuleAction, event: RuleEvent) => OptimisticHandle | null
  /** A background start (its ticket) → the finished run's result ({ status, run_id, error, result variables }). */
  awaitRun?: (started: { ticket: string; run_id?: string | null; job_id?: string | null }, info: { rule: AppRule; path: string; action: RuleAction; event: RuleEvent }) => Promise<unknown>
  log?: (entry: DebugEntry) => void
  now?: () => Date
}

export class RuleError extends Error {}

/**
 * Run every matching rule for an event, in order. Variable changes and API
 * results raise their own events (nested runs, bounded by
 * APP_RULE_LIMITS.chain). Never throws; returns the number of rules run.
 * `outcomes` (top level only) receives how each matching rule ended.
 */
export async function runRules(rules: readonly AppRule[], event: RuleEvent, env: EngineEnv, depth = 0, outcomes?: RuleOutcome[]): Promise<number> {
  const log = (e: Omit<DebugEntry, 'at' | 'depth'>) => env.log?.({ at: (env.now?.() ?? new Date()).toISOString(), depth, ...e })
  const matching = rules.filter((r) => ruleMatches(r, event))
  if (!matching.length) return 0
  if (depth >= APP_RULE_LIMITS.chain) {
    log({ kind: 'skipped', text: `Stopped: rules triggering rules more than ${APP_RULE_LIMITS.chain} levels deep (${event.type})` })
    return 0
  }
  log({ kind: 'event', text: `${TRIGGER_LABELS[event.type]}${event.widget ? ` (${event.widget})` : ''}${event.variable ? ` (${event.variable})` : ''}`, data: event.payload })
  let ran = 0
  for (const rule of matching) {
    const base = () => ({ ...env.scope(), event: event.payload })
    const scope0 = base()
    const met = conditionsMet(rule.if, scope0)
    log({ kind: 'condition', rule: rule.id, text: `${rule.name || rule.id}: ${rule.if?.conditions.length ? (met ? 'conditions met' : 'conditions not met') : 'no conditions'}`, data: explainConditions(rule.if, scope0) })
    if (!met) continue
    ran++
    const results: unknown[] = []
    const asked: Record<string, unknown> = {}
    let last: unknown
    let failure: string | undefined
    const nested: RuleEvent[] = []
    let settled: Promise<RuleOutcome> | undefined
    const runList = async (list: readonly RuleAction[], prefix: string, errorScope?: Record<string, unknown>, from = 0): Promise<'ok' | 'stop' | 'error'> => {
      for (const [i, action] of list.entries()) {
        if (i < from) continue
        const path = `${prefix}.${i}`
        const scope: AppScope = { ...base(), prompt: asked, result: last, results, ...(errorScope ? { event: { ...event.payload, error: errorScope } } : {}) }
        if (action.when?.conditions.length && !conditionsMet(action.when, scope)) {
          log({ kind: 'skipped', rule: rule.id, path, text: `${ACTION_LABELS[action.type]}: skipped (its conditions don’t hold)`, data: explainConditions(action.when, scope) })
          continue
        }
        try {
          let result: unknown
          if (action.type === 'set_variable') {
            const set: Record<string, unknown> = {}
            for (const { name, value } of action.values) {
              const v = resolveTemplate(value, scope)
              const r = env.setVariable(name, v)
              if (r.error) throw new RuleError(r.error)
              set[name] = v
              if (r.changed) nested.push({ type: 'variable_changed', variable: `var.${name}`, payload: { name, value: v, previous: r.previous ?? null } })
            }
            result = set
          } else if (action.type === 'set_control' && env.controlOf?.(action.widget)?.variable) {
            // An Input widget: set its variable (typed, and "variable changed" rules run next, nested).
            const name = env.controlOf(action.widget)!.variable!
            const v = resolveTemplate(action.value, scope)
            const r = env.setVariable(name, v)
            if (r.error) throw new RuleError(r.error)
            if (r.changed) nested.push({ type: 'variable_changed', variable: `var.${name}`, payload: { name, value: v, previous: r.previous ?? null } })
            result = v
          } else if (action.type === 'prompt') {
            // A dialog: values into the variables of the fields' names; Cancel stops the rule.
            // Values the widget already collected (event.answers naming every field) stand in for the dialog.
            const given = event.answers && action.fields.every((f) => Object.prototype.hasOwnProperty.call(event.answers, f.name)) ? event.answers : null
            const values = given ? Object.fromEntries(action.fields.map((f) => [f.name, String(given[f.name] ?? '')])) : await env.runClient(action, scope, rule) as Record<string, unknown> | null
            if (!values) { log({ kind: 'action', rule: rule.id, path, text: `${ACTION_LABELS.prompt}: cancelled` }); return 'stop' }
            for (const f of action.fields) {
              asked[f.name] = values[f.name] ?? ''
              // An address field's picked address: {{prompt.<name>_address.city}} (null for a typed address).
              if (f.kind === 'address') asked[`${f.name}_address`] = normalizeAddressValue(values[`${f.name}_address`])
              // {{prompt.<name>}} always; the variable of the same name too when one is declared.
              const r = env.setVariable(f.name, values[f.name] ?? '')
              if (r.error) continue
              if (r.changed) nested.push({ type: 'variable_changed', variable: `var.${f.name}`, payload: { name: f.name, value: values[f.name] ?? '', previous: r.previous ?? null } })
            }
            result = values
          } else if (action.type === 'confirm') {
            const ok = await env.runClient(action, scope, rule)
            log({ kind: 'action', rule: rule.id, path, text: `${ACTION_LABELS.confirm}: ${ok ? 'confirmed' : 'declined'}` })
            const outcome = await runList(ok ? action.then : action.else, `${path}.${ok ? 'then' : 'else'}`, errorScope)
            result = ok
            if (outcome !== 'ok') return outcome
          } else if (isServerAction(action)) {
            // Optimistic changes (a write with `optimistic`): shown before the server answers; settled below or when a background run ends.
            const cfg = (action as { optimistic?: OptimisticConfig | null }).optimistic
            const opt = cfg && env.optimistic ? env.optimistic(cfg, scope, rule, action, event) : null
            try {
              result = event.key ? await env.runServer(rule, path, resolveSlots(action, scope), event.key) : await env.runServer(rule, path, resolveSlots(action, scope))
            } catch (error) {
              opt?.fail(error instanceof Error ? error.message : String(error))
              throw error
            }
            if (action.type === 'call_reference') nested.push({ type: 'reference_returned', reference_id: action.reference_id, payload: { reference_id: action.reference_id, result } })
            // A workflow task action that found no open task, set to "show a message": the server's text, as a toast.
            const notice = action.type === 'task_action' ? (result as { message?: unknown } | null)?.message : null
            if (typeof notice === 'string' && notice) await env.runClient({ type: 'message', text: notice, tone: 'info' } as LeafAction, scope, rule)
            if (action.type === 'start_workflow' && isBackgroundStart(result) && env.awaitRun) {
              const info = { rule, path, action, event }
              const finish = env.awaitRun(result, info).catch((e: unknown) => ({ started: true, status: 'failed', run_id: (result as { run_id?: string | null }).run_id ?? null, error: e instanceof Error ? e.message : String(e) }))
              if (prefix === 'then' && !errorScope) {
                // Detach: the rest of the rule runs when the run ends; the event's caller (the button) is free now.
                results[i] = result
                log({ kind: 'action', rule: rule.id, path, text: `${ACTION_LABELS[action.type]} (in the background)`, data: result })
                settled = (async () => {
                  const final = await finish
                  const failed = runFailure(final)
                  if (failed) opt?.fail(failed); else opt?.done()
                  last = final
                  results[i] = final
                  const out = outputOf(action)
                  if (out) { const r = env.setVariable(out.var, final); if (r.changed) nested.push({ type: 'variable_changed', variable: `var.${out.var}`, payload: { name: out.var, value: final, previous: r.previous ?? null } }) }
                  log({ kind: 'action', rule: rule.id, path, text: `${ACTION_LABELS[action.type]}: the run ${failed ? 'failed' : 'finished'}`, data: final })
                  while (nested.length) await runRules(rules, nested.shift()!, env, depth + 1)
                  const outcome = await runList(list, prefix, undefined, i + 1)
                  return { rule: rule.id, outcome, ...(failure !== undefined ? { error: failure } : {}), results }
                })()
                return 'ok'
              }
              // Inside a confirm / the error actions: wait for it here.
              result = await finish
            }
            if (opt) { const failed = action.type === 'start_workflow' ? runFailure(result) : null; if (failed) opt.fail(failed); else opt.done() }
          } else {
            result = await env.runClient(action as LeafAction, scope, rule)
          }
          const out = outputOf(action)
          if (out) {
            // Server actions come back with path and columns applied (lib/services/app-rule-actions.ts); browser actions map here.
            const value = mapRuleOutput(result, out, { current: (env.scope().var as Record<string, unknown> | undefined)?.[out.var], projected: isServerAction(action) })
            if (!withinBudget(value, MAX_MEMORY_VALUE_BYTES)) throw new RuleError('The result is too large to keep in a variable — keep part of it (a path or columns)')
            const r = env.setVariable(out.var, value)
            if (r.error) throw new RuleError(r.error)
            if (r.changed) nested.push({ type: 'variable_changed', variable: `var.${out.var}`, payload: { name: out.var, value, previous: r.previous ?? null } })
          }
          last = result
          if (prefix === 'then') results[i] = result
          if (action.type !== 'confirm') log({ kind: 'action', rule: rule.id, path, text: ACTION_LABELS[action.type], data: result })
          // Nested events run right after the action that raised them, so a chain reads in order.
          while (nested.length) await runRules(rules, nested.shift()!, env, depth + 1)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          log({ kind: 'error', rule: rule.id, path, text: `${ACTION_LABELS[action.type]} failed: ${message}` })
          if (!errorScope && action.on_error !== 'continue') failure = message
          const mode = action.on_error ?? 'stop'
          if (mode === 'continue') { last = { error: message }; continue }
          if (mode === 'run' && !errorScope && rule.on_error_actions.length) await runList(rule.on_error_actions, 'on_error', { message, path })
          return 'error'
        }
      }
      return 'ok'
    }
    const outcome = await runList(rule.then, 'then')
    outcomes?.push({ rule: rule.id, outcome, ...(failure !== undefined ? { error: failure } : {}), results, ...(settled ? { settled } : {}) })
  }
  return ran
}

/* ── Validation ──────────────────────────────────────────────────────── */

export interface RuleKnown {
  params: readonly string[]
  vars: readonly string[]
  filters: readonly string[]
  widgets: ReadonlyMap<string, { type: string; buttons?: number }>
  pages: readonly string[]
  /** Declared variable types (append needs a list). */
  varTypes?: ReadonlyMap<string, VarType>
  /** Required parameters per page slug (for "required parameter not passed"). */
  pageParams?: ReadonlyMap<string, ReadonlyArray<{ name: string; required: boolean; hasDefault: boolean }>>
}

/** Actions whose result is data worth keeping part of (a path / columns). */
export const RESULT_ACTIONS: ReadonlySet<RuleActionType> = new Set(['call_reference', 'table_lookup', 'table_create', 'table_update', 'start_workflow', 'task_action', 'instance_read', 'instance_action', 'set_variable', 'open_target', 'read_control'])
/** Widgets set_control can write: an Input (its variable), a Heading or Rich text (its text). */
export const SETTABLE_CONTROLS: ReadonlySet<string> = new Set(['input', 'heading', 'text'])
/** Widgets read_control reads directly (besides clickable widgets' last clicked value). */
export const READABLE_CONTROLS: ReadonlySet<string> = new Set(['input', 'heading', 'text'])

export interface RuleProblem { rule: string; path?: string; message: string; level: 'error' | 'warning' }

/** Problems in rules: unknown variables / parameters / widgets / filters / pages, required page parameters not passed, timers. */
export function ruleProblems(rules: readonly AppRule[], known: RuleKnown): RuleProblem[] {
  const out: RuleProblem[] = []
  const vars = new Set(known.vars)
  const params = new Set(known.params)
  for (const rule of rules) {
    const add = (message: string, path?: string, level: RuleProblem['level'] = 'warning') => out.push({ rule: rule.id, ...(path ? { path } : {}), message, level })
    const w = rule.when
    if (w.widget && !known.widgets.has(w.widget)) add(`The trigger’s widget “${w.widget}” is not on this page`)
    else if (w.widget) {
      // F6: only widgets that raise the event (catalogue events) can trigger it.
      const type = known.widgets.get(w.widget)!.type
      const raising = widgetsRaising(w.type)
      if (raising.length && !raising.includes(type)) add(`The widget “${w.widget}” (${type}) never raises “${TRIGGER_LABELS[w.type]}” — use one of: ${raising.join(', ')}`, undefined, 'error')
    }
    if (w.filter && !known.filters.includes(w.filter)) add(`The trigger’s filter “${w.filter}” is not on this page`)
    if (w.variable) {
      const [kind, n] = w.variable.split('.')
      if (kind === 'var' && !vars.has(n)) add(`Unknown variable “${n}” in the trigger`)
      if (kind === 'param' && !params.has(n)) add(`Unknown parameter “${n}” in the trigger`)
    }
    if (w.type === 'timer' && !w.interval_s) add('Set how often the timer runs (at least every 30 seconds)', undefined, 'error')
    if (!rule.then.length) add('This rule has no actions')
    const refs = (text: string | null | undefined, path: string) => {
      if (!text) return
      const r = templateRefs(text)
      for (const v of r.vars) if (!vars.has(v)) add(`Unknown variable “${v}”`, path)
      for (const p of r.params) if (!params.has(p)) add(`Unknown parameter “${p}”`, path)
    }
    const condRefs = (g: AppRule['if'], path: string) => {
      for (const c of g?.conditions ?? []) {
        const list = isConditionGroup(c as DataTableCondition | DataTableConditionGroup) ? (c as DataTableConditionGroup).conditions as DataTableCondition[] : [c as DataTableCondition]
        for (const d of list) { refs(`{{${d.column}}}`, path); refs(d.value, path) }
      }
    }
    condRefs(rule.if, 'if')
    for (const { path, action: a } of ruleActions(rule)) {
      const out = outputOf(a)
      if (out && !vars.has(out.var)) add(`The result goes to “${out.var}”, which isn’t a declared variable`, path)
      if (out && outputProjects(out) && !RESULT_ACTIONS.has(a.type)) add(`“${ACTION_LABELS[a.type]}” has no data to keep part of — remove the path and columns`, path)
      if (out?.mode === 'append' && known.varTypes && known.varTypes.get(out.var) && known.varTypes.get(out.var) !== 'list') add(`Adding to “${out.var}” needs a list variable`, path, 'error')
      for (const s of serverSlots(a)) refs(s.template, path)
      switch (a.type) {
        case 'set_variable':
          for (const v of a.values) { if (!vars.has(v.name)) add(`Unknown variable “${v.name}”`, path, 'error'); refs(v.value, path) }
          break
        case 'prompt':
          break
        case 'set_filter': if (!known.filters.includes(a.filter)) add(`The filter “${a.filter}” is not on this page`, path); refs(a.value, path); break
        case 'refresh': case 'set_visibility':
          for (const id of a.widgets) if (!known.widgets.has(id)) add(`The widget “${id}” is not on this page`, path)
          break
        case 'set_enabled': {
          const wd = known.widgets.get(a.widget)
          if (!wd) add(`The widget “${a.widget}” is not on this page`, path)
          else if (wd.type !== 'actions') add(`“${a.widget}” is not a Buttons widget`, path)
          break
        }
        case 'message': case 'copy': refs(a.text, path); if (a.type === 'message') refs(a.title, path); break
        case 'task_action': for (const p of taskActionProblems(a)) add(`Workflow task: ${p}`, path, 'error'); break
        case 'set_control': case 'read_control': {
          const wd = known.widgets.get(a.widget)
          if (!wd) add(`The widget “${a.widget}” is not on this page`, path, known.widgets.size ? 'error' : 'warning')
          else if (a.type === 'set_control' && !SETTABLE_CONTROLS.has(wd.type)) add(`“${a.widget}” (${wd.type}) can’t be set — use an Input, Heading or Rich text widget`, path, 'error')
          else if (a.type === 'read_control' && !READABLE_CONTROLS.has(wd.type) && !widgetsRaising('row_click').concat(widgetsRaising('card_click'), widgetsRaising('segment_click'), widgetsRaising('tab_changed')).includes(wd.type)) add(`“${a.widget}” (${wd.type}) has no value to read — use an Input, Heading or Rich text widget, or a clickable list or chart`, path, 'error')
          if (a.type === 'set_control') refs(a.value, path)
          break
        }
        case 'navigate': case 'open_target': {
          // A page of another app is checked when it opens (the viewer's access there), not against this app's pages.
          const otherApp = a.type === 'navigate' ? !!a.app : a.target.kind === 'page' && !!a.target.app
          const page = otherApp ? null : a.type === 'navigate' ? a.page_slug : a.target.kind === 'page' ? a.target.page_slug : null
          const map = a.type === 'navigate' ? a.params : a.target.kind === 'page' || a.target.kind === 'form' ? a.target.params : undefined
          if (page && !known.pages.includes(page)) add(`The page “${page}” is not in this app`, path, 'error')
          if (page) for (const p of known.pageParams?.get(page) ?? []) if (p.required && !p.hasDefault && !map?.[p.name]) add(`The page “${page}” needs the parameter “${p.name}”`, path)
          for (const s of Object.values(map ?? {})) {
            if (s.from === 'variable' && !vars.has(s.name)) add(`Unknown variable “${s.name}”`, path)
            if (s.from === 'param' && !params.has(s.name)) add(`Unknown parameter “${s.name}”`, path)
            if (s.from === 'expression') refs(s.expr, path)
          }
          if (a.type === 'open_target' && a.target.kind === 'url') {
            refs(a.target.url, path)
            if (!/^(https:\/\/|mailto:|\/(?!\/)|\{\{)/i.test(a.target.url.trim())) add('Use an https:// address, mailto: or a path starting with /', path, 'error')
          }
          break
        }
        default: break
      }
    }
  }
  return out
}

/* ── Variables written by rules (inline create, auto-declare, rename) ── */

/**
 * The type a new variable gets when an action stores into it (B5): a
 * lookup of one row → record, of several → list; an API reference or a
 * created row / instance record → record; a confirm → yes / no; set_variable
 * and anything else → text.
 */
export function inferVariableType(action: Pick<RuleAction, 'type'> & { limit?: number; output?: RuleOutput | null }, via: 'result' | 'value' = 'result'): VarType {
  if (via === 'value') return 'text'
  const o = action.output
  if (o?.mode === 'append') return 'list'
  if (o?.columns && Object.keys(o.columns).length) return action.type === 'table_lookup' && (action.limit ?? 1) === 1 ? 'record' : action.type === 'table_create' || action.type === 'table_update' || action.type === 'instance_action' ? 'record' : 'list'
  switch (action.type) {
    case 'table_lookup': return (action.limit ?? 1) > 1 ? 'list' : 'record'
    case 'call_reference': case 'table_create': case 'instance_read': return 'record'
    case 'confirm': return 'boolean'
    case 'read_control': return 'text'
    default: return 'text'
  }
}

/** Variables the rules store into (set_variable targets, result_var) that `declared` lacks, first use first, with an inferred type. */
export function undeclaredWrites(rules: readonly AppRule[], declared: Iterable<string>): Array<{ name: string; type: VarType; rule: string; path: string }> {
  const known = new Set(declared)
  const out: Array<{ name: string; type: VarType; rule: string; path: string }> = []
  const seen = new Set<string>()
  const note = (name: string, type: VarType, rule: string, path: string) => {
    if (known.has(name) || seen.has(name) || !VAR_NAME_RE.test(name)) return
    seen.add(name)
    out.push({ name, type, rule, path })
  }
  for (const rule of rules) {
    for (const { path, action } of ruleActions(rule)) {
      if (action.type === 'set_variable') for (const v of action.values) note(v.name, 'text', rule.id, path)
      const out = outputOf(action)
      if (out) note(out.var, inferVariableType(action as RuleAction & { limit?: number }), rule.id, path)
    }
  }
  return out
}

const varRef = (name: string) => new RegExp(`(?<![A-Za-z0-9_.])var\\.${name}(?![A-Za-z0-9_])`, 'g')

/**
 * Rules with the variable `from` renamed to `to` everywhere they use it:
 * set_variable targets, "store the result in", the variable_changed trigger,
 * {from: 'variable'} values passed to forms and pages, and var.<name> in
 * templates, expressions and conditions (B5: a rename left rules pointing at
 * a variable that no longer exists).
 */
export function renameVariableInRules<T extends AppRule>(rules: readonly T[], from: string, to: string): T[] {
  if (!from || from === to || !VAR_NAME_RE.test(from) || !VAR_NAME_RE.test(to)) return [...rules]
  const re = varRef(from)
  const walk = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
      if ((key === 'result_var' || key === 'var') && value === from) return to
      if (key === 'variable' && value === `var.${from}`) return `var.${to}`
      return value.includes(`var.${from}`) ? value.replace(re, `var.${to}`) : value
    }
    if (Array.isArray(value)) return value.map((v) => walk(v))
    if (value && typeof value === 'object') {
      const o = value as Record<string, unknown>
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(o)) out[k] = walk(v, k)
      // A value source { from: 'variable', name } and a set_variable row { name, value }.
      if (o.from === 'variable' && o.name === from) out.name = to
      return out
    }
    return value
  }
  return rules.map((rule) => {
    const next = walk(rule) as T
    for (const { action } of ruleActions(next)) {
      if (action.type === 'set_variable') for (const v of action.values) if (v.name === from) v.name = to
    }
    return next
  })
}

/* ── Descriptions (builder list, debug panel, docs) ──────────────────── */

export function describeTrigger(w: RuleTriggerConfig): string {
  const base = TRIGGER_LABELS[w.type]
  const bits: string[] = []
  if (w.widget) bits.push(`widget ${w.widget}`)
  if (w.type === 'button_click' && w.button !== null && w.button !== undefined) bits.push(`button ${w.button + 1}`)
  if (w.type === 'row_action' && w.button !== null && w.button !== undefined) bits.push(`action ${w.button + 1}`)
  if (w.variable) bits.push(w.variable)
  if (w.filter) bits.push(`filter ${w.filter}`)
  if (w.type === 'timer' && w.interval_s) bits.push(`every ${w.interval_s}s`)
  if (w.type === 'component_event' && w.event) bits.push(`event ${w.event}`)
  return bits.length ? `${base} (${bits.join(', ')})` : base
}

const outTo = (a: RuleAction) => { const o = outputOf(a); return o ? ` → ${o.var}${o.columns && Object.keys(o.columns).length ? ` (${Object.keys(o.columns).join(', ')})` : o.path ? ` (${o.path})` : ''}` : '' }

export function describeAction(a: RuleAction): string {
  switch (a.type) {
    case 'set_variable': return `Set ${a.values.map((v) => `${v.name} = ${v.value}`).join(', ')}`
    case 'set_filter': return `Set filter ${a.filter} = ${a.value}`
    case 'clear_filters': return a.filters.length ? `Clear ${a.filters.join(', ')}` : 'Clear all filters'
    case 'open_target': return `Open ${a.target.kind}${a.open_mode ? ` in ${a.open_mode.mode.replace('_', ' ')}` : ''}`
    case 'navigate': return `Go to ${a.page_slug}`
    case 'refresh': return a.widgets.length ? `Refresh ${a.widgets.join(', ')}` : 'Refresh every widget'
    case 'set_visibility': return `${a.visible === 'show' ? 'Show' : a.visible === 'hide' ? 'Hide' : 'Toggle'} ${a.widgets.join(', ')}`
    case 'set_enabled': return `${a.enabled ? 'Enable' : 'Disable'} ${a.widget}${a.button !== null && a.button !== undefined ? ` button ${a.button + 1}` : ''}`
    case 'message': return `${a.display === 'banner' ? 'Banner' : a.display === 'dialog' ? 'Dialog' : 'Message'}: ${a.title ? `${a.title} — ` : ''}${a.text}`
    case 'set_control': return `Set ${a.widget} = ${a.value}`
    case 'read_control': return `Read ${a.widget}${a.output?.var || a.result_var ? ` → ${a.output?.var || a.result_var}` : ''}`
    case 'confirm': return `Confirm: ${a.title}`
    case 'prompt': return `Ask: ${a.title} → ${a.fields.map((f) => f.name).join(', ')}`
    case 'call_reference': return `Call API reference${outTo(a)}`
    case 'table_lookup': return `Look up rows${outTo(a)}`
    case 'table_create': return `Create a row${outTo(a)}`
    case 'table_update': return `Update row ${a.row_id}`
    case 'start_workflow': return 'Start a workflow'
    case 'task_action': return `${describeTaskAction(a)}${outTo(a)}`
    default: return ACTION_LABELS[a.type]
  }
}
