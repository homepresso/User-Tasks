import { z } from 'zod'
import {
  REPORT_WIDGET_BOUNDS, REPORT_WIDGET_KEY_RE, clampItem, isReportGridId,
  type HomeGridId, type HomeLayout, type HomeLayoutItem, type ReportGridId,
} from './layout'
import { isPlainObject } from '@/lib/utils/guards'
import { normaliseWidgetFilter, widgetFilterSettingSchema, type WidgetFilterSetting } from '@/lib/reports/widget-filters'

/**
 * Report widgets on Home: one widget of a saved report — a summary chart or
 * number card (config.charts[], by its id) or the report's main view (its
 * chart, or its table: MAIN_REPORT_WIDGET) — placed on the Home grid.
 *
 * A Home report widget only REFERENCES the report widget (report id +
 * widget id), with an optional title, size and filters ("All", or
 * "Filtered by" conditions that only narrow the report). It is
 * re-run live on every view through the report data service with the
 * viewer's own access (lib/services/home-report-widgets.ts), so the
 * report's query, filters, visual settings and formatting stay the report's.
 *
 * Two kinds, both plain JSON (no table):
 *  - personal (`report:<key>`): users.preferences.home_report_widgets, keyed
 *    by workspace, at most MAX_PERSONAL_REPORT_WIDGETS;
 *  - workspace (`ws:<key>`): tenants.settings.home_widgets.report_widgets,
 *    the workspace widget library admins (settings.edit) manage. Each one can
 *    be "on everyone's Home by default" and, when it is, locked (people can't
 *    hide it).
 *
 * Everything here is pure (unit-tested in __tests__/home-report-widgets.test.ts).
 */

/** The widget id of a report's main view (its chart, else its table). Chart ids never contain "@". */
export const MAIN_REPORT_WIDGET = '@main'
export const MAX_PERSONAL_REPORT_WIDGETS = 24
export const MAX_WORKSPACE_REPORT_WIDGETS = 40
export const MAX_WIDGET_TITLE = 120

export type ReportWidgetKind = 'number' | 'chart' | 'table'
export type ReportWidgetSource = 'personal' | 'workspace'

export const reportWidgetIdSchema = z.union([
  z.literal(MAIN_REPORT_WIDGET),
  z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, 'A widget id is a chart id or @main'),
]).describe(`The report widget: a summary chart's id (config.charts[].id) or ${MAIN_REPORT_WIDGET} (the report's main chart or table)`)

/** A widget's filters: "All" (the report's saved filters) or "Filtered by" conditions that narrow it (lib/reports/widget-filters.ts). */
export { widgetFilterSettingSchema }
export type { WidgetFilterSetting }

const size = { w: z.number().int().min(REPORT_WIDGET_BOUNDS.minW).max(REPORT_WIDGET_BOUNDS.maxW).optional(), h: z.number().int().min(REPORT_WIDGET_BOUNDS.minH).max(REPORT_WIDGET_BOUNDS.maxH).optional() }
const title = z.string().trim().max(MAX_WIDGET_TITLE).nullable().optional().describe('Title shown on the card (empty: the widget\'s own title)')

/** Adding a personal widget (Add to my dashboard). */
export const addReportWidgetInputSchema = z.object({
  report_id: z.string().uuid(),
  widget_id: reportWidgetIdSchema,
  title,
  filters: widgetFilterSettingSchema.optional().describe('Filters: mode all (the report\'s saved filters, the default) or filtered (conditions on the report\'s fields — static, logged-in user, date, date range, or in apps a page filter / value — that only narrow the report); viewer_override lets viewers change them on the widget'),
  ...size,
}).strict()
export type AddReportWidgetInput = z.infer<typeof addReportWidgetInputSchema>

export const updateReportWidgetInputSchema = z.object({
  title,
  filters: widgetFilterSettingSchema.optional(),
}).strict()

/** Sharing a widget to the workspace library (admins). */
export const shareReportWidgetInputSchema = addReportWidgetInputSchema.extend({
  default_on: z.boolean().optional().describe('Added to everyone\'s Home by default (new and existing people)'),
  locked: z.boolean().optional().describe('With default_on: people can\'t hide it'),
}).strict()
export type ShareReportWidgetInput = z.infer<typeof shareReportWidgetInputSchema>

export const updateWorkspaceWidgetInputSchema = z.object({
  title,
  filters: widgetFilterSettingSchema.optional(),
  default_on: z.boolean().optional(),
  locked: z.boolean().optional(),
  ...size,
}).strict()

export interface PersonalReportWidget {
  key: string
  report_id: string
  widget_id: string
  /** What it draws (sizing hint, set when added). */
  kind: ReportWidgetKind
  title: string | null
  /** "All" or "Filtered by" (lib/reports/widget-filters.ts). */
  filters: WidgetFilterSetting
  /** Size it is placed at (desktop columns × rows). */
  w: number
  h: number
  added_at: string
}

export interface WorkspaceReportWidget extends PersonalReportWidget {
  default_on: boolean
  locked: boolean
  added_by: string | null
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KINDS: readonly ReportWidgetKind[] = ['number', 'chart', 'table']

export function personalGridId(key: string): ReportGridId { return `report:${key}` }
export function workspaceGridId(key: string): ReportGridId { return `ws:${key}` }

export function parseReportGridId(id: unknown): { source: ReportWidgetSource; key: string } | null {
  if (!isReportGridId(id)) return null
  const [prefix, key] = id.split(':')
  return { source: prefix === 'ws' ? 'workspace' : 'personal', key }
}

/** A new widget key (10 lowercase letters / digits). */
export function newReportWidgetKey(random: () => number = Math.random): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let out = ''
  for (let i = 0; i < 10; i++) out += alphabet[Math.floor(random() * alphabet.length) % alphabet.length]
  return out
}

/** A widget's default size by kind: number cards a quarter, charts half, tables the full width. */
export function reportWidgetDefaultSize(kind: ReportWidgetKind): { w: number; h: number } {
  if (kind === 'number') return { w: 3, h: 4 }
  if (kind === 'table') return { w: 12, h: 10 }
  return { w: 6, h: 8 }
}

const clamp = (n: unknown, lo: number, hi: number, fallback: number) => (typeof n === 'number' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback)

function normaliseBase(raw: unknown): PersonalReportWidget | null {
  if (!isPlainObject(raw)) return null
  const key = typeof raw.key === 'string' && REPORT_WIDGET_KEY_RE.test(raw.key) ? raw.key : null
  const reportId = typeof raw.report_id === 'string' && UUID_RE.test(raw.report_id) ? raw.report_id : null
  const widget = reportWidgetIdSchema.safeParse(raw.widget_id)
  if (!key || !reportId || !widget.success) return null
  const kind = KINDS.includes(raw.kind as ReportWidgetKind) ? raw.kind as ReportWidgetKind : (widget.data === MAIN_REPORT_WIDGET ? 'table' : 'chart')
  const def = reportWidgetDefaultSize(kind)
  const titleText = typeof raw.title === 'string' ? raw.title.trim().slice(0, MAX_WIDGET_TITLE) : ''
  return {
    key, report_id: reportId, widget_id: widget.data, kind,
    title: titleText || null,
    filters: normaliseWidgetFilter(raw.filters),
    w: clamp(raw.w, REPORT_WIDGET_BOUNDS.minW, REPORT_WIDGET_BOUNDS.maxW, def.w),
    h: clamp(raw.h, REPORT_WIDGET_BOUNDS.minH, REPORT_WIDGET_BOUNDS.maxH, def.h),
    added_at: typeof raw.added_at === 'string' ? raw.added_at : new Date(0).toISOString(),
  }
}

/** Stored personal widgets → valid ones (bad entries and duplicate keys dropped, at most MAX_PERSONAL_REPORT_WIDGETS). */
export function normalisePersonalReportWidgets(raw: unknown): PersonalReportWidget[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: PersonalReportWidget[] = []
  for (const entry of raw) {
    const w = normaliseBase(entry)
    if (!w || seen.has(w.key)) continue
    seen.add(w.key)
    out.push(w)
    if (out.length >= MAX_PERSONAL_REPORT_WIDGETS) break
  }
  return out
}

/** Stored workspace library → valid entries, in the admins' order. `locked` only counts with `default_on`. */
export function normaliseWorkspaceReportWidgets(raw: unknown): WorkspaceReportWidget[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: WorkspaceReportWidget[] = []
  for (const entry of raw) {
    const w = normaliseBase(entry)
    if (!w || seen.has(w.key)) continue
    seen.add(w.key)
    const e = entry as Record<string, unknown>
    const defaultOn = e.default_on === true
    out.push({ ...w, default_on: defaultOn, locked: defaultOn && e.locked === true, added_by: typeof e.added_by === 'string' ? e.added_by : null })
    if (out.length >= MAX_WORKSPACE_REPORT_WIDGETS) break
  }
  return out
}

/** Same reference and filters? (adding the same widget twice returns the existing one) */
export function sameReportWidgetRef(a: Pick<PersonalReportWidget, 'report_id' | 'widget_id' | 'filters'>, b: Pick<PersonalReportWidget, 'report_id' | 'widget_id' | 'filters'>): boolean {
  return a.report_id === b.report_id && a.widget_id === b.widget_id && JSON.stringify(normaliseWidgetFilter(a.filters)) === JSON.stringify(normaliseWidgetFilter(b.filters))
}

/* ── Which widget of a report ──────────────────────────────────────────── */

interface ConfigLike { visualization?: unknown; charts?: unknown }

/** The report's summary chart with this id (null: not in the report). */
export function findReportChart<T extends { id?: unknown }>(config: ConfigLike | null | undefined, widgetId: string): T | null {
  const charts = Array.isArray(config?.charts) ? (config!.charts as T[]) : []
  return charts.find((c) => isPlainObject(c) && c.id === widgetId) ?? null
}

/** What a report widget draws, or null when the report no longer has it. */
export function resolveReportWidgetKind(config: ConfigLike | null | undefined, widgetId: string): ReportWidgetKind | null {
  if (!config) return null
  if (widgetId === MAIN_REPORT_WIDGET) return config.visualization && config.visualization !== 'table' ? 'chart' : 'table'
  const chart = findReportChart<{ id?: unknown; type?: unknown }>(config, widgetId)
  if (!chart) return null
  return chart.type === 'number' ? 'number' : 'chart'
}

/** The widget's own title: the chart's title; for the main view the report's chart title, else the report's name. */
export function reportWidgetOwnTitle(config: (ConfigLike & { chart_style?: unknown }) | null | undefined, widgetId: string, reportName: string): string {
  if (widgetId === MAIN_REPORT_WIDGET) {
    const style = isPlainObject(config?.chart_style) ? config!.chart_style as Record<string, unknown> : null
    const chartTitle = config?.visualization && config.visualization !== 'table' && typeof style?.chart_title === 'string' ? style.chart_title.trim() : ''
    return chartTitle || reportName
  }
  const chart = findReportChart<{ id?: unknown; title?: unknown }>(config, widgetId)
  return typeof chart?.title === 'string' && chart.title.trim() ? chart.title.trim() : reportName
}

/* ── Placing report widgets in a layout ────────────────────────────────── */

export interface LayoutReportWidget {
  id: ReportGridId
  w: number
  h: number
  /** Workspace widgets: on everyone's Home unless they hid it. */
  default_on?: boolean
  /** Workspace widgets with default_on: can't be hidden. */
  locked?: boolean
}

/**
 * A normalised layout with this person's report widgets applied:
 *  - report widgets that no longer exist for them (a personal widget they
 *    removed; a workspace widget the admins removed or that they have no
 *    access to) are dropped from the items and the hidden list;
 *  - personal widgets the layout doesn't mention (just added) go last, at
 *    their own size;
 *  - default-on workspace widgets the layout doesn't mention (new to this
 *    person) go last; a locked one is never hidden.
 * Built-in widgets are untouched. Pure: the server passes `personal` (every
 * personal widget, available or not — an unavailable one shows its "no
 * longer available" card) and `workspace` (the library entries this person
 * may see); the dashboard does the same for its default layout.
 */
export function applyReportWidgets(layout: HomeLayout, widgets: { personal: readonly LayoutReportWidget[]; workspace: readonly LayoutReportWidget[] }): HomeLayout {
  const known = new Map<string, LayoutReportWidget>()
  for (const w of [...widgets.personal, ...widgets.workspace]) known.set(w.id, w)
  const keep = (id: HomeGridId) => !isReportGridId(id) || known.has(id)
  const items: HomeLayoutItem[] = layout.items.filter((i) => keep(i.id))
  const locked = new Set([...widgets.workspace].filter((w) => w.default_on && w.locked).map((w) => w.id))
  const hidden = layout.hidden.filter((id) => keep(id) && !locked.has(id as ReportGridId))
  const mentioned = new Set<string>([...items.map((i) => i.id), ...hidden])
  for (const w of widgets.personal) {
    if (!mentioned.has(w.id)) { items.push(clampItem(w.id, w.w, w.h)); mentioned.add(w.id) }
  }
  for (const w of widgets.workspace) {
    if (mentioned.has(w.id) || !w.default_on) continue
    items.push(clampItem(w.id, w.w, w.h))
    mentioned.add(w.id)
  }
  return { items, hidden }
}

/** Report widget descriptions (the layout read's report_widgets) → what applyReportWidgets takes. */
export function layoutWidgetsFromMetas(metas: ReadonlyArray<{ id: ReportGridId; source: ReportWidgetSource; w: number; h: number; default_on?: boolean; locked?: boolean }>): { personal: LayoutReportWidget[]; workspace: LayoutReportWidget[] } {
  return {
    personal: metas.filter((m) => m.source === 'personal').map((m) => ({ id: m.id, w: m.w, h: m.h })),
    workspace: metas.filter((m) => m.source === 'workspace').map((m) => ({ id: m.id, w: m.w, h: m.h, default_on: m.default_on, locked: m.locked })),
  }
}

/** Workspace widgets that are neither on the page nor hidden (offered in the gallery). */
export function addableWorkspaceWidgets<T extends { id: string }>(layout: HomeLayout, workspace: readonly T[]): T[] {
  const mentioned = new Set<string>([...layout.items.map((i) => i.id), ...layout.hidden])
  return workspace.filter((w) => !mentioned.has(w.id))
}

/** A layout with a widget taken out entirely (neither shown nor hidden): removing a personal widget. */
export function removeFromLayout(layout: HomeLayout, id: HomeGridId): HomeLayout {
  return { items: layout.items.filter((i) => i.id !== id), hidden: layout.hidden.filter((h) => h !== id) }
}
