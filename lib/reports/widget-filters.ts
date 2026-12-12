import { dayStart, localDay } from '@/lib/tasks/list-query'
import { dateRangeValueSchema, type DateRangeValue } from '@/lib/apps/schema'
import { resolveDateRange, type FilterValues } from '@/lib/apps/widgets'
import { isPlainObject } from '@/lib/utils/guards'

/**
 * Filters of a report-sourced widget (a report widget on Home, an app's
 * report widget): "All" — the report's saved filters unchanged — or
 * "Filtered by" conditions on the report's fields, each value one of:
 *
 *  - static:  a fixed value or list;
 *  - me:      the signed-in person (id / email / name), or "my teams";
 *  - date:    a relative day / period (today, yesterday, this week / month /
 *             quarter / year, N days ago) or an absolute date;
 *  - range:   a relative window (today … last year, last N days) or from–to;
 *  - binding: (apps) a page filter or page value ({ filter: 'status' },
 *             { filter: 'var.x' } / 'param.x'), as other app widgets bind.
 *
 * Conditions are resolved on the server, in the viewer's time zone (the
 * task list's day helpers: lib/tasks/list-query.ts dayStart / localDay), and
 * are always ANDed onto the report's own filters, so they only narrow what
 * the report already lets the person see. A condition whose value resolves
 * to nothing (an empty page filter, no teams) is skipped — "any" — except
 * "my teams" with no teams, which matches nothing.
 *
 * Pure; unit-tested in __tests__/report-widget-filters.test.ts.
 */

export {
  WIDGET_FILTER_OPERATORS, MAX_WIDGET_CONDITIONS, RELATIVE_DAYS, widgetFilterValueSchema, widgetFilterConditionSchema, widgetFilterSettingSchema,
} from './widget-filter-schema'
export type { WidgetFilterOperator, RelativeDay, WidgetFilterValue, WidgetFilterCondition, WidgetFilterSetting } from './widget-filter-schema'
import {
  MAX_WIDGET_CONDITIONS, RELATIVE_DAYS, widgetFilterConditionSchema,
  type RelativeDay, type WidgetFilterCondition, type WidgetFilterOperator, type WidgetFilterSetting, type WidgetFilterValue,
} from './widget-filter-schema'

export const ALL_FILTER: WidgetFilterSetting = { mode: 'all', conditions: [], viewer_override: false }

/**
 * Any stored value → a valid setting. Accepts the older "pinned filters"
 * shape (a list of { field, operator, value } with a raw value): those read
 * as static conditions. Invalid conditions are dropped.
 */
export function normaliseWidgetFilter(raw: unknown): WidgetFilterSetting {
  if (Array.isArray(raw)) {
    const conditions = normaliseConditions(raw)
    return conditions.length ? { mode: 'filtered', conditions, viewer_override: false } : ALL_FILTER
  }
  if (!isPlainObject(raw)) return ALL_FILTER
  const conditions = normaliseConditions(raw.conditions)
  const mode = raw.mode === 'filtered' && conditions.length ? 'filtered' : 'all'
  return { mode, conditions: mode === 'filtered' ? conditions : [], viewer_override: raw.viewer_override === true }
}

export function normaliseConditions(raw: unknown): WidgetFilterCondition[] {
  if (!Array.isArray(raw)) return []
  const out: WidgetFilterCondition[] = []
  for (const entry of raw.slice(0, MAX_WIDGET_CONDITIONS)) {
    if (!isPlainObject(entry)) continue
    // Older pinned filters: a raw value.
    const value = isPlainObject(entry.value) && typeof entry.value.kind === 'string' ? entry.value : { kind: 'static', ...(entry.value !== undefined ? { value: entry.value } : {}) }
    const parsed = widgetFilterConditionSchema.safeParse({ ...entry, value })
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

/* ── Resolving ─────────────────────────────────────────────────────────── */

export interface WidgetFilterContext {
  /** The viewer (for "me"). */
  me: { id: string | null; email: string | null; name: string | null; teams: readonly string[] }
  /** The viewer's IANA time zone (relative dates are their days). */
  timezone: string | null | undefined
  now: Date
  /** Apps: the page's filter values and page values (var.x / param.x), as the widget data service gets them. */
  values?: FilterValues
}

/** A report filter (lib/report-sources ReportFilter). */
export interface ResolvedReportFilter { field: string; operator: WidgetFilterOperator; value?: unknown }

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
const ymd = (y: number, m: number, d = 1) => new Date(Date.UTC(y, m, d)).toISOString().slice(0, 10)

/** A relative day / period → [from, to) as local calendar days (YYYY-MM-DD, `to` exclusive) in the zone. */
export function relativeDays(relative: RelativeDay, now: Date, tz: string | null | undefined): { from: string; to: string } {
  const today = localDay(now, tz)
  const [y, m] = today.split('-').map(Number)
  const month = m - 1
  const monday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7))
  const q = Math.floor(month / 3) * 3
  switch (relative) {
    case 'today': return { from: today, to: addDays(today, 1) }
    case 'yesterday': return { from: addDays(today, -1), to: today }
    case 'tomorrow': return { from: addDays(today, 1), to: addDays(today, 2) }
    case 'this_week': return { from: monday, to: addDays(monday, 7) }
    case 'last_week': return { from: addDays(monday, -7), to: monday }
    case 'this_month': return { from: ymd(y, month), to: ymd(y, month + 1) }
    case 'last_month': return { from: ymd(y, month - 1), to: ymd(y, month) }
    case 'this_quarter': return { from: ymd(y, q), to: ymd(y, q + 3) }
    case 'last_quarter': return { from: ymd(y, q - 3), to: ymd(y, q) }
    case 'this_year': return { from: ymd(y, 0), to: ymd(y + 1, 0) }
    case 'last_year': return { from: ymd(y - 1, 0), to: ymd(y, 0) }
  }
}

/** A date / range value → the instants [from, to) it covers in the viewer's zone (null bound: open). */
export function valueWindow(value: Extract<WidgetFilterValue, { kind: 'date' | 'range' }>, now: Date, tz: string | null | undefined): { from: Date | null; to: Date | null } | null {
  const window = (from: string | null, to: string | null) => ({ from: from ? dayStart(from, tz) : null, to: to ? dayStart(to, tz) : null })
  if (value.relative) { const r = relativeDays(value.relative, now, tz); return window(r.from, r.to) }
  const today = localDay(now, tz)
  if (value.kind === 'date') {
    if (value.days_ago !== undefined) { const day = addDays(today, -value.days_ago); return window(day, addDays(day, 1)) }
    if (value.date) return window(value.date, addDays(value.date, 1))
    return null
  }
  if (value.last_days) return window(addDays(today, -(value.last_days - 1)), addDays(today, 1))
  if (!value.from && !value.to) return null
  return window(value.from ?? null, value.to ? addDays(value.to, 1) : null)
}

/** A date window as report filters on `field`, per the operator (eq: within; gt / gte / lt / lte against the window's ends). */
function windowFilters(field: string, operator: WidgetFilterOperator, w: { from: Date | null; to: Date | null }, isRange: boolean): ResolvedReportFilter[] {
  const iso = (d: Date | null) => (d ? d.toISOString() : null)
  const from = iso(w.from), to = iso(w.to)
  const between = (): ResolvedReportFilter[] => [
    ...(from ? [{ field, operator: 'gte' as const, value: from }] : []),
    ...(to ? [{ field, operator: 'lt' as const, value: to }] : []),
  ]
  if (isRange) return between()
  switch (operator) {
    case 'gt': return to ? [{ field, operator: 'gte', value: to }] : []
    case 'gte': return from ? [{ field, operator: 'gte', value: from }] : []
    case 'lt': return from ? [{ field, operator: 'lt', value: from }] : []
    case 'lte': return to ? [{ field, operator: 'lt', value: to }] : []
    default: return between()
  }
}

/** A bound app value (a page filter's value, or var.x / param.x) → a static value, a date window, or nothing. */
function boundValue(raw: FilterValues[string]): { value?: unknown; range?: DateRangeValue } | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return null
    return { value: text.includes(',') ? text.split(',').map((s) => s.trim()).filter(Boolean) : text }
  }
  const range = dateRangeValueSchema.safeParse(raw)
  return range.success ? { range: range.data } : null
}

/**
 * The conditions → report filters to AND onto the report's own. Skipped
 * (nothing added): a value that resolves to nothing. "My teams" with no
 * teams adds an impossible filter (matches nothing), never "any".
 */
export function resolveWidgetConditions(conditions: readonly WidgetFilterCondition[], ctx: WidgetFilterContext): ResolvedReportFilter[] {
  const out: ResolvedReportFilter[] = []
  for (const c of conditions) {
    const { field, operator } = c
    const v = c.value
    if (operator === 'is_null' || operator === 'is_not_null') { out.push({ field, operator }); continue }
    switch (v.kind) {
      case 'static':
        if (v.value === undefined || v.value === null || v.value === '' || (Array.isArray(v.value) && !v.value.length)) continue
        out.push({ field, operator: Array.isArray(v.value) && operator === 'eq' ? 'in' : operator, value: v.value })
        break
      case 'me': {
        if (v.attr === 'teams') {
          // The field holds a team: one of mine. No teams: an impossible pair (null and not null), never "any".
          const teams = [...ctx.me.teams]
          if (teams.length) out.push({ field, operator: 'in', value: teams })
          else out.push({ field, operator: 'is_null' }, { field, operator: 'is_not_null' })
          break
        }
        const mine = v.attr === 'email' ? ctx.me.email : v.attr === 'name' ? ctx.me.name : ctx.me.id
        // No such value for this person (no email): nothing can match.
        out.push(mine ? { field, operator: operator === 'in' ? 'eq' : operator, value: mine } : { field, operator: 'eq', value: '\u0000no-match' })
        break
      }
      case 'date':
      case 'range': {
        const w = valueWindow(v, ctx.now, ctx.timezone)
        if (w) out.push(...windowFilters(field, operator, w, v.kind === 'range'))
        break
      }
      case 'binding': {
        const bound = boundValue(ctx.values?.[v.filter])
        if (!bound) continue
        if (bound.range) {
          if ('preset' in bound.range && bound.range.preset === 'all') continue
          // App ranges resolve as the app's other widgets do (resolveDateRange).
          const r = resolveDateRange(bound.range, ctx.now)
          out.push(...windowFilters(field, operator, r, true))
        } else {
          out.push({ field, operator: Array.isArray(bound.value) && operator === 'eq' ? 'in' : operator, value: bound.value })
        }
        break
      }
    }
  }
  return out
}

/** The report's filters with the widget's conditions ANDed on (they only narrow). */
export function withWidgetFilters<F>(reportFilters: readonly F[] | null | undefined, setting: WidgetFilterSetting, ctx: WidgetFilterContext): Array<F | ResolvedReportFilter> {
  const base = Array.isArray(reportFilters) ? [...reportFilters] : []
  if (setting.mode !== 'filtered' || !setting.conditions.length) return base
  return [...base, ...resolveWidgetConditions(setting.conditions, ctx)]
}

/** Page filter ids / page value keys the conditions bind to (the app runtime sends their values). */
export function boundFilterIds(setting: WidgetFilterSetting | null | undefined): string[] {
  if (!setting || setting.mode !== 'filtered') return []
  return [...new Set(setting.conditions.flatMap((c) => (c.value.kind === 'binding' ? [c.value.filter] : [])))]
}

/** Fields a report's widget can filter on: its columns, groups, filter fields and date range field (keys; aggregates left out). */
export function reportFilterFieldKeys(config: unknown): string[] {
  const c = isPlainObject(config) ? config : {}
  const keys = new Set<string>()
  for (const k of Array.isArray(c.columns) ? c.columns : []) if (typeof k === 'string') keys.add(k)
  for (const k of Array.isArray(c.group_by) ? c.group_by : []) if (typeof k === 'string') keys.add(k)
  for (const f of Array.isArray(c.filters) ? c.filters : []) if (isPlainObject(f) && typeof f.field === 'string') keys.add(f.field)
  if (isPlainObject(c.date_range) && typeof c.date_range.field === 'string') keys.add(c.date_range.field)
  return [...keys].filter((k) => !/^(COUNT|SUM|AVG|MIN|MAX)_/.test(k) && k !== '_count').slice(0, 100)
}

/** A condition's value in a few words ("Logged-in user's email", "Last 30 days", "Page filter: status"). */
export function describeFilterValue(v: WidgetFilterValue): string {
  switch (v.kind) {
    case 'static': return Array.isArray(v.value) ? v.value.join(', ') : v.value === undefined || v.value === null ? '(empty)' : String(v.value)
    case 'me': return v.attr === 'teams' ? 'My teams' : v.attr === 'id' ? 'Logged-in user' : `Logged-in user's ${v.attr}`
    case 'date': return v.relative ? RELATIVE_LABELS[v.relative] : v.days_ago !== undefined ? `${v.days_ago} days ago` : v.date ?? 'a date'
    case 'range': return v.relative ? RELATIVE_LABELS[v.relative] : v.last_days ? `Last ${v.last_days} days` : `${v.from ?? '…'} – ${v.to ?? '…'}`
    case 'binding': return `Page value: ${v.filter}`
  }
}

export const RELATIVE_LABELS: Record<RelativeDay, string> = {
  today: 'Today', yesterday: 'Yesterday', tomorrow: 'Tomorrow', this_week: 'This week', last_week: 'Last week', this_month: 'This month', last_month: 'Last month',
  this_quarter: 'This quarter', last_quarter: 'Last quarter', this_year: 'This year', last_year: 'Last year',
}
