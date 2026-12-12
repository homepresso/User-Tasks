import { z } from 'zod'
import { optimisticSchema, RUN_MODES } from './optimistic'
import { widgetFilterSettingSchema } from '@/lib/reports/widget-filter-schema'
import { metricCaptionShape } from './metric-caption'
import { sortPresetsShape } from './sort-presets'
import { INSTANCE_DATASETS, INSTANCE_FACT_DATASETS } from '@/lib/instance-admin/schema'
import { paramMapSchema } from './params'
import { conditionGroupSchema, describeUnreadable, normaliseRules, readRules, rulesSchema, type AppRule, type UnreadableRule } from './rules'
import { appStyleSchema, buttonColorsSchema, normaliseAppStyle, widgetStyleSchema, type AppStyle, type WidgetStyle } from './style'
import { normaliseParams, normaliseVariables, paramsSchema, variablesSchema, type ParamDecl, type VariableDecl } from './variables'
import { APP_DENSITIES, APP_HEADER_STYLES, APP_RADII } from './brand'
import { taskListFiltersSchema, taskListSortSchema } from '@/lib/tasks/list-query'
import { HEADER_HEIGHTS, headerBackgroundSchema } from './header-background'
import { colorRolesSchema } from './color-roles-schema'
import { ROW_LIMIT_HARD_MAX } from '@/lib/custom-references/row-limit-constants'
import { customComponentConfigSchema } from './custom-component'
import { taskActionShape } from '@/lib/tasks/task-action-config'
import { INSIGHT_BREAKDOWNS, INSIGHT_INCLUDE, INSIGHT_KPIS, INSIGHT_MEASURES, INSIGHT_SCOPES, INSIGHT_STACKS } from '@/lib/agents/insights'

/**
 * App builder model (pure, client-safe; unit-tested in __tests__/apps-schema.test.ts).
 *
 *  - An app: name, slug (its URL, /apps/<slug>), description, icon (a nav
 *    icon name), accent colour, its menu (extra links beside its pages) and
 *    an audience (users, teams, roles) plus editors.
 *  - A page: slug, title, icon, position, the widget layout (an ordered list
 *    of widgets, each { id, type, w, h, title?, config }) and page filters —
 *    page-level inputs (user, team, form, workflow, data table, date range,
 *    status) that widget inputs bind to with { filter: '<id>' }, so one input
 *    drives several widgets.
 *
 * Every widget config is a zod schema here (WIDGET_CONFIG_SCHEMAS). Stored
 * values are parsed with `normalisePageLayout` (unknown widget types and
 * invalid configs are dropped, never thrown), so a page saved by a later
 * release still opens.
 */

export const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/
export const COLOR_RE = /^#[0-9a-fA-F]{6}$/
export const MAX_PAGES = 30
export const MAX_WIDGETS = 60
export const MAX_FILTERS = 16
export const MAX_MENU_ITEMS = 20
export const MAX_AUDIENCE = 500
export const MAX_EDITORS = 50
/** Largest stored page layout (bytes of JSON). */
export const MAX_LAYOUT_BYTES = 128 * 1024
/** Widgets one tabs / section container can hold. */
export const MAX_CHILDREN_PER_CONTAINER = 20

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Must be a UUID')
export const slugSchema = z.string().regex(SLUG_RE, 'Lowercase letters, numbers and dashes (1–64), not starting or ending with a dash')
const shortText = (max: number) => z.string().trim().max(max)

/* ── Inputs and page filters ─────────────────────────────────────────── */

/** A widget input taken from a page filter (by the filter's id). */
export const filterRefSchema = z.object({ filter: z.string().min(1).max(40) }).strict()
export type FilterRef = z.infer<typeof filterRefSchema>

export const DATE_PRESETS = ['7d', '30d', '90d', '365d', 'this_month', 'last_month', 'this_quarter', 'last_quarter', 'this_year', 'last_year', 'all'] as const
export type DatePreset = (typeof DATE_PRESETS)[number]
/** A relative preset: the last N days, weeks, months or years ("8w", "12w", "6m"; up to 999). */
export const RELATIVE_PRESET_RE = /^[1-9]\d{0,2}[dwmy]$/
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}/, 'ISO date (YYYY-MM-DD)')
export const datePresetSchema = z.union([z.enum(DATE_PRESETS), z.string().regex(RELATIVE_PRESET_RE, 'A preset such as 30d, 12w, 6m')])
export const dateRangeValueSchema = z.union([
  z.object({ preset: datePresetSchema }).strict(),
  z.object({ from: isoDate.nullable().optional(), to: isoDate.nullable().optional() }).strict(),
])
export type DateRangeValue = z.infer<typeof dateRangeValueSchema>

/** A person: 'me' (the viewer), a user id, or a page filter. */
export const userInputSchema = z.union([z.literal('me'), uuid, filterRefSchema]).nullable().optional()
/** A team: 'my_teams' (every team the viewer is in), a team id, or a page filter. */
export const teamInputSchema = z.union([z.literal('my_teams'), uuid, filterRefSchema]).nullable().optional()
/** A form / workflow / data table / report: an id, or a page filter. */
export const idInputSchema = z.union([uuid, filterRefSchema]).nullable().optional()
export const dateRangeInputSchema = z.union([dateRangeValueSchema, filterRefSchema]).nullable().optional()
export const STATUS_VALUES = ['open', 'completed', 'all'] as const
export const statusInputSchema = z.union([z.enum(STATUS_VALUES), filterRefSchema]).nullable().optional()

/** A free value (a search term or a column value), or a page filter. */
export const textInputSchema = z.union([z.string().trim().max(200), filterRefSchema]).nullable().optional()

export const FILTER_KINDS = ['user', 'team', 'form', 'workflow', 'table', 'date_range', 'status', 'text'] as const
export type FilterKind = (typeof FILTER_KINDS)[number]

export const pageFilterSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'Lowercase letters, numbers and _ (start with a letter)'),
  kind: z.enum(FILTER_KINDS),
  label: shortText(60).min(1),
  /** Initial value: 'me' / 'my_teams' / an id / a status / a date range. */
  default: z.union([z.string().max(64), dateRangeValueSchema]).nullable().optional(),
  /** Text filters: the values to choose from (a dropdown with Any) instead of a free text box. */
  options: z.array(shortText(80).min(1)).max(50).optional(),
  /** Text filters with options: pick several (chips); the value is the picked options comma-joined ("open,in_progress"). */
  multiple: z.boolean().optional(),
  /** Text filters with options: the label shown per option value (true → Yes, walk_in → Walk-in); the value stays as is. */
  option_labels: z.record(shortText(80).min(1), shortText(80).min(1)).refine((r) => Object.keys(r).length <= 50, 'At most 50 labels').optional(),
  /** Text filters with options: chip colour per option (as a card badge's tones). */
  colors: z.record(shortText(80).min(1), z.enum(['neutral', 'info', 'success', 'warning', 'danger', 'accent'])).refine((r) => Object.keys(r).length <= 50, 'At most 50 colours').optional(),
  /**
   * Text filters with options: how they show — select (default: a dropdown;
   * multiple: chips), chips (a chip row; single or multiple), segmented (one
   * value as a segmented control) or switch (on = the first option, off =
   * any). all_label names the chip / segment that clears it ("Everything").
   */
  display: z.enum(['select', 'chips', 'segmented', 'switch']).optional(),
  all_label: shortText(40).nullable().optional(),
  /**
   * Text filters: a searchable picker whose choices come from an API reference
   * (the prompt picker: reference_inputs with {{page.q}} = the typed search,
   * results_path, value_field ("." for plain values), label_field,
   * description_field, results_paths). With multiple the value is the picked
   * values comma-joined ("N selected" + Clear); bind it as a list with
   * { filter, as: "json_list" }.
   */
  options_reference: promptFieldSchema.shape.options_reference,
  /** Date range filters: their own presets in order (built-in keys or N + d / w / m / y, e.g. ["8w", "12w", "26w"]); display segmented shows them as a segmented control. */
  presets: z.array(datePresetSchema).min(1).max(8).optional(),
  /** Show this filter only while other filters (or variables) hold: { conditions: [{ column: "filter.audience", operator: "eq", value: "class" }] }. Hidden, it keeps its value. */
  show_if: z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(z.object({ column: z.string().min(1).max(200), operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'in', 'is_set', 'is_not_set']), value: z.string().max(400).optional() }).strict()).min(1).max(5) }).strict().nullable().optional(),
  /** Date range filters: also offer "Custom range" (a from / to date picker) beside the presets — a segment when display is segmented, else a choice. */
  custom_range: z.boolean().optional(),
  /**
   * Not shown in the filter bar: set by navigation (open_page / on_click
   * filters, ?f.<id>= in the URL), rules or its default — e.g. a record
   * page's id. Widgets bind to it like any filter.
   */
  hidden: z.boolean().optional(),
}).strict()
export type PageFilter = z.infer<typeof pageFilterSchema>

/* ── Widgets ─────────────────────────────────────────────────────────── */

/** `instance`: the built-in "UserTasks instance" source (instance admins only; lib/services/instance-admin). */
export const SOURCES = ['tasks', 'runs', 'submissions', 'table_rows', 'instance'] as const
export const CHART_KINDS = ['bar', 'horizontal_bar', 'line', 'area', 'pie', 'donut', 'stacked_bar', 'combo', 'funnel', 'scatter'] as const
export const GROUP_BYS = ['time', 'status', 'workflow', 'form', 'assignee', 'field'] as const
export type DataSource = (typeof SOURCES)[number]
/** Metrics, KPIs, goals, gauges and charts may also read an API reference (lib/services/app-reference-source.ts). */
export const METRIC_SOURCES = [...SOURCES, 'reference'] as const
export type MetricSource = (typeof METRIC_SOURCES)[number]
/** count / sum / avg of rows; value: the number at `field` of a one-record response (API reference only). */
export const METRIC_AGGREGATES = ['count', 'sum', 'avg', 'value'] as const

const scopeInputs = {
  assignee: userInputSchema,
  team: teamInputSchema,
  form_id: idInputSchema,
  workflow_id: idInputSchema,
  table_id: idInputSchema,
  status: statusInputSchema,
  date_range: dateRangeInputSchema,
}

const safeUrl = z.string().trim().max(2000).refine((u) => /^(https:\/\/|mailto:|\/(?!\/))/i.test(u), 'Use an https:// address, mailto: or a path starting with /')

const filterIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/)
const startInputsSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/), z.string().max(2000)).refine((r) => Object.keys(r).length <= 30, 'At most 30 inputs')
/**
 * One reaction to a started run's result: when its conditions hold over
 * {{result.status}} and the result variables ({{result.result_code}}),
 * ask to confirm and start the workflow again with `rerun_inputs` merged
 * over the inputs (e.g. confirmOverCapacity: "true"), and / or show a
 * message, and / or open a page. The first matching reaction runs; with
 * none, the success message.
 */
/**
 * Instant feedback for a start_workflow button / row action (lib/apps/optimistic.ts):
 * `optimistic` — what the page shows at once (insert / update / remove a row of a
 * widget, set variables), rolled back if the run fails or result_ok is false;
 * `run` — "background": the server starts the run and answers at once, the page
 * learns the outcome later (default when `optimistic` is set and `wait` isn't);
 * "wait": wait for the run (needed when the next step uses the result, e.g. a
 * reveal); `pending_message` — the toast shown at once (default "Saving…").
 */
const instantFeedback = {
  optimistic: optimisticSchema.nullable().optional(),
  run: z.enum(RUN_MODES).nullable().optional(),
  wait: z.boolean().nullable().optional(),
  pending_message: shortText(120).nullable().optional(),
}

export const onResultSchema = z.object({
  when: z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(z.object({ column: z.string().min(1).max(200), operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'in', 'is_set', 'is_not_set']), value: z.string().max(400).optional() }).strict()).min(1).max(5) }).strict(),
  confirm: z.object({ title: shortText(120).min(1), message: shortText(400).default(''), confirm_label: shortText(40).nullable().optional() }).strict().nullable().optional(),
  rerun_inputs: startInputsSchema.nullable().optional(),
  message: shortText(400).nullable().optional(),
  tone: z.enum(['info', 'success', 'warning', 'danger']).optional(),
  open_page: z.object({ page_slug: slugSchema, filters: z.record(z.string().max(40), z.string().max(400)).optional(), app: slugSchema.optional() }).strict().nullable().optional(),
  /**
   * Show a sensitive variable of the finished run once (a created API key, a
   * webhook secret): a dialog with the value in a monospace field, Copy and a
   * "shown once" warning, open until dismissed. Only the person who started
   * the run, within about 10 minutes (lib/services/workflow-run-secrets.ts).
   * `snippet`: a line to copy around it, {{value}} = the secret (e.g.
   * "Authorization: Bearer {{value}}").
   */
  reveal: z.object({ variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), title: shortText(120).nullable().optional(), message: shortText(400).nullable().optional(), snippet: z.string().max(400).nullable().optional(), copy_label: shortText(40).nullable().optional() }).strict().nullable().optional(),
}).strict()
export type OnResult = z.infer<typeof onResultSchema>

/**
 * A data grid row action (lib/apps/button-rules.ts derives its rule): with
 * no `action`, the page's "row action" rules do the work (as before); with
 * one, it starts a workflow (inputs from the row: {{row.<field>}}, a prompt,
 * a confirmation, on_result) or opens a page with filters from the row.
 * `inline`: a button on every row (else: on the selected rows' bar);
 * `show_if`: per row, over row.<field> and the page's values.
 */
/** A button / row action that acts on a workflow task (the shared config + an optional prompt, success message and refresh). */
export const taskActionButtonSchema = z.object({
  kind: z.literal('task_action'),
  ...taskActionShape,
  prompt: promptSchema.nullable().optional(),
  success_message: z.string().max(200).nullable().optional(),
  refresh: z.boolean().optional(),
}).strict()

export const rowActionSchema = z.object({
  label: shortText(40).min(1),
  icon: shortText(40).nullable().optional(),
  inline: z.boolean().optional(),
  /** On every row (inline) but inside the row's ⋮ menu instead of as a button. */
  menu: z.boolean().optional(),
  /**
   * Selected rows: each (default — one event / run per row) or once (ONE
   * event / run with every selected row: {{selected.ids}} a list of their
   * ids, {{selected.rows}} the rows, {{selected.count}}; a list input gets JSON).
   */
  bulk: z.enum(['each', 'once']).optional(),
  style: z.enum(['primary', 'secondary', 'outline', 'ghost', 'danger']).optional(),
  confirm: z.object({ title: shortText(120).min(1), message: shortText(400).default('') }).strict().nullable().optional(),
  show_if: z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(z.object({ column: z.string().min(1).max(200), operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'in', 'is_set', 'is_not_set']), value: z.string().max(400).optional() }).strict()).max(5) }).strict().nullable().optional(),
  /** Shown but disabled while these hold — over row.<field> (inline actions) and the page's values (var.x, filter.x), e.g. "Notify selected" while the composer's title is empty. show_if also reads var.x / filter.x; the selected-rows bar checks both over the page's values. */
  disable_if: z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(z.object({ column: z.string().min(1).max(200), operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'in', 'is_set', 'is_not_set']), value: z.string().max(400).optional() }).strict()).max(5) }).strict().nullable().optional(),
  action: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('start_workflow'), workflow_id: uuid, inputs: startInputsSchema.optional(), prompt: promptSchema.nullable().optional(),
      success_message: shortText(200).nullable().optional(), refresh: z.boolean().optional(),
      result_variables: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)).max(10).optional(), on_result: z.array(onResultSchema).max(5).optional(),
      ...instantFeedback,
    }).strict(),
    z.object({ kind: z.literal('open_page'), page_slug: slugSchema, filters: z.record(z.string().max(40), z.string().max(400)).optional(), app: slugSchema.optional() }).strict(),
    /** Act on the row's workflow task (lib/tasks/task-action-config.ts); {{row.x}} in its values. */
    taskActionButtonSchema,
  ]).nullable().optional(),
}).strict()
export type RowAction = z.infer<typeof rowActionSchema>

/** Filter values to pass when opening a page: { <filter id>: value }. A value may be a literal, 'me', or '{{filter:<id>}}' (this page's filter). */
const passFiltersSchema = z.record(filterIdSchema, z.string().max(200)).refine((r) => Object.keys(r).length <= MAX_FILTERS, `At most ${MAX_FILTERS} filters`).optional()

export { MAX_PROMPT_FIELDS, PROMPT_FIELD_KINDS, promptFieldSchema, promptSchema, type PromptConfig } from './schema-base'
import { richTextColorsSchema, richTextMarkdownSchema } from './schema-base'
import { promptFieldSchema, promptSchema } from './schema-base'
import { promptFilesSchema } from './schema-base'

/** Operators a reply's failed_when may use (each has an opposite, so "not failed" is expressible too). */
export const REPLY_FAILED_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_set', 'is_not_set'] as const
const replyNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/, 'Letters, numbers and _')
/**
 * What a conversation reply box's Send (or an extra action) does — through
 * the page's governed rule-action path (lib/apps/conversation-reply.ts
 * derives the rule from the SAVED page): start a workflow with inputs, or
 * add a data table row. Values are templates: {{reply.text}} (plain text),
 * {{reply.html}} (sanitised HTML), {{reply.files}} (uploaded file ids,
 * comma-joined), plus {{filter.x}}, {{var.x}}, {{param.x}}, {{sys.user.*}}.
 */
export const replyActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('start_workflow'), workflow_id: uuid, inputs: startInputsSchema.default({}), /** More changes shown at once besides the message (e.g. the ticket's status on "Reply and resolve"). */ optimistic: optimisticSchema.nullable().optional() }).strict(),
  z.object({ kind: z.literal('table_create'), table_id: uuid, values: startInputsSchema.default({}), optimistic: optimisticSchema.nullable().optional() }).strict(),
])
export type ReplyAction = z.infer<typeof replyActionSchema>
/**
 * A reply box at the bottom of a conversation widget (mode chat): an
 * auto-growing text or rich text box, optional attachments (uploaded to the
 * Send workflow's Attachments input `attachments.input`), Send (Enter sends,
 * Shift+Enter a new line, with send_on_enter) and up to 3 more send
 * variants (extra_actions: "Reply and resolve") in Send's menu or as
 * buttons. Governed exactly like a Buttons widget's start_workflow button:
 * contributors and editors only, the object's own rights, the server runs
 * only the saved page's action (a derived page rule) and checks the reply's
 * length and sanitises its HTML. optimistic: the message shows at once as
 * "Sending…", then the thread is read fresh (past the shared read cache).
 */
export const conversationReplySchema = z.object({
  enabled: z.boolean().default(true),
  placeholder: shortText(120).nullable().optional(),
  input: z.enum(['text', 'rich_text']).default('text'),
  /** rich_text: the editor's toolbar. */
  toolbar: z.enum(['basic', 'full']).optional(),
  /** The most characters (rich text: of its text); checked on the server too. */
  max_length: z.number().int().min(1).max(20_000).optional(),
  /** Show the counter before the limit is near (default: from 80% of max_length). */
  show_counter: z.boolean().optional(),
  /** Files: uploaded to the Send workflow's Attachments input named `input`; {{reply.files}} is their ids, comma-joined. */
  attachments: promptFilesSchema.extend({ input: replyNameSchema }).strict().nullable().optional(),
  send_label: shortText(40).nullable().optional(),
  /** Enter sends, Shift+Enter starts a new line (default on). */
  send_on_enter: z.boolean().default(true),
  action: replyActionSchema,
  /** A toast after Send worked (optional; the message appearing in the thread is the usual confirmation). */
  success_message: shortText(200).nullable().optional(),
  /** Up to 3 more send variants with their own action (e.g. "Reply and resolve"). */
  extra_actions: z.array(z.object({
    label: shortText(40).min(1),
    icon: shortText(40).nullable().optional(),
    action: replyActionSchema,
    success_message: shortText(200).nullable().optional(),
    /** Off: not offered (its place, and so the others' rule ids, stay). */
    enabled: z.boolean().optional(),
    show_if: conditionGroupSchema.nullable().optional(),
  }).strict()).max(3).optional(),
  /** menu (default): a split Send button with the extra actions in its menu; buttons: each drawn beside Send. */
  extra_display: z.enum(['menu', 'buttons']).optional(),
  /** Shown only while these hold, over the page's values (e.g. var.t_status neq closed). Presentation only. */
  show_if: conditionGroupSchema.nullable().optional(),
  /** Shown but read-only while these hold, with disable_if_reason. */
  disable_if: conditionGroupSchema.nullable().optional(),
  disable_if_reason: shortText(160).nullable().optional(),
  on_result: z.object({
    /** Run variables read back when the run ends ({{result.<name>}} in failed_when and the messages). */
    result_variables: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)).max(10).optional(),
    /** Besides a failed run: the reply counts as not sent when these hold over result.<name> (e.g. result.result_ok neq true). */
    failed_when: z.object({ match: z.enum(['all', 'any']).default('any'), conditions: z.array(z.object({ column: z.string().min(1).max(200), operator: z.enum(REPLY_FAILED_OPERATORS), value: z.string().max(400).optional() }).strict()).min(1).max(5) }).strict().nullable().optional(),
    /** Shown when it wasn't sent (the draft is kept). Default: "Not sent: <the error>". */
    failure_message: shortText(400).nullable().optional(),
    /** After it worked: read this conversation again (default), every widget of the page, or nothing. */
    refresh: z.enum(['widget', 'page', 'none']).optional(),
  }).strict().nullable().optional(),
  /** Show the message at once as "Sending…" (default on). */
  optimistic: z.boolean().default(true),
  /**
   * background (default while optimistic is on): the box frees at once and the
   * run finishes in the background (the message stays "Sending…" until then);
   * wait: the box waits for the run, as before.
   */
  run: z.enum(RUN_MODES).nullable().optional(),
}).strict().superRefine((r, ctx) => {
  const files = r.attachments?.input
  if (files && ['reply_text', 'reply_html'].includes(files)) ctx.addIssue({ code: 'custom', path: ['attachments', 'input'], message: 'Use another input name' })
  const usesFiles = (a: ReplyAction) => Object.values(a.kind === 'start_workflow' ? a.inputs : a.values).some((v) => /\breply\.files\b/.test(v))
  const send = r.action.kind === 'start_workflow' ? r.action.workflow_id : null
  // Files upload to the Send workflow's start: a variant passing them on must start that workflow too.
  ;(r.extra_actions ?? []).forEach((x, i) => {
    if (usesFiles(x.action) && (x.action.kind !== 'start_workflow' || x.action.workflow_id !== send)) ctx.addIssue({ code: 'custom', path: ['extra_actions', i, 'action'], message: 'Files upload to the Send workflow: an action passing {{reply.files}} must start that workflow' })
  })
  if (files && r.action.kind !== 'start_workflow') ctx.addIssue({ code: 'custom', path: ['attachments'], message: 'Attachments need Send to start a workflow (they upload to its Attachments input)' })
})
export type ConversationReply = z.output<typeof conversationReplySchema>

export const buttonActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('new_submission'), form_id: uuid, open: z.enum(['modal', 'drawer', 'page', 'tab']).default('modal'), params: paramMapSchema }).strict(),
  /**
   * Start a workflow. Without inputs: its start form. With inputs ({ name → template: {{filter.ticket}}, {{var.x}},
   * {{prompt.<field>}}, text }) and optionally a prompt (a small dialog asking for values first), it starts at
   * once on the server (a page rule the save generates — lib/apps/button-rules.ts), then shows success_message
   * and refreshes the page's widgets.
   */
  z.object({
    kind: z.literal('start_workflow'), workflow_id: uuid,
    inputs: startInputsSchema.optional(),
    prompt: promptSchema.nullable().optional(),
    success_message: shortText(200).nullable().optional(),
    refresh: z.boolean().optional(),
    /** Run variables to read back when the run ends (with on_result: the button waits for the run). */
    result_variables: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)).max(10).optional(),
    /** React to the run's result (lib/apps/button-rules.ts): ask to confirm and run again with changed inputs, show a message, or open a page. */
    on_result: z.array(onResultSchema).max(5).optional(),
    ...instantFeedback,
  }).strict(),
  z.object({ kind: z.literal('open_page'), page_slug: slugSchema, filters: passFiltersSchema, /** The page's parameters → value sources (lib/apps/variables.ts). */ params: paramMapSchema, /** A page of another app (its slug); opens there with the viewer's own access to it. */ app: slugSchema.optional() }).strict(),
  z.object({ kind: z.literal('open_url'), url: safeUrl, new_tab: z.boolean().default(true) }).strict(),
  z.object({ kind: z.literal('open_report'), report_id: uuid }).strict(),
  z.object({ kind: z.literal('download_report'), report_id: uuid }).strict(),
  z.object({ kind: z.literal('open_record'), table_id: uuid, row_id: z.string().max(80).nullable().optional() }).strict(),
  z.object({ kind: z.literal('claim_next'), team: z.union([z.literal('my_teams'), uuid]).default('my_teams') }).strict(),
  z.object({ kind: z.literal('copy_link'), target: z.union([z.literal('this_page'), safeUrl]).default('this_page') }).strict(),
  z.object({ kind: z.literal('set_filter'), filter: filterIdSchema, value: z.string().max(200).nullable() }).strict(),
  /** Nothing of its own: the page's / app's rules for this button (When button clicked) do the work. */
  z.object({ kind: z.literal('run_rules') }).strict(),
  /**
   * Act on an open workflow task (complete with an outcome and mapped values, claim, reassign —
   * lib/tasks/task-action-config.ts): runs at once on the server as the viewer, through a page rule
   * the save derives (lib/apps/button-rules.ts), then success_message and a refresh.
   */
  taskActionButtonSchema,
])
export type ButtonAction = z.infer<typeof buttonActionSchema>
export const BUTTON_ACTION_KINDS = ['new_submission', 'start_workflow', 'open_page', 'open_url', 'open_report', 'download_report', 'open_record', 'claim_next', 'copy_link', 'set_filter', 'run_rules', 'task_action'] as const

/** Live counts a button or menu entry can show as a badge (read as the viewer). */
export const BADGE_SOURCES = ['my_tasks', 'queue', 'overdue', 'my_submissions', 'running_runs'] as const
export type BadgeSource = (typeof BADGE_SOURCES)[number]

/** Who sees a button / menu entry, beyond governance: app roles, and optionally only some teams / roles. Empty = everyone. */
export const visibilitySchema = z.object({
  app_roles: z.array(z.enum(['viewer', 'contributor', 'editor'])).max(3).default([]),
  teams: z.array(uuid).max(20).default([]),
  roles: z.array(uuid).max(20).default([]),
}).strict()
export type Visibility = z.output<typeof visibilitySchema>

export { normaliseAppStyle }
export { OPEN_MODES, openModeSchema, type OpenModeKind, type OpenMode } from './schema-base'
import { openModeSchema } from './schema-base'

export const BUTTON_VARIANTS = ['primary', 'secondary', 'outline', 'ghost', 'link', 'danger'] as const
export const BUTTON_COLORS = ['theme', 'app', 'success', 'warning', 'danger', 'info'] as const

export const actionButtonSchema = z.object({
  label: shortText(60).min(1),
  icon: shortText(40).nullable().optional(),
  icon_position: z.enum(['left', 'right', 'only']).default('left'),
  /** Phase 1 values: primary / secondary. */
  style: z.enum(BUTTON_VARIANTS).default('primary'),
  color: z.enum(BUTTON_COLORS).default('theme'),
  /** Custom colours for this button (lib/apps/style.ts; each optional, light / dark). */
  colors: buttonColorsSchema.nullable().optional(),
  size: z.enum(['sm', 'md', 'lg', 'xl']).default('md'),
  shape: z.enum(['rounded', 'pill', 'square']).default('rounded'),
  full_width: z.boolean().default(false),
  description: shortText(160).nullable().optional(),
  badge: z.enum(BADGE_SOURCES).nullable().optional(),
  /** Shown disabled with this reason as its tooltip. */
  disabled_reason: shortText(160).nullable().optional(),
  /**
   * Shown only while these conditions hold, over the page's values —
   * {{var.x}}, {{filter.x}}, {{param.x}}, {{sys.user.*}}, {{widget.<id>.*}}
   * (the rules' condition groups: column = the value's path, e.g.
   * "var.p_active", operator, value). E.g. "Switch off" only when
   * var.p_active equals "Yes". Presentation only: the workflow it starts
   * must still check (the server never trusts the page).
   */
  show_if: conditionGroupSchema.nullable().optional(),
  /** Shown but disabled while these conditions hold, with `disable_if_reason` as its tooltip. */
  disable_if: conditionGroupSchema.nullable().optional(),
  disable_if_reason: shortText(160).nullable().optional(),
  confirm: z.object({ title: shortText(120).min(1), message: shortText(400).default('') }).strict().nullable().optional(),
  /** A single key (with Alt / Shift) that presses it, e.g. "alt+n". */
  shortcut: z.string().regex(/^((alt|shift)\+)*[a-z0-9]$/i, 'e.g. alt+n').nullable().optional(),
  visibility: visibilitySchema.nullable().optional(),
  /** How the target opens (forms, pages, reports, records, workflow start forms). Default: the action's own (a form's `open`, a page: navigate). */
  open_mode: openModeSchema.nullable().optional(),
  /** In the widget's ⋮ "More" menu (after the other buttons) instead of drawn as a button; tone danger draws it red. */
  menu: z.boolean().optional(),
  action: buttonActionSchema,
}).strict()
export type ActionButton = z.infer<typeof actionButtonSchema>

/**
 * What a data widget shows when it has no rows (data_grid, card_view,
 * filtered_list, table_view, record_details, conversation): a title, a text,
 * a different text while filters or search are active, an icon and one
 * button (the actions widget's button: open a form / page / link, start a
 * workflow with inputs + prompt, set a filter …; app roles, visibility and
 * object permissions apply as for any button). Unset: the built-in message.
 */
export const emptyStateSchema = z.object({
  title: shortText(120).nullable().optional(),
  text: shortText(300).nullable().optional(),
  /** Shown instead of text while a page filter or the widget's search is set. */
  filtered_text: shortText(300).nullable().optional(),
  icon: shortText(60).nullable().optional(),
  action: actionButtonSchema.refine((b) => b.action.kind !== 'claim_next', 'Claim next task is a Buttons widget action').nullable().optional(),
}).strict()
export type EmptyState = z.infer<typeof emptyStateSchema>

/** Click-through: clicking a segment / row / group sets a page filter, or opens a page with that filter set. */
export const clickSchema = z.object({
  filter: filterIdSchema.nullable().optional(),
  page: slugSchema.nullable().optional(),
}).strict().nullable().optional()
export type ClickTarget = z.infer<typeof clickSchema>

/** A data table / report / API reference column, or a config text with {{column}} placeholders. */
const colKey = shortText(80)

/** How a card field's value shows: as written (default), a number, money, a percentage (0–100), a date, or a progress bar (value of `max`, default 100). */
export const CARD_FIELD_FORMATS = ['text', 'number', 'currency', 'percent', 'date', 'datetime', 'relative', 'badge', 'boolean', 'progress', 'link', 'email', 'phone', 'image', 'html', 'qr', 'gallery', 'links', 'icon', 'color'] as const
export const BADGE_TONES = ['neutral', 'info', 'success', 'warning', 'danger', 'accent'] as const
export type BadgeTone = (typeof BADGE_TONES)[number]
export type CardFieldFormat = (typeof CARD_FIELD_FORMATS)[number]
/** Operators of a format's tone_rules conditions (the row-action show_if set). */
export const TONE_RULE_OPERATORS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'in', 'is_set', 'is_not_set'] as const
export const cardFieldSchema = z.object({
  key: colKey.min(1),
  label: shortText(60).nullable().optional(),
  icon: shortText(40).nullable().optional(),
  format: z.enum(CARD_FIELD_FORMATS).optional(),
  /** format icon: the value names an icon — lucide (default) or material (Material Symbols: school, emoji_events …; a value "material:x" works in either). */
  icon_set: z.enum(['lucide', 'material']).optional(),
  /** Currency format: the ISO code (default: the column's currency, else USD). */
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  /** Number / currency / percent: decimal places. */
  decimals: z.number().int().min(0).max(6).optional(),
  /** Number / currency: the value is in minor units (Stripe-style cents: 1999 → 19.99). */
  minor_units: z.boolean().optional(),
  /** Progress: the value that fills the bar (default 100). */
  max: z.number().positive().optional(),
  /** datetime / relative: the IANA time zone the time shows in (default: the viewer's). */
  time_zone: z.string().regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/, 'An IANA time zone, e.g. Pacific/Auckland').max(60).optional(),
  /** datetime / relative: a field of the same row / record holding the IANA zone to show the time in (e.g. a class's timeZone); falls back to time_zone. */
  time_zone_field: colKey.optional(),
  /** datetime: show the zone's short name after the time (MST, NZDT) — default on with time_zone_field. */
  show_zone: z.boolean().optional(),
  /** badge: the pill colour per value (case-insensitive; others: by status word, else neutral). */
  tones: z.record(shortText(80).min(1), z.enum(BADGE_TONES)).refine((r) => Object.keys(r).length <= 30, 'At most 30 tones').optional(),
  /** badge / boolean / text: the label shown per value (case-insensitive; under_review → Under review, true → Bank verified). */
  labels: z.record(shortText(80).min(1), shortText(80).min(1)).refine((r) => Object.keys(r).length <= 30, 'At most 30 labels').optional(),
  /** badge: an icon per value (an app icon name, e.g. priority high → ArrowUp). */
  icons: z.record(shortText(80).min(1), shortText(40).min(1)).refine((r) => Object.keys(r).length <= 30, 'At most 30 icons').optional(),
  /** Record details: a copy button beside the value. */
  copy: z.boolean().optional(),
  /** Shown (muted) instead of "—" when the value is empty, e.g. "Not seen since tracking began"; a set value keeps its format. */
  empty_text: shortText(120).nullable().optional(),
  /** A second, muted line under the value: another field of the row (a dotted path, a lookup or a computed column — combine fields with a computed column). */
  secondary: colKey.nullable().optional(),
  /** How the second line shows (default text); currency / decimals / minor_units / time_zone of this format apply. */
  secondary_format: z.enum(['text', 'number', 'currency', 'percent', 'date', 'datetime', 'relative']).optional(),
  /** A round avatar before the value: true (initials of the value) or a field holding an https image URL (initials when it is empty). */
  avatar: z.union([z.literal(true), colKey.min(1)]).nullable().optional(),
  /**
   * Colour the value by conditions over the row (first match wins): each
   * { when: { match, conditions: [{ column: "row.seats", operator, value }] }, tone }.
   * A badge / boolean takes the tone as its pill colour; other formats colour the text.
   */
  tone_rules: z.array(z.object({
    when: z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(z.object({ column: z.string().min(1).max(200), operator: z.enum(TONE_RULE_OPERATORS), value: z.string().max(400).optional(), /** Compare with another field of the same row ("row.maxStudents") instead of value; value may also hold {{row.x}}. */ value_column: z.string().min(1).max(200).optional() }).strict()).min(1).max(5) }).strict(),
    tone: z.enum(BADGE_TONES),
  }).strict()).max(10).optional(),
}).strict()
export type CardField = z.output<typeof cardFieldSchema>
/** A data grid column / record card field format: the card field formats without key and icon, plus a label and a width (data grid, px). */
export const columnFormatSchema = cardFieldSchema.omit({ key: true, icon: true }).extend({ width: z.number().int().min(48).max(800).optional() })
export type ColumnFormat = z.output<typeof columnFormatSchema>
/** Formats by column key (data grid, record card): columns not listed show as written. */
const columnFormats = z.record(colKey.min(1), columnFormatSchema).refine((r) => Object.keys(r).length <= 30, 'At most 30 column formats').nullable().optional()

/** Card view layout presets (template.preset): standard keeps image_style's arrangement. */
export const CARD_PRESETS = ['standard', 'image_top', 'image_left', 'image_right', 'overlay', 'avatar_list', 'tile', 'gallery', 'compact_row', 'stat'] as const
export const CARD_IMAGE_ASPECTS = ['auto', '1:1', '4:3', '16:9', '3:4'] as const
export const MAX_CARD_FIELDS = 12

/** Card template (Card view widget). */
export const cardTemplateSchema = z.object({
  title: colKey.default(''),
  subtitle: colKey.nullable().optional(),
  description: colKey.nullable().optional(),
  image: colKey.nullable().optional(),
  image_style: z.enum(['cover', 'avatar', 'none']).default('none'),
  badge: colKey.nullable().optional(),
  /** Badge colour by value: { value → tone }. */
  badge_colors: z.array(z.object({ value: shortText(80), tone: z.enum(['neutral', 'info', 'success', 'warning', 'danger', 'accent']) }).strict()).max(20).default([]),
  fields: z.array(cardFieldSchema).max(MAX_CARD_FIELDS).default([]),
  footer: colKey.nullable().optional(),
  /** How the footer value shows (as a field's format: a date, money, …); default as written. */
  footer_format: z.enum(CARD_FIELD_FORMATS).optional(),
  /* Card view extensions (all optional: a template without them renders as before). */
  /** The card's arrangement (default standard: as image_style says). */
  preset: z.enum(CARD_PRESETS).optional(),
  /** How the picture fills its box (default cover). */
  image_fit: z.enum(['cover', 'contain']).optional(),
  /** The picture's shape (default auto: a strip above the card / a 9-unit square beside it). */
  image_aspect: z.enum(CARD_IMAGE_ASPECTS).optional(),
  image_shape: z.enum(['rounded', 'square', 'circle']).optional(),
  /** No picture: initials of the title, an icon, or nothing (default: initials for avatars, nothing for covers). */
  image_placeholder: z.enum(['initials', 'icon', 'none']).optional(),
  /** A field holding several pictures (a list or comma-separated https URLs): the first with a count, or a strip of up to four. */
  images: colKey.nullable().optional(),
  images_display: z.enum(['count', 'strip']).optional(),
  /** Lines of description before it is cut off (default 2). */
  description_lines: z.number().int().min(1).max(5).optional(),
  /** Fields as label / value rows (default), a two-column grid, or inline chips. */
  field_layout: z.enum(['list', 'grid', 'inline']).optional(),
  /** More badges after the first (each a field and its colours by value). */
  badges: z.array(z.object({ key: colKey.min(1), colors: z.array(z.object({ value: shortText(80), tone: z.enum(BADGE_TONES) }).strict()).max(20).default([]) }).strict()).max(3).optional(),
  /** A coloured edge on the card from a field's value ({ value → tone }; an unlisted value: no edge). */
  accent_key: colKey.nullable().optional(),
  accent_colors: z.array(z.object({ value: shortText(80), tone: z.enum(BADGE_TONES) }).strict()).max(20).optional(),
}).strict()
export type CardTemplate = z.output<typeof cardTemplateSchema>

export const cardActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('detail'), label: shortText(40).default('Details') }).strict(),
  z.object({ kind: z.literal('open_page'), label: shortText(40).min(1), page_slug: slugSchema, filter: filterIdSchema, value_key: colKey.min(1), /** A page of another app (its slug). */ app: slugSchema.optional() }).strict(),
  z.object({ kind: z.literal('open_url'), label: shortText(40).min(1), url: shortText(2000).min(1) }).strict(),
  z.object({ kind: z.literal('start_workflow'), label: shortText(40).min(1), workflow_id: uuid }).strict(),
  z.object({ kind: z.literal('open_form'), label: shortText(40).min(1), form_id: uuid, prefill: z.array(z.object({ field: shortText(80).min(1), key: colKey.min(1) }).strict()).max(20).default([]), params: paramMapSchema }).strict(),
])
export type CardAction = z.infer<typeof cardActionSchema>

/** Form embed prefill: a form field ← 'me' (the viewer's id / email / name), a page filter, or a fixed value. */
export const prefillSchema = z.object({
  field: shortText(80).min(1),
  from: z.enum(['me_id', 'me_email', 'me_name', 'filter', 'value']),
  filter: filterIdSchema.nullable().optional(),
  value: shortText(400).nullable().optional(),
}).strict()
export type Prefill = z.infer<typeof prefillSchema>

/** A tab's direct target: a form (filled edge to edge), an app page, a report, a data table (optionally a view) or an external URL (embed allow-list). */
export const tabTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('form'), form_id: uuid, hide_header: z.boolean().default(true), params: paramMapSchema }).strict(),
  z.object({ kind: z.literal('page'), page_slug: slugSchema, filters: passFiltersSchema, params: paramMapSchema }).strict(),
  z.object({ kind: z.literal('report'), report_id: uuid }).strict(),
  z.object({ kind: z.literal('table'), table_id: uuid, view_id: z.string().max(80).nullable().optional() }).strict(),
  z.object({ kind: z.literal('url'), url: z.string().trim().max(2000).refine((u) => /^https:\/\//i.test(u), 'Use an https:// address') }).strict(),
])
export type TabTarget = z.infer<typeof tabTargetSchema>

const widgetIds = z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/i)).max(MAX_CHILDREN_PER_CONTAINER)
const TASK_STATUSES = ['todo', 'in_progress', 'blocked', 'completed', 'cancelled'] as const
const taskScope = z.enum(['mine', 'team', 'all']).default('mine')
const intervalSchema = z.enum(['day', 'week', 'month']).default('week')
/**
 * Agent insights widgets (lib/agents/insights.ts): whose runs (scope — the
 * server decides what the viewer may see: their own, their reports, teams
 * they lead, the workspace), which agent, agent runs and / or in-product
 * Agent requests, and the period (default the last 30 days).
 */
const agentInsightCore = {
  scope: z.enum(INSIGHT_SCOPES).default('me'),
  /** scope "team": the team (or a page filter). */
  team: teamInputSchema,
  agent_id: idInputSchema,
  include: z.enum(INSIGHT_INCLUDE).default('all'),
  date_range: dateRangeInputSchema,
}
const insightMeasure = z.enum(INSIGHT_MEASURES).default('runs')
const numberFormat = { format: z.enum(['number', 'currency', 'percent']).default('number'), currency: z.string().regex(/^[A-Z]{3}$/).default('USD'), /** Values are in minor units (cents): shown ÷ 100. */ minor_units: z.boolean().optional() }
/**
 * Data table rows only: conditions every row must meet (AND). A condition
 * whose value is empty — e.g. bound to a page filter nobody set — is skipped,
 * so one filter can cross-filter several widgets. Values may bind to a page
 * filter, parameter, variable or system value ({ filter: "sys.user.name" }).
 */
export const ROW_CONDITION_OPS = ['equals', 'not_equals', 'contains', 'starts_with', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'not_empty'] as const
export const rowConditionSchema = z.object({
  column: z.string().trim().min(1).max(80),
  op: z.enum(ROW_CONDITION_OPS).default('equals'),
  value: z.union([z.string().trim().max(200), z.number(), z.boolean(), filterRefSchema]).nullable().optional(),
}).strict()
export type RowCondition = z.output<typeof rowConditionSchema>
const rowWhere = { where: z.array(rowConditionSchema).max(10).nullable().optional() }
/** Data table rows: where (above) and the date column that time grouping and the date range use (default: when the row was created). */
/**
 * The built-in "UserTasks instance" source (source: 'instance'): which fact
 * dataset, optionally one workspace (an id or a page filter / param). Read
 * for instance admins only; everyone else sees an access message.
 */
const instanceFactInputs = {
  dataset: z.enum(INSTANCE_FACT_DATASETS).nullable().optional(),
  instance_workspace: idInputSchema,
}
const rowScope = { ...rowWhere, date_field: z.string().trim().max(80).nullable().optional(), ...instanceFactInputs }

/**
 * Lists from the "UserTasks instance" source (data grid / card view with
 * source 'instance'): the dataset and its parameters (literal values, or
 * {{filter:<id>}} / {{param.<name>}} page filters and params).
 */
const instanceListInputs = {
  instance_dataset: z.enum(INSTANCE_DATASETS).nullable().optional(),
  instance_params: z.partialRecord(z.enum(['q', 'workspace_id', 'user_id', 'status', 'plan', 'days']), z.union([z.string().max(200), filterRefSchema])).nullable().optional(),
}

/**
 * API reference inputs (widgets with source "reference"; lib/apps/reference-source.ts):
 * each DECLARED input of the reference ← a value. A value is
 *  - text, with tokens: {{me_id}}, {{me_email}}, {{filter:<id>}}, {{filter:var.<name>}} /
 *    param. / sys., and in grids {{page.size}}, {{page.cursor}}, {{page.offset}}, {{page.sort}}, {{page.q}};
 *  - a binding: { filter: "<id>" | "var.x" | "param.x" | "sys.…", part?: "from" | "to", as? } —
 *    the filter's value (a date range's start / end as an ISO time);
 *  - a where list built from filters: { build: [{ field, op, value? | from: binding, as? }] } →
 *    [{ field, op, value }] as JSON; a clause whose filter has no value is dropped
 *    (no clauses: the input is not sent). op "in" / "not-in" / "array-contains-any"
 *    split a comma-joined value ("open,in_progress") into a list.
 */
export const REFERENCE_VALUE_TYPES = ['text', 'number', 'boolean', 'timestamp', 'iso', 'date', 'json_list'] as const
export const REFERENCE_WHERE_OPS = ['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any', 'is_set', 'is_not_set'] as const
/** Ops that need no value and are always applied in memory (null, missing, "" and [] are "not set"). */
export const PRESENCE_OPS: ReadonlySet<string> = new Set(['is_set', 'is_not_set'])
export const referenceBindingSchema = z.object({
  filter: z.string().min(1).max(40),
  /** A date range filter: its start ("from", 00:00 of the day) or end ("to", the end of the day). */
  part: z.enum(['from', 'to']).optional(),
  /** How the value is sent: text (default), number, boolean, timestamp ({"$timestamp": ISO}), iso (ISO text) or date (YYYY-MM-DD). */
  as: z.enum(REFERENCE_VALUE_TYPES).optional(),
}).strict()
export type ReferenceBinding = z.infer<typeof referenceBindingSchema>
export const referenceClauseSchema = z.object({
  field: z.string().trim().min(1).max(120),
  op: z.enum(REFERENCE_WHERE_OPS).default('=='),
  value: z.union([z.string().max(400), z.number(), z.boolean(), z.array(z.union([z.string().max(200), z.number(), z.boolean()])).max(30)]).nullable().optional(),
  from: referenceBindingSchema.nullable().optional(),
  as: z.enum(REFERENCE_VALUE_TYPES).optional(),
  /** "memory": not sent to the API; applied to the returned rows instead (lib/apps/memory-where.ts) — for clauses the source can't serve. */
  apply: z.enum(['server', 'memory']).optional(),
}).strict()
export type ReferenceClause = z.infer<typeof referenceClauseSchema>
export const referenceInputValueSchema = z.union([
  z.string().max(400),
  referenceBindingSchema,
  z.object({ build: z.array(referenceClauseSchema).max(10) }).strict(),
])
export type ReferenceInputValue = z.infer<typeof referenceInputValueSchema>
export const referenceInputsSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/), referenceInputValueSchema).refine((r) => Object.keys(r).length <= 20, 'At most 20 inputs')
const resultsPathSchema = z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/)
/** Reading an API reference (data grid, table, list, record card, metric, KPI, chart): as card view's reference source. */
const referenceSource = {
  reference_id: idInputSchema,
  reference_inputs: referenceInputsSchema.optional(),
  /** Path to the records (a list) or the record (one object) in the response, e.g. rows or data. */
  results_path: resultsPathSchema.nullable().optional(),
  /** A designer with Manage references allows app viewers (without integration access) to see this API data. */
  allow_viewers: z.boolean().optional(),
  /** Seconds a response is reused (default 60; 0: every read calls the API). */
  cache_ttl_s: z.number().int().min(0).max(3600).optional(),
  /**
   * Filters applied to the returned rows in memory (lib/apps/memory-where.ts):
   * clauses { field, op, value | from: { filter, part?, as? } } bound to page
   * filters / variables — for APIs that take no filter inputs (a callable)
   * or filter combinations the source can't serve. At most the rows one read keeps.
   */
  reference_where: z.array(referenceClauseSchema).max(10).optional(),
  /**
   * Rows one read keeps (the widget's Row limit): a chart or number over a
   * long period of many rows. Default: the reference's own row limit (a
   * custom reference's max_rows, default 1,000), else 1,000. At most the
   * reference's limit and the workspace ceiling (references.max_rows_ceiling,
   * default 50,000) — enforced when read (lib/custom-references/row-limits).
   */
  max_rows: z.number().int().min(1).max(ROW_LIMIT_HARD_MAX).optional(),
}
/** A grid column joined from another API reference by a key (lib/services/app-reference-lookups.ts). */
export const referenceLookupSchema = z.object({
  column: colKey.min(1),
  label: shortText(60).nullable().optional(),
  /** Not a visible column: only for a second line, a tone rule, sort, search or a row action's values. */
  hidden: z.boolean().optional(),
  /** The lookup reference (a lookup without one, or without key_field, is left empty). */
  reference_id: z.string().max(64),
  /** Its inputs as any widget's; an input with {{key}} reads once per row key (e.g. document_path "users/{{key}}"), else the reference is read once and matched. */
  reference_inputs: referenceInputsSchema.optional(),
  results_path: resultsPathSchema.nullable().optional(),
  /** The row's field holding the key (e.g. hostId). */
  key_field: colKey,
  /** Read-once lookups: the lookup row's field matched to the key (default id / _id). */
  match_field: colKey.nullable().optional(),
  /** value (the matched row's `field`), or count / sum / min / max / avg of `field` over every matched row. */
  aggregate: z.enum(['value', 'count', 'sum', 'min', 'max', 'avg']).nullable().optional(),
  field: colKey.nullable().optional(),
}).strict()
/** A grid column worked out from the row's fields after lookups: "{{=ROUND(bookings / views * 100, 1)}}". */
export const computedColumnSchema = z.object({ column: colKey.min(1), label: shortText(60).nullable().optional(), expression: z.string().min(1).max(500), /** Not a visible column: only for a second line, a tone rule, sort, search or a row action's values. */ hidden: z.boolean().optional() }).strict()
/** Grids over a reference: server paging (inputs use {{page.*}}) — where the next page's cursor is in the response (default next_cursor). */
const referenceGrid = {
  ...referenceSource,
  lookups: z.array(referenceLookupSchema).max(8).optional(),
  computed: z.array(computedColumnSchema).max(10).optional(),
  next_cursor_path: resultsPathSchema.nullable().optional(),
  /** Search (the grid's search box / a bound text filter) matches these fields (default: every shown column). */
  search_fields: z.array(colKey.min(1)).max(20).optional(),
  /** Clicking a row opens a drawer with every field of the row (as well as raising "row clicked"). */
  row_detail: z.boolean().optional(),
  /** Alternate row shading. */
  zebra: z.boolean().optional(),
}

/**
 * Runs (recent with source runs) and tasks (task list) of one record: only those whose workflow run has the
 * variable `run_variable` equal to `run_value` (text, or a page filter / variable: { filter: "ticket" }) —
 * e.g. the runs of "New support ticket" whose ticket_id is the page's ticket. No value: nothing is shown.
 */
const runVariableFilter = {
  run_variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'A workflow variable name').nullable().optional(),
  run_value: textInputSchema,
}

/**
 * A ratio: the metric's own aggregate ÷ this one (read rate = Σ readCount ÷
 * Σ recipientCount; conversion = bookings ÷ views). Over the same rows, or —
 * API references — another reference's rows (reference_id + inputs).
 * With format percent the ratio shows ×100. Division by zero: empty.
 */
export const ratioOfSchema = z.object({
  aggregate: z.enum(METRIC_AGGREGATES).default('count'),
  field: shortText(80).nullable().optional(),
  reference_id: z.string().max(64).nullable().optional(),
  reference_inputs: referenceInputsSchema.optional(),
  results_path: resultsPathSchema.nullable().optional(),
  reference_where: z.array(referenceClauseSchema).max(10).optional(),
}).strict()
const metricCore = {
  source: z.enum(METRIC_SOURCES).default('tasks'),
  aggregate: z.enum(METRIC_AGGREGATES).default('count'),
  field: shortText(80).nullable().optional(),
  ratio_of: ratioOfSchema.nullable().optional(),
  ...scopeInputs,
  ...numberFormat,
  ...rowScope,
  ...referenceSource,
}

/**
 * Extra app-menu entries beside the pages: a link (URL / path), a form opened
 * from the menu, a page of the app (with filter values), a divider, or a
 * group (a labelled section / one level of nested entries). Entries may show
 * a live badge and carry visibility rules; every entry is governance-filtered.
 */
const menuCommon = {
  label: shortText(60).min(1),
  icon: shortText(40).nullable().optional(),
  badge: z.enum(BADGE_SOURCES).nullable().optional(),
  visibility: visibilitySchema.nullable().optional(),
}
const menuLeafSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('url'), ...menuCommon, url: safeUrl, new_tab: z.boolean().default(false) }).strict(),
  z.object({ kind: z.literal('form'), ...menuCommon, form_id: uuid, open: z.enum(['modal', 'page']).default('modal'), open_mode: openModeSchema.nullable().optional(), params: paramMapSchema }).strict(),
  z.object({ kind: z.literal('page'), ...menuCommon, page_slug: slugSchema, filters: passFiltersSchema, params: paramMapSchema, open_mode: openModeSchema.nullable().optional(), /** A page of another app (its slug): the entry links there. */ app: slugSchema.optional() }).strict(),
  z.object({ kind: z.literal('report'), ...menuCommon, report_id: uuid, open_mode: openModeSchema.nullable().optional() }).strict(),
  z.object({ kind: z.literal('record'), ...menuCommon, table_id: uuid, row_id: z.string().max(80).nullable().optional(), open_mode: openModeSchema.nullable().optional() }).strict(),
  z.object({ kind: z.literal('workflow'), ...menuCommon, workflow_id: uuid, open_mode: openModeSchema.nullable().optional() }).strict(),
  /** A tasks view of the product (/tasks?view=…). */
  z.object({ kind: z.literal('tasks'), ...menuCommon, view: z.enum(['mine', 'queue', 'team', 'all']).default('mine') }).strict(),
  z.object({ kind: z.literal('divider'), label: shortText(60).default('') }).strict(),
  z.object({ kind: z.literal('heading'), label: shortText(60).min(1) }).strict(),
])
export type AppMenuLeaf = z.infer<typeof menuLeafSchema>
const menuSubgroupSchema = z.object({ kind: z.literal('group'), ...menuCommon, items: z.array(menuLeafSchema).max(MAX_MENU_ITEMS).default([]) }).strict()
export type AppMenuSubgroup = z.infer<typeof menuSubgroupSchema>
/** A group: a labelled section with entries and (one more level) sub-groups. */
export const menuGroupSchema = z.object({ kind: z.literal('group'), ...menuCommon, items: z.array(z.union([menuLeafSchema, menuSubgroupSchema])).max(MAX_MENU_ITEMS).default([]), collapsed: z.boolean().default(false) }).strict()
export type AppMenuGroup = z.infer<typeof menuGroupSchema>
export const menuItemSchema = z.union([menuLeafSchema, menuGroupSchema])
export type AppMenuItem = z.infer<typeof menuItemSchema>

/** task_list table columns (display: table). */
export const TASK_LIST_COLUMNS = ['title', 'process', 'stage', 'status', 'priority', 'due', 'assignee', 'team', 'created', 'updated'] as const
export type TaskListColumn = (typeof TASK_LIST_COLUMNS)[number]
export const DEFAULT_TASK_LIST_COLUMNS: readonly TaskListColumn[] = ['title', 'process', 'status', 'priority', 'due', 'assignee']
/** Most rows a task_list loads with "Load more". */
export const MAX_TASK_LIST_ROWS = 500

/** Input widget kinds (R1 controls). */
export const INPUT_KINDS = ['text', 'textarea', 'number', 'date', 'select', 'toggle', 'address', 'reference', 'rich_text'] as const

/** The Input widget's config (also each field of a composer). */
const inputWidgetSchema = z.object({
    variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/, 'A variable name').nullable().default(null),
    kind: z.enum(INPUT_KINDS).default('text'),
    label: shortText(120).nullable().optional(),
    placeholder: shortText(200).nullable().optional(),
    help: shortText(400).nullable().optional(),
    /** select: the choices (value and an optional label). */
    options: z.array(z.object({ value: shortText(200), label: shortText(200).nullable().optional() }).strict()).max(100).default([]),
    /**
     * address: suggestions from a map connector (its tenant connector id),
     * read on the server from this saved widget. The variable gets the
     * formatted address; a declared `<variable>_address` variable gets the
     * picked address object (line1, city, region, postcode, lat, lng…).
     */
    address: z.object({
      connector_id: z.string().uuid(),
      countries: z.array(z.string().regex(/^[A-Za-z]{2}$/)).max(15).optional(),
    }).strict().nullable().optional(),
    /** reference: the searchable picker's API reference (as a prompt field's options_reference); multiple: values comma-joined. */
    options_reference: promptFieldSchema.shape.options_reference,
    multiple: z.boolean().optional(),
    /** rich_text: the variable gets sanitised HTML (default) or Markdown; toolbar basic | full; tokens insert at the cursor. */
    output: z.enum(['html', 'markdown']).optional(),
    /** rich_text: Markdown dialect options, a colour palette and a table button (as prompt rich_text fields). */
    markdown: richTextMarkdownSchema.optional(),
    colors: richTextColorsSchema.optional(),
    tables: z.boolean().optional(),
    toolbar: z.enum(['basic', 'full']).optional(),
    tokens: z.array(z.object({ token: z.string().max(120).min(1), label: z.string().trim().max(60).min(1) }).strict()).max(40).optional(),
    /** text / textarea: the most characters (a live counter near the limit; longer text is not set). */
    max_length: z.number().int().min(1).max(20_000).optional(),
    show_counter: z.boolean().optional(),
  }).strict()

/** Timeline look (lib/apps/timeline.ts): what an event's raw value reads as, its dot colour, date headings. */
const valueLabels = z.record(shortText(80).min(1), shortText(120).min(1)).refine((r) => Object.keys(r).length <= 100, 'At most 100 labels')
const valueTones = z.record(shortText(80).min(1), z.enum(BADGE_TONES)).refine((r) => Object.keys(r).length <= 100, 'At most 100 tones')
const timelineSourceLookShape = {
  /** Title text per value (case-insensitive), e.g. { class_deactivated: "Class withdrawn" }; `labels` (the card format's name) is accepted too. */
  title_labels: valueLabels.optional(),
  labels: valueLabels.optional(),
  /** A key without a label in words: class_deactivated → "Class deactivated" (default true). */
  humanise: z.boolean().optional(),
  /** Dot colour per value (neutral | info | success | warning | danger | accent) of tone_field (default: icon_field, else the title's value). */
  tones: valueTones.optional(),
  tone_field: colKey.nullable().optional(),
  /** The dot colour of items no tone names. */
  tone: z.enum(BADGE_TONES).nullable().optional(),
}
const timelineLookShape = {
  ...timelineSourceLookShape,
  /** Today / Yesterday / date headings between the days (times then show as 14:05). */
  group_by_date: z.boolean().optional(),
}

export const WIDGET_CONFIG_SCHEMAS = {
  actions: z.object({
    buttons: z.array(actionButtonSchema).max(12).default([]),
    /** row, column, grid tiles, or split (first button + a menu of the rest). */
    layout: z.enum(['row', 'column', 'grid', 'split']).default('row'),
    align: z.enum(['start', 'center', 'end', 'between']).default('start'),
    gap: z.enum(['sm', 'md', 'lg']).default('md'),
    split_label: shortText(40).nullable().optional(),
    /** The ⋮ menu of buttons marked menu: its label (accessible name / text) and icon (default EllipsisVertical, icon only). */
    menu_label: shortText(40).nullable().optional(),
    menu_icon: shortText(60).nullable().optional(),
  }).strict(),
  task_list: z.object({
    /** mine: assigned to me; queue: waiting for me or my teams to claim / accept; team: a team's tasks; all: any visible task. */
    scope: z.enum(['mine', 'queue', 'team', 'all']).default('mine'),
    ...scopeInputs,
    ...runVariableFilter,
    /** Rows shown (1–50); page_size, when set, takes over and "Load more" adds pages. */
    limit: z.number().int().min(1).max(50).default(10),
    /** Rows per page (1–100) with "Load more" (up to MAX_TASK_LIST_ROWS); default: limit. */
    page_size: z.number().int().min(1).max(100).nullable().optional(),
    /** The default sort (the viewer can change it when allow_sort). */
    sort: taskListSortSchema.nullable().optional(),
    /** The default advanced filters (the viewer can change or clear them when allow_filter); e.g. { status: ["todo", "in_progress", "blocked"] } for open, active work. */
    filters: taskListFiltersSchema.nullable().optional(),
    /** Search box, sort menu and filter panel in the widget header (default on). */
    allow_search: z.boolean().default(true),
    allow_sort: z.boolean().default(true),
    allow_filter: z.boolean().default(true),
    /** list: compact rows (default); table: columns with header sort. */
    display: z.enum(['list', 'table']).default('list'),
    /** Table columns, in order (display table; default: title, process, status, priority, due, assignee). */
    columns: z.array(z.enum(TASK_LIST_COLUMNS)).max(TASK_LIST_COLUMNS.length).nullable().optional(),
    show_claim: z.boolean().default(true),
    /** Open a task in the quick-view drawer (default) or its own page. */
    open_in: z.enum(['drawer', 'page']).default('drawer'),
  }).strict(),
  sla: z.object({
    source: z.enum(['tasks', 'runs']).default('tasks'),
    ...scopeInputs,
    /** Due within this many hours = at risk. */
    at_risk_hours: z.number().int().min(1).max(720).default(24),
  }).strict(),
  metric: z.object({
    source: z.enum(METRIC_SOURCES).default('tasks'),
    aggregate: z.enum(METRIC_AGGREGATES).default('count'),
    /** Data table column for sum / avg. */
    field: shortText(80).nullable().optional(),
    /** Show this ÷ another aggregate (a ratio; percent format ×100). */
    ratio_of: ratioOfSchema.nullable().optional(),
    ...scopeInputs,
    compare_previous: z.boolean().default(false),
    /** Optional icon chip (soft tint of the accent) beside the label. */
    icon: shortText(60).nullable().optional(),
    accent: z.enum(['blue', 'violet', 'teal', 'amber', 'rose', 'green']).nullable().optional(),
    /** caption, caption_when, alert (lib/apps/metric-caption.ts). */
    ...metricCaptionShape,
    click: clickSchema,
    /** Value the click sets the filter to (e.g. a status); empty: clear it. */
    click_value: z.string().max(200).nullable().optional(),
    format: z.enum(['number', 'currency', 'percent']).default('number'),
    /** Values are in minor units (cents): shown ÷ 100. */
    minor_units: z.boolean().optional(),
    /** Currency code for format currency (USD by default). */
    currency: z.string().regex(/^[A-Z]{3}$/).default('USD'),
    ...rowScope,
    ...referenceSource,
  }).strict(),
  chart: z.object({
    source: z.enum(METRIC_SOURCES).default('tasks'),
    chart: z.enum(CHART_KINDS).default('bar'),
    group_by: z.enum(GROUP_BYS).default('time'),
    /** stacked_bar / combo: the second dimension (series). */
    series_by: z.enum(['none', ...GROUP_BYS]).default('none'),
    /** scatter: the Y column (data table rows); value_field is X. */
    y_field: shortText(80).nullable().optional(),
    click: clickSchema,
    /** Data table column for group_by field. */
    field: shortText(80).nullable().optional(),
    interval: z.enum(['day', 'week', 'month']).default('day'),
    aggregate: z.enum(['count', 'sum', 'avg']).default('count'),
    value_field: shortText(80).nullable().optional(),
    ...scopeInputs,
    /** Most groups (field / status … charts; the rest become Other). Time charts show up to 366 buckets (the newest). */
    max_groups: z.number().int().min(2).max(60).default(8),
    /** Order of field groups: largest first (default), or the column's choices in order (stages, a funnel). */
    sort_by: z.enum(['value', 'choices']).optional(),
    ...rowScope,
    /** stacked_bar / combo with series_by field: the series column (default: `field`, so group and series need different columns). */
    series_field: shortText(80).nullable().optional(),
    /** combo with a series: this series is drawn as a line (e.g. Planned), the others as bars (no Total line). */
    line_series: shortText(80).nullable().optional(),
    /** Several numeric columns of the same rows as series (stacked_bar / combo): each summed (aggregate avg: averaged) per group; the point's value is their total. */
    value_fields: z.array(z.object({ field: shortText(80).min(1), label: shortText(60).nullable().optional() }).strict()).max(8).optional(),
    /** A line under the title over the charted rows: {{count}}, {{sum.<field>|currency}}, {{avg.<field>}} (lib/apps/metric-caption.ts tokens). */
    summary: z.string().trim().max(300).nullable().optional(),
    /** group_by time: the bucket still in progress (this day / week / month) is drawn faded. */
    highlight_partial: z.boolean().optional(),
    ...referenceSource,
  }).strict(),
  table_view: z.object({
    /** reference: rows of an API reference (read-only; shown as a data grid). */
    kind: z.enum(['report', 'data_table', 'reference']).default('data_table'),
    report_id: idInputSchema,
    table_id: idInputSchema,
    columns: z.array(shortText(80)).max(20).default([]),
    limit: z.number().int().min(1).max(100).default(20),
    ...rowWhere,
    ...referenceGrid,
    /** Reference rows: how column values show (as data grid formats; label, width). */
    formats: columnFormats,
    search: textInputSchema,
    sort: colKey.nullable().optional(),
    sort_dir: z.enum(['asc', 'desc']).optional(),
    /** No rows: title, text, filtered_text, icon and one button (emptyStateSchema). */
    empty: emptyStateSchema.nullable().optional(),
  }).strict(),
  /**
   * One widget of a saved report (a summary chart / number card by its chart
   * id, or @main: the report's main chart or table), drawn by the report's
   * renderer and run with the viewer's own report access. filters: "All" or
   * "Filtered by" conditions that only narrow the report (values: static,
   * logged-in user, date, date range, or a page filter / value binding).
   */
  report_widget: z.object({
    report_id: uuid.nullable().optional(),
    widget_id: z.union([z.literal('@main'), z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/)]).nullable().optional(),
    filters: widgetFilterSettingSchema.optional(),
  }).strict(),
  recent: z.object({
    source: z.enum(['submissions', 'runs']).default('submissions'),
    form_id: idInputSchema,
    workflow_id: idInputSchema,
    ...runVariableFilter,
    /** Submitted / started by. */
    person: userInputSchema,
    date_range: dateRangeInputSchema,
    limit: z.number().int().min(1).max(50).default(10),
  }).strict(),
  text: z.object({ html: z.string().max(20_000).default('') }).strict(),
  heading: z.object({
    text: shortText(200).default(''),
    subtitle: shortText(400).nullable().optional(),
    level: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(2),
  }).strict(),
  image: z.object({
    url: z.string().trim().max(2000).refine((u) => u === '' || /^(https:\/\/|\/(?!\/))/i.test(u), 'Use an https:// address or a path starting with /').default(''),
    alt: shortText(300).default(''),
    fit: z.enum(['cover', 'contain']).default('cover'),
    link: safeUrl.nullable().optional(),
  }).strict(),
  links: z.object({
    links: z.array(z.object({ label: shortText(80).min(1), url: safeUrl, description: shortText(200).nullable().optional() }).strict()).max(30).default([]),
  }).strict(),

  /* ── Phase 2: tasks ── */
  kanban: z.object({
    scope: taskScope,
    assignee: userInputSchema, team: teamInputSchema, workflow_id: idInputSchema, date_range: dateRangeInputSchema,
    columns: z.array(z.enum(TASK_STATUSES)).min(1).max(5).default(['todo', 'in_progress', 'blocked', 'completed']),
    /** Drag a card to another column to change its status (contributors with Complete tasks only; table source: Manage rows). */
    allow_drag: z.boolean().default(true),
    per_column: z.number().int().min(1).max(50).default(20),
    /** tasks (default): tasks in columns by status. table: data table rows in lanes by a column's value — dragging a card writes that column. */
    source: z.enum(['tasks', 'table']).optional(),
    table_id: idInputSchema,
    /** Table source: the column whose value puts a row in a lane (usually a choice column)… */
    lane_column: colKey.nullable().optional(),
    /** …and the lanes, in order (default: the column's choices). */
    lanes: z.array(shortText(80).min(1)).max(10).optional(),
    /** Table source: what each card shows (the Card view template). */
    template: cardTemplateSchema.nullable().optional(),
    /** Table source: a number column totalled in each lane's header (e.g. the amount). */
    sum_field: colKey.nullable().optional(),
    sum_format: z.enum(['number', 'currency']).optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    sort: colKey.nullable().optional(),
    sort_dir: z.enum(['asc', 'desc']).optional(),
    ...rowWhere,
  }).strict(),
  task_calendar: z.object({
    scope: taskScope,
    assignee: userInputSchema, team: teamInputSchema, workflow_id: idInputSchema, status: statusInputSchema,
    view: z.enum(['month', 'week']).default('month'),
  }).strict(),
  my_workload: z.object({
    at_risk_hours: z.number().int().min(1).max(720).default(24),
    click: clickSchema,
  }).strict(),
  overdue_list: z.object({
    scope: z.enum(['mine', 'team', 'all']).default('all'),
    assignee: userInputSchema, team: teamInputSchema, workflow_id: idInputSchema,
    limit: z.number().int().min(1).max(50).default(10),
    open_in: z.enum(['drawer', 'page']).default('drawer'),
  }).strict(),
  team_workload: z.object({
    team: teamInputSchema,
    workflow_id: idInputSchema,
    limit: z.number().int().min(1).max(50).default(12),
    /** Clicking a person sets this (person) filter. */
    click: clickSchema,
  }).strict(),

  /* ── Phase 2: SLA & performance ── */
  sla_trend: z.object({
    source: z.enum(['tasks', 'runs']).default('tasks'),
    assignee: userInputSchema, team: teamInputSchema, workflow_id: idInputSchema, date_range: dateRangeInputSchema,
    interval: intervalSchema,
  }).strict(),
  sla_breakdown: z.object({
    source: z.enum(['tasks', 'runs']).default('tasks'),
    by: z.enum(['workflow', 'team', 'assignee', 'form']).default('workflow'),
    workflow_id: idInputSchema, team: teamInputSchema, date_range: dateRangeInputSchema,
    at_risk_hours: z.number().int().min(1).max(720).default(24),
    limit: z.number().int().min(1).max(30).default(10),
    click: clickSchema,
  }).strict(),
  cycle_time: z.object({
    source: z.enum(['tasks', 'runs']).default('tasks'),
    assignee: userInputSchema, team: teamInputSchema, workflow_id: idInputSchema, date_range: dateRangeInputSchema,
    interval: intervalSchema,
  }).strict(),
  bottleneck: z.object({
    workflow_id: idInputSchema,
    team: teamInputSchema,
    limit: z.number().int().min(1).max(20).default(8),
  }).strict(),
  throughput: z.object({
    source: z.enum(['tasks', 'runs']).default('tasks'),
    assignee: userInputSchema, team: teamInputSchema, workflow_id: idInputSchema, date_range: dateRangeInputSchema,
    interval: intervalSchema,
  }).strict(),

  /* ── Phase 2: workflows ── */
  run_status: z.object({
    workflow_id: idInputSchema, person: userInputSchema, date_range: dateRangeInputSchema,
    click: clickSchema,
  }).strict(),
  recent_failures: z.object({
    workflow_id: idInputSchema, date_range: dateRangeInputSchema,
    limit: z.number().int().min(1).max(50).default(8),
  }).strict(),
  run_timeline: z.object({
    workflow_id: idInputSchema,
    /** Started by (default: the viewer). */
    person: userInputSchema,
  }).strict(),
  start_workflow: z.object({
    workflow_id: idInputSchema,
    button_label: shortText(60).default('Start'),
    description: shortText(400).nullable().optional(),
  }).strict(),

  /* ── Phase 2: forms ── */
  submission_trend: z.object({
    form_id: idInputSchema, person: userInputSchema, date_range: dateRangeInputSchema,
    interval: intervalSchema,
  }).strict(),
  form_embed: z.object({
    form_id: idInputSchema,
    prefill: z.array(prefillSchema).max(20).default([]),
    /** The form's declared parameters → value sources (lib/apps/params.ts). */
    params: paramMapSchema,
    after_submit: z.enum(['thank_you', 'reset', 'page', 'message']).default('thank_you'),
    after_page: slugSchema.nullable().optional(),
    after_message: shortText(400).nullable().optional(),
    hide_header: z.boolean().default(false),
    /** Viewers (read-only app role) or people who can't submit: show nothing, or a short notice. */
    unavailable: z.enum(['hide', 'notice']).default('hide'),
  }).strict(),
  my_submissions: z.object({
    form_id: idInputSchema, date_range: dateRangeInputSchema,
    limit: z.number().int().min(1).max(50).default(10),
  }).strict(),
  field_analytics: z.object({
    form_id: idInputSchema,
    /** Choice field key (empty: every choice field). */
    field: shortText(80).nullable().optional(),
    date_range: dateRangeInputSchema,
  }).strict(),

  /* ── Phase 2: data ── */
  data_grid: z.object({
    /** table (default): a data table; instance: the built-in "UserTasks instance" source (read-only, instance admins only); reference: an API reference's rows (read-only). */
    source: z.enum(['table', 'instance', 'reference']).optional(),
    ...instanceListInputs,
    ...referenceGrid,
    table_id: idInputSchema,
    view_id: shortText(80).nullable().optional(),
    columns: z.array(colKey).max(30).default([]),
    search: textInputSchema,
    /** Contributors with Manage rows can edit cells in place. */
    editable: z.boolean().default(false),
    group_by: colKey.nullable().optional(),
    page_size: z.number().int().min(5).max(100).default(25),
    /** Select rows and delete them (contributors with Manage rows; off by default). */
    allow_delete: z.boolean().optional(),
    /** Buttons for the selected rows: each runs the page's "Grid row action" rules once per selected row (event.row, event.label). */
    row_actions: z.array(rowActionSchema).max(6).optional(),
    /** Inline row actions as buttons (default) or all in a per-row ⋮ menu. */
    row_actions_display: z.enum(['inline', 'menu']).optional(),
    /** Export (CSV / Excel) of every row the grid shows the viewer — its search, filters and sort (lib/services/app-widget-actions.ts exportGridRows). */
    export: z.boolean().optional(),
    /** How column values show, by column key: number, currency, percent, date or a progress bar (editing keeps the raw value). */
    formats: columnFormats,
    /** The order rows open in (a column; default: newest first). Viewers re-sort by clicking a column header. */
    sort: colKey.nullable().optional(),
    sort_dir: z.enum(['asc', 'desc']).optional(),
    /** Viewers may save the grid's sort, search, columns and filters as their own named views (kept per person; lib/apps/grid-views.ts). */
    personal_views: z.boolean().optional(),
    ...rowWhere,
    /** No rows: title, text, filtered_text, icon and one button (emptyStateSchema). */
    empty: emptyStateSchema.nullable().optional(),
    /** Named sorts picked by a page filter (lib/apps/sort-presets.ts). */
    ...sortPresetsShape,
  }).strict(),
  record_card: z.object({
    /** table (default) or reference: one record of an API reference (e.g. Firestore Read Document with a page filter in document_path). */
    source: z.enum(['table', 'reference']).optional(),
    ...referenceSource,
    table_id: idInputSchema,
    /** A row id, or a page filter (text) holding one. */
    row_id: textInputSchema,
    fields: z.array(colKey).max(30).default([]),
    /** How field values show, by column key (as data grid formats). */
    formats: columnFormats,
    /** Under the fields: the record's change history (tables that record field changes; lib/services/data-table-audit.ts). */
    show_history: z.boolean().optional(),
  }).strict(),
  filtered_list: z.object({
    /** table (default) or reference: rows of an API reference (title / subtitle / click columns are field paths). */
    source: z.enum(['table', 'reference']).optional(),
    ...referenceSource,
    table_id: idInputSchema,
    view_id: shortText(80).nullable().optional(),
    title_column: colKey.nullable().optional(),
    subtitle_column: colKey.nullable().optional(),
    search: textInputSchema,
    show_search: z.boolean().default(true),
    limit: z.number().int().min(1).max(100).default(20),
    click: clickSchema,
    click_column: colKey.nullable().optional(),
    ...rowWhere,
    /** No rows: title, text, filtered_text, icon and one button (emptyStateSchema). */
    empty: emptyStateSchema.nullable().optional(),
  }).strict(),
  pivot: z.object({
    source: z.enum(SOURCES).default('tasks'),
    table_id: idInputSchema,
    rows: z.enum(GROUP_BYS).default('status'),
    row_field: colKey.nullable().optional(),
    columns: z.enum(['none', ...GROUP_BYS]).default('none'),
    column_field: colKey.nullable().optional(),
    interval: z.enum(['day', 'week', 'month']).default('month'),
    aggregate: z.enum(['count', 'sum', 'avg']).default('count'),
    value_field: colKey.nullable().optional(),
    /** Shade each cell by its value (a heat map), lightest = lowest. */
    heat: z.boolean().optional(),
    /** Show the Total row and column (default on). */
    totals: z.boolean().optional(),
    assignee: userInputSchema, team: teamInputSchema, workflow_id: idInputSchema, form_id: idInputSchema, status: statusInputSchema, date_range: dateRangeInputSchema,
    click: clickSchema,
    /** How cell values show (currency uses `currency`). */
    format: z.enum(['number', 'currency', 'percent']).optional(),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    ...rowScope,
  }).strict(),
  card_view: z.object({
    source: z.enum(['table', 'report', 'reference', 'instance']).default('table'),
    ...instanceListInputs,
    table_id: idInputSchema,
    view_id: shortText(80).nullable().optional(),
    report_id: idInputSchema,
    reference_id: idInputSchema,
    /** Declared reference inputs only: { input name → literal, me_email, me_id or {{filter:<id>}} }. */
    reference_inputs: referenceInputsSchema.default({}),
    /** Path to the array of records in the response (e.g. data.items). */
    results_path: z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/).nullable().optional(),
    /** A designer with Manage references allows app viewers (without integration access) to see this API data. */
    allow_viewers: z.boolean().default(false),
    cache_ttl_s: z.number().int().min(0).max(3600).default(60),
    template: cardTemplateSchema.default({ title: '', image_style: 'none', badge_colors: [], fields: [] }),
    actions: z.array(cardActionSchema).max(4).default([]),
    /** carousel: one scrolling row. */
    layout: z.enum(['grid', 'list', 'compact', 'carousel']).default('grid'),
    card_size: z.enum(['sm', 'md', 'lg']).default('md'),
    /** Grid: a fixed number of columns (1–6), or auto (as many as card_size fits; default). */
    columns: z.union([z.literal('auto'), z.number().int().min(1).max(6)]).optional(),
    gap: z.enum(['sm', 'md', 'lg']).optional(),
    /** compact: tighter padding and text. */
    density: z.enum(['comfortable', 'compact']).optional(),
    /** Cards under a heading per value of this field (in the order they arrive). */
    group_by: colKey.nullable().optional(),
    /** Pick cards: single or multi; the picked cards' ids go into a page or app variable (a list for multi). */
    selection: z.object({ mode: z.enum(['none', 'single', 'multi']).default('none'), variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/).nullable().optional() }).strict().optional(),
    sort: colKey.nullable().optional(),
    sort_dir: z.enum(['asc', 'desc']).default('asc'),
    search: textInputSchema,
    show_search: z.boolean().default(true),
    page_size: z.number().int().min(1).max(60).default(12),
    empty_text: shortText(200).nullable().optional(),
    click: clickSchema,
    click_key: colKey.nullable().optional(),
    /** API reference source: more record keys a card click carries to rules ({{event.row.<key>}}), besides the template's and those the page's rules read. Table, report and instance sources carry the whole record. */
    click_fields: z.array(colKey.min(1)).max(30).optional(),
    /** Table source only. */
    ...rowWhere,
    /** No rows: title, text, filtered_text, icon and one button (emptyStateSchema). */
    empty: emptyStateSchema.nullable().optional(),
    /** Fields worked out from each record (as data grid computed columns): use their column as a field key. */
    computed: z.array(computedColumnSchema).max(10).optional(),
    /** Fields joined from another API reference by a key, as data grid lookups (a host's name by hostId): use their column as a field key. */
    lookups: z.array(referenceLookupSchema).max(8).optional(),
    /** API reference / report / instance cards: filters applied to the records in memory (as data grid reference_where; lookup and computed fields too). */
    reference_where: z.array(referenceClauseSchema).max(10).optional(),
    /**
     * Actions on each card, as data grid row actions: start a workflow with
     * inputs from {{row.<field>}}, a prompt, confirm, show_if, result_variables
     * / on_result, or open a page — or, without an action, the page's "row
     * action" rules. Shown as buttons on the card, or in its ⋮ menu.
     */
    row_actions: z.array(rowActionSchema).max(10).optional(),
    row_actions_display: z.enum(['buttons', 'menu']).optional(),
    /** Export: CSV / Excel of every card shown (search and filters applied; the template's values), built on the server and audited. */
    export: z.boolean().optional(),
    /** Clicking a card (when no click-through or rule uses the click) opens a drawer with every field of the record. */
    row_detail: z.boolean().optional(),
    /** Named sorts picked by a page filter (lib/apps/sort-presets.ts). */
    ...sortPresetsShape,
  }).strict(),

  /**
   * One record of an API reference (e.g. Firestore Read Document with document_path "support_tickets/{{filter:ticket}}")
   * in labelled sections — formats incl. date / time, badges, links, email, phone, images, copy buttons. `publish`
   * puts fields of the loaded record into page variables ({ user_id: "userId" }) so other widgets bind to them.
   */
  record_details: z.object({
    source: z.enum(['reference']).default('reference'),
    ...referenceSource,
    sections: z.array(z.object({
      title: shortText(80).nullable().optional(),
      columns: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
      fields: z.array(cardFieldSchema).max(30).default([]),
    }).strict()).max(8).default([]),
    /** Page variable → field path of the loaded record (declared page variables; set each time the record loads). */
    /**
     * Page variables set from the record: name → a field path (as display
     * text, as before), or { path, as } — "list" (a list of values or rows,
     * kept as JSON), "record" (an object, or the whole record with path "."),
     * "value" (a number / boolean / text as it is) — for list / record
     * variables other widgets, rules and prompts read.
     */
    publish: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/), z.union([colKey.min(1), z.object({ path: colKey.min(1), as: z.enum(['text', 'value', 'list', 'record']).default('value') }).strict()])).refine((r) => Object.keys(r).length <= 10, 'At most 10').optional(),
    /** A field shown as the heading (e.g. subject) and one as its badge (e.g. status). */
    title_field: colKey.nullable().optional(),
    badge_field: colKey.nullable().optional(),
    badge_tones: z.record(shortText(80).min(1), z.enum(BADGE_TONES)).optional(),
    empty_text: shortText(200).nullable().optional(),
    /** No rows: title, text, filtered_text, icon and one button (emptyStateSchema). */
    empty: emptyStateSchema.nullable().optional(),
    /** Fields worked out from the record (as data grid computed columns): use their column as a field key. */
    computed: z.array(computedColumnSchema).max(10).optional(),
  }).strict(),
  /**
   * A list from an API reference response as a chat thread (mode chat: sender, side by role, time, body as safe
   * plain text, attachments; newest at the bottom) or a timeline of events (mode timeline: icon, title, time, details).
   */
  conversation: z.object({
    source: z.enum(['reference']).default('reference'),
    ...referenceSource,
    mode: z.enum(['chat', 'timeline']).default('chat'),
    sender_field: colKey.nullable().optional(),
    /** The field whose value picks the side / colour, and its map (e.g. senderType: { support: "right", customer: "left" }). */
    role_field: colKey.nullable().optional(),
    sides: z.record(shortText(80).min(1), z.enum(['left', 'right'])).optional(),
    time_field: colKey.nullable().optional(),
    body_field: colKey.nullable().optional(),
    /** Bodies are HTML (always turned into plain text; auto-detected when unset). */
    html: z.boolean().optional(),
    attachments_field: colKey.nullable().optional(),
    title_field: colKey.nullable().optional(),
    icon_field: colKey.nullable().optional(),
    /** Timeline: icon per value of icon_field (e.g. status_changed → RefreshCw; any lucide icon name). */
    icons: z.record(shortText(80).min(1), shortText(40).min(1)).refine((r) => Object.keys(r).length <= 100, 'At most 100 icons').optional(),
    details_field: colKey.nullable().optional(),
    ...timelineLookShape,
    /** The records' order in the response: oldest first (asc, default) or newest first (desc) — shown oldest at the top either way. */
    order: z.enum(['asc', 'desc']).optional(),
    time_zone: z.string().max(60).optional(),
    limit: z.number().int().min(1).max(500).default(200),
    empty_text: shortText(200).nullable().optional(),
    /** The opening message from the record the thread belongs to (e.g. a ticket's description): at `path` in the response (default: the record holding results_path), shown first. */
    lead: z.object({
      path: resultsPathSchema.nullable().optional(),
      body_field: colKey.min(1),
      sender_field: colKey.nullable().optional(),
      time_field: colKey.nullable().optional(),
      /** Its role (for sides), e.g. customer; or a fixed side. */
      role: shortText(80).nullable().optional(),
      side: z.enum(['left', 'right']).nullable().optional(),
    }).strict().nullable().optional(),
    /** "My side" from a value: messages whose self_field (default sender_field) equals self_value — {{filter.owner}}, {{me_id}}, {{me_email}}, {{var.x}} or text — are on the right. */
    self_field: colKey.nullable().optional(),
    self_value: z.string().max(200).nullable().optional(),
    /** No rows: title, text, filtered_text, icon and one button (emptyStateSchema). */
    empty: emptyStateSchema.nullable().optional(),
    /**
     * mode timeline over several references, merged by time (newest first):
     * each source's rows → { time (time_field), title / details (templates
     * over the row: {{field}}, {{=IF(EQ(status, "cancelled"), "Cancelled ", "Booked ")}}),
     * icon (or icon_field + icons) } and an optional on_click opening a page
     * (cross-app with app) with filters from the row ({{item.<field>}}).
     */
    sources: z.array(z.object({
      ...referenceSource,
      label: shortText(60).nullable().optional(),
      time_field: colKey.min(1),
      title: z.string().max(400),
      details: z.string().max(400).nullable().optional(),
      icon: shortText(60).nullable().optional(),
      icon_field: colKey.nullable().optional(),
      icons: z.record(shortText(80).min(1), shortText(60).min(1)).refine((r) => Object.keys(r).length <= 100, 'At most 100 icons').optional(),
      ...timelineSourceLookShape,
      on_click: z.object({ open_page: slugSchema, app: slugSchema.optional(), filters: z.record(z.string().max(40), z.string().max(400)).optional() }).strict().nullable().optional(),
    }).strict()).max(5).optional(),
    /** mode chat: a reply box at the bottom (conversationReplySchema). */
    reply: conversationReplySchema.nullable().optional(),
  }).strict(),

  /* ── Phase 2: charts ── */
  kpi: z.object({ ...metricCore, interval: intervalSchema, target: z.number().nullable().optional(), icon: shortText(60).nullable().optional(), accent: z.enum(['blue', 'violet', 'teal', 'amber', 'rose', 'green']).nullable().optional(), ...metricCaptionShape, click: clickSchema }).strict(),
  goal: z.object({ ...metricCore, target: z.number().positive().default(100), target_label: shortText(80).nullable().optional() }).strict(),
  gauge: z.object({ ...metricCore, min: z.number().default(0), max: z.number().default(100), warn_at: z.number().nullable().optional(), danger_at: z.number().nullable().optional(), higher_is_better: z.boolean().default(true) }).strict(),
  heatmap: z.object({
    source: z.enum(['tasks', 'runs', 'submissions']).default('tasks'),
    /** tasks: created or completed. */
    event: z.enum(['created', 'completed']).default('created'),
    assignee: userInputSchema, team: teamInputSchema, workflow_id: idInputSchema, form_id: idInputSchema, date_range: dateRangeInputSchema,
  }).strict(),

  /* ── Phase 2: people & org ── */
  team_members: z.object({
    team: teamInputSchema,
    show_workload: z.boolean().default(true),
    show_presence: z.boolean().default(true),
    limit: z.number().int().min(1).max(100).default(20),
    click: clickSchema,
  }).strict(),
  org_chart: z.object({
    /** Whose part of the org chart (default: the viewer). */
    person: userInputSchema,
    depth: z.number().int().min(1).max(3).default(1),
  }).strict(),
  people_directory: z.object({
    team: teamInputSchema,
    limit: z.number().int().min(5).max(100).default(24),
  }).strict(),

  /* ── Phase 2: activity & content ── */
  activity_feed: z.object({
    sources: z.array(z.enum(['tasks', 'runs', 'submissions', 'audit'])).min(1).max(4).default(['tasks', 'runs', 'submissions']),
    workflow_id: idInputSchema, person: userInputSchema, date_range: dateRangeInputSchema,
    limit: z.number().int().min(1).max(50).default(15),
  }).strict(),
  announcement: z.object({
    html: z.string().max(20_000).default(''),
    tone: z.enum(['info', 'success', 'warning', 'danger', 'neutral']).default('info'),
    /** Shown only from / until these dates (ISO, inclusive). */
    starts_on: isoDate.nullable().optional(),
    ends_on: isoDate.nullable().optional(),
  }).strict(),
  embed: z.object({
    url: z.string().trim().max(2000).refine((u) => u === '' || /^https:\/\//i.test(u), 'Use an https:// address').default(''),
    title: shortText(120).default('Embedded content'),
    allow_fullscreen: z.boolean().default(true),
  }).strict(),
  video: z.object({
    url: z.string().trim().max(2000).refine((u) => u === '' || /^https:\/\//i.test(u), 'Use an https:// address').default(''),
    caption: shortText(300).nullable().optional(),
  }).strict(),
  divider: z.object({ label: shortText(80).nullable().optional() }).strict(),
  spacer: z.object({}).strict(),
  tabs: z.object({
    tabs: z.array(z.object({
      label: shortText(40).min(1),
      icon: shortText(60).nullable().optional(),
      badge: z.enum(BADGE_SOURCES).nullable().optional(),
      /** Widgets of the page shown on this tab… */
      widgets: widgetIds.default([]),
      /** …or a target shown directly in it (then `widgets` is ignored). */
      target: tabTargetSchema.nullable().optional(),
    }).strict()).max(8).default([{ label: 'Tab 1', widgets: [] }]),
    style: z.enum(['underline', 'pills', 'segmented', 'vertical']).default('underline'),
    /** Load a tab's content the first time it is opened. */
    lazy: z.boolean().default(true),
    /** Reopen the tab the person last used (kept per person and in the URL). */
    remember: z.boolean().default(true),
  }).strict(),
  section: z.object({
    label: shortText(80).default('Section'),
    widgets: widgetIds.default([]),
    collapsible: z.boolean().default(true),
    collapsed: z.boolean().default(false),
  }).strict(),

  /* ── Phase 2: navigation ── */
  tiles: z.object({
    tiles: z.array(z.object({ label: shortText(60).min(1), description: shortText(160).nullable().optional(), icon: shortText(40).nullable().optional(), open_mode: openModeSchema.nullable().optional(), action: buttonActionSchema }).strict()).max(24).default([]),
    columns: z.number().int().min(1).max(6).default(3),
  }).strict(),
  page_header: z.object({
    show_icon: z.boolean().default(true),
    show_breadcrumb: z.boolean().default(true),
    subtitle: shortText(300).nullable().optional(),
  }).strict(),
  quick_search: z.object({
    placeholder: shortText(80).default('Search this app…'),
    include: z.array(z.enum(['pages', 'forms', 'workflows', 'tables', 'reports', 'tasks'])).min(1).max(6).default(['pages', 'forms', 'tasks']),
  }).strict(),

  nav_bar: z.object({
    /** Docked flush to this edge of the page (one bar per edge). */
    edge: z.enum(['left', 'right', 'top']).default('left'),
    items: z.array(menuItemSchema).max(MAX_MENU_ITEMS * 2).default([]),
    show_search: z.boolean().default(false),
    /** The app's own navigation (tabs / top bar) on pages with this bar: hidden (the bar replaces it — one navigation) or shown as well. */
    app_nav: z.enum(['hide', 'show']).default('hide'),
    /** The search box also finds the app's objects (Quick search). */
    search_objects: z.boolean().default(false),
    collapsible: z.boolean().default(true),
    background: z.enum(['surface', 'app', 'dark']).default('surface'),
    /** Width (left / right, px) or height (top, px). */
    size: z.number().int().min(40).max(400).default(240),
    density: z.enum(['comfortable', 'compact']).default('comfortable'),
    icon_size: z.enum(['sm', 'md', 'lg']).default('md'),
    show_labels: z.boolean().default(true),
    footer_profile: z.boolean().default(false),
    footer_help_url: safeUrl.nullable().optional(),
  }).strict(),

  /* ── Phase 2: agents ── */
  agent_chat: z.object({
    agent_id: idInputSchema,
    greeting: shortText(400).nullable().optional(),
    placeholder: shortText(120).default('Ask a question…'),
    /** The agent's typed parameters → value sources (lib/apps/params.ts), passed with every message. */
    params: paramMapSchema,
  }).strict(),

  /* ── Agent insights ── */
  agent_kpis: z.object({
    ...agentInsightCore,
    metrics: z.array(z.enum(INSIGHT_KPIS)).min(1).max(INSIGHT_KPIS.length).default([...INSIGHT_KPIS]),
    /** Show the change from the previous period of the same length. */
    compare: z.boolean().default(true),
  }).strict(),
  agent_trend: z.object({
    ...agentInsightCore,
    interval: z.enum(['day', 'week', 'month']).default('day'),
    measure: insightMeasure,
    stack_by: z.enum(INSIGHT_STACKS).default('outcome'),
  }).strict(),
  agent_breakdown: z.object({
    ...agentInsightCore,
    /** agent: top agents; use_case: the agent's first tag (else the agent) or the in-product Agent's capability; entry: workflow, API, MCP, app…; model / provider: models used. */
    by: z.enum(INSIGHT_BREAKDOWNS).default('agent'),
    measure: insightMeasure,
    chart: z.enum(['horizontal_bar', 'bar', 'donut', 'pie', 'table']).default('horizontal_bar'),
    limit: z.number().int().min(1).max(20).default(8),
    /** Clicking a group (by agent: the agent id) sets this filter. */
    click: clickSchema,
  }).strict(),
  agent_leaderboard: z.object({
    ...agentInsightCore,
    /** person needs a scope that shows people (own reports, teams led; workspace: View event stream or Manage the Agent). */
    by: z.enum(['person', 'team']).default('person'),
    measure: insightMeasure,
    limit: z.number().int().min(1).max(50).default(10),
  }).strict(),
  agent_recent_runs: z.object({
    ...agentInsightCore,
    limit: z.number().int().min(1).max(50).default(10),
  }).strict(),

  /* ── Controls (R1) ── */
  /** An input bound to a page / app variable: typing sets it (rules see "variable changed"); "Set a control's value" fills it. */
  input: inputWidgetSchema,
  /**
   * A composer: a small draft form (Input-widget fields bound to page / app
   * variables) beside a live preview read from an API reference with those
   * values ({{var.<name>}} in its inputs) — html (sandboxed frame), text, a
   * push notification card or an SMS bubble. Starters fill the fields; the
   * draft can be kept for the session and cleared. Buttons that send it are
   * an actions widget using {{var.<name>}} (governed as any button).
   */
  composer: z.object({
    fields: z.array(inputWidgetSchema.extend({ width: z.enum(['full', 'half']).optional() })).max(20).default([]),
    starters: z.array(z.object({ label: shortText(60).min(1), values: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/), z.string().max(20_000)).refine((r) => Object.keys(r).length <= 20, 'At most 20 values'),
      /** Page filters the starter also sets ({ audience: "hosts_no_bank" }). */
      filters: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,39}$/), z.string().max(400)).refine((r) => Object.keys(r).length <= 8, 'At most 8 filters').optional() }).strict()).max(12).optional(),
    starters_label: shortText(40).nullable().optional(),
    preview: z.object({
      kind: z.enum(['html', 'text', 'push', 'sms']).default('html'),
      ...referenceSource,
      /** Fields of the preview record (results_path object, else the first row). */
      html_field: colKey.nullable().optional(),
      text_field: colKey.nullable().optional(),
      subject_field: colKey.nullable().optional(),
      title_field: colKey.nullable().optional(),
      body_field: colKey.nullable().optional(),
      label: shortText(60).nullable().optional(),
      /**
       * Without a reference: the preview is drawn from the draft's own
       * variables, as you type (a push card, an SMS bubble, text) — title_from
       * / body_from / text_from / subject_from name the variables.
       */
      title_from: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/).nullable().optional(),
      body_from: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/).nullable().optional(),
      text_from: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/).nullable().optional(),
      subject_from: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/).nullable().optional(),
      /** Push card: the app name and an icon (an app icon name) shown on it. */
      app_name: shortText(40).nullable().optional(),
      icon: shortText(40).nullable().optional(),
    }).strict().nullable().optional(),
    /** Keep the draft (its variables) for this browser session; Clear empties it. */
    persist: z.boolean().optional(),
    layout: z.enum(['side', 'stacked']).default('side'),
  }).strict(),

  /* ── Extensibility: a custom web component (lib/apps/custom-component.ts) ── */
  custom_component: customComponentConfigSchema,
} as const

export const INPUT_KIND_LABELS: Record<(typeof INPUT_KINDS)[number], string> = { text: 'Text', textarea: 'Long text', number: 'Number', date: 'Date', select: 'Choice', toggle: 'Yes / no', address: 'Address autocomplete', reference: 'Picker (API reference)', rich_text: 'Rich text' }

export type WidgetType = keyof typeof WIDGET_CONFIG_SCHEMAS
export const WIDGET_TYPES = Object.keys(WIDGET_CONFIG_SCHEMAS) as WidgetType[]
export type WidgetConfig<T extends WidgetType = WidgetType> = z.output<(typeof WIDGET_CONFIG_SCHEMAS)[T]>

export function isWidgetType(value: unknown): value is WidgetType {
  return typeof value === 'string' && Object.hasOwn(WIDGET_CONFIG_SCHEMAS, value)
}

export const widgetIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/i, 'Widget id: letters, numbers, - and _')

const widgetBase = {
  id: widgetIdSchema,
  title: shortText(120).nullable().optional(),
  /** Chromeless ("bleed"): no card, border, padding or title bar — the content fills the widget area. */
  bleed: z.boolean().optional(),
  /** Style overrides of the theme for this widget (lib/apps/style.ts). */
  style: widgetStyleSchema.optional(),
  /** Settings → Query per-widget override (honoured only when the workspace allows per-widget overrides). */
  data_source: z.enum(['inherit', 'auto', 'rollup', 'live']).optional(),
  /** auto: the card grows / shrinks to its content (lists, cards, people), up to max_h rows, then scrolls inside; fixed: exactly h rows. Unset (saved before auto height): lists fit their content, never taller than h. */
  height: z.enum(['auto', 'fixed']).optional(),
  /** Auto height: the most rows it may take (default: the catalogue's cap, 14). */
  max_h: z.number().int().min(2).max(30).optional(),
  w: z.number().int().min(1).max(12),
  h: z.number().int().min(1).max(30),
}

/** One widget: its type picks the config schema. */
export const widgetSchema = z.discriminatedUnion('type', WIDGET_TYPES.map((type) =>
  z.object({ ...widgetBase, type: z.literal(type), config: z.preprocess((v) => v ?? {}, WIDGET_CONFIG_SCHEMAS[type] as z.ZodType) }).strict(),
) as unknown as [z.ZodObject<z.ZodRawShape>, ...z.ZodObject<z.ZodRawShape>[]])

export interface AppWidget<T extends WidgetType = WidgetType> {
  id: string
  type: T
  title?: string | null
  bleed?: boolean
  style?: WidgetStyle
  data_source?: 'inherit' | 'auto' | 'rollup' | 'live'
  height?: 'auto' | 'fixed'
  max_h?: number
  w: number
  h: number
  config: WidgetConfig<T>
}

/** Page options (stored with the layout): hidden from the menu (opened from buttons / panels only) and the lowest app role that may open it. */
export const pageOptionsSchema = z.object({
  hidden: z.boolean().default(false),
  min_role: z.enum(['viewer', 'contributor', 'editor']).default('viewer'),
  /** Cards that start on the same row line up (shrunk ones grow back to the row's tallest, never past their own size). */
  equal_rows: z.boolean().optional(),
}).strict()
export type PageOptions = z.output<typeof pageOptionsSchema>
export const DEFAULT_PAGE_OPTIONS: PageOptions = { hidden: false, min_role: 'viewer' }
/** Page options worth storing (anything but the defaults). */
export function nonDefaultOptions(o: PageOptions | undefined): boolean {
  return !!o && (o.hidden || o.min_role !== 'viewer' || o.equal_rows === false)
}

export const pageLayoutSchema = z.object({
  widgets: z.array(widgetSchema).max(MAX_WIDGETS),
  options: pageOptionsSchema.optional(),
  /** Page parameters (filled from ?p.<name>=, the opener or the embed URL) — lib/apps/variables.ts. */
  params: paramsSchema.optional(),
  /** Page variables (set by rules and widgets; `url` ones kept in ?v.<name>=). */
  variables: variablesSchema.optional(),
  /** Page rules: When … If … Then … (lib/apps/rules.ts). */
  rules: rulesSchema.optional(),
}).strict().superRefine((value, ctx) => {
  const ids = value.widgets.map((w) => (w as { id: string }).id)
  const dup = ids.find((id, i) => ids.indexOf(id) !== i)
  if (dup) ctx.addIssue({ code: 'custom', message: `Widget id ${dup} appears more than once` })
})
export interface PageLayout { widgets: AppWidget[]; options?: PageOptions; params?: ParamDecl[]; variables?: VariableDecl[]; rules?: AppRule[] }

/**
 * A widget whose type this version doesn't know — saved by a newer version
 * (e.g. the Input widget). Kept verbatim through read → save (never dropped,
 * so rolling back and forward loses nothing) and drawn as a "needs a newer
 * version" placeholder; only its id, type and size are checked.
 */
export const unknownWidgetSchema = z.object({
  id: widgetIdSchema,
  type: z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).refine((t) => !isWidgetType(t), 'A known widget type'),
  w: z.number().int().min(1).max(12),
  h: z.number().int().min(1).max(30),
}).passthrough()

/** Is this a widget of a type this version doesn't know (kept, drawn as a placeholder)? */
export function isUnknownWidget(w: { type: string }): boolean {
  return !isWidgetType(w.type)
}

/**
 * A page write's layout without its unknown-type widgets (validated on their
 * own: id, type, size), so the strict schema checks the rest; mergeUnknownWidgets
 * puts them back in place before the layout is stored.
 */
export function splitUnknownWidgets<T>(layout: T): { layout: T; kept: Array<{ index: number; widget: Record<string, unknown> }> } {
  if (!layout || typeof layout !== 'object' || !Array.isArray((layout as { widgets?: unknown }).widgets)) return { layout, kept: [] }
  const kept: Array<{ index: number; widget: Record<string, unknown> }> = []
  const widgets: unknown[] = []
  ;(layout as unknown as { widgets: unknown[] }).widgets.forEach((w, index) => {
    const type = w && typeof w === 'object' ? (w as { type?: unknown }).type : undefined
    if (typeof type === 'string' && !isWidgetType(type) && unknownWidgetSchema.safeParse(w).success) kept.push({ index, widget: w as Record<string, unknown> })
    else widgets.push(w)
  })
  return kept.length ? { layout: { ...(layout as object), widgets } as unknown as T, kept } : { layout, kept }
}

/**
 * Unknown-type widgets in a page write that the stored page doesn't already
 * have (by id): refused — only widgets a newer version saved are kept, so a
 * typo'd type from the API or the Agent is still an error.
 */
export function unexpectedUnknownWidgets(next: { widgets?: readonly unknown[] } | null | undefined, stored: { widgets: readonly { id: string; type: string }[] } | null | undefined): string[] {
  const allowed = new Set((stored?.widgets ?? []).filter((w) => !isWidgetType(w.type)).map((w) => w.id))
  return (next?.widgets ?? []).map((w) => w as { id?: unknown; type?: unknown })
    .filter((w) => typeof w.type === 'string' && !isWidgetType(w.type) && !allowed.has(String(w.id)))
    .map((w) => String(w.type))
}

/** A validated layout with the unknown-type widgets back at their places (a duplicate id is refused). */
export function mergeUnknownWidgets<T extends { widgets: unknown[] }>(layout: T, kept: ReadonlyArray<{ index: number; widget: Record<string, unknown> }>): T {
  if (!kept.length) return layout
  const widgets = [...layout.widgets]
  const ids = new Set(widgets.map((w) => (w as { id?: string }).id))
  for (const { index, widget } of kept) {
    if (ids.has(widget.id as string)) throw new Error(`Widget id ${String(widget.id)} appears more than once`)
    ids.add(widget.id as string)
    widgets.splice(Math.min(index, widgets.length), 0, widget)
  }
  if (widgets.length > MAX_WIDGETS) throw new Error(`A page can have at most ${MAX_WIDGETS} widgets`)
  return { ...layout, widgets }
}

/**
 * A stored layout → a valid one: widgets with a duplicate id or an invalid
 * config are dropped (widgets of an unknown, newer type are kept verbatim —
 * unknownWidgetSchema); sizes are clamped. Never throws.
 */
export function normalisePageLayout(raw: unknown, opts: { onUnreadableRules?: (list: UnreadableRule[]) => void } = {}): PageLayout {
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { widgets?: unknown }).widgets) ? (raw as { widgets: unknown[] }).widgets : []
  const seen = new Set<string>()
  const widgets: AppWidget[] = []
  for (const entry of list.slice(0, MAX_WIDGETS)) {
    const parsed = widgetSchema.safeParse(entry)
    // A widget of a type this version doesn't know (saved by a newer version): kept verbatim, drawn as a placeholder.
    const unknown = parsed.success ? null : unknownWidgetSchema.safeParse(entry)
    if (!parsed.success && !unknown?.success) continue
    const widget = (parsed.success ? parsed.data : entry) as unknown as AppWidget
    if (seen.has(widget.id)) continue
    seen.add(widget.id)
    widgets.push(widget)
  }
  const r = (raw ?? {}) as { options?: unknown; params?: unknown; variables?: unknown; rules?: unknown }
  const options = pageOptionsSchema.safeParse(r.options ?? {})
  const out: PageLayout = options.success && nonDefaultOptions(options.data) ? { widgets, options: options.data } : { widgets }
  const params = normaliseParams(r.params)
  const variables = normaliseVariables(r.variables)
  const rules = normaliseRules(r.rules, opts.onUnreadableRules)
  if (params.length) out.params = params
  if (variables.length) out.variables = variables
  if (rules.length) out.rules = rules
  return out
}

/** May an app role open a page with these options? (editor > contributor > viewer) */
export function pageAllowed(options: PageOptions | undefined, role: 'editor' | AppRole): boolean {
  const rank = { viewer: 0, contributor: 1, editor: 2 } as const
  return rank[role] >= rank[options?.min_role ?? 'viewer']
}

/** Stored filters → the valid ones (unique ids). */
export function normalisePageFilters(raw: unknown): PageFilter[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: PageFilter[] = []
  for (const entry of raw.slice(0, MAX_FILTERS)) {
    const parsed = pageFilterSchema.safeParse(entry)
    if (!parsed.success || seen.has(parsed.data.id)) continue
    seen.add(parsed.data.id)
    out.push(parsed.data)
  }
  return out
}

/* ── App menu ────────────────────────────────────────────────────────── */

export function normaliseMenu(raw: unknown): AppMenuItem[] {
  if (!Array.isArray(raw)) return []
  return raw.slice(0, MAX_MENU_ITEMS).flatMap((entry) => {
    const parsed = menuItemSchema.safeParse(entry)
    return parsed.success ? [parsed.data] : []
  })
}

/* ── App navigation and header (app settings) ────────────────────────── */

export const NAV_STYLES = ['top', 'sidebar', 'drawer', 'tabs', 'bottom', 'mega', 'none'] as const
export type NavStyle = (typeof NAV_STYLES)[number]
export const appNavSchema = z.object({
  /** top bar (overflow to More), left sidebar (collapsible), hamburger drawer, page tabs, bottom tab bar (phones), mega-menu (groups as columns), none. Phones fall back to the drawer (bottom stays a bottom bar). */
  style: z.enum(NAV_STYLES).default('tabs'),
  sidebar_collapsed: z.boolean().default(false),
  show_icon: z.boolean().default(true),
  show_title: z.boolean().default(true),
  show_subtitle: z.boolean().default(true),
  /** The header's Refresh button (every widget on the page reads again, past the reference cache); absent: shown. */
  show_refresh: z.boolean().optional(),
  /** A different title for the app's header than its name (the name stays in menus, Favourites and search); empty / absent: the name. */
  header_title: shortText(120).nullable().optional(),
  /** plain (on the page), tinted (a soft wash of the accent), band (an accent gradient band), colored (solid colour), gradient (two colours), banner (an image), pattern (a subtle pattern), outline (a border). See lib/apps/brand.ts. */
  header_style: z.enum(APP_HEADER_STYLES).default('plain'),
  banner_url: z.string().trim().max(2000).refine((u) => u === '' || /^(https:\/\/|\/(?!\/)|storage:\/\/task-files\/app-banners\/)/i.test(u), 'Use an https:// address, a path or an uploaded image').nullable().optional(),
  /** The header background options per style (lib/apps/header-background.ts); absent: each style looks as it always has. */
  header_background: headerBackgroundSchema.optional(),
  /** Boxed header height: compact | normal (default) | tall. */
  header_height: z.enum(HEADER_HEIGHTS).optional(),
  /** Colour roles (lib/apps/color-roles.ts): finer control of where colours go; absent roles keep their defaults. */
  colors: colorRolesSchema.optional(),
  density: z.enum(APP_DENSITIES).default('comfortable'),
  /** Brand: a second colour (#rrggbb) — the second chart series, "accent" badges, the band's gradient end (lib/apps/brand.ts). */
  secondary_color: z.string().regex(COLOR_RE, 'A #rrggbb colour').nullable().optional(),
  /** Brand: card and control corners — sm 8px, md 12px (default), lg 16px. */
  radius: z.enum(APP_RADII).default('md'),
  /** full: inside the UserTasks shell; app_only: the app fills the window. */
  shell: z.enum(['full', 'app_only']).default('full'),
  /** Fold the UserTasks side menu to its icon rail while this app is open (lib/apps/shell-collapse.ts). */
  collapse_shell_menu: z.boolean().default(true),
}).strict()
export type AppNav = z.output<typeof appNavSchema>
export const DEFAULT_APP_NAV: AppNav = appNavSchema.parse({})

export function normaliseNav(raw: unknown): AppNav {
  const parsed = appNavSchema.safeParse(raw ?? {})
  return parsed.success ? parsed.data : DEFAULT_APP_NAV
}

/* ── API / service inputs ────────────────────────────────────────────── */

export const PRINCIPAL_TYPES = ['user', 'team', 'role'] as const
export type PrincipalType = (typeof PRINCIPAL_TYPES)[number]
/** viewer: read-only (no buttons that submit, start or claim); contributor: may use the action buttons. Both only within their own object permissions. */
export const APP_ROLES = ['viewer', 'contributor'] as const
export type AppRole = (typeof APP_ROLES)[number]
export const audienceEntrySchema = z.object({
  type: z.enum(PRINCIPAL_TYPES).describe('user, team or role'),
  id: uuid.describe('User, team or role id'),
  role: z.enum(APP_ROLES).default('viewer').describe('viewer (read-only, default) or contributor (may use action buttons: new submission, start workflow, claim)'),
}).strict()
export type AudienceEntry = z.output<typeof audienceEntrySchema>
export type AudienceEntryInput = z.input<typeof audienceEntrySchema>

/** An app's own sign-in page choice (apps.settings.sign_in_page; null follows the workspace's use_for_apps). */
export const APP_SIGN_IN_CHOICES = ['workspace', 'standard'] as const

/** App slugs that collide with /api/v1/apps/<word> routes (and the Apps UI): never an app's address. */
export const RESERVED_APP_SLUGS: ReadonlySet<string> = new Set(['spec', 'rule-types', 'widget-types', 'new', 'search'])
const appSlugSchema = slugSchema.refine((s) => !RESERVED_APP_SLUGS.has(s), { message: 'That address is reserved: choose another' })

export const appCreateSchema = z.object({
  name: shortText(120).min(1).describe('App name'),
  slug: appSlugSchema.optional().describe('URL slug (/apps/<slug>); derived from the name when omitted; spec, rule-types, widget-types, new and search are reserved'),
  subtitle: shortText(160).nullable().optional().describe('One line under the name (Apps page cards)'),
  description: shortText(1000).nullable().optional().describe('Short description (shown in the Apps menu and searched)'),
  icon: shortText(60).nullable().optional().describe('Icon name (lucide, e.g. LayoutGrid, Briefcase)'),
  color: z.string().regex(COLOR_RE, 'A #rrggbb colour').nullable().optional().describe('Accent colour #rrggbb, layered on the workspace theme'),
  menu: z.array(menuItemSchema).max(MAX_MENU_ITEMS).optional().describe('Extra menu entries beside the pages'),
  tags: z.array(z.string().max(60)).max(30).optional().describe('Tags (replaces the current tags; [] clears). Trimmed, matched case-insensitively'),
  audience: z.array(audienceEntrySchema).max(MAX_AUDIENCE).optional().describe('Who may open the app: users, teams and roles'),
  editors: z.array(uuid).max(MAX_EDITORS).optional().describe('User ids who may edit this app'),
  nav: appNavSchema.optional().describe('Navigation, header and brand options: { style: top | sidebar | drawer | tabs | bottom | mega | none, header_title?: a different title in the header than the app name, show_refresh?: false hides the header’s Refresh button, header_style: plain | tinted | band | colored | gradient | banner | pattern | outline, header_background?: { color, gradient_from, gradient_to, gradient_direction, image_fit, image_position, overlay_color, overlay_opacity, text, pattern, border_width, border_radius }, header_height?: compact | normal | tall, banner_url?, colors?: { <role>: #rrggbb | accent | secondary | neutral | { light, dark? } | auto (text roles), chart: [colours] } (see app.brand.colors), density: comfortable | compact, secondary_color: #rrggbb (second brand colour), radius: sm | md | lg, shell, … }'),
  params: paramsSchema.optional().describe('App parameters [{ name, type: text | number | boolean | date | list | record, default?, required? }], filled from ?p.<name>= on any page, the opener or the embed URL'),
  variables: variablesSchema.optional().describe('App variables [{ name, type, default? }]: kept for the session across pages; set by rules and widgets'),
  style: appStyleSchema.optional().describe('Widget styling: { default: <widget style every widget inherits>, presets: [{ name, style }] } — see lib/apps/style.ts and /docs/tasks/apps “Styling widgets”'),
  rules: rulesSchema.optional().describe('App rules (run on every page): [{ id, name?, when: { type, … }, if?: { match, conditions }, then: [actions] }] — see lib/apps/rules.ts and /docs/tasks/apps'),
  sign_in_page: z.enum(APP_SIGN_IN_CHOICES).nullable().optional().describe('Where people who are not signed in sign in: workspace (the workspace sign-in page), standard (the standard UserTasks sign-in) or null (follow the workspace setting use_for_apps, the default). Live at once: not part of the draft'),
}).strict()
export type AppCreateInput = z.input<typeof appCreateSchema>

export const appUpdateSchema = appCreateSchema.partial().strict()
export type AppUpdateInput = z.input<typeof appUpdateSchema>

export const pageCreateSchema = z.object({
  title: shortText(120).min(1).describe('Page title (menu label)'),
  slug: slugSchema.optional().describe('URL slug (/apps/<app>/<slug>); derived from the title when omitted'),
  icon: shortText(60).nullable().optional().describe('Icon name'),
  position: z.number().int().min(0).max(1000).optional().describe('Menu order (0 first); appended when omitted'),
  layout: pageLayoutSchema.optional().describe('Widgets in reading order: { widgets: [{ id, type, w, h, title?, config }], params?: [page parameters], variables?: [page variables], rules?: [page rules] }'),
  filters: z.array(pageFilterSchema).max(MAX_FILTERS).optional().describe('Page filters widgets can bind to with { filter: "<id>" }'),
}).strict()
export type PageCreateInput = z.infer<typeof pageCreateSchema>
export const pageUpdateSchema = pageCreateSchema.partial().strict()
export type PageUpdateInput = z.infer<typeof pageUpdateSchema>

/* ── Shapes returned by the service ──────────────────────────────────── */

export type AppAccess = 'edit' | 'view'

export interface AppSummary {
  id: string
  slug: string
  name: string
  subtitle: string | null
  description: string | null
  icon: string | null
  color: string | null
  /** The caller's access. */
  access: AppAccess
  /** Shared with the caller (the audience names them, a team or a role of theirs). */
  in_audience: boolean
  /** What the caller may do in the app: editor (builders), contributor (action buttons) or viewer (read-only). */
  app_role: 'editor' | AppRole
  /** Editors only: unresolved access issues found at the last save (null when never checked / not an editor). */
  access_issues: number | null
  /** Tags ([] until migration 20270122150000 is applied). */
  tags: string[]
  /** First page slug (where /apps/<slug> opens), null when the app has none. */
  home_page: string | null
  updated_at: string
  /** The app has a published version (always true before the drafts migration). Its audience sees only published apps. */
  published?: boolean
  /** The live version number (null: never published, or no drafts on this server). */
  published_version?: number | null
  /** Editors only: the draft has changes that are not published (true while never published); null for everyone else. */
  has_draft_changes?: boolean | null
}

/** An app's draft / publish state, for its editors (lib/services/app-versions.ts). */
export interface AppPublishState {
  /** The live version (null: never published — only its editors see the app). */
  published_version: number | null
  published_at: string | null
  published_by: string | null
  /** The draft differs from the published version ("Changes not published"). */
  has_draft_changes: boolean
  draft_updated_at: string | null
  draft_updated_by: string | null
}

export interface AppPage {
  id: string
  app_id: string
  slug: string
  title: string
  icon: string | null
  position: number
  layout: PageLayout
  filters: PageFilter[]
  updated_at: string
  /** Stored page rules that could not be read (saved by a newer version, or damaged): left out of `layout.rules`, reported here — saving the page drops them. */
  rules_unreadable?: string[]
}

/** The page rules of a stored layout that can't be read, one line each (empty: all fine). */
export function unreadablePageRules(rawLayout: unknown): string[] {
  const rules = rawLayout && typeof rawLayout === 'object' ? (rawLayout as { rules?: unknown }).rules : undefined
  return describeUnreadable(readRules(rules).unreadable)
}

export interface AppDetail extends Omit<AppSummary, 'home_page'> {
  home_page: string | null
  menu: AppMenuItem[]
  nav: AppNav
  /** App parameters, variables and rules (lib/apps/variables.ts, rules.ts). */
  params: ParamDecl[]
  variables: VariableDecl[]
  rules: AppRule[]
  /** Editors: stored app rules that could not be read (saved by a newer version, or damaged) — left out of `rules`; saving the app rules drops them. */
  rules_unreadable?: string[]
  /** App-level widget style (default + presets). */
  style: AppStyle
  /** Pages the caller may open, in menu order; `hidden`: not in the menu (opened from buttons / panels). */
  pages: Array<Pick<AppPage, 'id' | 'slug' | 'title' | 'icon' | 'position'> & { hidden?: boolean; min_role?: PageOptions['min_role']; /** Editors only: the page's filters (id + label). */ filters?: Array<{ id: string; label: string }> }>
  /** Builders only (null for viewers). */
  audience: AudienceEntry[] | null
  editors: string[] | null
  created_at: string
  created_by: string | null
  /** Which version this is: the working draft, the published version, or live (no drafts on this server). */
  content?: 'draft' | 'published' | 'live'
  /** The published version number shown (null for the draft). */
  version?: number | null
  /** Editors only: the draft / publish state (null for everyone else, and before the drafts migration). */
  publish_state?: AppPublishState | null
  /** Where signed-out visitors sign in: the workspace sign-in page, the standard sign-in, or null (the workspace setting). Live, not versioned. */
  sign_in_page?: (typeof APP_SIGN_IN_CHOICES)[number] | null
}

/** A slug from free text (name / title), never empty. */
export function slugFrom(text: string, fallback = 'app'): string {
  const slug = text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/, '')
  return SLUG_RE.test(slug) ? slug : fallback
}

/** `base`, or `base-2`, `base-3`… — the first one not in `taken`. */
export function uniqueSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken)
  if (!used.has(base)) return base
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`
    const candidate = `${base.slice(0, 64 - suffix.length).replace(/-+$/, '')}${suffix}`
    if (!used.has(candidate)) return candidate
  }
  return `${base.slice(0, 55)}-${Date.now().toString(36)}`
}
