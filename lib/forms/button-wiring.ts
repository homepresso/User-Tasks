/**
 * Button fields that do nothing: a Button field with no On click actions
 * (button.actions) and no form rule on its click (layout.rules, event
 * button_click, target = the button) is dead on the form. Pure and
 * isomorphic — the form service (lib/services/forms.ts: auto-wire on Agent /
 * MCP writes, issues on every API write), the Agent's form self-check
 * (lib/assistants/tools/designer.ts, build-plan.ts) and the form designer's
 * Checks tab use it.
 *
 *   const { layout, auto_wired, unwired } = wireListButtons(fields, layout)
 *
 * Auto-wiring covers ONE unambiguous pattern only — the List entry pattern
 * (lib/forms/list-field.ts listEntryKit): a Button next to a List whose
 * columns have inputs keyed `<list>_<column>` (lines_amount → amount) gets an
 * "Add row to list" rule (values from the inputs, require = the inputs of
 * the List's required columns; add_list_row clears the inputs it
 * reads). A button is paired with a list by its key (add_lines, lines_add,
 * add_line), else by position (between / next to the list's inputs and the
 * list), else when it is the only unwired button and the only list without
 * a rule. Anything else (two buttons for one list, a "Remove" / "Clear"
 * button, no matching inputs) is left alone and reported in `unwired`.
 */
import { isPlainObject } from '@/lib/utils/guards'
import { isDisplayField, normalizeTaskFields, type TaskFieldDef } from '@/lib/task-field-schema'
import { allActions, type FieldButtonAction } from './field-buttons'
import { layoutFormRules, type FormRule } from './form-rules'
import { inputColumns } from './list-field'
import { layoutKeyOrder, normalizeFormLayout } from './layout'

export interface AutoWiredButton {
  button: string
  label: string
  list_field: string
  list_label: string
  /** The rule added to layout.rules. */
  rule: FormRule
}

export interface UnwiredButton {
  button: string
  label: string
  /** Plain words: what is wrong and how to fix it. */
  message: string
  /** The List it most likely belongs to (a suggestion only). */
  list_field?: string
  /** wireListButtons would add its rule (the List entry pattern is unambiguous). */
  fixable?: true
}

export interface ButtonWiringResult {
  /** The layout with the added rules (the same value when nothing was added). */
  layout: unknown
  auto_wired: AutoWiredButton[]
  unwired: UnwiredButton[]
}

/** Words that mean the button does something other than adding a row. */
const NOT_ADD = new Set(['remove', 'delete', 'clear', 'reset', 'cancel', 'edit', 'undo', 'back', 'next', 'previous', 'prev', 'submit', 'save', 'close', 'find', 'search', 'lookup', 'load', 'refresh', 'calculate', 'print', 'copy', 'open', 'show', 'hide', 'toggle'])
/** Input types that can hold a List cell's value. */
const NOT_INPUT = new Set(['list', 'repeating_section', 'data_table', 'label', 'image', 'attachments'])

const words = (text: string) => text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
const fieldsOf = (raw: unknown): TaskFieldDef[] => normalizeTaskFields(Array.isArray(raw) ? raw : [])

/** The button's clicks do something: its own actions, or an enabled button_click rule on it. */
export function buttonHandled(field: Pick<TaskFieldDef, 'key' | 'type' | 'button'>, rules: FormRule[]): boolean {
  if (field.type !== 'button') return true
  if ((field.button?.actions ?? []).length) return true
  return rules.some((r) => !r.disabled && r.event === 'button_click' && r.target === field.key && r.then.length > 0)
}

/** Button fields (top level) whose clicks do nothing. */
export function deadButtons(fields: TaskFieldDef[], layout: unknown): TaskFieldDef[] {
  const rules = layoutFormRules(layout)
  return fields.filter((f) => f.type === 'button' && !buttonHandled(f, rules))
}

interface ListCandidate {
  list: TaskFieldDef
  /** column key → input key */
  inputs: Map<string, string>
}

/** Lists with inputs keyed `<list>_<column>` that no rule adds rows to yet. */
function listCandidates(fields: TaskFieldDef[], rules: FormRule[]): ListCandidate[] {
  const byKey = new Map(fields.map((f) => [f.key, f]))
  const filled = new Set<string>()
  for (const r of rules) for (const a of allActions(r.then)) if ((a.type === 'add_list_row' || a.type === 'new_row') && (a.list_field || a.field)) filled.add(String(a.list_field ?? a.field))
  const out: ListCandidate[] = []
  for (const list of fields) {
    if (list.type !== 'list' || filled.has(list.key)) continue
    const inputs = new Map<string, string>()
    for (const column of inputColumns(list.list)) {
      if (column.hidden || column.type === 'list' || column.type === 'signature') continue
      const input = byKey.get(`${list.key}_${column.key}`)
      if (input && !isDisplayField(input) && !NOT_INPUT.has(input.type) && !input.read_only) inputs.set(column.key, input.key)
    }
    if (inputs.size) out.push({ list, inputs })
  }
  return out
}

/** The fields in the order people meet them (the grid's order, then the rest). */
function fieldOrder(fields: TaskFieldDef[], layout: unknown): string[] {
  const keys = fields.map((f) => f.key)
  const normalized = normalizeFormLayout(layout, keys)
  const order = normalized ? layoutKeyOrder(normalized) : []
  return [...order, ...keys.filter((k) => !order.includes(k))]
}

/** The list a button key names: add_lines, lines_add, add_line (singular). */
function namedList(button: TaskFieldDef, candidates: ListCandidate[]): ListCandidate[] {
  return candidates.filter(({ list }) => {
    const k = list.key
    const one = k.endsWith('s') && k.length > 3 ? k.slice(0, -1) : null
    return [k, one].some((name) => name && (button.key === `add_${name}` || button.key === `${name}_add` || button.key.startsWith(`${name}_add_`) || button.key.startsWith(`add_${name}_`)))
  })
}

/** Lists whose block (their inputs and the list) the button sits in or right next to. */
function adjacentLists(button: TaskFieldDef, candidates: ListCandidate[], order: string[]): ListCandidate[] {
  const at = order.indexOf(button.key)
  if (at < 0) return []
  return candidates.filter(({ list, inputs }) => {
    const spots = [list.key, ...inputs.values()].map((k) => order.indexOf(k)).filter((i) => i >= 0)
    if (!spots.length) return false
    return at >= Math.min(...spots) - 1 && at <= Math.max(...spots) + 1
  })
}

function uniqueRuleId(base: string, taken: Set<string>): string {
  const root = base.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 36)
  let id = root
  for (let i = 2; taken.has(id); i++) id = `${root}_${i}`.slice(0, 40)
  taken.add(id)
  return id
}

/** The Add row rule for a button and its list (values from the inputs, required inputs checked). */
function addRowRule(button: TaskFieldDef, c: ListCandidate, taken: Set<string>): FormRule {
  const values: Record<string, string> = {}
  const require: string[] = []
  for (const column of inputColumns(c.list.list)) {
    const input = c.inputs.get(column.key)
    if (!input) continue
    values[column.key] = `{{${input}}}`
    // The List column's Required box decides (an input's own Required box would block submitting once the rule clears it).
    if (column.required) require.push(input)
  }
  const action: FieldButtonAction = { type: 'add_list_row', list_field: c.list.key, values, ...(require.length ? { require } : {}) } as FieldButtonAction
  return {
    id: uniqueRuleId(`r_add_${c.list.key}`, taken),
    name: `${button.label || button.key}: add a row to ${c.list.label || c.list.key}`.slice(0, 80),
    event: 'button_click',
    target: button.key,
    then: [action],
  }
}

function describe(button: TaskFieldDef, list?: TaskFieldDef, why?: string): UnwiredButton {
  const label = button.label || button.key
  const example = list
    ? `{ event: "button_click", target: "${button.key}", then: [{ type: "add_list_row", list_field: "${list.key}", values: { <column>: "{{<input key>}}" } }] }`
    : `{ event: "button_click", target: "${button.key}", then: [<actions>] }`
  return {
    button: button.key,
    label,
    ...(list ? { list_field: list.key } : {}),
    message: `Button "${button.key}" (${label}) does nothing: it has no button.actions and no rule handles its click${why ? ` (${why})` : ''} — add a rule ${example} to layout.rules${list ? ` (add_list_row into "${list.key}")` : ''}, give it button.actions, or remove the button`,
  }
}

/**
 * Dead buttons wired where the List entry pattern is unambiguous; the rest
 * reported. `fields` and `layout` as stored or sent (raw); the returned
 * layout is the raw layout with the new rules appended to layout.rules.
 */
export function wireListButtons(rawFields: unknown, layout: unknown, options: { wire?: boolean } = {}): ButtonWiringResult {
  const fields = fieldsOf(rawFields)
  const rules = layoutFormRules(layout)
  const dead = deadButtons(fields, layout)
  if (!dead.length) return { layout, auto_wired: [], unwired: [] }
  const candidates = listCandidates(fields, rules)
  const order = fieldOrder(fields, layout)
  const eligible = dead.filter((b) => !words(`${b.key} ${b.label}`).some((w) => NOT_ADD.has(w)))
  // Pair each eligible button with ONE list: by its key, else by position, else the only button and the only list.
  const pairs = new Map<string, ListCandidate>()
  const hints = new Map<string, ListCandidate>()
  for (const b of eligible) {
    const named = namedList(b, candidates)
    const near = named.length ? named : adjacentLists(b, candidates, order)
    const pick = near.length === 1 ? near[0] : !near.length && eligible.length === 1 && candidates.length === 1 ? candidates[0] : null
    if (pick) pairs.set(b.key, pick)
    else if (near.length) hints.set(b.key, near[0])
  }
  // One button per list: two buttons claiming the same list are both left alone.
  const claims = new Map<string, number>()
  for (const c of pairs.values()) claims.set(c.list.key, (claims.get(c.list.key) ?? 0) + 1)
  const taken = new Set(rules.map((r) => r.id).concat(isPlainObject(layout) && Array.isArray(layout.rules) ? layout.rules.map((r: unknown) => String((r as { id?: unknown })?.id ?? '')) : []))
  const added: FormRule[] = []
  const autoWired: AutoWiredButton[] = []
  const unwired: UnwiredButton[] = []
  for (const b of dead) {
    const pair = pairs.get(b.key)
    if (pair && claims.get(pair.list.key) === 1 && options.wire !== false) {
      const rule = addRowRule(b, pair, taken)
      added.push(rule)
      autoWired.push({ button: b.key, label: b.label || b.key, list_field: pair.list.key, list_label: pair.list.label || pair.list.key, rule })
      continue
    }
    if (pair && claims.get(pair.list.key) === 1) { unwired.push({ ...describe(b, pair.list), fixable: true }); continue }
    const why = pair ? `several buttons sit next to "${pair.list.key}"` : hints.has(b.key) ? 'it sits next to more than one List' : undefined
    unwired.push(describe(b, (pair ?? hints.get(b.key))?.list, why))
  }
  if (!added.length) return { layout, auto_wired: [], unwired }
  const base = isPlainObject(layout) ? layout : {}
  const existing = Array.isArray(base.rules) ? base.rules : []
  return { layout: { ...base, rules: [...existing, ...added] }, auto_wired: autoWired, unwired }
}

/** Dead buttons, described (nothing wired): the designer's Checks tab and API results. */
export function unwiredButtons(rawFields: unknown, layout: unknown): UnwiredButton[] {
  return wireListButtons(rawFields, layout, { wire: false }).unwired
}

/** One line per auto-wired button (tool results, confirmation cards). */
export function describeAutoWired(w: AutoWiredButton): string {
  return `Button "${w.button}" (${w.label}) had no click rule: added "${w.rule.name}" (add_list_row into "${w.list_field}" from ${Object.values((w.rule.then[0] as { values?: Record<string, string> }).values ?? {}).join(', ')})`
}

/** A "Button with no action" finding for the form designer's Checks tab; `rule` = the one-click fix. */
export interface ButtonCheckFinding {
  button: string
  label: string
  message: string
  help: string
  rule?: FormRule
}

/** The designer's Checks tab: every Button field that does nothing, with the Add row rule where it is unambiguous. */
export function buttonCheckFindings(rawFields: unknown, layout: unknown): ButtonCheckFinding[] {
  const wired = wireListButtons(rawFields, layout)
  return [
    ...wired.auto_wired.map((w) => ({
      button: w.button, label: w.label, rule: w.rule,
      message: `Button “${w.label}” has no action`,
      help: `Clicking it does nothing. It sits with the inputs of ${w.list_label}: add the rule that adds their values as a row.`,
    })),
    ...wired.unwired.map((u) => ({
      button: u.button, label: u.label,
      message: `Button “${u.label}” has no action`,
      help: 'Clicking it does nothing: give it an On click action, add a rule on the Rules tab (When: Button clicked), or remove it.',
    })),
  ]
}
