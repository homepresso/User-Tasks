/**
 * Card view widget data: records from a data table (optionally one of its
 * saved views), a saved report's result rows, or an API reference, mapped
 * through the card template.
 *
 *  - data table: read as the viewer (data-tables service: data.view, table
 *    scope); search / sort / paging server-side.
 *  - report: reports.view and the report shared or created by the viewer;
 *    run on the viewer's session client with their permissions (the report
 *    page's own preview path).
 *  - API reference: runs with the WORKSPACE connection, so:
 *     · read-only references only (a reference that writes is refused);
 *     · people with View integrations see it; other app viewers only when a
 *       designer with Manage references turned on "Allow app viewers"
 *       (checked again when the page is saved — lib/services/apps.ts — and
 *       audited); builder previews always need View integrations;
 *     · inputs only through the reference's DECLARED inputs, from a fixed
 *       value, the viewer (me_id / me_email) or a page filter — nothing
 *       else reaches the request;
 *     · responses cached per widget for its TTL, calls rate-limited per
 *       viewer and widget; credentials, URLs and request details never
 *       leave the server — the browser gets only the template's values.
 *
 * Object grants (lib/services/object-access): a restricted table or report
 * shows only to viewers with a grant (else "not available"); a report's
 * restricted sources read as unknown; a reference whose integration is
 * restricted runs only for viewers with an Execute grant on it — "Allow app
 * viewers" does not lift a grant.
 */

import type { CardField, CardTemplate, WidgetConfig } from '@/lib/apps/schema'
import { displayText, formatCardField, type CardColumn } from '@/lib/apps/field-format'
export { displayText, formatCardField, type CardColumn } from '@/lib/apps/field-format'
import { rowFiltersOf, type FilterValues } from '@/lib/apps/widgets'
import { getDb, hasPerm, ServiceError, type ServiceContext } from './context'
import { dbError } from './_shared'
import { getDataTable, queryRows, type RowFilter } from './data-tables'
import { displayRow, instanceList, instanceRowId, widgetColumnType } from './instance-admin/widgets'
import { eligibleCaller } from './instance-admin/access'
import { requireObjectAccess } from './object-access'
import { reportSourceAccess } from '@/lib/report-object-access'
import { _resetReferenceCache, readReferenceSource } from './app-reference-source'

/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies and rows */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const CARD_RECORD_CAP = 500
/** Most cards one export holds (data tables; other sources hold what one read keeps, CARD_RECORD_CAP). */
export const CARD_EXPORT_MAX = 5000

export interface Card {
  id: string
  title: string
  subtitle: string | null
  description: string | null
  image: string | null
  badge: string | null
  badge_tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger' | 'accent'
  /** `progress` (0–1): the field shows as a progress bar. */
  /** `secondary`: a second muted line; `empty`: the format's empty_text is shown; `tone`: a colour from the format's tone_rules (or its badge tone). */
  fields: Array<{ label: string; icon: string | null; value: string; progress?: number; secondary?: string; empty?: boolean; tone?: string; /** format icon / color: drawn as an icon (set) or a swatch. */ kind?: 'icon' | 'color'; set?: 'lucide' | 'material' }>
  footer: string | null
  /** template.images: up to four https pictures and how many there are. */
  images?: { urls: string[]; count: number }
  /** template.badges: the further badges with a value. */
  badges?: Array<{ text: string; tone: Card['badge_tone'] }>
  /** template.accent_key: the edge colour for this card's value. */
  accent?: Card['badge_tone']
  /** config.group_by: the card's group heading. */
  group?: string
  /** Values the card's actions / click-through use (only template- and action-referenced keys). */
  values: Record<string, string>
  /**
   * The record's other columns as text, for app rules ({{event.row.<key>}} /
   * {{event.card.<key>}} on a card click): every column for data table, report
   * and instance sources (read with the viewer's own access); for API
   * references only the keys rules on the page read and the widget's
   * click_fields (their responses run on the workspace connection).
   */
  row?: Record<string, string>
}

export interface CardViewData {
  type: 'card_view'
  cards: Card[]
  total: number
  page: number
  next: number | null
  source: 'table' | 'report' | 'reference' | 'instance'
  /** Table source: the table (row detail drawer). */
  table_id?: string
  cached?: boolean
  truncated?: boolean
}

interface Extra { params: { q?: string; page?: number }; filters: FilterValues; widgetKey: string; preview: boolean
  /** Record keys the page's rules read from a click ({{event.card.x}} / {{event.row.x}}): API reference cards carry these too. */
  eventKeys?: readonly string[] }

/* ── Pure mapping (tested) ───────────────────────────────────────────── */
/* ── Pure mapping (tested): lib/apps/card-map.ts ────────────────────── */
export { pick, templateKeys, CARD_ROW_KEYS, CARD_ROW_VALUE_MAX, cardRow, toCard, cardExtras } from '@/lib/apps/card-map'
import { CARD_ROW_KEYS, pick, toCard } from '@/lib/apps/card-map'

/** Search, sort and page records in memory (report / reference sources). */
export function searchSortPage(records: Array<Record<string, unknown>>, o: { q?: string; sort?: string | null; dir: 'asc' | 'desc'; page: number; size: number }): { list: Array<Record<string, unknown>>; total: number } {
  let list = records
  const q = (o.q ?? '').trim().toLowerCase()
  if (q) list = list.filter((r) => JSON.stringify(r).toLowerCase().includes(q))
  if (o.sort) {
    const key = o.sort
    const dir = o.dir === 'desc' ? -1 : 1
    list = [...list].sort((a, b) => {
      const x = pick(a, key)
      const y = pick(b, key)
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir
      return String(displayText(x) ?? '').localeCompare(String(displayText(y) ?? ''), undefined, { numeric: true }) * dir
    })
  }
  return { list: list.slice(o.page * o.size, o.page * o.size + o.size), total: list.length }
}

import { computeColumns } from './app-reference-lookups'
import { presetSort, sortByKeys } from '@/lib/apps/sort-presets'
export { resolveReferenceInputs } from '@/lib/apps/reference-source'
export { rateLimited, REFERENCE_RATE_PER_MIN, REFERENCE_TIMEOUT_MS, referenceDeps as cardDeps } from './app-reference-source'
export function _resetCardCache() { _resetReferenceCache() }

/* ── Sources ─────────────────────────────────────────────────────────── */

export async function cardViewData(ctx: ServiceContext, c: WidgetConfig<'card_view'>, extra: Extra): Promise<CardViewData | { type: 'empty'; reason: string }> {
  // An export (server only, lib/services/app-widget-actions.ts exportCardRows): every card, one page of up to CARD_EXPORT_MAX.
  const exporting = (extra.params as { export?: boolean }).export === true
  const page = exporting ? 0 : Math.max(0, Math.min(1000, Math.floor(Number(extra.params.page ?? 0)) || 0))
  const q = (typeof extra.params.q === 'string' ? extra.params.q : typeof c.search === 'string' ? c.search : '').trim().slice(0, 200)
  const size = exporting ? CARD_EXPORT_MAX : c.page_size
  // What a click carries for rules: the whole record for sources read with the viewer's own access; for an API reference only the keys rules read and click_fields.
  const rowKeys: 'all' | readonly string[] = c.source === 'reference' ? [...new Set([...(c.click_fields ?? []), ...(extra.eventKeys ?? [])])].slice(0, CARD_ROW_KEYS) : 'all'
  const finish = (records: Array<{ id: string; record: Record<string, unknown> }>, total: number, more: Partial<CardViewData>, columns: readonly CardColumn[] = []): CardViewData => ({
    type: 'card_view', source: c.source, page, total, next: (page + 1) * size < total ? page + 1 : null,
    cards: records.map((r) => toCard(r.record, r.id, c, columns, { rowKeys })), ...more,
  })
  // Lookup fields (another reference joined by a key) and computed fields, worked out before the template reads them;
  // then reference_where clauses on those fields (`memory`: every clause — report / instance records, already read in full).
  const lookupCols = new Set([...(c.lookups ?? []).map((l) => l.column), ...(c.computed ?? []).map((x) => x.column)])
  const enrich = async (records: Array<Record<string, unknown>>, memory: 'all' | 'derived' | 'none'): Promise<Array<Record<string, unknown>>> => {
    let out = records
    if (c.lookups?.length && out.length) {
      const { applyLookups } = await import('./app-reference-lookups')
      out = (await applyLookups(ctx, out, c.lookups as never, c as never, extra as never)).rows
    }
    if (c.computed?.length) out = computeColumns(out, c.computed)
    const clauses = (c.reference_where ?? []).filter((cl) => memory === 'all' || (memory === 'derived' && lookupCols.has(String(cl.field))))
    if (clauses.length && memory !== 'none') {
      const { filterInMemory } = await import('@/lib/apps/memory-where')
      out = filterInMemory(out, clauses as never, { userId: ctx.actorId ?? null, email: null, filters: extra.filters })
    }
    return out
  }
  const enrichPage = async (rows: Array<{ id: string; record: Record<string, unknown> }>) => {
    if (!c.lookups?.length && !c.computed?.length) return rows
    const recs = await enrich(rows.map((r) => r.record), 'none')
    return rows.map((r, i) => ({ id: r.id, record: recs[i] ?? r.record }))
  }

  if (c.source === 'table') {
    const tableId = typeof c.table_id === 'string' && UUID_RE.test(c.table_id) ? c.table_id : null
    if (!tableId) return { type: 'empty', reason: 'Choose a data table' }
    const table = await getDataTable(ctx, tableId) as any
    const columns: CardColumn[] = Array.isArray(table?.columns) ? table.columns : []
    const filters = rowFiltersOf(c.where) as RowFilter[]
    const result = await queryRows(ctx, tableId, { ...(q ? { search: q } : {}), ...(filters.length ? { filters } : {}), ...((() => { const k = presetSort(c, extra.filters as Record<string, unknown>)?.[0]; return k ? { sort_field: k.field, sort_direction: k.dir ?? 'asc' } : c.sort ? { sort_field: c.sort, sort_direction: c.sort_dir } : {} })()) }, { limit: size, offset: page * size })
    return finish(await enrichPage((result.rows as any[]).map((r) => ({ id: String(r.id), record: { ...(r.data ?? {}), id: r.id, created_at: r.created_at } }))), result.total, { table_id: tableId, truncated: !!result.truncated }, columns)
  }

  if (c.source === 'instance') {
    // The built-in "UserTasks instance" source: instance admins only (403 with an access message for anyone else); paged, searched and sorted on the server.
    const result = await instanceList(ctx, { dataset: c.instance_dataset, params: c.instance_params as never, filters: extra.filters, page, size, q: q || undefined, sort: c.sort ?? null, dir: c.sort_dir })
    if (!result) return { type: 'empty', reason: 'Choose a UserTasks instance dataset' }
    const columns: CardColumn[] = result.columns.map((col) => ({ key: col.key, type: widgetColumnType(col) }))
    return finish(await enrichPage(result.page.rows.map((r, i) => ({ id: instanceRowId(r, i), record: displayRow(result.columns, r) }))), result.page.total, { truncated: !!result.page.truncated }, columns)
  }

  if (c.source === 'report') {
    const reportId = typeof c.report_id === 'string' && UUID_RE.test(c.report_id) ? c.report_id : null
    if (!reportId) return { type: 'empty', reason: 'Choose a report' }
    if (!hasPerm(ctx, 'reports.view')) throw ServiceError.forbidden('You don’t have access to reports')
    const db = getDb(ctx) as any
    const { data: report, error } = await db.from('reports').select('id, config, is_shared, created_by').eq('tenant_id', ctx.tenantId).eq('id', reportId).maybeSingle()
    if (error) throw dbError(error)
    if (!report || !(report.is_shared || report.created_by === ctx.actorId)) throw ServiceError.notFound('This report isn’t available to you')
    await requireObjectAccess(ctx, 'report', reportId, 'view').catch(() => { throw ServiceError.notFound('This report isn’t available to you') })
    const access = await reportSourceAccess(ctx)
    const { executeReportPreview } = await import('@/lib/mcp/tools/reports')
    const rows = await executeReportPreview(db, ctx.tenantId, report.config ?? {}, ctx.resourceScopes?.table_ids ?? null, ctx.permissions ? [...ctx.permissions] : null, { maxRows: CARD_RECORD_CAP, actorId: eligibleCaller(ctx), access }) as any
    const records = await enrich((Array.isArray(rows) ? rows : Array.isArray(rows?.data) ? rows.data : []) as Array<Record<string, unknown>>, 'all')
    const preset = presetSort(c, extra.filters as Record<string, unknown>)
    const { list, total } = searchSortPage(preset ? sortByKeys(records, preset) : records, { q, sort: preset ? null : c.sort, dir: c.sort_dir, page, size })
    return finish(list.map((r, i) => ({ id: String(r.id ?? `${page}-${i}`), record: r })), total, { truncated: records.length >= CARD_RECORD_CAP })
  }

  // API reference (lib/services/app-reference-source.ts: governance, inputs, cache, rate limit).
  // Clauses on lookup / computed fields wait until those fields exist; the rest filter the read as usual.
  const read = await readReferenceSource(ctx, lookupCols.size ? { ...c, reference_where: (c.reference_where ?? []).filter((cl) => !lookupCols.has(String(cl.field))) } : c, extra, { cap: CARD_RECORD_CAP, what: 'cards only read' })
  if ('type' in read) return read
  const all = await enrich(read.records, 'derived')
  const preset = presetSort(c, extra.filters as Record<string, unknown>)
  const { list, total } = searchSortPage(preset ? sortByKeys(all, preset) : all, { q, sort: preset ? null : c.sort, dir: c.sort_dir, page, size })
  return finish(list.map((r, i) => ({ id: String(r.id ?? r._id ?? r.key ?? `${page}-${i}`).slice(0, 80), record: r })), total, { cached: read.cached, truncated: read.truncated || read.records.length >= CARD_RECORD_CAP })
}
