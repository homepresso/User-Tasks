/**
 * Writes from app widgets: moving a Kanban card, editing a data grid cell,
 * asking an agent, claiming the next task, and Quick search reads. Each
 * checks the widget is on the page AS THE VIEWER MAY SEE IT (governance
 * already removed it, or turned drag / editing off, for anyone who may not
 * act — lib/apps/governance.ts presentLayout), then calls the object's own
 * service, which authorises the write as it does everywhere else
 * (tasks.complete, data.manage_rows, agents.test, claiming rules) — plus
 * the object grants (lib/services/object-access): row writes go through the
 * data-tables service (Edit grant on a restricted table); asking an agent
 * needs an Execute grant.
 */

import type { AppWidget, WidgetConfig } from '@/lib/apps/schema'
import { hasPerm, ServiceError, getDb, type ServiceContext } from './context'
import { dbError } from './_shared'
import { getPresentedPage, getViewerAppRole, getAppPageView, type PreviewOptions } from './apps'
import { claimTask, myTeams } from './home'
import { completeStandardTask, updateTask } from './tasks'
import { deleteRows, updateRow } from './data-tables'
import { enqueueAgentRun, getAgentQueueJob } from './agents'
import { requireObjectAccess } from './object-access'
import { widgetBindings } from '@/lib/apps/governance'
import { gridViewSchema, readViews, upsertView, viewsKey, writeViews, type GridView } from '@/lib/apps/grid-views'
import { toCsvText } from '@/lib/csv-writer'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const KANBAN_STATUSES = ['todo', 'in_progress', 'blocked', 'completed', 'cancelled'] as const

/** Editors previewing the draft send `draft` (and `as_role`): the widget is looked up on the draft page. */
type Preview = { draft?: boolean | null; as_role?: 'viewer' | 'contributor' | null }
const previewOf = (input: Preview): PreviewOptions => ({ draft: !!input.draft, as_role: input.as_role ?? null })

async function widgetOnPage<T extends AppWidget['type']>(ctx: ServiceContext, app: string, page: string, widgetId: string, type: T, preview: Preview = {}): Promise<AppWidget<T>> {
  if (ctx.authKind !== 'session') throw ServiceError.forbidden('App widgets act as the signed-in person')
  const presented = await getPresentedPage(ctx, app, page, previewOf(preview))
  const widget = presented.layout.widgets.find((w) => w.id === widgetId)
  if (!widget || widget.type !== type) throw ServiceError.notFound('Widget not found')
  return widget as AppWidget<T>
}

/** Move a Kanban card to another status column. */
export async function moveKanbanTask(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; task_id: string; status: string } & Preview) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'kanban', input)
  const c = widget.config as WidgetConfig<'kanban'>
  if (!c.allow_drag) throw ServiceError.forbidden('You can’t change task statuses here')
  if (!(c.columns as readonly string[]).includes(input.status)) throw ServiceError.validation('That column isn’t on this board')
  if (!UUID_RE.test(input.task_id)) throw ServiceError.notFound('Task not found')
  if (input.status === 'completed') return completeStandardTask(ctx, input.task_id, { outcome: 'Completed' })
  return updateTask(ctx, input.task_id, { status: input.status } as any)
}

/** Move a card of a data table board to another lane: writes the board's lane column (Manage rows, as any row write). */
export async function moveKanbanRow(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; row_id: string; lane: string } & Preview) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'kanban', input)
  const c = widget.config as WidgetConfig<'kanban'>
  if (c.source !== 'table' || !c.lane_column) throw ServiceError.notFound('Widget not found')
  if (!c.allow_drag) throw ServiceError.forbidden('You can’t move cards here')
  const tableId = typeof c.table_id === 'string' && UUID_RE.test(c.table_id) ? c.table_id : null
  if (!tableId) throw ServiceError.validation('This board has no data table')
  if ((await getViewerAppRole(ctx, input.app, previewOf(input))) === 'viewer') throw ServiceError.forbidden('Viewers can’t move cards')
  const { getDataTable } = await import('./data-tables')
  const { boardLanes } = await import('./app-widgets-more')
  const table = await getDataTable(ctx, tableId) as any
  if (!boardLanes(c, Array.isArray(table?.columns) ? table.columns : []).includes(input.lane)) throw ServiceError.validation('That lane isn’t on this board')
  return updateRow(ctx, tableId, input.row_id, { [c.lane_column]: input.lane })
}

/** Save one row's cells from a data grid widget (editable for this viewer). */
export async function updateGridRow(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; row_id: string; cells: Record<string, unknown> } & Preview) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'data_grid', input)
  const c = widget.config as WidgetConfig<'data_grid'>
  if (!c.editable) throw ServiceError.forbidden('This grid is read-only for you')
  const tableId = typeof c.table_id === 'string' && UUID_RE.test(c.table_id) ? c.table_id : null
  if (!tableId) throw ServiceError.validation('This grid has no data table')
  // Only the grid's own columns.
  const allowed = c.columns.length ? new Set(c.columns) : null
  const cells = Object.fromEntries(Object.entries(input.cells ?? {}).filter(([k]) => !allowed || allowed.has(k)).slice(0, 30))
  if (!Object.keys(cells).length) throw ServiceError.validation('Nothing to save')
  return updateRow(ctx, tableId, input.row_id, cells)
}

/** Most rows one bulk delete from a data grid removes. */
export const GRID_BULK_DELETE_MAX = 100

/**
 * Delete the rows a viewer selected in a data grid (the grid allows it, and
 * governance left it on: Manage rows on the table and an acting app role).
 * Only ids of the grid's own table are deleted (others are ignored by the
 * data table service, which checks Manage rows again and queues the
 * deletions as everywhere else: stored files removed, "deleted" workflows run).
 */
export async function deleteGridRows(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; row_ids: string[] } & Preview) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'data_grid', input)
  const c = widget.config as WidgetConfig<'data_grid'>
  if (!c.allow_delete) throw ServiceError.forbidden('You can’t delete rows here')
  if ((await getViewerAppRole(ctx, input.app, previewOf(input))) === 'viewer') throw ServiceError.forbidden('Viewers can’t delete rows')
  const tableId = typeof c.table_id === 'string' && UUID_RE.test(c.table_id) ? c.table_id : null
  if (!tableId) throw ServiceError.validation('This grid has no data table')
  const ids = [...new Set((Array.isArray(input.row_ids) ? input.row_ids : []).map((id) => String(id)))]
  if (!ids.length || ids.some((id) => !UUID_RE.test(id))) throw ServiceError.validation('Choose the rows to delete')
  if (ids.length > GRID_BULK_DELETE_MAX) throw ServiceError.validation(`At most ${GRID_BULK_DELETE_MAX} rows at a time`)
  return deleteRows(ctx, tableId, ids)
}

/* ── Export a data grid's rows (CSV / Excel) ──────────────────────────── */

/** Most rows one export writes (tables); reference grids: the rows one read keeps, or REFERENCE_EXPORT_PAGES pages. */
export const GRID_EXPORT_MAX = 5000

const cellOf = (v: unknown): string | number | boolean | null => {
  if (v === null || v === undefined) return null
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  if (Array.isArray(v)) return v.map((x) => cellOf(x)).filter((x) => x !== null && x !== '').join(', ')
  if (typeof v === 'object') { const o = v as Record<string, unknown>; const s = o.label ?? o.name ?? o.display_name ?? o.title ?? o.email ?? o.value; return s === undefined ? JSON.stringify(v).slice(0, 2000) : cellOf(s) }
  return String(v)
}

/** CSV with a BOM (Excel reads UTF-8); cells that would start a formula are prefixed with ' (CSV injection). */
export function gridCsv(header: string[], rows: Array<Array<string | number | boolean | null>>): string {
  return toCsvText([header, ...rows], { bom: true })
}

/**
 * Every row a data grid shows the viewer — its search, filters, sort and
 * columns, not just the page — as CSV or an Excel workbook (up to
 * GRID_EXPORT_MAX rows; reference grids within their read limits). Read as
 * the viewer through the same widget read (nothing they can't see), only
 * when the grid allows export, and recorded in the audit log.
 */
export async function exportGridRows(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; filters?: Record<string, unknown>; params?: { q?: string; sort?: string; dir?: 'asc' | 'desc'; cols?: string[]; eq?: Array<{ column: string; value: string }> }; format: 'csv' | 'xlsx' } & Preview) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'data_grid', input)
  const c = widget.config as WidgetConfig<'data_grid'> & { export?: boolean }
  if (!c.export) throw ServiceError.forbidden('This grid doesn’t offer export')
  const { getWidgetData } = await import('./app-widgets')
  const p = input.params ?? {}
  const data = await getWidgetData(ctx, {
    app: input.app, page: input.page, widget_id: input.widget_id, filters: (input.filters ?? {}) as never, draft: input.draft, as_role: input.as_role,
    params: { ...(p.q ? { q: String(p.q).slice(0, 200) } : {}), ...(p.sort ? { sort: String(p.sort).slice(0, 80), dir: p.dir === 'desc' ? 'desc' : 'asc' } : {}), ...(Array.isArray(p.cols) ? { cols: p.cols.slice(0, 30).map(String) } : {}), ...(Array.isArray(p.eq) ? { eq: p.eq.slice(0, 5) } : {}), export: true } as never,
  }) as any
  if (data?.type !== 'data_grid') throw ServiceError.validation(data?.reason ?? 'Nothing to export')
  // A column with a second line (formats.<col>.secondary) exports it as its own column right after.
  const formats = (c.formats ?? {}) as Record<string, { secondary?: string | null; label?: string | null }>
  const columns = ((data.columns ?? []) as Array<{ key: string; label: string; path?: string }>).flatMap((col) => {
    const second = formats[col.key]?.secondary
    return second ? [col, { key: second, label: formats[second]?.label || `${col.label || col.key} (${second})`, path: second }] : [col]
  })
  const header = columns.map((col) => col.label || col.key)
  const valueAt = (d: any, key: string) => {
    if (d && key in d) return d[key]
    let v = d
    for (const part of key.split('.')) { if (v === null || typeof v !== 'object' || part === '__proto__') return undefined; v = v[part] }
    return v
  }
  const rows = (data.rows ?? []).slice(0, GRID_EXPORT_MAX).map((r: any) => columns.map((col) => cellOf(col.path ? valueAt(r.data, col.path) : r.data?.[col.key])))
  const name = String(widget.title || data.table?.name || 'Export').replace(/[^\w .-]+/g, '').trim().slice(0, 60) || 'Export'
  let file: { filename: string; mime: string; base64: string }
  if (input.format === 'xlsx') {
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet(name.slice(0, 31) || 'Rows')
    ws.addRow(header).font = { bold: true }
    for (const r of rows) ws.addRow(r.map((v: unknown) => (typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v)))
    ws.views = [{ state: 'frozen', ySplit: 1 }]
    const buf = await wb.xlsx.writeBuffer()
    file = { filename: `${name}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: Buffer.from(buf as ArrayBuffer).toString('base64') }
  } else {
    file = { filename: `${name}.csv`, mime: 'text/csv;charset=utf-8', base64: Buffer.from(gridCsv(header, rows), 'utf8').toString('base64') }
  }
  const { audit } = await import('./_shared')
  await audit(ctx, { objectType: 'app', objectId: input.app, action: 'export', summary: `Exported ${rows.length} rows from grid "${name}" (${input.format.toUpperCase()})`, metadata: { page: input.page, widget_id: input.widget_id, rows: rows.length, format: input.format, truncated: !!data.truncated } }).catch(() => {})
  return { ...file, rows: rows.length, truncated: !!data.truncated || (data.rows ?? []).length > GRID_EXPORT_MAX }
}

/**
 * Export a card view (config.export): every card it shows the viewer — search
 * and filters applied — as CSV / Excel: id, title, subtitle, description,
 * badge, each template field (as shown) and footer. Read through the widget
 * data service (the viewer's own access), audited.
 */
export async function exportCardRows(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; filters?: Record<string, unknown>; params?: { q?: string }; format: 'csv' | 'xlsx' } & Preview) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'card_view', input)
  const c = widget.config as WidgetConfig<'card_view'>
  if (!c.export) throw ServiceError.forbidden('This card view doesn’t offer export')
  const { getWidgetData } = await import('./app-widgets')
  const data = await getWidgetData(ctx, {
    app: input.app, page: input.page, widget_id: input.widget_id, filters: (input.filters ?? {}) as never, draft: input.draft, as_role: input.as_role,
    params: { ...(input.params?.q ? { q: String(input.params.q).slice(0, 200) } : {}), export: true } as never,
  }) as any
  if (data?.type !== 'card_view') throw ServiceError.validation(data?.reason ?? 'Nothing to export')
  const t = c.template
  const fieldHeads = (t.fields ?? []).map((f) => f.label || f.key)
  const parts: Array<[string, (card: any) => unknown]> = [
    ['Id', (k) => k.id], ['Title', (k) => k.title],
    ...(t.subtitle ? [['Subtitle', (k: any) => k.subtitle] as [string, (k: any) => unknown]] : []),
    ...(t.description ? [['Description', (k: any) => k.description] as [string, (k: any) => unknown]] : []),
    ...(t.badge ? [['Badge', (k: any) => k.badge] as [string, (k: any) => unknown]] : []),
    ...fieldHeads.map((h, i) => [h, (k: any) => k.fields?.[i]?.value] as [string, (k: any) => unknown]),
    ...(t.footer ? [['Footer', (k: any) => k.footer] as [string, (k: any) => unknown]] : []),
  ]
  const header = parts.map(([h]) => h)
  const rows = ((data.cards ?? []) as any[]).slice(0, GRID_EXPORT_MAX).map((k) => parts.map(([, get]) => cellOf(get(k) ?? null)))
  const name = String(widget.title || 'Cards').replace(/[^\w .-]+/g, '').trim().slice(0, 60) || 'Cards'
  let file: { filename: string; mime: string; base64: string }
  if (input.format === 'xlsx') {
    const ExcelJS = (await import('exceljs')).default
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet(name.slice(0, 31) || 'Cards')
    ws.addRow(header).font = { bold: true }
    for (const r of rows) ws.addRow(r.map((v: unknown) => (typeof v === 'string' && /^[=+\-@]/.test(v) ? `'${v}` : v)))
    ws.views = [{ state: 'frozen', ySplit: 1 }]
    const buf = await wb.xlsx.writeBuffer()
    file = { filename: `${name}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', base64: Buffer.from(buf as ArrayBuffer).toString('base64') }
  } else {
    file = { filename: `${name}.csv`, mime: 'text/csv;charset=utf-8', base64: Buffer.from(gridCsv(header, rows), 'utf8').toString('base64') }
  }
  const { audit } = await import('./_shared')
  await audit(ctx, { objectType: 'app', objectId: input.app, action: 'export', summary: `Exported ${rows.length} cards from "${name}" (${input.format.toUpperCase()})`, metadata: { page: input.page, widget_id: input.widget_id, rows: rows.length, format: input.format, truncated: !!data.truncated } }).catch(() => {})
  return { ...file, rows: rows.length, truncated: !!data.truncated || (data.total ?? 0) > rows.length }
}

/* ── Personal saved views of a data grid (the person's own users.preferences; lib/apps/grid-views.ts) ── */

type GridRef = { app: string; page: string; widget_id: string } & Preview

async function gridWithViews(ctx: ServiceContext, input: GridRef) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'data_grid', input)
  if (!(widget.config as WidgetConfig<'data_grid'>).personal_views) throw ServiceError.forbidden('This grid has no saved views')
  if (!ctx.actorId) throw ServiceError.forbidden('Sign in to save views')
  return viewsKey(ctx.tenantId, input.app, input.page, input.widget_id)
}

async function myPreferences(ctx: ServiceContext): Promise<unknown> {
  const { data, error } = await (getDb(ctx) as any).from('users').select('preferences').eq('id', ctx.actorId).maybeSingle()
  if (error) throw dbError(error)
  return data?.preferences ?? {}
}

async function storeViews(ctx: ServiceContext, key: string, prefs: unknown, views: GridView[]): Promise<GridView[]> {
  const { error } = await (getDb(ctx) as any).from('users').update({ preferences: writeViews(prefs, key, views) }).eq('id', ctx.actorId)
  if (error) throw dbError(error)
  return views
}

/** The signed-in person's saved views of a grid. */
export async function listGridViews(ctx: ServiceContext, input: GridRef): Promise<{ views: GridView[] }> {
  const key = await gridWithViews(ctx, input)
  return { views: readViews(await myPreferences(ctx), key) }
}

/** Save (add or replace by id / name) one of the person's views of a grid. */
export async function saveGridView(ctx: ServiceContext, input: GridRef & { view: unknown }): Promise<{ views: GridView[] }> {
  const key = await gridWithViews(ctx, input)
  const parsed = gridViewSchema.safeParse(input.view)
  if (!parsed.success) throw ServiceError.validation('That view isn’t valid: give it a name (60 characters at most)')
  const prefs = await myPreferences(ctx)
  let views: GridView[]
  try { views = upsertView(readViews(prefs, key), parsed.data) } catch (e) { throw ServiceError.validation((e as Error).message) }
  return { views: await storeViews(ctx, key, prefs, views) }
}

/** Delete one of the person's views of a grid. */
export async function deleteGridView(ctx: ServiceContext, input: GridRef & { id: string }): Promise<{ views: GridView[] }> {
  const key = await gridWithViews(ctx, input)
  const prefs = await myPreferences(ctx)
  return { views: await storeViews(ctx, key, prefs, readViews(prefs, key).filter((v) => v.id !== input.id)) }
}

/** Send a message to the agent an "Ask an agent" widget is bound to; returns the queued job. */
export async function askAgent(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; message: string; history?: Array<{ role: 'user' | 'agent'; text: string }>; parameters?: Record<string, unknown> } & Preview) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'agent_chat', input)
  const agentId = (widget.config as WidgetConfig<'agent_chat'>).agent_id
  if (typeof agentId !== 'string' || !UUID_RE.test(agentId)) throw ServiceError.validation('This widget has no agent')
  // Object grants: a restricted agent runs only for people with an Execute grant (lib/services/object-access).
  await requireObjectAccess(ctx, 'agent', agentId, 'execute')
  const history = (input.history ?? []).slice(-8).map((h) => `${h.role === 'user' ? 'User' : 'Agent'}: ${String(h.text).slice(0, 2000)}`).join('\n')
  const message = String(input.message ?? '').slice(0, 4000)
  // The widget's parameter mapping (value sources resolved in the viewer's page): only the names the widget maps are
  // passed — values are hints the agent's declarations check, and references resolve with the viewer's own access.
  const mapped = (widget.config as WidgetConfig<'agent_chat'>).params ?? {}
  const parameters = input.parameters && typeof input.parameters === 'object' && !Array.isArray(input.parameters)
    ? Object.fromEntries(Object.entries(input.parameters).filter(([k]) => Object.prototype.hasOwnProperty.call(mapped, k)))
    : undefined
  return enqueueAgentRun(ctx, agentId, { message: history ? `${history}\nUser: ${message}` : message, via: 'app_widget', ...(parameters && Object.keys(parameters).length ? { parameters } : {}) })
}

/** The state of an agent job the viewer started from a widget. */
export async function agentReply(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; job_id: string } & Preview) {
  await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'agent_chat', input)
  const { job } = await getAgentQueueJob(ctx, input.job_id) as any
  if (job.created_by && job.created_by !== ctx.actorId) throw ServiceError.notFound('Job not found')
  const result = job.result ?? null
  const text = typeof result === 'string' ? result : result?.final_response ?? result?.response ?? result?.output ?? result?.text ?? null
  return { status: String(job.status), text: text ? String(text).slice(0, 20_000) : null, error: job.error ? String(job.error).slice(0, 500) : null }
}

/** Claim the oldest unassigned task of the viewer's teams (or one team) — a Buttons "claim next" action. */
export async function claimNext(ctx: ServiceContext, input: { app: string; page: string; widget_id: string; index: number } & Preview) {
  const widget = await widgetOnPage(ctx, input.app, input.page, input.widget_id, 'actions', input)
  const button = (widget.config as WidgetConfig<'actions'>).buttons[input.index]
  if (!button || button.action.kind !== 'claim_next') throw ServiceError.notFound('Button not found')
  const team = button.action.team
  if (!hasPerm(ctx, 'tasks.complete')) throw ServiceError.forbidden('You can’t claim tasks')
  const db = getDb(ctx) as any
  const mine = (await myTeams(db, ctx.tenantId, ctx.actorId!)).filter((t) => UUID_RE.test(t))
  const teams = team === 'my_teams' ? mine : mine.filter((t) => t === team)
  if (!teams.length) throw ServiceError.validation('There’s no team queue for you here')
  const { data, error } = await db.from('tasks').select('id').eq('tenant_id', ctx.tenantId).is('deleted_at', null).is('assignee_id', null)
    .in('assigned_team_id', teams).in('status', ['todo', 'in_progress', 'blocked']).order('due_date', { ascending: true, nullsFirst: false }).order('created_at').limit(1)
  if (error) throw dbError(error)
  const next = ((data ?? []) as any[])[0]
  if (!next) return { claimed: null as string | null }
  await claimTask(ctx, next.id)
  return { claimed: String(next.id) }
}

export interface QuickSearchHit { kind: 'page' | 'form' | 'workflow' | 'table' | 'report' | 'task'; id: string; title: string; hint: string | null; href: string | null }

/**
 * Quick search: the app's pages and the objects its pages point at that the
 * viewer may use (taken from the pages as presented to them), plus their own
 * visible tasks by title.
 */
export async function quickSearch(ctx: ServiceContext, input: { app: string; q: string; include: string[] } & Preview): Promise<{ hits: QuickSearchHit[] }> {
  const q = String(input.q ?? '').trim().toLowerCase().slice(0, 100)
  if (!q) return { hits: [] }
  const include = new Set(input.include)
  const preview = previewOf(input)
  const { app } = await getAppPageView(ctx, input.app, null, preview.draft ? 'preview' : 'view', { as_role: preview.as_role })
  const role = await getViewerAppRole(ctx, input.app, preview)
  const hits: QuickSearchHit[] = []
  if (include.has('pages')) for (const p of app.pages) if (p.title.toLowerCase().includes(q)) hits.push({ kind: 'page', id: p.slug, title: p.title, hint: p.hidden ? 'Page (opened from buttons)' : 'Page', href: `/apps/${app.slug}/${p.slug}` })
  const want = (['form', 'workflow', 'table', 'report'] as const).filter((k) => include.has(`${k}s`))
  if (want.length) {
    const ids: Record<string, Set<string>> = { form: new Set(), workflow: new Set(), data_table: new Set(), report: new Set() }
    const pages = await Promise.all(app.pages.map((p) => getPresentedPage(ctx, app.id, p.slug, preview).catch(() => null)))
    for (const page of pages) for (const w of page?.layout.widgets ?? []) for (const o of widgetBindings(w).objects) if (o.kind in ids && (!o.action || role !== 'viewer')) ids[o.kind].add(o.id)
    const db = getDb(ctx) as any
    const table = { form: 'forms', workflow: 'workflows', table: 'custom_tables', report: 'reports' } as const
    const key = { form: 'form', workflow: 'workflow', table: 'data_table', report: 'report' } as const
    await Promise.all(want.map(async (k) => {
      const list = [...ids[key[k]]]
      if (!list.length) return
      const { data } = await db.from(table[k]).select('id, name').eq('tenant_id', ctx.tenantId).in('id', list).ilike('name', `%${q.replace(/[%_\\]/g, '')}%`).limit(10)
      for (const r of (data ?? []) as any[]) hits.push({ kind: k, id: r.id, title: String(r.name), hint: k === 'table' ? 'Data table' : k[0].toUpperCase() + k.slice(1), href: k === 'table' ? `/data/${r.id}` : k === 'report' ? `/reports/${r.id}` : k === 'form' ? `/fill/${r.id}` : null })
    }))
  }
  if (include.has('tasks') && (hasPerm(ctx, 'tasks.view_own') || hasPerm(ctx, 'tasks.view_all'))) {
    const { taskScope, tasksQuery } = await import('./app-widgets')
    const db = getDb(ctx)
    const scope = await taskScope(ctx, db)
    const { data } = await tasksQuery(ctx, db, scope, { status: 'open' }, 'id, title, status').ilike('title', `%${q.replace(/[%_\\]/g, '')}%`).limit(10)
    for (const t of (data ?? []) as any[]) hits.push({ kind: 'task', id: t.id, title: String(t.title || 'Task'), hint: 'Task', href: `/tasks/${t.id}` })
  }
  return { hits: hits.slice(0, 30) }
}
