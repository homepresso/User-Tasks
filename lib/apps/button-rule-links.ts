/* eslint-disable @typescript-eslint/no-explicit-any -- widget configs */
import { DATA_TABLE_OPERATOR_LABELS, isConditionGroup, type DataTableCondition, type DataTableConditionGroup, type DataTableOperator } from '@/lib/forms/data-table'
import { BUTTON_RULE_PREFIX, EMPTY_ACTION_BUTTON, ROW_RULE_PREFIX, actionRuleActions, buttonListOf, derivedButtonRules, derivesRule, startsDirectly } from './button-rules'
import { REPLY_RULE_PREFIX } from './conversation-reply'
import { describeAction, newRuleId, TRIGGER_LABELS, type AppRule, type RuleAction, type RuleTrigger } from './rules'

/**
 * Button rules live in the Rules dialog (pure, client-safe;
 * __tests__/apps-button-rule-links.test.ts).
 *
 * What a button does beyond opening its own target is an ordinary page or
 * app rule: When “<button>” is clicked → If … → Then …. The button's
 * settings only show a summary of those rules, with "Edit in Rules" and
 * "Add a rule for this button" (which creates the rule here, pre-filled).
 *
 * Older pages kept a button's steps on the button itself (a "Start a
 * workflow" button with inputs, a prompt or result reactions — the rule is
 * DERIVED from it at run time, lib/apps/button-rules.ts). They keep working
 * unchanged: nothing is rewritten when a page is read. The Rules dialog
 * lists those derived rules read-only ("Set up on the button"), and "Move
 * into Rules" turns one into an ordinary rule that does exactly the same
 * (the button becomes "Run its rules") — only when the builder asks, and
 * only saved with the page.
 *
 * Rules point at a button by its position in the widget (when.button), so
 * reordering or removing buttons re-points the page's rules
 * (remapButtonRules).
 */

type WidgetLike = { id: string; type: string; title?: string | null; config?: unknown }
type FilterLike = { id: string; label: string }

/** The button labels of a Buttons / Tiles widget, in order (index = when.button). */
export function buttonLabelsOf(w: WidgetLike | null | undefined): string[] {
  if (!w) return []
  const c = (w.config ?? {}) as { buttons?: Array<{ label?: string }>; tiles?: Array<{ label?: string }> }
  if (w.type === 'actions') return (c.buttons ?? []).map((b, i) => b?.label || `Button ${i + 1}`)
  if (w.type === 'tiles') return (c.tiles ?? []).map((t, i) => t?.label || `Tile ${i + 1}`)
  return []
}

/** A widget's name for people: its title, else its id. */
export const widgetName = (w: WidgetLike | null | undefined, id?: string | null): string => (w ? (w.title || w.id) : id || 'a widget')

/** Every button on the page a rule can react to: { widget, index, label, widgetName }. */
export function pageButtons(widgets: readonly WidgetLike[]): Array<{ widget: string; index: number; label: string; widgetName: string }> {
  const out: Array<{ widget: string; index: number; label: string; widgetName: string }> = []
  for (const w of widgets) buttonLabelsOf(w).forEach((label, index) => out.push({ widget: w.id, index, label, widgetName: widgetName(w) }))
  return out
}

/** The name of button `index` of widget `widgetId` (“Approve”), or a neutral fallback. */
export function buttonName(widgets: readonly WidgetLike[], widgetId: string | null | undefined, index: number | null | undefined): string {
  if (index === EMPTY_ACTION_BUTTON) return 'the empty-state button'
  const w = widgets.find((x) => x.id === widgetId)
  const label = index === null || index === undefined ? undefined : buttonLabelsOf(w)[index]
  return label ? `“${label}”` : `button ${(index ?? 0) + 1}`
}

/** Is this rule a "button clicked" rule for exactly this button? */
export const isRuleForButton = (r: AppRule, widgetId: string, index: number) => r.when.type === 'button_click' && r.when.widget === widgetId && r.when.button === index

/**
 * The rules that run when button `index` of widget `widgetId` is clicked:
 * `exact` name this button; `shared` react to any button of the widget, or
 * to any button on the page.
 */
export function rulesForButton(rules: readonly AppRule[], widgetId: string, index: number): { exact: AppRule[]; shared: AppRule[] } {
  const exact: AppRule[] = []
  const shared: AppRule[] = []
  for (const r of rules) {
    if (r.when.type !== 'button_click') continue
    if (isRuleForButton(r, widgetId, index)) exact.push(r)
    else if ((r.when.widget === widgetId || !r.when.widget) && (r.when.button === null || r.when.button === undefined)) shared.push(r)
  }
  return { exact, shared }
}

/** A new, empty rule for a button: When “<label>” is clicked → (the actions are added in Rules). */
export function newButtonRule(widget: WidgetLike, index: number, taken: Iterable<string>): AppRule {
  const label = buttonLabelsOf(widget)[index] ?? `Button ${index + 1}`
  return { id: newRuleId(taken), name: `${label} clicked`.slice(0, 80), enabled: true, when: { type: 'button_click', widget: widget.id, button: index }, then: [], on_error_actions: [] }
}

/** Was this rule derived from a widget's own settings (a button / row action / reply box), not saved as a rule? */
export const isDerivedRuleId = (id: string) => id.startsWith(BUTTON_RULE_PREFIX) || id.startsWith(ROW_RULE_PREFIX) || id.startsWith(REPLY_RULE_PREFIX)

/** The rules a page's widgets imply from their own settings (older button steps, row actions, reply boxes), shown read-only in Rules. */
export function derivedRulesOf(widgets: readonly WidgetLike[]): AppRule[] {
  return derivedButtonRules({ widgets })
}

/** The rule a button's own settings imply (older pages), or null. */
export function legacyRuleOf(widgets: readonly WidgetLike[], widgetId: string, index: number): AppRule | null {
  const w = widgets.find((x) => x.id === widgetId)
  const b = buttonListOf(w)?.[index]
  if (!w || !b || !derivesRule(b.action)) return null
  return derivedButtonRules({ widgets: [w] }).find((r) => r.when.button === index && r.id.startsWith(BUTTON_RULE_PREFIX)) ?? null
}

/** Can this button's own action be moved into a rule (Move into Rules / Set up in Rules)? */
export function canMoveToRules(action: { kind: string } | null | undefined): boolean {
  return action?.kind === 'start_workflow' || action?.kind === 'task_action'
}

const ERROR_MESSAGE = { type: 'message', text: 'That didn’t work: {{event.error.message}}', tone: 'danger' } as const

/**
 * A button's own steps as rule actions that do exactly the same: a
 * workflow task action, a workflow started at once (inputs / prompt / result reactions / instant
 * feedback — the derived rule's actions), or its start form opened the way
 * the button opened it.
 */
export function buttonActionAsRuleActions(button: { label?: string; action: any; open_mode?: any }): RuleAction[] {
  const a = button.action
  if (a?.kind === 'task_action') return actionRuleActions(a, button.label, 0) as RuleAction[]
  if (a?.kind !== 'start_workflow') return []
  if (startsDirectly(a)) return actionRuleActions(a, button.label, 0) as RuleAction[]
  return [{ type: 'open_target', target: { kind: 'workflow', workflow_id: a.workflow_id }, ...(button.open_mode ? { open_mode: button.open_mode } : {}), ...(button.label ? { title: button.label } : {}) } as RuleAction]
}

/**
 * "Move into Rules": button `index` of Buttons widget (or tile of a Tiles
 * widget) `widgetId` becomes
 * "Run its rules", and a page rule (When it is clicked → the same steps) is
 * added. Returns the new widgets, rules and the new rule's id (null: the
 * button has nothing to move). Behaviour is unchanged: the rule is the one
 * the page derived from the button before.
 */
export function moveButtonToRules<W extends WidgetLike>(widgets: readonly W[], rules: readonly AppRule[], widgetId: string, index: number): { widgets: W[]; rules: AppRule[]; id: string } | null {
  const w = widgets.find((x) => x.id === widgetId)
  const buttons = buttonListOf(w)
  if (!w || !buttons) return null
  const key = w.type === 'tiles' ? 'tiles' : 'buttons'
  const b = buttons[index]
  if (!b || !canMoveToRules(b.action)) return null
  const then = buttonActionAsRuleActions(b)
  const id = newRuleId(rules.map((r) => r.id))
  const rule: AppRule = { id, name: `${b.label || `Button ${index + 1}`} clicked`.slice(0, 80), enabled: true, when: { type: 'button_click', widget: widgetId, button: index }, then, on_error_actions: [ERROR_MESSAGE as any] }
  const { open_mode: _drop, ...kept } = b
  void _drop
  const nextButton = { ...kept, action: { kind: 'run_rules' } }
  const nextWidgets = widgets.map((x) => (x.id === widgetId ? { ...x, config: { ...(x.config as object), [key]: buttons.map((y, j) => (j === index ? nextButton : y)) } } : x)) as W[]
  return { widgets: nextWidgets, rules: [...rules, rule], id }
}

/**
 * Buttons reordered or removed: rules (and "Enable / disable a button"
 * actions) that name a button of `widgetId` by position follow it.
 * `order[newIndex] = oldIndex`. Rules for a removed button are removed;
 * enable / disable actions for it are dropped. Rules for "any button" are
 * left as they are, and so are positions past the old buttons (`before`:
 * how many there were).
 */
export function remapButtonRules(rules: readonly AppRule[], widgetId: string, order: readonly number[], before: number): AppRule[] {
  const to = (old: number): number | null | undefined => { if (old >= before) return undefined; const i = order.indexOf(old); return i < 0 ? null : i }
  if (order.length === before && order.every((o, i) => o === i)) return [...rules]
  const fixActions = (list: any[]): any[] => list.flatMap((a) => {
    if (a.type === 'set_enabled' && a.widget === widgetId && a.button !== null && a.button !== undefined && a.button !== EMPTY_ACTION_BUTTON) {
      const n = to(a.button)
      return n === undefined ? [a] : n === null ? [] : [{ ...a, button: n }]
    }
    if (a.type === 'confirm') return [{ ...a, then: fixActions(a.then ?? []), else: fixActions(a.else ?? []) }]
    return [a]
  })
  const out: AppRule[] = []
  for (const r of rules) {
    let when = r.when
    if (r.when.type === 'button_click' && r.when.widget === widgetId && r.when.button !== null && r.when.button !== undefined && r.when.button !== EMPTY_ACTION_BUTTON) {
      const n = to(r.when.button)
      if (n === null) continue
      if (n !== undefined) when = { ...r.when, button: n }
    }
    out.push({ ...r, when, then: fixActions(r.then), on_error_actions: fixActions(r.on_error_actions) })
  }
  return out
}

/** Rules naming a button of this widget by position that a removal would delete. */
export function rulesLostByRemoving(rules: readonly AppRule[], widgetId: string, index: number): AppRule[] {
  return rules.filter((r) => isRuleForButton(r, widgetId, index))
}

/**
 * "Run its rules" buttons no rule reacts to (they would do nothing when
 * clicked): no page or app rule for that button, any button of its widget
 * or any button at all. App-spec plans warn about them.
 */
export function silentRunRulesButtons(widgets: readonly WidgetLike[], pageRules: readonly AppRule[], appRules: readonly AppRule[] = []): Array<{ widget: string; index: number; label: string }> {
  const out: Array<{ widget: string; index: number; label: string }> = []
  const all = [...pageRules, ...appRules].filter((r) => r.enabled)
  for (const w of widgets) {
    const buttons = buttonListOf(w)
    if (!buttons) continue
    buttons.forEach((b, index) => {
      if (b?.action?.kind !== 'run_rules') return
      const r = rulesForButton(all, w.id, index)
      if (!r.exact.length && !r.shared.length) out.push({ widget: w.id, index, label: b.label || `Button ${index + 1}` })
    })
  }
  return out
}

/* ── Plain-language rules: When … If … Then … ───────────────────────── */

export const RULE_CATEGORIES = [
  { id: 'all', label: 'All rules', triggers: null },
  { id: 'buttons', label: 'Buttons', triggers: ['button_click'] },
  { id: 'clicks', label: 'Clicks, row actions and tabs', triggers: ['row_click', 'card_click', 'segment_click', 'row_action', 'tab_changed', 'reply_sent'] },
  { id: 'page', label: 'Page, filters and variables', triggers: ['page_loaded', 'page_refreshed', 'variable_changed', 'filter_changed', 'timer'] },
  { id: 'data', label: 'Forms, panels, APIs and runs', triggers: ['form_submitted', 'panel_closed', 'reference_returned', 'run_finished'] },
] as const satisfies ReadonlyArray<{ id: string; label: string; triggers: readonly RuleTrigger[] | null }>
export type RuleCategory = (typeof RULE_CATEGORIES)[number]['id']

export function ruleCategory(type: RuleTrigger): Exclude<RuleCategory, 'all'> {
  for (const c of RULE_CATEGORIES) if (c.triggers && (c.triggers as readonly string[]).includes(type)) return c.id as Exclude<RuleCategory, 'all'>
  return 'page'
}

export interface PhraseCtx { widgets: readonly WidgetLike[]; filters?: readonly FilterLike[] }

/** The trigger as the end of "When …": “Approve” is clicked, a row in “Tickets” is clicked, the page loads. */
export function whenPhrase(w: AppRule['when'], ctx: PhraseCtx): string {
  const widget = w.widget ? ctx.widgets.find((x) => x.id === w.widget) : null
  const inW = w.widget ? ` in “${widgetName(widget, w.widget)}”` : ''
  const hasButton = w.button !== null && w.button !== undefined
  switch (w.type) {
    case 'button_click':
      if (w.widget && hasButton) return `${buttonName(ctx.widgets, w.widget, w.button)}${w.button === EMPTY_ACTION_BUTTON ? inW : ''} is clicked`
      return w.widget ? `any button${inW} is clicked` : 'any button is clicked'
    case 'row_click': return `a row${inW} is clicked`
    case 'card_click': return `a card${inW} is clicked`
    case 'segment_click': return `a chart segment${inW} is clicked`
    case 'tab_changed': return `the tab changes${inW}`
    case 'row_action': {
      const label = hasButton ? (((widget?.config as any)?.row_actions ?? [])[w.button!]?.label as string | undefined) : undefined
      return hasButton ? `the row action ${label ? `“${label}”` : (w.button! + 1)} runs${inW}` : `any row action runs${inW}`
    }
    case 'reply_sent': return `a reply is sent${inW}`
    case 'page_loaded': return 'the page loads'
    case 'page_refreshed': return 'the page is refreshed'
    case 'variable_changed': return w.variable ? `${w.variable} changes` : 'any parameter or variable changes'
    case 'filter_changed': {
      const f = w.filter ? ctx.filters?.find((x) => x.id === w.filter) : null
      return w.filter ? `the “${f?.label ?? w.filter}” filter changes` : 'any filter changes'
    }
    case 'timer': return `every ${w.interval_s ?? 60} seconds`
    case 'form_submitted': return w.form_id ? 'the chosen form is submitted' : 'a form the app opened is submitted'
    case 'panel_closed': return 'a panel is closed'
    case 'reference_returned': return w.reference_id ? 'the chosen API reference returns' : 'an API reference returns'
    case 'run_finished': return 'a background run finishes'
    default: return TRIGGER_LABELS[w.type as RuleTrigger]?.toLowerCase() ?? String(w.type)
  }
}

const opLabel = (op: string) => DATA_TABLE_OPERATOR_LABELS[op as DataTableOperator] ?? op.replace(/_/g, ' ')
const NO_VALUE = new Set(['is_set', 'is_not_set'])

/** The conditions as one line: “event.label equals Approve and var.count is greater than 3” (null: always). */
export function ifPhrase(group: AppRule['if']): string | null {
  if (!group?.conditions?.length) return null
  const join = group.match === 'any' ? ' or ' : ' and '
  const one = (c: DataTableCondition | DataTableConditionGroup): string => {
    if (isConditionGroup(c)) { const inner = ifPhrase(c as AppRule['if']); return inner ? `(${inner})` : '' }
    const d = c as DataTableCondition
    return NO_VALUE.has(d.operator) ? `${d.column} ${opLabel(d.operator)}` : `${d.column} ${opLabel(d.operator)} ${d.value ?? ''}`.trim()
  }
  const parts = (group.conditions as Array<DataTableCondition | DataTableConditionGroup>).map(one).filter(Boolean)
  return parts.length ? parts.join(join) : null
}

/** A rule as a sentence: { when, if, then } (the builder's list, the button summary, the editor header). */
export function ruleSentence(rule: AppRule, ctx: PhraseCtx): { when: string; if: string | null; then: string[] } {
  return { when: whenPhrase(rule.when, ctx), if: ifPhrase(rule.if), then: rule.then.map(describeAction) }
}

/** One line: “When “Approve” is clicked, if …, then Start a workflow, then Message: Done.” */
export function ruleSentenceText(rule: AppRule, ctx: PhraseCtx): string {
  const s = ruleSentence(rule, ctx)
  return `When ${s.when}${s.if ? `, if ${s.if}` : ''}, then ${s.then.length ? s.then.join(', then ') : 'nothing yet'}.`
}

/** The group a rule is listed under: the same trigger on the same widget / button / variable / filter. */
export function ruleGroupKey(w: AppRule['when']): string {
  return [w.type, w.widget ?? '', w.button ?? '', w.variable ?? '', w.filter ?? '', w.form_id ?? '', w.reference_id ?? '', w.interval_s ?? ''].join('|')
}

export interface RuleGroup<R extends AppRule = AppRule> { key: string; label: string; category: Exclude<RuleCategory, 'all'>; rules: R[] }

/**
 * Rules grouped by what triggers them, in order of first appearance; each
 * group's rules keep their list order (rules for the same event run in that
 * order). `category` / `query` filter the list (query: name, id or the
 * sentence, case-insensitive).
 */
export function groupRules<R extends AppRule>(rules: readonly R[], ctx: PhraseCtx, opts: { category?: RuleCategory; query?: string } = {}): RuleGroup<R>[] {
  const q = opts.query?.trim().toLowerCase() ?? ''
  const groups = new Map<string, RuleGroup<R>>()
  for (const r of rules) {
    const category = ruleCategory(r.when.type)
    if (opts.category && opts.category !== 'all' && category !== opts.category) continue
    if (q && !`${r.name ?? ''} ${r.id} ${ruleSentenceText(r, ctx)}`.toLowerCase().includes(q)) continue
    const key = ruleGroupKey(r.when)
    const g = groups.get(key)
    if (g) g.rules.push(r)
    else groups.set(key, { key, label: `When ${whenPhrase(r.when, ctx)}`, category, rules: [r] })
  }
  return [...groups.values()]
}

/** Move a rule up / down among the rules of its own group (the order that matters: same event, run in list order). */
export function moveWithinGroup<R extends AppRule>(rules: readonly R[], id: string, dir: -1 | 1): R[] {
  const i = rules.findIndex((r) => r.id === id)
  if (i < 0) return [...rules]
  const key = ruleGroupKey(rules[i].when)
  let j = i + dir
  while (j >= 0 && j < rules.length && ruleGroupKey(rules[j].when) !== key) j += dir
  if (j < 0 || j >= rules.length) return [...rules]
  const out = [...rules];
  [out[i], out[j]] = [out[j], out[i]]
  return out
}
