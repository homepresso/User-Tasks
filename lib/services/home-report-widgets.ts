/**
 * Report widgets on Home (lib/home/report-widgets.ts has the model):
 *
 *  - Personal ("Add to my dashboard"): a reference to one widget of a saved
 *    report (report id + chart id, or @main), with an optional title, size
 *    and filters, in users.preferences.home_report_widgets
 *    (keyed by workspace). Anyone with reports.view who can open the report.
 *  - Workspace library ("Share to workspace dashboards"): the same reference
 *    in tenants.settings.home_widgets.report_widgets, managed by people with
 *    settings.edit (rename, re-order, default-on, lock, remove; share and
 *    unshare are audited on the report). The report must be shared with the
 *    workspace. Viewers who can't open the report are never offered it.
 *
 * Reading a widget (getReportWidgetData) re-runs it live with the viewer's
 * own access, exactly like the report page: reports.view, the report shared
 * or theirs (scopeReportRead), its object grants, its sources' permissions
 * and grants (reportSourceAccess) and RLS on the caller's client. A widget
 * whose report or chart is gone, or that the viewer can no longer open,
 * answers { status: 'unavailable' } with no names and no data.
 */

import {
  MAIN_REPORT_WIDGET, MAX_PERSONAL_REPORT_WIDGETS, MAX_WORKSPACE_REPORT_WIDGETS, addReportWidgetInputSchema, findReportChart,
  layoutWidgetsFromMetas, newReportWidgetKey, normalisePersonalReportWidgets, normaliseWorkspaceReportWidgets, parseReportGridId, personalGridId, reportWidgetDefaultSize,
  reportWidgetOwnTitle, resolveReportWidgetKind, sameReportWidgetRef, shareReportWidgetInputSchema, updateReportWidgetInputSchema,
  updateWorkspaceWidgetInputSchema, workspaceGridId,
  type LayoutReportWidget, type PersonalReportWidget, type ReportWidgetKind, type ReportWidgetSource, type WorkspaceReportWidget,
} from '@/lib/home/report-widgets'
import type { ReportGridId } from '@/lib/home/layout'
import { normalizeReportConfig } from '@/lib/report-config'
import { reportSourceAccess } from '@/lib/report-object-access'
import { reportResultColumnLabel } from '@/lib/report-sources'
import type { ReportChartResult, ReportChartSpec } from '@/lib/report-charts'
import { validTimeZone } from '@/lib/report-charts'
import {
  normaliseConditions, normaliseWidgetFilter, reportFilterFieldKeys, withWidgetFilters,
  type WidgetFilterCondition, type WidgetFilterContext, type WidgetFilterSetting,
} from '@/lib/reports/widget-filters'
import type { FilterValues } from '@/lib/apps/widgets'
import { audit, dbError, serviceRoleClient } from './_shared'
import { getDb, hasPerm, requirePerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { filterAccessibleIds } from './object-access'
import { eligibleCaller } from './instance-admin/access'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped JSON columns and report rows */

/** users.preferences key: { [tenantId]: PersonalReportWidget[] }. */
export const PERSONAL_PREFERENCE_KEY = 'home_report_widgets'
/** tenants.settings key: { report_widgets: WorkspaceReportWidget[] }. */
export const WORKSPACE_SETTINGS_KEY = 'home_widgets'
/** Rows the main view (chart or table) of a widget reads at most. */
export const MAIN_WIDGET_ROW_CAP = 500
const UNAVAILABLE_TITLE = 'Widget no longer available'

function actor(ctx: ServiceContext): string {
  if (!ctx.actorId) throw ServiceError.forbidden('Home is personal: use a credential bound to a user')
  return ctx.actorId
}

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {}

/* ── Storage ─────────────────────────────────────────────────────────── */

async function readPersonal(ctx: ServiceContext): Promise<{ db: AnySupabaseClient; prefs: Record<string, unknown>; list: PersonalReportWidget[] }> {
  const me = actor(ctx)
  const db = await serviceRoleClient(ctx)
  const { data, error } = await (db as any).from('users').select('preferences').eq('id', me).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('User not found')
  const prefs = asObject(data.preferences)
  return { db, prefs, list: normalisePersonalReportWidgets(asObject(prefs[PERSONAL_PREFERENCE_KEY])[ctx.tenantId]) }
}

/** Personal widgets of this workspace from already-read preferences (Home's layout read). */
export function personalWidgetsOf(prefs: Record<string, unknown>, tenantId: string): PersonalReportWidget[] {
  return normalisePersonalReportWidgets(asObject(prefs[PERSONAL_PREFERENCE_KEY])[tenantId])
}

async function writePersonal(ctx: ServiceContext, db: AnySupabaseClient, prefs: Record<string, unknown>, list: PersonalReportWidget[]): Promise<void> {
  const all = asObject(prefs[PERSONAL_PREFERENCE_KEY])
  if (list.length) all[ctx.tenantId] = list
  else delete all[ctx.tenantId]
  const next = { ...prefs }
  if (Object.keys(all).length) next[PERSONAL_PREFERENCE_KEY] = all
  else delete next[PERSONAL_PREFERENCE_KEY]
  const { error } = await (db as any).from('users').update({ preferences: next }).eq('id', actor(ctx))
  if (error) throw dbError(error)
}

async function readLibrary(ctx: ServiceContext): Promise<{ db: AnySupabaseClient; settings: Record<string, unknown>; list: WorkspaceReportWidget[] }> {
  const db = await serviceRoleClient(ctx)
  const { data, error } = await (db as any).from('tenants').select('id, settings').eq('id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Workspace not found')
  const settings = asObject(data.settings)
  return { db, settings, list: normaliseWorkspaceReportWidgets(asObject(settings[WORKSPACE_SETTINGS_KEY]).report_widgets) }
}

async function writeLibrary(ctx: ServiceContext, db: AnySupabaseClient, settings: Record<string, unknown>, list: WorkspaceReportWidget[]): Promise<void> {
  // Merged, never replaced: other settings keys (and other home_widgets keys) are kept.
  const home = { ...asObject(settings[WORKSPACE_SETTINGS_KEY]), report_widgets: list }
  const { error } = await (db as any).from('tenants').update({ settings: { ...settings, [WORKSPACE_SETTINGS_KEY]: home } }).eq('id', ctx.tenantId)
  if (error) throw dbError(error)
}

/* ── Access ──────────────────────────────────────────────────────────── */

interface ReportFacts { id: string; name: string; config: any }

/**
 * The reports (of these ids) the caller may open, as the report page decides:
 * reports.view, in this workspace, shared or their own, and their object
 * grants. Anything else is simply absent (never an error that names it).
 */
async function openableReports(ctx: ServiceContext, ids: readonly string[]): Promise<Map<string, ReportFacts & { is_shared: boolean }>> {
  const out = new Map<string, ReportFacts & { is_shared: boolean }>()
  const unique = [...new Set(ids.filter(Boolean))]
  if (!unique.length || !hasPerm(ctx, 'reports.view')) return out
  const db = getDb(ctx) as any
  const { data, error } = await db.from('reports').select('id, name, config, is_shared, created_by').eq('tenant_id', ctx.tenantId).in('id', unique)
  if (error) throw dbError(error)
  const rows = ((data ?? []) as any[]).filter((r) => r.is_shared === true || (ctx.actorId && r.created_by === ctx.actorId))
  if (!rows.length) return out
  const allowed = new Set(await filterAccessibleIds(ctx, 'report', rows.map((r) => String(r.id)), 'view'))
  for (const r of rows) {
    if (!allowed.has(String(r.id))) continue
    out.set(String(r.id), { id: String(r.id), name: String(r.name ?? 'Report'), config: normalizeReportConfig(r.config), is_shared: r.is_shared === true })
  }
  return out
}

/* ── Metadata for the Home layout ────────────────────────────────────── */

export interface ReportWidgetMeta {
  /** Grid id: report:<key> (personal) or ws:<key> (workspace). */
  id: ReportGridId
  source: ReportWidgetSource
  key: string
  /** Card title: the title override, else the widget's own title. "Widget no longer available" when unavailable. */
  title: string
  kind: ReportWidgetKind
  /** False: the report or widget is gone or the person can no longer open it (personal widgets only; such workspace widgets aren't listed). */
  available: boolean
  /** Size it is added at. */
  w: number
  h: number
  /** Only when available. */
  report_id?: string
  report_name?: string
  widget_id?: string
  /** Workspace widgets. */
  default_on?: boolean
  locked?: boolean
  /** The widget's filters ("All" or "Filtered by"). */
  filters?: WidgetFilterSetting
  /** Fields of the report a condition can use (when available). */
  filter_fields?: string[]
}

function metaOf(source: ReportWidgetSource, w: PersonalReportWidget | WorkspaceReportWidget, report: ReportFacts | undefined): ReportWidgetMeta {
  const kind = report ? resolveReportWidgetKind(report.config, w.widget_id) : null
  const id = source === 'personal' ? personalGridId(w.key) : workspaceGridId(w.key)
  const extra = source === 'workspace' ? { default_on: (w as WorkspaceReportWidget).default_on, locked: (w as WorkspaceReportWidget).locked } : {}
  if (!report || !kind) return { id, source, key: w.key, title: UNAVAILABLE_TITLE, kind: w.kind, available: false, w: w.w, h: w.h, ...extra }
  return {
    id, source, key: w.key, kind, available: true, w: w.w, h: w.h,
    title: w.title || reportWidgetOwnTitle(report.config, w.widget_id, report.name),
    report_id: report.id, report_name: report.name, widget_id: w.widget_id,
    filters: w.filters, filter_fields: reportFilterFieldKeys(report.config),
    ...extra,
  }
}

export interface ReportWidgetExtras {
  /** Every personal widget (an unavailable one keeps its place and shows "no longer available"). */
  personal: ReportWidgetMeta[]
  /** The workspace library entries this person may see, in the admins' order. */
  workspace: ReportWidgetMeta[]
}

/** This person's report widgets for Home: personal ones from `prefs`, workspace ones they can open. */
export async function reportWidgetExtras(ctx: ServiceContext, prefs: Record<string, unknown>): Promise<ReportWidgetExtras> {
  const personal = personalWidgetsOf(prefs, ctx.tenantId)
  const library = hasPerm(ctx, 'reports.view') ? (await readLibrary(ctx)).list : []
  const reports = await openableReports(ctx, [...personal, ...library].map((w) => w.report_id))
  return {
    personal: personal.map((w) => metaOf('personal', w, reports.get(w.report_id))),
    workspace: library.map((w) => metaOf('workspace', w, reports.get(w.report_id))).filter((m) => m.available),
  }
}

/** My report widgets (REST / MCP): personal ones with availability, and the workspace library ones I can open. */
export async function listMyReportWidgets(ctx: ServiceContext): Promise<ReportWidgetExtras> {
  const { prefs } = await readPersonal(ctx)
  return reportWidgetExtras(ctx, prefs)
}

/** A widget id from REST / MCP: report:<key>, ws:<key>, or a bare key (a personal widget). */
export function toGridId(id: string): string {
  return /^[a-z0-9]{6,16}$/.test(id) ? personalGridId(id) : id
}

/** The extras as applyReportWidgets takes them. */
export function layoutWidgetsOf(extras: ReportWidgetExtras): { personal: LayoutReportWidget[]; workspace: LayoutReportWidget[] } {
  return layoutWidgetsFromMetas([...extras.personal, ...extras.workspace])
}

/* ── Reading one widget ──────────────────────────────────────────────── */

export type ReportWidgetData =
  | { status: 'unavailable'; id: string }
  | {
      status: 'ok'
      id: string
      title: string
      report: { id: string; name: string; href: string }
      widget: { id: string; kind: ReportWidgetKind; spec?: ReportChartSpec; visualization?: string; chart_style?: unknown; drill_href_template?: string | null }
      /** The filters in force ("All", or conditions that narrow the report). */
      filter: WidgetFilterSetting
      /** How many conditions narrow the report (0: All). */
      filtered: number
      /** number / chart widgets */
      chart?: ReportChartResult
      /** main view */
      rows?: Array<Record<string, unknown>>
      columns?: Array<{ key: string; label: string; type?: string }>
      total?: number
      truncated?: boolean
      timezone?: string
      /** The report couldn't run for this person (a source they can't read, a bad config): the report page shows the same. */
      error?: string
    }

/** Columns of the main view, as the report page derives them (aggregates and groups: the result's own keys). */
export function mainViewColumns(config: any, rows: ReadonlyArray<Record<string, unknown>>, resolved: ReadonlyArray<{ key: string; label: string; type?: string }>): Array<{ key: string; label: string; type?: string }> {
  if (!rows.length) return []
  const first = rows[0]
  const fallback = Object.keys(first)
    .filter((k) => k !== '_count' && (first[k] === null || typeof first[k] !== 'object'))
    .map((k) => {
      const col = resolved.find((c) => c.key === k)
      return { key: k, label: reportResultColumnLabel(k, resolved), type: col?.type ?? (/^(COUNT|SUM|AVG|MIN|MAX)_/.test(k) ? 'number' : undefined) }
    })
  if ((config?.group_by?.length ?? 0) > 0 || (config?.aggregations?.length ?? 0) > 0) return fallback
  const configured = Array.isArray(config?.columns) ? (config.columns as unknown[]).filter((c): c is string => typeof c === 'string') : []
  if (configured.length) {
    return configured.map((key) => {
      const col = resolved.find((c) => c.key === key)
      return { key, label: col?.label ?? key.replace(/^data_/, '').replace(/_/g, ' '), type: col?.type }
    })
  }
  return fallback
}

async function findDefinition(ctx: ServiceContext, gridId: string): Promise<{ source: ReportWidgetSource; def: PersonalReportWidget | WorkspaceReportWidget } | null> {
  const parsed = parseReportGridId(gridId)
  if (!parsed) return null
  if (parsed.source === 'personal') {
    const { list } = await readPersonal(ctx)
    const def = list.find((w) => w.key === parsed.key)
    return def ? { source: 'personal', def } : null
  }
  const { list } = await readLibrary(ctx)
  const def = list.find((w) => w.key === parsed.key)
  return def ? { source: 'workspace', def } : null
}

export interface RunReportWidgetOptions {
  /** The viewer's IANA zone (chart buckets, relative dates); else their profile's, else UTC. */
  timezone?: string | null
  /** The viewer's own conditions (the widget's filter popover), used only when the widget allows viewer_override. */
  override?: unknown
  /** Apps: the page's filter values and page values, for binding conditions. */
  values?: FilterValues
  now?: Date
}

/** The viewer as "me" conditions see them (loaded only when a condition needs it). */
async function viewerOf(ctx: ServiceContext, conditions: readonly WidgetFilterCondition[], needZone: boolean): Promise<{ me: WidgetFilterContext['me']; profileZone: string | null }> {
  const needsMe = conditions.some((c) => c.value.kind === 'me')
  const me: WidgetFilterContext['me'] = { id: ctx.actorId, email: null, name: null, teams: [] }
  if (!ctx.actorId || (!needsMe && !needZone)) return { me, profileZone: null }
  const db = await serviceRoleClient(ctx)
  const { data } = await (db as any).from('users').select('email, display_name, timezone').eq('id', ctx.actorId).maybeSingle()
  me.email = typeof data?.email === 'string' ? data.email : null
  me.name = typeof data?.display_name === 'string' ? data.display_name : null
  if (conditions.some((c) => c.value.kind === 'me' && c.value.attr === 'teams')) {
    const { myTeams } = await import('./home')
    me.teams = await myTeams(db, ctx.tenantId, ctx.actorId)
  }
  return { me, profileZone: typeof data?.timezone === 'string' ? data.timezone : null }
}

/** The filter setting in force: the viewer's override when allowed (still only narrowing the report), else the widget's. */
export function effectiveFilter(setting: WidgetFilterSetting, override: unknown): WidgetFilterSetting {
  if (override === undefined || override === null || !setting.viewer_override) return setting
  const conditions = normaliseConditions(override).filter((c) => c.value.kind !== 'binding')
  return { mode: conditions.length ? 'filtered' : 'all', conditions, viewer_override: true }
}

/**
 * Run one report widget reference live as the caller (Home and app report
 * widgets): the caller must be able to open the report; its filters are the
 * report's own plus the widget's conditions (resolved here, in the viewer's
 * zone). null when the report or widget is gone or not openable.
 */
export async function runReportWidget(
  ctx: ServiceContext,
  def: { report_id: string; widget_id: string; title?: string | null; filters?: unknown },
  id: string,
  options: RunReportWidgetOptions = {},
): Promise<ReportWidgetData> {
  const unavailable = { status: 'unavailable' as const, id }
  const report = (await openableReports(ctx, [def.report_id])).get(def.report_id)
  if (!report) return unavailable
  const kind = resolveReportWidgetKind(report.config, def.widget_id)
  if (!kind) return unavailable

  const setting = effectiveFilter(normaliseWidgetFilter(def.filters), options.override)
  const asked = validTimeZone(options.timezone)
  const { me, profileZone } = await viewerOf(ctx, setting.conditions, !asked && setting.mode === 'filtered')
  const timezone = asked ?? validTimeZone(profileZone) ?? 'UTC'
  const config = {
    ...report.config,
    filters: withWidgetFilters(report.config.filters, setting, { me, timezone, now: options.now ?? new Date(), values: options.values }),
  }
  const db = getDb(ctx) as any
  const permissions = ctx.permissions ? [...ctx.permissions] : null
  const scopedTableIds = ctx.resourceScopes?.table_ids?.length ? ctx.resourceScopes.table_ids : null
  const base = {
    status: 'ok' as const,
    id,
    title: def.title || reportWidgetOwnTitle(report.config, def.widget_id, report.name),
    report: { id: report.id, name: report.name, href: `/reports/${report.id}` },
    filter: setting,
    filtered: setting.mode === 'filtered' ? setting.conditions.length : 0,
  }
  try {
    const access = await reportSourceAccess(ctx)
    if (def.widget_id !== MAIN_REPORT_WIDGET) {
      const spec = findReportChart<ReportChartSpec>(report.config, def.widget_id)!
      const { executeReportCharts } = await import('@/lib/report-charts-server')
      const [chart] = await executeReportCharts(db, ctx.tenantId, { ...config, charts: [spec] } as any, { scopedTableIds, permissions, timezone, actorId: eligibleCaller(ctx), access })
      return { ...base, widget: { id: def.widget_id, kind, spec }, chart, timezone }
    }
    const { executeReportPreview } = await import('@/lib/mcp/tools/reports')
    const limit = Math.min(Math.max(1, Number(config.row_limit) || 1000), MAIN_WIDGET_ROW_CAP)
    const preview: any = await executeReportPreview(db, ctx.tenantId, config as any, scopedTableIds, permissions, { maxRows: limit, actorId: eligibleCaller(ctx), access })
    const rows = (Array.isArray(preview?.data) ? preview.data : []) as Array<Record<string, unknown>>
    const resolved = (Array.isArray(preview?.available_columns) ? preview.available_columns : []) as Array<{ key: string; label: string; type?: string }>
    return {
      ...base,
      widget: {
        id: MAIN_REPORT_WIDGET, kind,
        visualization: typeof config.visualization === 'string' ? config.visualization : 'table',
        chart_style: config.chart_style ?? null,
        drill_href_template: typeof (config as any).drill_target?.href_template === 'string' ? (config as any).drill_target.href_template : null,
      },
      rows,
      columns: mainViewColumns(config, rows, resolved),
      total: typeof preview?.total === 'number' ? preview.total : rows.length,
      truncated: typeof preview?.total === 'number' && preview.total > rows.length,
      timezone,
    }
  } catch (error: any) {
    return { ...base, widget: { id: def.widget_id, kind }, error: String(error?.message ?? 'The report couldn’t run') }
  }
}

/**
 * One Home report widget, run live as the caller. Unavailable (report or
 * widget deleted, access revoked, widget removed) → { status: 'unavailable' }:
 * no report name, no data.
 */
export async function getReportWidgetData(ctx: ServiceContext, gridId: string, options: RunReportWidgetOptions = {}): Promise<ReportWidgetData> {
  actor(ctx)
  const found = await findDefinition(ctx, gridId)
  if (!found) return { status: 'unavailable', id: gridId }
  return runReportWidget(ctx, found.def, gridId, options)
}

/* ── Personal widgets ────────────────────────────────────────────────── */

function validation(parsed: { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } }): never {
  throw ServiceError.validation('Invalid report widget', parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })))
}

/** The report (which the caller must be able to open) and what the widget draws; 404 otherwise, naming nothing. */
async function requireWidget(ctx: ServiceContext, reportId: string, widgetId: string): Promise<{ report: ReportFacts & { is_shared: boolean }; kind: ReportWidgetKind }> {
  requirePerm(ctx, 'reports.view')
  const report = (await openableReports(ctx, [reportId])).get(reportId)
  if (!report) throw ServiceError.notFound('Report not found')
  const kind = resolveReportWidgetKind(report.config, widgetId)
  if (!kind) throw ServiceError.notFound('That widget isn’t in the report (save the report first)')
  return { report, kind }
}

/** My personal report widgets in this workspace (with availability). */
export async function listPersonalReportWidgets(ctx: ServiceContext): Promise<ReportWidgetMeta[]> {
  const { list } = await readPersonal(ctx)
  const reports = await openableReports(ctx, list.map((w) => w.report_id))
  return list.map((w) => metaOf('personal', w, reports.get(w.report_id)))
}

/**
 * Add to my dashboard: a personal widget referencing the report widget. It
 * goes last on my Home (applyReportWidgets places it). Adding the same
 * widget with the same filters again returns the existing one.
 */
export async function addPersonalReportWidget(ctx: ServiceContext, input: unknown): Promise<{ widget: ReportWidgetMeta; created: boolean }> {
  actor(ctx)
  const parsed = addReportWidgetInputSchema.safeParse(input)
  if (!parsed.success) validation(parsed)
  const body = parsed.data
  const { report, kind } = await requireWidget(ctx, body.report_id, body.widget_id)
  const { db, prefs, list } = await readPersonal(ctx)
  const filters = normaliseWidgetFilter(body.filters)
  const existing = list.find((w) => sameReportWidgetRef(w, { report_id: body.report_id, widget_id: body.widget_id, filters }))
  if (existing) return { widget: metaOf('personal', existing, report), created: false }
  if (list.length >= MAX_PERSONAL_REPORT_WIDGETS) throw ServiceError.validation(`You can add at most ${MAX_PERSONAL_REPORT_WIDGETS} report widgets to your Home. Remove one first.`)
  const keys = new Set(list.map((w) => w.key))
  let key = newReportWidgetKey()
  while (keys.has(key)) key = newReportWidgetKey()
  const size = reportWidgetDefaultSize(kind)
  const widget: PersonalReportWidget = {
    key, report_id: body.report_id, widget_id: body.widget_id, kind,
    title: body.title?.trim() || null, filters, w: body.w ?? size.w, h: body.h ?? size.h, added_at: new Date().toISOString(),
  }
  await writePersonal(ctx, db, prefs, normalisePersonalReportWidgets([...list, widget]))
  return { widget: metaOf('personal', widget, report), created: true }
}

/** Rename a personal widget or change its filters. */
export async function updatePersonalReportWidget(ctx: ServiceContext, key: string, input: unknown): Promise<ReportWidgetMeta> {
  const parsed = updateReportWidgetInputSchema.safeParse(input)
  if (!parsed.success) validation(parsed)
  const { db, prefs, list } = await readPersonal(ctx)
  const at = list.findIndex((w) => w.key === key)
  if (at < 0) throw ServiceError.notFound('Widget not found')
  const next = { ...list[at] }
  if (parsed.data.title !== undefined) next.title = parsed.data.title?.trim() || null
  if (parsed.data.filters !== undefined) next.filters = normaliseWidgetFilter(parsed.data.filters)
  const updated = [...list]
  updated[at] = next
  await writePersonal(ctx, db, prefs, normalisePersonalReportWidgets(updated))
  const report = (await openableReports(ctx, [next.report_id])).get(next.report_id)
  return metaOf('personal', next, report)
}

/** Remove a personal widget (also from my saved layout's items and hidden list). Idempotent. */
export async function removePersonalReportWidget(ctx: ServiceContext, key: string): Promise<{ removed: boolean }> {
  const { db, prefs, list } = await readPersonal(ctx)
  if (!list.some((w) => w.key === key)) return { removed: false }
  const nextPrefs = { ...prefs }
  // Take it out of the saved layout too, so the stored JSON stays tidy (reads drop it anyway).
  const layouts = asObject(prefs.home_layout)
  const saved = asObject(layouts[ctx.tenantId])
  if (Array.isArray(saved.items) || Array.isArray(saved.hidden)) {
    const id = personalGridId(key)
    layouts[ctx.tenantId] = {
      ...saved,
      items: (Array.isArray(saved.items) ? saved.items : []).filter((i: any) => i?.id !== id),
      hidden: (Array.isArray(saved.hidden) ? saved.hidden : []).filter((h: unknown) => h !== id),
    }
    nextPrefs.home_layout = layouts
  }
  await writePersonal(ctx, db, nextPrefs, list.filter((w) => w.key !== key))
  return { removed: true }
}

/* ── Workspace library (admins) ──────────────────────────────────────── */

export interface WorkspaceWidgetAdminRow extends ReportWidgetMeta {
  added_by: string | null
  added_at: string
  /** The title override itself (null: the widget's own title). */
  title_override: string | null
}

function adminRow(w: WorkspaceReportWidget, report: ReportFacts | undefined): WorkspaceWidgetAdminRow {
  return { ...metaOf('workspace', w, report), default_on: w.default_on, locked: w.locked, added_by: w.added_by, added_at: w.added_at, title_override: w.title }
}

async function adminRows(ctx: ServiceContext, list: WorkspaceReportWidget[]): Promise<WorkspaceWidgetAdminRow[]> {
  const reports = await openableReports(ctx, list.map((w) => w.report_id))
  return list.map((w) => adminRow(w, reports.get(w.report_id)))
}

/** The workspace widget library, for the admins managing it (settings.edit). Entries whose report the admin can't open read as unavailable. */
export async function listWorkspaceReportWidgets(ctx: ServiceContext): Promise<WorkspaceWidgetAdminRow[]> {
  requirePerm(ctx, 'settings.edit')
  return adminRows(ctx, (await readLibrary(ctx)).list)
}

/**
 * Share to workspace dashboards: add a report widget to the workspace widget
 * library (settings.edit; the admin must be able to open the report, and the
 * report must be shared with the workspace — otherwise nobody else could
 * see it). Audited on the report ("share").
 */
export async function shareReportWidgetToWorkspace(ctx: ServiceContext, input: unknown): Promise<WorkspaceWidgetAdminRow> {
  requirePerm(ctx, 'settings.edit')
  const parsed = shareReportWidgetInputSchema.safeParse(input)
  if (!parsed.success) validation(parsed)
  const body = parsed.data
  const { report, kind } = await requireWidget(ctx, body.report_id, body.widget_id)
  if (!report.is_shared) throw ServiceError.validation('Share the report with the workspace first: only people who can open the report see its widgets.')
  const { db, settings, list } = await readLibrary(ctx)
  const filters = normaliseWidgetFilter(body.filters)
  if (list.some((w) => sameReportWidgetRef(w, { report_id: body.report_id, widget_id: body.widget_id, filters }))) {
    throw ServiceError.conflict('That widget is already in the workspace widget library')
  }
  if (list.length >= MAX_WORKSPACE_REPORT_WIDGETS) throw ServiceError.validation(`The workspace widget library holds at most ${MAX_WORKSPACE_REPORT_WIDGETS} widgets. Remove one first.`)
  const keys = new Set(list.map((w) => w.key))
  let key = newReportWidgetKey()
  while (keys.has(key)) key = newReportWidgetKey()
  const size = reportWidgetDefaultSize(kind)
  const defaultOn = body.default_on === true
  const entry: WorkspaceReportWidget = {
    key, report_id: body.report_id, widget_id: body.widget_id, kind, title: body.title?.trim() || null, filters,
    w: body.w ?? size.w, h: body.h ?? size.h, added_at: new Date().toISOString(),
    default_on: defaultOn, locked: defaultOn && body.locked === true, added_by: ctx.actorId,
  }
  await writeLibrary(ctx, db, settings, [...list, entry])
  const row = adminRow(entry, report)
  await audit(ctx, {
    objectType: 'report', objectId: report.id, action: 'share',
    summary: `Shared "${row.title}" from report "${report.name}" to workspace dashboards${defaultOn ? ' (on everyone’s Home by default)' : ''}`,
    metadata: { kind: 'home_widget', widget_key: key, widget_id: body.widget_id, default_on: defaultOn, locked: entry.locked },
  })
  return row
}

/** Rename, resize, or change default-on / lock of a library entry (settings.edit). */
export async function updateWorkspaceReportWidget(ctx: ServiceContext, key: string, input: unknown): Promise<WorkspaceWidgetAdminRow> {
  requirePerm(ctx, 'settings.edit')
  const parsed = updateWorkspaceWidgetInputSchema.safeParse(input)
  if (!parsed.success) validation(parsed)
  const { db, settings, list } = await readLibrary(ctx)
  const at = list.findIndex((w) => w.key === key)
  if (at < 0) throw ServiceError.notFound('Widget not found')
  const before = list[at]
  const next = { ...before }
  const body = parsed.data
  if (body.title !== undefined) next.title = body.title?.trim() || null
  if (body.filters !== undefined) next.filters = normaliseWidgetFilter(body.filters)
  if (body.default_on !== undefined) next.default_on = body.default_on
  if (body.locked !== undefined) next.locked = body.locked
  next.locked = next.default_on && next.locked
  if (body.w !== undefined) next.w = body.w
  if (body.h !== undefined) next.h = body.h
  const updated = [...list]
  updated[at] = next
  await writeLibrary(ctx, db, settings, updated)
  const diff: Record<string, { before: unknown; after: unknown }> = {}
  for (const k of ['title', 'default_on', 'locked', 'w', 'h'] as const) if (before[k] !== next[k]) diff[k] = { before: before[k], after: next[k] }
  if (Object.keys(diff).length) {
    await audit(ctx, { objectType: 'report', objectId: next.report_id, action: 'update', summary: 'Changed a workspace dashboard widget', diff, metadata: { kind: 'home_widget', widget_key: key } })
  }
  return (await adminRows(ctx, [next]))[0]
}

/** Re-order the library: these keys first, in this order; the rest keep their order after them (settings.edit). */
export async function reorderWorkspaceReportWidgets(ctx: ServiceContext, keys: unknown): Promise<WorkspaceWidgetAdminRow[]> {
  requirePerm(ctx, 'settings.edit')
  if (!Array.isArray(keys) || keys.length > MAX_WORKSPACE_REPORT_WIDGETS * 2 || !keys.every((k) => typeof k === 'string')) throw ServiceError.validation('keys must be a list of widget keys')
  const { db, settings, list } = await readLibrary(ctx)
  const byKey = new Map(list.map((w) => [w.key, w]))
  const first = [...new Set(keys as string[])].map((k) => byKey.get(k)).filter((w): w is WorkspaceReportWidget => !!w)
  const rest = list.filter((w) => !first.includes(w))
  const next = [...first, ...rest]
  await writeLibrary(ctx, db, settings, next)
  await audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'update', summary: 'Re-ordered the workspace dashboard widgets', metadata: { kind: 'home_widget', order: next.map((w) => w.key) } })
  return adminRows(ctx, next)
}

/** Remove a library entry: it leaves everyone's Home (settings.edit). Audited on the report ("unshare"). Idempotent. */
export async function removeWorkspaceReportWidget(ctx: ServiceContext, key: string): Promise<{ removed: boolean }> {
  requirePerm(ctx, 'settings.edit')
  const { db, settings, list } = await readLibrary(ctx)
  const entry = list.find((w) => w.key === key)
  if (!entry) return { removed: false }
  await writeLibrary(ctx, db, settings, list.filter((w) => w.key !== key))
  await audit(ctx, {
    objectType: 'report', objectId: entry.report_id, action: 'unshare',
    summary: `Removed${entry.title ? ` "${entry.title}"` : ' a widget'} from workspace dashboards`,
    metadata: { kind: 'home_widget', widget_key: key, widget_id: entry.widget_id },
  })
  return { removed: true }
}
