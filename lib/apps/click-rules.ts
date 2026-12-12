import type { ParamMap } from './params'
import { newRuleId, type AppRule, type RuleTrigger } from './rules'
import { CLICK_DATA, WIDGET_EVENTS_BY_TYPE } from './widget-events'

/**
 * "On click" in widget settings (F6, pure; __tests__/apps-click-rules.test.ts):
 * Open a form (the clicked value passed as a parameter) / Open a page / Run
 * a workflow — each writes an ordinary page rule (When <widget> is clicked →
 * the action), so the Rules dialog shows and edits it like any other. One
 * engine: no second click configuration in the widget.
 */

export const CLICK_TRIGGERS = ['row_click', 'card_click', 'segment_click'] as const
export type ClickTrigger = (typeof CLICK_TRIGGERS)[number]

const EMPTY_ID = '00000000-0000-4000-8000-000000000000'

/** The click a widget raises (null: not clickable). */
export function clickKindOf(type: string): ClickTrigger | null {
  return (WIDGET_EVENTS_BY_TYPE[type] ?? []).find((e): e is ClickTrigger => (CLICK_TRIGGERS as readonly string[]).includes(e)) ?? null
}

export type ClickChoice =
  | { kind: 'form'; form_id: string; params?: ParamMap; mode?: 'panel_right' | 'modal' | 'navigate' }
  | { kind: 'page'; page_slug: string; params?: ParamMap; filters?: Record<string, string>; mode?: 'navigate' | 'panel_right' | 'modal'; /** A page of another app (its slug). */ app?: string }
  | { kind: 'workflow'; workflow_id: string; inputs?: Record<string, string> }

export const CLICK_CHOICE_LABELS: Record<ClickChoice['kind'], string> = { form: 'Open a form', page: 'Open a page', workflow: 'Run a workflow' }

/** The page rules that run when this widget is clicked (rules naming it). */
export function clickRulesOf(rules: readonly AppRule[], widgetId: string): AppRule[] {
  return rules.filter((r) => r.when.widget === widgetId && (CLICK_TRIGGERS as readonly string[]).includes(r.when.type))
}

/**
 * Form / page parameters prefilled from what the click carries: a parameter
 * named like a row column (row.<name>) or a click key (label, count…) takes
 * it; the first required parameter still unmapped — or, with none required,
 * the first one — takes the clicked value ("pass the clicked value").
 */
export function defaultClickParams(params: ReadonlyArray<{ name: string; required?: boolean }>, eventKeys: readonly string[]): ParamMap {
  const out: ParamMap = {}
  const keys = new Set(eventKeys)
  for (const p of params) {
    if (keys.has(`row.${p.name}`)) out[p.name] = { from: 'event', key: `row.${p.name}` }
    else if (keys.has(`card.${p.name}`)) out[p.name] = { from: 'event', key: `card.${p.name}` }
    else if (p.name !== 'id' && keys.has(p.name)) out[p.name] = { from: 'event', key: p.name }
  }
  const target = params.find((p) => p.required && !out[p.name]) ?? (Object.keys(out).length ? undefined : params[0])
  if (target) out[target.name] = { from: 'event', key: 'value' }
  return out
}

/** A rule's name: "<widget> clicked → <what>". */
function ruleName(widget: { id: string; title?: string | null }, what: string): string {
  return `${(widget.title || widget.id).slice(0, 40)} clicked → ${what}`.slice(0, 80)
}

/** The page rule for an "On click" choice. */
export function clickRuleFor(widget: { id: string; type: string; title?: string | null }, choice: ClickChoice, taken: Iterable<string>, label?: string): AppRule {
  const type: RuleTrigger = clickKindOf(widget.type) ?? 'row_click'
  const base = { id: newRuleId(taken), enabled: true, when: { type, widget: widget.id }, on_error_actions: [] }
  switch (choice.kind) {
    case 'form':
      return {
        ...base, name: ruleName(widget, label ? `open ${label}` : 'open a form'),
        then: [{ type: 'open_target', target: { kind: 'form', form_id: choice.form_id || EMPTY_ID, params: choice.params ?? {} }, open_mode: { mode: choice.mode ?? 'panel_right', width: 'md', motion: 'auto', resizable: true } }],
      } as AppRule
    case 'page':
      return {
        ...base, name: ruleName(widget, label ? `open ${label}` : 'open a page'),
        // The row's values as the page's filters (?f.ticket=…): {{event.row._id}}, {{event.row.userId}}.
        then: [{ type: 'open_target', target: { kind: 'page', page_slug: choice.page_slug, params: choice.params ?? {}, ...(choice.filters && Object.keys(choice.filters).length ? { filters: choice.filters } : {}), ...(choice.app ? { app: choice.app } : {}) }, open_mode: { mode: choice.mode ?? 'navigate', width: 'md', motion: 'auto', resizable: true } }],
      } as AppRule
    case 'workflow':
      return {
        ...base, name: ruleName(widget, label ? `run ${label}` : 'run a workflow'),
        then: [
          { type: 'start_workflow', workflow_id: choice.workflow_id || EMPTY_ID, inputs: choice.inputs ?? defaultWorkflowInputs(widget.type) },
          { type: 'message', text: 'Started.', tone: 'success' },
        ],
      } as AppRule
  }
}

/** Workflow inputs from a click: the value, plus the label and row id where the widget has them. */
export function defaultWorkflowInputs(type: string): Record<string, string> {
  const data = CLICK_DATA[type] ?? []
  return { value: '{{event.value}}', ...(data.includes('label') ? { label: '{{event.label}}' } : {}), ...(clickKindOf(type) === 'row_click' ? { row_id: '{{event.row.id}}' } : {}) }
}
