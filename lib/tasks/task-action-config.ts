import { z } from 'zod'

/**
 * "Workflow task" actions (pure, isomorphic; __tests__/workflow-task-action.test.ts).
 *
 * One reusable config, used by:
 *  - app rules (rule action `task_action`, lib/apps/rules.ts), app buttons
 *    and grid / card row actions (button kind `task_action`, compiled into a
 *    derived page rule by lib/apps/button-rules.ts);
 *  - form bar buttons (after-submit action `task_action`, lib/forms/buttons.ts,
 *    run by lib/services/form-submissions.ts).
 *
 * It acts on an OPEN workflow task — complete it with an outcome (mapping
 * values into the task's own fields and a comment), claim it, or reassign it —
 * through the same services and authorisation as the task screen
 * (lib/services/workflow-task-actions.ts → lib/services/task-actions.ts,
 * lib/task-authz.ts). No privilege is borrowed from the app or the form.
 *
 * Targeting, without hard-coded task ids:
 *  - by: 'record' — the open task of a workflow (optionally one step / node)
 *    whose RUN has the variable `variable` equal to `value` (e.g. the run
 *    started for this ticket: ticket_id = {{filter.ticket}}). The same link
 *    the record widgets use (task_list / recent run_variable + run_value,
 *    workflow_runs.variables containment, GIN index 20270210100000); runs a
 *    data table trigger started carry row_id / data_row_id / table_row_id.
 *  - by: 'task_id' — a task id from a value source ({{event.row.id}} of a task
 *    list, {{var.task}}), optionally checked against a workflow / step.
 *
 * When no open task matches (`if_none`): ignore silently, show a message
 * (default), or fail the action (the rule's / button's error path).
 */

export const TASK_ACTION_OPERATIONS = ['complete', 'claim', 'reassign'] as const
export type TaskActionOperation = (typeof TASK_ACTION_OPERATIONS)[number]
export const TASK_ACTION_OPERATION_LABELS: Record<TaskActionOperation, string> = {
  complete: 'Complete the task (with an outcome)',
  claim: 'Claim the task (take it from the team queue)',
  reassign: 'Reassign the task',
}

export const TASK_ACTION_IF_NONE = ['message', 'ignore', 'fail'] as const
export type TaskActionIfNone = (typeof TASK_ACTION_IF_NONE)[number]
export const TASK_ACTION_IF_NONE_LABELS: Record<TaskActionIfNone, string> = {
  message: 'Show a message and go on',
  ignore: 'Go on silently',
  fail: 'Fail the action (its error path runs)',
}

export const DEFAULT_NONE_MESSAGE = 'There is no open workflow task for this record.'

export const TASK_ACTION_LIMITS = { values: 40, template: 2000, message: 200 } as const

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const uuid = z.string().regex(UUID_RE, 'Must be a UUID')
const tpl = z.string().max(TASK_ACTION_LIMITS.template)
/** A workflow variable / task field key. */
export const TASK_ACTION_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
/** A workflow node id (the User Task step). */
const stepId = z.string().min(1).max(100).regex(/^[A-Za-z0-9_.:-]+$/, 'A step (node) id')

export const taskActionTargetSchema = z.discriminatedUnion('by', [
  z.object({
    by: z.literal('record'),
    workflow_id: uuid,
    /** The User Task step (node id); empty = any open task of the run. */
    step: stepId.nullable().optional(),
    /** The run variable that links the run to the record (e.g. ticket_id, row_id). */
    variable: z.string().regex(TASK_ACTION_KEY_RE, 'A workflow variable name'),
    /** Its value for this record (a template: {{filter.ticket}}, {{event.row.id}}, {{form.ticket_id}}). */
    value: tpl,
  }).strict(),
  z.object({
    by: z.literal('task_id'),
    /** The task id (a template: {{event.row.id}}, {{var.task_id}}). */
    task_id: tpl,
    /** Only when the task belongs to this workflow (and step) — a guard against a wrong id. */
    workflow_id: uuid.nullable().optional(),
    step: stepId.nullable().optional(),
  }).strict(),
])
export type TaskActionTarget = z.output<typeof taskActionTargetSchema>

const valuesSchema = z.record(z.string().regex(TASK_ACTION_KEY_RE, 'A task field key'), tpl)
  .refine((r) => Object.keys(r).length <= TASK_ACTION_LIMITS.values, `At most ${TASK_ACTION_LIMITS.values} values`)

/** The config fields (spread into the app rule action / button action and stored on a form action). */
export const taskActionShape = {
  operation: z.enum(TASK_ACTION_OPERATIONS),
  target: taskActionTargetSchema,
  /** complete: the outcome (one of the step's outcomes; a template, e.g. "Close" or {{prompt.decision}}). */
  outcome: tpl.nullable().optional(),
  /** complete: the outcome note; claim / reassign: the reason recorded with it. */
  comment: tpl.nullable().optional(),
  /** complete: task field key → value template (validated against the task's own fields on the server). */
  values: valuesSchema.optional(),
  /** reassign: the person (user id or email; a template). */
  assign_to: tpl.nullable().optional(),
  /** complete: an unassigned team task is claimed by the viewer first (it becomes theirs, audited). */
  claim_first: z.boolean().optional(),
  /** complete: managers act for the assignee (needs a note — on_behalf_note, or the comment). Never widens who may act. */
  on_behalf: z.boolean().optional(),
  on_behalf_note: tpl.nullable().optional(),
  /** No open task matches: show a message (default), ignore, or fail. */
  if_none: z.enum(TASK_ACTION_IF_NONE).optional(),
  none_message: z.string().max(TASK_ACTION_LIMITS.message).nullable().optional(),
}
export const taskActionConfigSchema = z.object(taskActionShape).strict()
export type TaskActionConfig = z.output<typeof taskActionConfigSchema>

/** A new config with sensible defaults. */
export function newTaskActionConfig(workflowId = '00000000-0000-4000-8000-000000000000'): TaskActionConfig {
  return { operation: 'complete', target: { by: 'record', workflow_id: workflowId, step: null, variable: 'ticket_id', value: '' }, outcome: '', values: {}, if_none: 'message' }
}

/** Fill the defaults of a parsed config. */
export function normalizeTaskActionConfig(raw: unknown): TaskActionConfig | null {
  const parsed = taskActionConfigSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/**
 * What still needs filling before it can run (builder problems, save-time
 * lint; the server refuses the same). Empty = ready.
 */
export function taskActionProblems(c: TaskActionConfig): string[] {
  const out: string[] = []
  const empty = (v: string | null | undefined) => !v || !v.trim()
  if (c.target.by === 'record') {
    if (/^0{8}-/.test(c.target.workflow_id)) out.push('Choose the workflow')
    if (empty(c.target.value)) out.push('Say which record: the value of the run variable (e.g. {{filter.ticket}})')
  } else if (empty(c.target.task_id)) out.push('Give the task id (e.g. {{event.row.id}})')
  if (c.operation === 'complete' && empty(c.outcome)) out.push('Choose the outcome')
  if (c.operation === 'reassign' && empty(c.assign_to)) out.push('Say who gets the task (a user id or email)')
  if (c.on_behalf && c.operation === 'complete' && empty(c.on_behalf_note) && empty(c.comment)) out.push('Acting on behalf needs a note')
  return out
}

/**
 * The config's template slots: the only values the browser resolves and
 * sends for an app rule (lib/apps/rules.ts serverSlots); the form pipeline
 * resolves the same slots from the submission.
 */
export function taskActionSlots(c: TaskActionConfig): Array<{ slot: string; template: string }> {
  const out: Array<{ slot: string; template: string }> = []
  if (c.target.by === 'record') out.push({ slot: 'target.value', template: c.target.value })
  else out.push({ slot: 'target.task_id', template: c.target.task_id })
  if (c.operation === 'complete') {
    if (c.outcome) out.push({ slot: 'outcome', template: c.outcome })
    for (const [k, v] of Object.entries(c.values ?? {})) out.push({ slot: `values.${k}`, template: v })
    if (c.on_behalf && c.on_behalf_note) out.push({ slot: 'on_behalf_note', template: c.on_behalf_note })
  }
  if (c.comment) out.push({ slot: 'comment', template: c.comment })
  if (c.operation === 'reassign' && c.assign_to) out.push({ slot: 'assign_to', template: c.assign_to })
  return out
}

/** Resolved values of a config's slots. */
export interface TaskActionResolved {
  target_value: string
  task_id: string
  outcome: string
  comment: string
  values: Record<string, string>
  assign_to: string
  on_behalf_note: string
}

/** Slot values (slot → text) → the resolved shape (anything not a slot of the config is ignored). */
export function resolvedFromSlots(c: TaskActionConfig, slots: Record<string, string>): TaskActionResolved {
  const known = new Set(taskActionSlots(c).map((s) => s.slot))
  const get = (k: string) => (known.has(k) ? String(slots[k] ?? '').trim() : '')
  const values: Record<string, string> = {}
  for (const k of Object.keys(c.values ?? {})) if (known.has(`values.${k}`)) values[k] = String(slots[`values.${k}`] ?? '')
  return { target_value: get('target.value'), task_id: get('target.task_id'), outcome: get('outcome'), comment: get('comment'), values, assign_to: get('assign_to'), on_behalf_note: get('on_behalf_note') }
}

/** Resolve every slot with a template function (forms: the submission's values). */
export function resolveTaskAction(c: TaskActionConfig, resolve: (template: string) => unknown): TaskActionResolved {
  const slots: Record<string, string> = {}
  for (const { slot, template } of taskActionSlots(c)) {
    const v = template.includes('{{') ? resolve(template) : template
    slots[slot] = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
  }
  return resolvedFromSlots(c, slots)
}

/* ── Choosing the task ───────────────────────────────────────────────── */

export const OPEN_TASK_STATUSES = ['todo', 'in_progress', 'blocked'] as const

export interface TaskCandidate {
  id: string
  status?: string | null
  assignee_id?: string | null
  assigned_team_id?: string | null
  workflow_id?: string | null
  workflow_step_id?: string | null
  created_at?: string | null
}

/**
 * Of the open tasks that match, the one to act on: the viewer's own (assigned
 * to them), else one of their teams' (unclaimed or not), else the oldest.
 * The server still authorises the viewer on the chosen task.
 */
export function pickTargetTask<T extends TaskCandidate>(candidates: readonly T[], viewer: { userId: string | null; teams: readonly string[] }): T | null {
  const open = candidates.filter((t) => !t.status || (OPEN_TASK_STATUSES as readonly string[]).includes(t.status))
  if (!open.length) return null
  const byAge = [...open].sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')))
  const mine = viewer.userId ? byAge.find((t) => t.assignee_id === viewer.userId) : undefined
  if (mine) return mine
  const team = byAge.find((t) => t.assigned_team_id && viewer.teams.includes(t.assigned_team_id))
  return team ?? byAge[0]
}

/** Does a task (looked up by id) fit the target's workflow / step guard? */
export function taskFitsTarget(task: TaskCandidate, target: TaskActionTarget): boolean {
  if (target.workflow_id && task.workflow_id !== target.workflow_id) return false
  if (target.step && task.workflow_step_id !== target.step) return false
  return true
}

/* ── Values → the task's fields ──────────────────────────────────────── */

/** Field types an action can fill from a text value (others — files, tables, lists, signatures — stay for the task screen). */
export const MAPPABLE_TASK_FIELD_TYPES: ReadonlySet<string> = new Set([
  'text', 'textarea', 'number', 'currency', 'email', 'phone', 'url', 'date', 'datetime', 'boolean', 'choice', 'multi_choice',
  'user', 'rich_text', 'text_list', 'rating', 'nps', 'slider', 'csat', 'yes_no_maybe', 'likert', 'lookup',
])

export interface DeclaredTaskField { key: string; label?: string; type: string; required?: boolean; read_only?: boolean; options?: string[] }

/** A text value typed for the field (numbers, true / false, lists); '' stays '' (not sent). */
export function coerceTaskValue(type: string, raw: string): unknown {
  const v = raw.trim()
  if (v === '') return ''
  switch (type) {
    case 'number': case 'currency': case 'rating': case 'nps': case 'slider': case 'csat': {
      const n = Number(v.replace(/,/g, ''))
      return Number.isFinite(n) ? n : raw
    }
    case 'boolean': return /^(true|yes|1|on)$/i.test(v) ? true : /^(false|no|0|off)$/i.test(v) ? false : raw
    case 'multi_choice': case 'text_list': {
      if (v.startsWith('[')) { try { const list = JSON.parse(v); if (Array.isArray(list)) return list.map((x) => String(x)) } catch { /* as text */ } }
      return v.split(',').map((x) => x.trim()).filter(Boolean)
    }
    default: return raw
  }
}

/**
 * The mapped values as the task's field values: only fields the task
 * declares, that an action may fill (not read-only, a mappable type); empty
 * values are left out (an action never blanks a field). Anything else is an
 * error by key — nothing is written then.
 */
export function mapTaskValues(values: Record<string, string>, fields: readonly DeclaredTaskField[]): { values: Record<string, unknown>; errors: Record<string, string> } {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const out: Record<string, unknown> = {}
  const errors: Record<string, string> = {}
  for (const [key, raw] of Object.entries(values)) {
    const f = byKey.get(key)
    if (!f) { errors[key] = `"${key}" is not a field of this task`; continue }
    if (f.read_only) { errors[key] = `"${f.label || key}" is read-only`; continue }
    if (!MAPPABLE_TASK_FIELD_TYPES.has(f.type)) { errors[key] = `"${f.label || key}" (${f.type}) can't be set by an action`; continue }
    const typed = coerceTaskValue(f.type, String(raw ?? ''))
    if (typed === '') continue
    out[key] = typed
  }
  return { values: out, errors }
}

/* ── Results ─────────────────────────────────────────────────────────── */

export type TaskActionStatus = 'completed' | 'waiting' | 'claimed' | 'assigned' | 'not_found'

/** What the action returns ({{result.status}}, {{result.task_id}} …). */
export interface TaskActionResult {
  status: TaskActionStatus
  found: boolean
  task_id: string | null
  outcome?: string | null
  run_id?: string | null
  /** waiting: responses so far / needed (a task several people respond to). */
  responses?: number
  needed?: number
  /** not_found with if_none "message": the text to show. */
  message?: string | null
}

/** The result when no open task matches (if_none "fail" is an error instead — the caller throws). */
export function noTaskResult(c: Pick<TaskActionConfig, 'if_none' | 'none_message'>): TaskActionResult {
  const mode = c.if_none ?? 'message'
  return { status: 'not_found', found: false, task_id: null, ...(mode === 'message' ? { message: (c.none_message || '').trim() || DEFAULT_NONE_MESSAGE } : {}) }
}

/** A short description (rule lists, form summaries, docs). */
export function describeTaskAction(c: TaskActionConfig, names: { workflow?: string | null; step?: string | null } = {}): string {
  const what = c.operation === 'complete' ? `Complete${c.outcome ? ` (${c.outcome})` : ''}` : c.operation === 'claim' ? 'Claim' : `Reassign${c.assign_to ? ` to ${c.assign_to}` : ''}`
  const step = names.step ?? (c.target.step || null)
  const of = c.target.by === 'record'
    ? `the open ${step ? `"${step}" ` : ''}task of ${names.workflow ? `"${names.workflow}"` : 'the workflow'} where ${c.target.variable} = ${c.target.value || '…'}`
    : `task ${c.target.task_id || '…'}`
  return `${what} ${of}`
}
