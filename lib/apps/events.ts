import type { ButtonAction, ClickTarget, DateRangeValue, OpenMode } from './schema'
import { derivesRule } from './button-rules'
import { openModeFor, targetOf, type PanelTarget } from './panels'
import type { ParamMap } from './params'
import type { RuleEvent } from './rules'
import { scopeValue, templateText, type AppScope } from './variables'

/**
 * App events and actions — one typed model (pure; __tests__/apps-events.test.ts).
 *
 * Widgets don't act on clicks themselves: they raise an EVENT (a row,
 * card, chart segment or button was clicked, a form was submitted, a tab or
 * a filter changed) and the page runtime turns it into ACTIONS (open a
 * target in a mode, set a filter, navigate to a page, open a URL, copy a
 * link, claim the next task, download a report) and runs them
 * (components/apps/widgets/kit.tsx useAppDispatch).
 *
 * Today the actions come from each widget's own settings (`defaultActions`:
 * click-through, button actions, after-submit). Phase 3 "app rules" (event →
 * condition → actions, page variables) plug in here: a rule engine maps the
 * same events to the same action list before the runtime runs it — no widget
 * changes needed.
 */

export type EventValue = string | DateRangeValue | null

interface EventBase {
  /** The widget that raised it. */
  widget: string
}

/** What else a click carries as {{event.*}} (F6): label, count, series, group_by, interval, column, cell, row_key, column_key… */
export type ClickExtra = Record<string, string | number | boolean | null>

interface ClickBase {
  /** {{event.*}} beyond value / row / card (never overrides them). */
  extra?: ClickExtra
  /** Raised for rules that name this widget only (widgets that became clickable in F6 wave 3, or that open something themselves). */
  named?: boolean
}

export type AppEvent =
  | (EventBase & ClickBase & { type: 'row_click'; value: EventValue; row?: Record<string, string>; click?: ClickTarget })
  | (EventBase & ClickBase & { type: 'card_click'; value: EventValue; card?: Record<string, string>; /** The record's columns (lib/apps/card-click.ts); defaults to `card`. */ row?: Record<string, string>; click?: ClickTarget })
  | (EventBase & ClickBase & { type: 'segment_click'; value: EventValue; click?: ClickTarget })
  | (EventBase & { type: 'button_click'; index: number; label: string; action: ButtonAction; mode?: OpenMode | null })
  | (EventBase & { type: 'form_submitted'; form: string; submission_id?: string | null; values?: Record<string, unknown>; then: { kind: 'none' } | { kind: 'navigate'; page: string } })
  | (EventBase & { type: 'tab_changed'; tab: number })
  | (EventBase & { type: 'filter_changed'; filter: string; value: EventValue })

export const APP_EVENT_TYPES = ['row_click', 'card_click', 'segment_click', 'button_click', 'form_submitted', 'tab_changed', 'filter_changed'] as const

export type AppAction =
  | { kind: 'open_target'; target: PanelTarget; mode: OpenMode; title?: string; /** Forms / pages: their parameters' value sources, resolved when the action runs. */ params?: ParamMap; event?: Record<string, string> }
  | { kind: 'set_filter'; filter: string; value: EventValue; toggle?: boolean }
  | { kind: 'navigate'; page: string; filters?: Record<string, string> }
  | { kind: 'open_url'; url: string; new_tab: boolean }
  | { kind: 'copy_link'; url: string | 'this_page' }
  | { kind: 'claim_next'; widget: string; index: number }
  | { kind: 'download_report'; report: string; label: string }

/** A filter value as it travels in the URL (?f.<id>=…). */
export function encodeEventValue(value: EventValue): string {
  if (value === null) return ''
  if (typeof value === 'string') return value
  if ('preset' in value) return value.preset
  return `${value.from ?? ''}..${value.to ?? ''}`
}

/** Click-through settings → actions: set the filter (toggling), or open the page with it set. */
export function clickActions(click: ClickTarget | undefined | null, value: EventValue): AppAction[] {
  if (!click?.filter && !click?.page) return []
  if (click.page) return [{ kind: 'navigate', page: click.page, ...(click.filter && value !== null ? { filters: { [click.filter]: encodeEventValue(value) } } : {}) }]
  return [{ kind: 'set_filter', filter: click.filter!, value, toggle: true }]
}

/**
 * Values a button passes to the page it opens, filled from THIS page when it is clicked:
 * `{{filter:<id>}}` / `{{filter:var.x}}` (the legacy colon form) from the filter values, and — given the
 * page's scope — every other template ({{filter.x}}, {{var.bk.studentId}}, {{param.x}}, {{sys.user.id}},
 * {{= expr}}) as rules fill them. Empty values are left out, and so is a value that still holds a
 * template: the opened page would otherwise resolve it against ITS OWN scope (where this page's
 * variables don't exist) and run its widgets with the filter empty.
 */
export function fillFilterTemplates(filters: Record<string, string> | undefined, current: Record<string, unknown>, scope?: AppScope | null): Record<string, string> | undefined {
  if (!filters) return undefined
  const filterValues = { ...(scope?.filter ?? {}), ...current }
  const text = (v: unknown) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v))
  const fill = (raw: string): string => {
    let v = raw.replace(/\{\{\s*filter:((?:param|var|sys)\.[A-Za-z0-9_.]{1,36}|[a-z][a-z0-9_]*)\s*\}\}/g, (_m, id: string) => {
      const val = filterValues[id]
      if (typeof val === 'string') return val
      return scope && /^(param|var|sys)\./.test(id) ? text(scopeValue(id, scope)) : ''
    })
    if (scope && v.includes('{{')) v = templateText(v, { ...scope, filter: filterValues })
    return v.includes('{{') ? '' : v
  }
  const out = Object.fromEntries(Object.entries(filters).map(([k, v]) => [k, fill(String(v))]).filter(([, v]) => v))
  return Object.keys(out).length ? out : undefined
}

/** A button / tile action → actions. */
export function buttonActions(e: Extract<AppEvent, { type: 'button_click' }>, filters: Record<string, unknown> = {}, scope?: AppScope | null): AppAction[] {
  const a = e.action
  // A workflow started directly (inputs / a prompt) or a workflow task action: the page's derived button rule does it (lib/apps/button-rules.ts).
  if (derivesRule(a)) return []
  const target = targetOf(a)
  if (target) {
    if (target.t === 'page') {
      const filled = fillFilterTemplates(target.filters, filters, scope)
      return [{ kind: 'open_target', target: { t: 'page', slug: target.slug, ...(filled ? { filters: filled } : {}), ...(target.app ? { app: target.app } : {}) }, mode: openModeFor(a, e.mode), title: e.label, ...(a.kind === 'open_page' && a.params && Object.keys(a.params).length ? { params: a.params } : {}) }]
    }
    return [{ kind: 'open_target', target, mode: openModeFor(a, e.mode), title: e.label, ...(a.kind === 'new_submission' && a.params ? { params: a.params } : {}) }]
  }
  switch (a.kind) {
    case 'open_url': return [{ kind: 'open_url', url: a.url, new_tab: a.new_tab }]
    case 'copy_link': return [{ kind: 'copy_link', url: a.target }]
    case 'set_filter': return [{ kind: 'set_filter', filter: a.filter, value: a.value }]
    case 'claim_next': return [{ kind: 'claim_next', widget: e.widget, index: e.index }]
    case 'download_report': return [{ kind: 'download_report', report: a.report_id, label: e.label }]
    default: return []
  }
}

/**
 * The actions an event triggers from the widget's own settings. Phase 3:
 * rules run here too (matching events, checking conditions, appending or
 * replacing actions).
 */
export function defaultActions(e: AppEvent, ctx: { filters?: Record<string, unknown>; scope?: AppScope | null } = {}): AppAction[] {
  switch (e.type) {
    case 'row_click': case 'card_click': case 'segment_click': return clickActions(e.click, e.value)
    case 'button_click': return buttonActions(e, ctx.filters, ctx.scope)
    case 'form_submitted': return e.then.kind === 'navigate' ? [{ kind: 'navigate', page: e.then.page }] : []
    case 'filter_changed': return [{ kind: 'set_filter', filter: e.filter, value: e.value }]
    case 'tab_changed': return []
  }
}

/** Toggle semantics of a click-through filter: clicking the active value again clears it. */
export function nextFilterValue(action: Extract<AppAction, { kind: 'set_filter' }>, current: unknown): EventValue {
  if (action.toggle && typeof action.value === 'string' && current === action.value) return null
  return action.value
}

/**
 * A data grid's bulk row action → one "Grid row action" rule event per
 * selected row (in order), so a rule written for one row (update it, start a
 * workflow for it) runs for each: {{event.row.<column>}}, {{event.label}},
 * {{event.count}} rows in all, this one at {{event.position}}.
 */
/** A bulk "once" row action: ONE event with every selected row ({{event.selected.ids}} / .rows / .count; the first row as event.row). */
export function rowActionOnceEvent(widget: string, index: number, label: string, rows: ReadonlyArray<Record<string, string>>): RuleEvent {
  const ids = rows.map((r) => r.id ?? '').filter(Boolean)
  return { type: 'row_action', widget, button: index, payload: { widget, index, label, value: ids.join(','), row: rows[0] ?? {}, count: rows.length, position: 1, selected: { ids, rows: rows.slice(0, 500), count: rows.length } } }
}

export function rowActionEvents(widget: string, index: number, label: string, rows: ReadonlyArray<Record<string, string>>): RuleEvent[] {
  return rows.map((row, i) => ({
    type: 'row_action', widget, button: index,
    payload: { widget, index, label, value: row.id ?? null, row, count: rows.length, position: i + 1 },
  }))
}
