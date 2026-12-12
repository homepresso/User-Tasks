/**
 * read_screen: the Agent reads what the app page on the person's screen shows
 * (__tests__/assistant-read-screen.test.ts).
 *
 * Offered while an app page is open (the screen context names it:
 * lib/assistants/screen-context.ts). It reads the page's DATA widgets —
 * record details, record cards, grids, lists, cards, conversations /
 * timelines, metrics, KPIs, charts, task lists… — exactly as the page does:
 *
 *  - as the signed-in person, through the same services and authz as the
 *    page's own reads (lib/services/app-widgets.ts getWidgetData): the page
 *    as this person may see it (getPresentedPage: a widget their app role or
 *    object grants hide is not there), the app's audience and roles, data
 *    permissions and RLS, API references only read-only with "Allow app
 *    viewers" / View integrations and the integration's Execute grant, the
 *    shared reference read cache and its per-viewer rate limit;
 *  - the widget configs come from the SAVED page, never the model or the
 *    browser; only filter / parameter / variable values come from the screen
 *    (or the model, for another record — the same as the person changing
 *    the page's filter), and they only fill the widget's declared bindings;
 *  - read-only: action widgets, buttons and forms are never run, and a
 *    widget bound to an API reference that changes data is refused before
 *    anything is sent (the reference source refuses it too);
 *  - widgets a page rule hid are not read; the editors' draft only for the
 *    editors who are previewing it (the services check).
 *
 * The answer is compact and token-bounded: fields with values, the first rows
 * of lists with their columns, metric values, totals, and how to read more
 * (row_offset / page / cursor).
 */
import type { AssistantToolDef } from '../engine'
import type { ServiceContext } from '@/lib/services/context'
import type { AppScreenContext, AppScreenPage } from '../types'
import type { AppPage, AppWidget, WidgetConfig } from '@/lib/apps/schema'
import type { WidgetData, WidgetDataRequest } from '@/lib/services/app-widgets'
import { isDataWidget, type FilterValues } from '@/lib/apps/widgets'
import { referenceChangesData } from '@/lib/integrations/reference-changes'
import { shortText } from '../screen-context'

/* eslint-disable @typescript-eslint/no-explicit-any -- widget data shapes */

export const READ_SCREEN_TOOL = 'read_screen'
export const READ_SCREEN_LIMITS = {
  /** Most characters of one answer (all widgets together). */
  maxChars: 12_000,
  /** Widgets read in one call. */
  widgetsPerCall: 6,
  rowsDefault: 20,
  rowsMax: 50,
  columns: 12,
  cellChars: 160,
  fields: 40,
} as const

export interface ReadScreenDeps {
  /** The page as this person may see it (hidden widgets removed). */
  loadPage: (ctx: ServiceContext, app: string, page: string, preview: { draft: boolean; as_role: 'viewer' | 'contributor' | null }) => Promise<AppPage>
  /** One widget's data, read as the person (the page's own read). */
  readWidget: (ctx: ServiceContext, request: WidgetDataRequest) => Promise<WidgetData>
  /** An API reference's stored request config (null: not visible / no such reference). */
  referenceRow: (ctx: ServiceContext, id: string) => Promise<{ request_config?: unknown } | null>
}

const defaultDeps: ReadScreenDeps = {
  loadPage: async (ctx, app, page, preview) => (await import('@/lib/services/apps')).getPresentedPage(ctx, app, page, preview),
  readWidget: async (ctx, request) => (await import('@/lib/services/app-widgets')).getWidgetData(ctx, request),
  referenceRow: async (ctx, id) => {
    const { getDb } = await import('@/lib/services/context')
    const { data } = await (getDb(ctx) as any).from('integration_references').select('id, request_config').eq('tenant_id', ctx.tenantId).eq('id', id).maybeSingle()
    return data ?? null
  },
}

/* ── Summaries (pure, exported for tests) ─────────────────────────────── */

const cell = (v: unknown) => shortText(v, READ_SCREEN_LIMITS.cellChars)

interface RowWindow { offset: number; max: number }

/** A window of rows that fits `budget` characters; says how to read the rest. */
export function rowWindow<T>(list: readonly T[], win: RowWindow, budget: number, map: (row: T) => unknown): { rows: unknown[]; shown: string; loaded: number; first_row: number; next_row_offset?: number; cut_for_size?: boolean } {
  const start = Math.max(0, Math.min(win.offset, list.length))
  const rows: unknown[] = []
  let used = 2
  let cut = false
  for (let i = start; i < list.length && rows.length < win.max; i++) {
    const r = map(list[i])
    const size = JSON.stringify(r).length + 1
    if (rows.length && used + size > budget) { cut = true; break }
    rows.push(r)
    used += size
  }
  const end = start + rows.length
  return {
    rows,
    shown: shownText(start, rows.length, list.length),
    loaded: list.length,
    first_row: start + 1,
    ...(end < list.length ? { next_row_offset: end } : {}),
    ...(cut ? { cut_for_size: true } : {}),
  }
}

function shownText(start: number, count: number, loaded: number): string {
  return loaded ? `${count ? `rows ${start + 1}–${start + count}` : 'no rows'} of ${loaded} loaded` : 'none'
}

function fieldsObject(fields: Array<{ label: string; value: unknown }>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of fields.slice(0, READ_SCREEN_LIMITS.fields)) {
    const label = shortText(f.label, 60)
    const value = cell(f.value)
    if (!label || !value) continue
    out[out[label] !== undefined ? `${label} (${Object.keys(out).length})` : label] = value
  }
  return out
}

function columnsRow(columns: Array<{ key: string; label: string }>, data: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const c of columns.slice(0, READ_SCREEN_LIMITS.columns)) {
    const v = cell(data?.[c.key])
    if (v) out[c.label || c.key] = v
  }
  return out
}

/** Scalar fields of an object (rows of sources without declared columns). */
function plainRow(o: unknown): Record<string, string> {
  if (!o || typeof o !== 'object') return { value: cell(o) }
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
    if (Object.keys(out).length >= READ_SCREEN_LIMITS.columns) break
    if (k === 'href' || k === 'avatar' || k === 'image' || k === 'url') continue
    const t = cell(v)
    if (t) out[k] = t
  }
  return out
}

/** The paging the widget's own response reports (server pages / cursors), as the next call's arguments. */
function pagingOf(d: any): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (typeof d.total === 'number') out.total = d.total
  if (typeof d.page === 'number') out.page = d.page
  if (typeof d.page_size === 'number') out.page_size = d.page_size
  if (d.next_cursor) out.next_page = { cursor: d.next_cursor }
  else if (typeof d.next === 'number') out.next_page = { page: d.next }
  else if (typeof d.page === 'number' && typeof d.page_size === 'number' && typeof d.total === 'number' && (d.page + 1) * d.page_size < d.total) out.next_page = { page: d.page + 1 }
  else if (d.has_more === true) out.next_page = { page: (typeof d.page === 'number' ? d.page : 0) + 1 }
  return out
}

/** A widget's data as the model reads it: compact, within `budget` characters. */
export function summarizeWidgetData(data: WidgetData | any, win: RowWindow, budget: number): Record<string, unknown> {
  const d = data as any
  if (!d || typeof d !== 'object') return { note: 'No data' }
  const rowsBudget = Math.max(400, budget - 600)
  switch (d.type) {
    case 'empty': return { note: d.reason ?? 'Nothing to show' }
    case 'record_details':
      if (d.found === false) return { found: false, note: 'No record for these values' }
      return { found: true, ...(d.title ? { title: cell(d.title) } : {}), ...(d.badge ? { badge: cell(d.badge) } : {}), fields: fieldsObject((d.sections ?? []).flatMap((s: any) => s?.fields ?? [])) }
    case 'record_card':
      if (!d.row) return { found: false, note: 'No record for these values' }
      return { found: true, record_id: d.row.id, fields: fieldsObject(((d.columns ?? []) as any[]).length ? (d.columns as any[]).map((c) => ({ label: c.label || c.key, value: d.row.data?.[c.key] })) : Object.entries(d.row.data ?? {}).map(([k, v]) => ({ label: k, value: v }))), ...(Array.isArray(d.history) ? { changes: d.history.length } : {}) }
    case 'data_grid': {
      const columns = ((d.grid_columns?.length ? d.grid_columns : d.columns) ?? []) as Array<{ key: string; label: string }>
      const w = rowWindow(d.rows ?? [], win, rowsBudget, (r: any) => columnsRow(columns, r?.data ?? {}))
      return { columns: columns.slice(0, READ_SCREEN_LIMITS.columns).map((c) => c.label || c.key), ...w, ...pagingOf(d), ...(d.truncated ? { truncated: true } : {}), ...(d.note ? { note: cell(d.note) } : {}) }
    }
    case 'table_view': {
      if (d.kind === 'report') return { note: 'A report: open it to read it (reports_preview can read a report when offered)', report_id: d.report_id }
      const columns = (d.columns ?? []) as Array<{ key: string; label: string }>
      const w = rowWindow(d.rows ?? [], win, rowsBudget, (r: any) => columnsRow(columns, r?.data ?? {}))
      return { table: d.table?.name, columns: columns.slice(0, READ_SCREEN_LIMITS.columns).map((c) => c.label || c.key), ...w, total: d.total }
    }
    case 'filtered_list': {
      const w = rowWindow(d.items ?? [], win, rowsBudget, (i: any) => ({ title: cell(i.title), ...(i.subtitle ? { subtitle: cell(i.subtitle) } : {}), ...(i.value ? { value: cell(i.value) } : {}) }))
      return { ...w, total: d.total }
    }
    case 'card_view': {
      const w = rowWindow(d.cards ?? [], win, rowsBudget, (c: any) => ({ title: cell(c.title), ...(c.subtitle ? { subtitle: cell(c.subtitle) } : {}), ...(c.badge ? { badge: cell(c.badge) } : {}), ...(c.fields?.length ? { fields: fieldsObject(c.fields) } : {}) }))
      return { ...w, ...pagingOf(d) }
    }
    case 'conversation': {
      const w = rowWindow(d.items ?? [], win, rowsBudget, (i: any) => ({ ...(i.at ? { at: cell(i.at) } : {}), ...(i.sender ? { from: cell(i.sender) } : {}), ...(i.title ? { title: cell(i.title) } : {}), ...(i.body ? { text: cell(i.body) } : {}), ...(i.details ? { details: cell(i.details) } : {}) }))
      return { mode: d.mode, ...w, total: (d.items ?? []).length, ...(d.truncated ? { truncated: true } : {}) }
    }
    case 'task_list': {
      const w = rowWindow(d.tasks ?? [], win, rowsBudget, (t: any) => ({ title: cell(t.title), ...(t.status ? { status: t.status } : {}), ...(t.due_date ? { due: t.due_date } : {}), ...(t.assignee_name ? { assignee: cell(t.assignee_name) } : {}), ...(t.overdue ? { overdue: true } : {}) }))
      return { ...w, ...pagingOf(d), ...(d.note ? { note: cell(d.note) } : {}) }
    }
    case 'metric': case 'kpi':
      return { value: d.value, ...(d.unit ? { unit: d.unit } : {}), ...(d.previous !== null && d.previous !== undefined ? { previous: d.previous } : {}), ...(d.change_pct !== null && d.change_pct !== undefined ? { change_pct: d.change_pct } : {}), ...(d.truncated ? { truncated: true } : {}) }
    case 'goal': return { value: d.value, target: d.target, pct: d.pct, ...(d.unit ? { unit: d.unit } : {}) }
    case 'gauge': return { value: d.value, ...(d.unit ? { unit: d.unit } : {}) }
    case 'chart': {
      const w = rowWindow(d.points ?? [], { offset: win.offset, max: Math.max(win.max, 30) }, rowsBudget, (p: any) => (p.values ? { [cell(p.label || p.key)]: p.values } : { [cell(p.label || p.key)]: p.value }))
      return { value_label: d.value_label, group_by: d.group_by, points: w.rows, shown: w.shown, ...(w.next_row_offset !== undefined ? { next_row_offset: w.next_row_offset } : {}), ...(d.truncated ? { truncated: true } : {}) }
    }
    default: {
      // Other widgets (workloads, SLA, run status, feeds, people…): scalars as they are, lists as their first rows.
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(d)) {
        if (k === 'type' || k === 'data_source') continue
        if (Array.isArray(v)) { const w = rowWindow(v, win, Math.floor(rowsBudget / 2), plainRow); out[k] = w.rows; if (w.next_row_offset !== undefined || v.length > w.rows.length) out[`${k}_shown`] = w.shown }
        else if (v === null || typeof v !== 'object') out[k] = typeof v === 'string' ? cell(v) : v
        else out[k] = plainRow(v)
      }
      return out
    }
  }
}

/* ── The tool ─────────────────────────────────────────────────────────── */

interface Placement { container: string; tab?: string; tab_index?: number }

/** Where each widget sits: inside a tabs widget (its tab) or a section. */
function placements(widgets: readonly AppWidget[]): Map<string, Placement & { container_id: string }> {
  const out = new Map<string, Placement & { container_id: string }>()
  for (const w of widgets) {
    if (w.type === 'tabs') (w.config as WidgetConfig<'tabs'>).tabs.forEach((t, i) => t.widgets.forEach((id) => { if (id !== w.id) out.set(id, { container_id: w.id, container: shortText(w.title, 60) || 'Tabs', tab: t.label, tab_index: i }) }))
    if (w.type === 'section') (w.config as WidgetConfig<'section'>).widgets.forEach((id) => { if (id !== w.id) out.set(id, { container_id: w.id, container: shortText((w.config as any).label ?? w.title, 60) || 'Section' }) })
  }
  return out
}

const FILTER_KEY = /^([a-z][a-z0-9_]{0,39}|(param|var|sys)\.[A-Za-z0-9_.]{1,36})$/

function cleanFilterArgs(raw: unknown): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 20)) {
    if (!FILTER_KEY.test(k)) continue
    out[k] = v === null || v === undefined || v === '' ? null : String(v).slice(0, 200)
  }
  return out
}

/** The values the page's widget reads send: its filters plus the scoped values (var. / param. / sys.) it binds. */
export function screenFilterValues(p: AppScreenPage, overrides: Record<string, string | null> = {}): FilterValues {
  return { ...(p.filters as FilterValues), ...(p.bindings ?? {}), ...overrides }
}

export function readScreenTool(ctx: ServiceContext, screen: AppScreenContext, deps: Partial<ReadScreenDeps> = {}): AssistantToolDef {
  const d: ReadScreenDeps = { ...defaultDeps, ...deps }
  const pages = [screen.page, ...(screen.panels ?? [])]
  const presented = new Map<string, Promise<AppPage>>()
  const load = (p: AppScreenPage) => {
    const k = `${p.app_id}:${p.page_id}`
    if (!presented.has(k)) presented.set(k, d.loadPage(ctx, p.app_id, p.page_id, { draft: p.draft === true, as_role: p.as_role ?? null }))
    return presented.get(k)!
  }
  return {
    name: READ_SCREEN_TOOL,
    // The page's own reads need Use apps or Build apps (lib/services/ui-reads/apps.ts); the services check the app's audience and roles.
    requires: { anyOf: ['apps.view', 'apps.manage'] },
    description: [
      'Read the data the app page on the person\'s screen shows — exactly what they can see there, as them: record details (fields and values), record cards, grids and lists (columns and rows, totals), cards, conversations / timelines, metrics, KPIs, charts, task lists — including widgets on tabs that are not open.',
      'Use it when the screen context (app_screen: filter values, the record, selections) does not already answer the question, e.g. "how many notifications has this user received?" → read the widget that lists them. Without widget_ids it lists the page\'s widgets (id, type, title, tab) and reads the ones on screen; pass widget_ids (from that list or the screen outline) to read specific widgets.',
      'It reads with the page\'s current filter values; pass `filters` only to read the same widgets for another value (e.g. another user id). Lists show the first rows: use row_offset, or page / cursor (the result\'s next_page), to read more. It only reads — it never runs buttons, actions, forms or references that change data.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        widget_ids: { type: 'array', items: { type: 'string' }, maxItems: READ_SCREEN_LIMITS.widgetsPerCall, description: 'Widgets to read (ids). Omit to list the page\'s widgets and read the ones on screen.' },
        page_id: { type: 'string', description: 'A page opened in a panel over the main page (its id or slug, from the context); default the main page.' },
        filters: { type: 'object', additionalProperties: { type: ['string', 'null'] }, description: 'Values to use instead of the screen\'s for some filters / bound values, by filter id or var.<name> / param.<name>.' },
        row_offset: { type: 'integer', minimum: 0, description: 'Lists: the first row to show (from next_row_offset).' },
        max_rows: { type: 'integer', minimum: 1, maximum: READ_SCREEN_LIMITS.rowsMax, description: `Lists: rows to show (default ${READ_SCREEN_LIMITS.rowsDefault}).` },
        page: { type: 'integer', minimum: 0, maximum: 1000, description: 'Lists that page on the server: the page to read (from next_page).' },
        cursor: { type: 'string', description: 'Lists that page with cursors: the cursor (from next_page).' },
        q: { type: 'string', description: 'Lists with a search box: search text.' },
      },
      required: [],
    },
    mode: 'read',
    label: (a) => (Array.isArray(a?.widget_ids) && a.widget_ids.length ? `Reading ${a.widget_ids.length === 1 ? 'a widget' : `${a.widget_ids.length} widgets`} on screen` : 'Reading the screen'),
    maxResultChars: READ_SCREEN_LIMITS.maxChars + 1_000,
    run: async (args) => {
      const wanted = (Array.isArray(args?.widget_ids) ? args.widget_ids : []).filter((x: unknown) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(x)).slice(0, READ_SCREEN_LIMITS.widgetsPerCall) as string[]
      const pageArg = typeof args?.page_id === 'string' ? args.page_id : null
      let target = pageArg ? pages.find((p) => p.page_id === pageArg || p.page_slug === pageArg) ?? null : null
      if (pageArg && !target) return { result: { error: `The page "${shortText(pageArg, 60)}" is not on screen. Pages on screen: ${pages.map((p) => `${p.page_title} (${p.page_id})`).join(', ')}` }, ok: false }
      let page: AppPage
      try {
        if (!target && wanted.length) {
          // The widget may be on a panel page over the main page: the first page on screen that has them.
          for (const p of pages) {
            const pg = await load(p)
            if (wanted.some((id) => pg.layout.widgets.some((w) => w.id === id))) { target = p; break }
          }
        }
        target = target ?? screen.page
        page = await load(target)
      } catch (error) {
        return { result: { error: (error as Error)?.message || 'This page is not available to you' }, ok: false }
      }
      const widgets = page.layout.widgets
      const byId = new Map(widgets.map((w) => [w.id, w]))
      const where = placements(widgets)
      const hidden = new Set(target.hidden ?? [])
      const activeTab = new Map((target.tabs ?? []).map((t) => [t.widget_id, t.index]))
      const onScreen = (w: AppWidget) => {
        if (hidden.has(w.id)) return false
        const at = where.get(w.id)
        return !at || at.tab_index === undefined || (activeTab.get(at.container_id) ?? 0) === at.tab_index
      }
      const describe = (w: AppWidget) => {
        const at = where.get(w.id)
        return { id: w.id, type: w.type, ...(w.title ? { title: shortText(w.title, 80) } : {}), ...(at ? { in: at.tab ? `${at.container} › tab “${at.tab}”` : at.container } : {}), ...(hidden.has(w.id) ? { hidden_on_screen: true } : {}) }
      }
      const catalogue = widgets.filter((w) => isDataWidget(w.type) || w.type === 'tabs').map(describe)
      const ids = wanted.length ? wanted : widgets.filter((w) => isDataWidget(w.type) && onScreen(w)).slice(0, READ_SCREEN_LIMITS.widgetsPerCall).map((w) => w.id)
      const filters = screenFilterValues(target, cleanFilterArgs(args?.filters))
      const win: RowWindow = { offset: Number.isInteger(args?.row_offset) && args.row_offset > 0 ? args.row_offset : 0, max: Math.max(1, Math.min(READ_SCREEN_LIMITS.rowsMax, Number.isInteger(args?.max_rows) ? args.max_rows : READ_SCREEN_LIMITS.rowsDefault)) }
      const params: Record<string, unknown> = {}
      if (Number.isInteger(args?.page) && args.page >= 0 && args.page <= 1000) params.page = args.page
      if (typeof args?.cursor === 'string' && args.cursor && args.cursor.length <= 400) params.cursor = args.cursor
      if (typeof args?.q === 'string' && args.q.trim()) params.q = args.q.trim().slice(0, 200)
      const listBudget = wanted.length ? 0 : Math.min(3_000, JSON.stringify(catalogue).length)
      const perWidget = Math.floor((READ_SCREEN_LIMITS.maxChars - listBudget - 400) / Math.max(1, ids.length))

      const read = async (id: string): Promise<Record<string, unknown>> => {
        const w = byId.get(id)
        // Not on the page as this person may see it (their app role, an object grant), or no such widget.
        if (!w) return { id, error: 'Not on this page, or not available to you' }
        const head = describe(w)
        if (hidden.has(id)) return { ...head, note: 'Hidden on screen by the page\'s rules — not read' }
        if (w.type === 'tabs') {
          return { ...head, tabs: (w.config as WidgetConfig<'tabs'>).tabs.map((t, i) => ({ tab: t.label, ...(activeTab.get(w.id) === i ? { open: true } : {}), widgets: t.widgets.filter((x) => byId.has(x)).map((x) => ({ id: x, ...(byId.get(x)?.title ? { title: shortText(byId.get(x)!.title, 60) } : {}), type: byId.get(x)!.type })) })) }
        }
        if (!isDataWidget(w.type)) return { ...head, note: 'Nothing to read: not a data widget (buttons, actions and forms are never run by the Agent)' }
        // Read-only: a widget bound to an API reference that changes data is never run (the reference source refuses it too).
        const refId = typeof (w.config as any)?.reference_id === 'string' ? (w.config as any).reference_id as string : null
        if (refId) {
          const ref = await d.referenceRow(ctx, refId).catch(() => null)
          if (ref && referenceChangesData(ref)) return { ...head, error: 'Not read: this widget\'s API reference changes data — the Agent only reads' }
        }
        try {
          const data = await d.readWidget(ctx, {
            app: target!.app_id, page: target!.page_id, widget_id: id, filters,
            ...(Object.keys(params).length ? { params: params as WidgetDataRequest['params'] } : {}),
            ...(target!.draft ? { draft: true } : {}), ...(target!.as_role ? { as_role: target!.as_role } : {}),
          })
          return { ...head, data: summarizeWidgetData(data, win, perWidget) }
        } catch (error) {
          return { ...head, error: (error as Error)?.message || 'This widget couldn’t be read' }
        }
      }
      const results = await Promise.all(ids.map(read))
      const usedFilters = Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== null && v !== undefined && v !== ''))
      const result: Record<string, unknown> = {
        page: { id: target.page_id, title: target.page_title, app: target.app_name },
        filter_values: usedFilters,
        ...(wanted.length ? {} : { widgets_on_page: catalogue.slice(0, 60), note: ids.length ? 'Read the data widgets on screen; pass widget_ids to read others (e.g. on another tab).' : 'No data widget is on screen: pass widget_ids to read one.' }),
        widgets: results,
      }
      // The hard cap: drop rows from the largest widget until the answer fits.
      let text = JSON.stringify(result)
      for (let guard = 0; text.length > READ_SCREEN_LIMITS.maxChars && guard < 200; guard++) {
        const biggest = results.map((r) => ({ r, n: JSON.stringify(r).length })).sort((a, b) => b.n - a.n)[0]
        const data = biggest?.r.data as Record<string, any> | undefined
        if (!data || !Array.isArray(data.rows) || !data.rows.length) { result.widgets = results.map((r) => ({ ...r, data: shortText(JSON.stringify(r.data ?? null), 1_500) })); break }
        data.rows.pop()
        data.cut_for_size = true
        if (typeof data.first_row === 'number' && typeof data.loaded === 'number') {
          data.next_row_offset = data.first_row - 1 + data.rows.length
          data.shown = shownText(data.first_row - 1, data.rows.length, data.loaded)
        }
        text = JSON.stringify(result)
      }
      return { result }
    },
  }
}
