/**
 * App widgets over an API reference (source "reference"): data grid / table,
 * filtered list, record card / record details, conversation, metric / KPI /
 * goal / gauge and chart facts. Every read goes through
 * lib/services/app-reference-source.ts (governance, read-only, declared
 * inputs, cache, rate limit); this file only shapes the records into each
 * widget's data — the same shapes the table-backed widgets return, so the
 * browser renders both alike.
 *
 * Grids page on the server when the reference's inputs use {{page.*}}
 * tokens (e.g. Firestore Query Collection: page_size = {{page.size}},
 * start_after = {{page.cursor}}, order_by = {{page.sort}}); otherwise the
 * response (up to the widget's / reference's row limit — REFERENCE_ROW_CAP
 * for references without one) is searched, sorted and paged in memory, with
 * a note when it was cut (rowLimitNote: which limit to raise).
 */

import type { ColumnFormat, ReferenceInputValue } from '@/lib/apps/schema'
import { pagesOnServer, searchesOnServer, sortsOnServer } from '@/lib/apps/reference-source'
import { displayText, timeOf } from '@/lib/apps/field-format'
import { HTML_PREVIEW_MAX } from '@/lib/apps/html-preview'
import { guessTimelineIcon, lookupValue, timelineTitle, timelineTone, titleLabelsOf } from '@/lib/apps/timeline'
import type { FilterValues } from '@/lib/apps/widgets'
import type { ServiceContext } from './context'
import { readReferenceSource, REFERENCE_ROW_CAP, REFERENCE_ROW_CAP_MAX, type ReferenceRead, type ReferenceSourceConfig } from './app-reference-source'
import { resolveExpressionValues } from '@/lib/expression-resolver'
import { presetSort, sortByKeys, type SortPresets } from '@/lib/apps/sort-presets'
import { applyLookups, computeColumns, listLookups, perKeyLookups, startListLookups, type ComputedColumn, type LookupColumn } from './app-reference-lookups'

/* eslint-disable @typescript-eslint/no-explicit-any -- response records */

export interface RefExtra { params: { q?: string; page?: number; sort?: string; dir?: 'asc' | 'desc'; cols?: string[]; cursor?: string; export?: boolean }; filters: FilterValues; widgetKey: string; preview: boolean }
type Empty = { type: 'empty'; reason: string }

/* ── Pure helpers (tested) ───────────────────────────────────────────── */

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
/** A value at a key or dotted path of a record. */
export function pickPath(record: Record<string, unknown> | null | undefined, key: string | null | undefined): unknown {
  if (!record || !key) return undefined
  if (Object.prototype.hasOwnProperty.call(record, key)) return record[key]
  let cursor: any = record
  for (const part of key.split('.')) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object' || FORBIDDEN.has(part)) return undefined
    cursor = cursor[part]
  }
  return cursor
}

/** A column key as a heading (createdAt → Created at, ticket_number → Ticket number, user.name → Name). */
export function columnLabel(key: string): string {
  const last = key.split('.').pop() ?? key
  const words = last.replace(/^_+/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase()
  return words ? words[0].toUpperCase() + words.slice(1) : key
}

/** Columns to show when none are picked: the first 8 scalar fields of the first rows (internal _fields last, _path / times left out). */
export function defaultColumns(records: ReadonlyArray<Record<string, unknown>>): string[] {
  const seen: string[] = []
  for (const r of records.slice(0, 20)) for (const [k, v] of Object.entries(r)) {
    if (seen.includes(k) || (v !== null && typeof v === 'object' && !Array.isArray(v))) continue
    seen.push(k)
  }
  const plain = seen.filter((k) => !k.startsWith('_'))
  return (plain.length ? plain : seen.filter((k) => k === '_id')).slice(0, 8)
}

/** A column's kind from its values: number / boolean / datetime / text. */
export function inferColumnType(records: ReadonlyArray<Record<string, unknown>>, key: string): string {
  const values = records.slice(0, 50).map((r) => pickPath(r, key)).filter((v) => v !== null && v !== undefined && v !== '')
  if (!values.length) return 'text'
  if (values.every((v) => typeof v === 'number')) return 'number'
  if (values.every((v) => typeof v === 'boolean')) return 'boolean'
  if (values.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) && !Number.isNaN(Date.parse(v)))) return 'datetime'
  return 'text'
}

/** A record value made safe to send: scalars as they are (text capped), lists / objects as bounded JSON-able copies. */
export function safeValue(v: unknown, depth = 0): unknown {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') return v.slice(0, 2000)
  if (typeof v === 'number' || typeof v === 'boolean') return v
  if (depth > 3) return null
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => safeValue(x, depth + 1))
  if (typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !FORBIDDEN.has(k)).slice(0, 60).map(([k, x]) => [k, safeValue(x, depth + 1)]))
  return null
}

/** The row's id: id, _id, key, uid, else its position. */
export function recordId(r: Record<string, unknown>, fallback: string): string {
  const v = r.id ?? r._id ?? r.key ?? r.uid ?? r.ticketNumber
  return String(v ?? fallback).slice(0, 120)
}

/** Search (fields: these, else every field), sort and page records in memory. */
export function refineRecords(records: ReadonlyArray<Record<string, unknown>>, o: { q?: string; fields?: readonly string[]; sort?: string | null; dir?: 'asc' | 'desc'; page: number; size: number }): { list: Array<Record<string, unknown>>; total: number } {
  let list = [...records]
  const q = (o.q ?? '').trim().toLowerCase()
  if (q) list = list.filter((r) => (o.fields?.length ? o.fields.map((f) => displayText(pickPath(r, f)) ?? '').join(' ') : JSON.stringify(r)).toLowerCase().includes(q))
  if (o.sort) {
    const key = o.sort
    const dir = o.dir === 'desc' ? -1 : 1
    list.sort((a, b) => {
      const x = pickPath(a, key)
      const y = pickPath(b, key)
      if (x === y) return 0
      if (x === null || x === undefined || x === '') return 1
      if (y === null || y === undefined || y === '') return -1
      if (typeof x === 'number' && typeof y === 'number') return (x - y) * dir
      return String(displayText(x) ?? '').localeCompare(String(displayText(y) ?? ''), undefined, { numeric: true }) * dir
    })
  }
  return { list: list.slice(o.page * o.size, o.page * o.size + o.size), total: list.length }
}

/* ── Data grid / table ───────────────────────────────────────────────── */

export interface ReferenceGridConfig extends ReferenceSourceConfig {
  columns?: string[]
  formats?: Record<string, ColumnFormat> | null
  search?: unknown
  search_fields?: string[]
  sort?: string | null
  sort_dir?: 'asc' | 'desc'
  page_size?: number
  row_detail?: boolean
  zebra?: boolean
  row_actions?: Array<{ label: string; inline?: boolean; icon?: string | null; style?: string; show_if?: unknown }>
  personal_views?: boolean
  group_by?: string | null
  /** Columns joined from another reference by a key (lib/services/app-reference-lookups.ts). */
  lookups?: LookupColumn[] | null
  /** Columns worked out from the row's fields (expressions). */
  computed?: ComputedColumn[] | null
}

/** A data grid's rows from a reference (read-only): data_grid's shape with source "reference". */
/** Server-paged reference grids: most pages one export follows. */
export const REFERENCE_EXPORT_PAGES = 20

export async function referenceGrid(ctx: ServiceContext, c: ReferenceGridConfig, extra: RefExtra): Promise<Record<string, unknown> | Empty> {
  if (extra.params.export && pagesOnServer((c.reference_inputs ?? {}) as Record<string, ReferenceInputValue>)) {
    // Export of a grid the API pages: follow its cursor (up to REFERENCE_EXPORT_PAGES pages of up to 100 rows).
    const pageSize = Math.min(100, Math.max(c.page_size ?? 25, 25))
    let cursor: string | undefined
    let first: any = null
    const rows: any[] = []
    for (let i = 0; i < REFERENCE_EXPORT_PAGES; i++) {
      const one = await referenceGrid(ctx, { ...c, page_size: pageSize }, { ...extra, widgetKey: `${extra.widgetKey}:export`, params: { ...extra.params, export: false, page: i, ...(cursor ? { cursor } : {}) } }) as any
      if (one.type !== 'data_grid') return one
      first ??= one
      rows.push(...one.rows)
      if (!one.has_more || !one.next_cursor) { cursor = undefined; break }
      cursor = one.next_cursor
    }
    return { ...first, rows, total: rows.length, page: 0, page_size: rows.length, truncated: !!cursor, has_more: false, next_cursor: null }
  }
  // An export takes every row the read kept (up to the widget's / reference's row limit).
  const size = extra.params.export ? REFERENCE_ROW_CAP_MAX : (c.page_size ?? 25)
  const page = Math.max(0, Math.min(1000, Math.floor(Number(extra.params.page ?? 0)) || 0))
  const q = (typeof extra.params.q === 'string' && extra.params.q.trim() ? extra.params.q : typeof c.search === 'string' ? c.search : '').trim().slice(0, 200)
  const inputs = (c.reference_inputs ?? {}) as Record<string, ReferenceInputValue>
  const serverPaging = pagesOnServer(inputs)
  const serverSort = sortsOnServer(inputs)
  const serverSearch = searchesOnServer(inputs)
  const askedSort = extra.params.sort ?? c.sort ?? null
  const dir = extra.params.sort ? (extra.params.dir ?? 'asc') : (c.sort_dir ?? 'asc')
  // Filters on lookup / computed columns can only run once those columns exist: they are held back
  // from the read and applied after the lookups (the rest still go to the source / the read).
  const extraCols = [...(c.lookups ?? []).map((l) => l.column), ...(c.computed ?? []).map((x) => x.column)]
  const extraSet = new Set(extraCols)
  const allWhere = (c.reference_where ?? []) as NonNullable<ReferenceSourceConfig['reference_where']>
  const deferred: any[] = allWhere.filter((cl) => extraSet.has(String(cl.field)))
  // …as are "applied in memory" clauses of a built where list that name such a column.
  let readInputs = c.reference_inputs
  if (extraSet.size) {
    readInputs = Object.fromEntries(Object.entries(c.reference_inputs ?? {}).map(([k, v]: [string, any]) => {
      if (!v || typeof v !== 'object' || !Array.isArray(v.build)) return [k, v]
      const held = v.build.filter((cl: any) => cl.apply === 'memory' && extraSet.has(String(cl.field)))
      deferred.push(...held)
      return [k, held.length ? { build: v.build.filter((cl: any) => !held.includes(cl)) } : v]
    })) as typeof c.reference_inputs
  }
  // List-mode lookups don't depend on the rows: their reads start now, beside the grid's own.
  const once = listLookups(c.lookups)
  const onceReads = once.length ? startListLookups(ctx, once, c, extra) : undefined
  const read = await readReferenceSource(ctx, deferred.length ? { ...c, reference_inputs: readInputs, reference_where: allWhere.filter((cl) => !extraSet.has(String(cl.field))) } : c, extra, {
    // In-memory grids keep the widget's row limit (max_rows), else the reference's (REFERENCE_ROW_CAP without one).
    ...(serverPaging ? { cap: Math.min(size, REFERENCE_ROW_CAP) } : {}),
    page: { size, number: page, offset: page * size, cursor: serverPaging ? (extra.params.cursor ?? null) : null, sort: serverSort ? askedSort : null, dir, q: serverSearch ? q : null },
  })
  if ('type' in read) return read
  // Lookups read once and computed columns apply to every row (they search and sort too);
  // lookups read per key apply to the rows shown, and then the computed columns.
  const lookupNotes: string[] = []
  let records = read.records
  const perKey = perKeyLookups(c.lookups)
  if (once.length) { const j = await applyLookups(ctx, records, once, c, extra, onceReads); records = j.rows; lookupNotes.push(...j.notes) }
  // Per-key lookups normally run on the page shown; when a held-back filter, the sort or the search needs
  // the derived columns, they run on every row first (up to their key limit) so paging stays right.
  const searchFields = c.search_fields?.length ? c.search_fields : null
  const needsAll = perKey.length > 0 && (deferred.length > 0 || (!!askedSort && extraSet.has(askedSort)) || (!!q && (!searchFields || searchFields.some((f) => extraSet.has(f)))))
  let perKeyDone = false
  if (perKey.length && needsAll) { const j = await applyLookups(ctx, records, perKey, c, extra); records = j.rows; lookupNotes.push(...j.notes); perKeyDone = true }
  if (!perKey.length || perKeyDone) records = computeColumns(records, c.computed)
  if (deferred.length) {
    const { filterInMemory } = await import('@/lib/apps/memory-where')
    records = filterInMemory(records, deferred as never, { userId: ctx.actorId ?? null, email: null, filters: extra.filters })
    if (serverPaging) lookupNotes.push('Filters on lookup or computed columns cover this page')
  }
  const baseCols = c.columns?.length ? c.columns : defaultColumns(read.records)
  // Hidden lookup / computed columns (hidden: true) aren't columns, unless `columns` lists them; they still feed second lines, tones, sort, search and row actions.
  const hiddenCols = [...(c.lookups ?? []), ...(c.computed ?? [])].filter((x) => (x as { hidden?: boolean }).hidden && !baseCols.includes(x.column)).map((x) => x.column)
  const all = [...baseCols, ...extraCols.filter((k) => !baseCols.includes(k) && !hiddenCols.includes(k))]
  const labelOf = (key: string) => c.formats?.[key]?.label || (c.lookups ?? []).find((l) => l.column === key)?.label || (c.computed ?? []).find((x) => x.column === key)?.label || columnLabel(key)
  const gridColumns = all.map((key) => ({ key, label: labelOf(key), type: inferColumnType(records, key), ...(c.formats?.[key]?.width ? { width: c.formats[key].width } : {}) }))
  const shown = extra.params.cols?.length ? extra.params.cols.filter((k) => all.includes(k)) : all
  const columns = shown.map((k) => gridColumns.find((col) => col.key === k)!).filter(Boolean)
  // Fields the column formats read beside the column (second line, avatar, row zone, tone rules): sent with each row and searched.
  const formatKeys = formatReadKeys(c.formats)
  const fields = c.search_fields?.length ? c.search_fields : [...all, ...hiddenCols, ...formatKeys.secondary.filter((k) => !all.includes(k))]
  let rows: Array<Record<string, unknown>>
  let total: number
  let note: string | null = read.notice ?? null
  if (serverPaging) {
    // One page from the API; search / sort the API doesn't take apply to this page only.
    const r = refineRecords(records, { q: serverSearch ? '' : q, fields, sort: serverSort ? null : askedSort, dir, page: 0, size })
    rows = r.list
    total = page * size + read.records.length
    if (q && !serverSearch) note = note ?? 'Search covers this page'
  } else {
    // A sort preset picked by a page filter (compound keys, nulls first / last) unless the viewer sorted by a header.
    const preset = !extra.params.sort ? presetSort(c as SortPresets, extra.filters as Record<string, unknown>) : null
    const r = refineRecords(preset ? sortByKeys(records, preset) : records, { q, fields, sort: preset ? null : askedSort, dir, page, size })
    rows = r.list
    total = r.total
    if (read.truncated && !note) note = read.truncated_note ?? `Showing the first ${(read.row_limit ?? REFERENCE_ROW_CAP).toLocaleString('en-US')} rows — narrow the filters to see the rest`
  }
  if (perKey.length && !perKeyDone) {
    const j = await applyLookups(ctx, rows, perKey, c, extra)
    rows = computeColumns(j.rows, c.computed)
    lookupNotes.push(...j.notes)
    for (const col of gridColumns) if (extraCols.includes(col.key)) col.type = inferColumnType(rows, col.key)
  }
  if (lookupNotes.length) note = [note, ...lookupNotes].filter(Boolean).join(' · ')
  return {
    type: 'data_grid', source: 'reference', table: { id: `reference:${String(c.reference_id)}`, name: read.name }, columns, grid_columns: gridColumns,
    sort: askedSort, dir, personal_views: !!c.personal_views,
    rows: rows.map((r, i) => ({ id: recordId(r, `${page}-${i}`), data: rowData(r, [...all, ...hiddenCols, ...formatKeys.all]), updated_at: null })),
    total, page, page_size: size, truncated: read.truncated, editable: false, can_delete: false, row_actions: c.row_actions ?? [], group_by: c.group_by ?? null, export: !!(c as { export?: boolean }).export,
    note, cached: read.cached, row_detail: !!c.row_detail, zebra: c.zebra !== false,
    ...(serverPaging ? { paging: 'cursor', next_cursor: read.next_cursor, has_more: !!read.next_cursor || read.records.length >= size } : {}),
  }
}

/** The fields column formats read besides their own column: secondary (second line, also searched), avatar, time_zone_field, tone_rules columns. */
export function formatReadKeys(formats: Record<string, { secondary?: string | null; avatar?: string | true | null; time_zone_field?: string; tone_rules?: Array<{ when: { conditions: Array<{ column: string; value_column?: string; value?: string }> } }> }> | null | undefined): { secondary: string[]; all: string[] } {
  const secondary: string[] = []
  const all: string[] = []
  for (const f of Object.values(formats ?? {})) {
    if (f?.secondary) { secondary.push(f.secondary); all.push(f.secondary) }
    if (typeof f?.avatar === 'string') all.push(f.avatar)
    if (f?.time_zone_field) all.push(f.time_zone_field)
    for (const r of f?.tone_rules ?? []) for (const c of r.when.conditions) {
      all.push(c.column.replace(/^row\./, ''))
      // The other side of a two-column comparison (value_column, or {{row.x}} in the value) is read too.
      if (c.value_column) all.push(c.value_column.replace(/^row\./, ''))
      for (const m of (c.value ?? '').matchAll(/\{\{\s*(?:row\.)?([\w.\-]+)\s*\}\}/g)) all.push(m[1])
    }
  }
  return { secondary: [...new Set(secondary)], all: [...new Set(all)].slice(0, 40) }
}

/** A row as sent: every top-level field (bounded) plus each picked column by its (dotted) key — rules and "open page" read any of them. */
function rowData(r: Record<string, unknown>, columns: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(r).slice(0, 80)) if (!FORBIDDEN.has(k)) out[k] = safeValue(v)
  for (const k of columns) if (!(k in out)) out[k] = safeValue(pickPath(r, k))
  return out
}

/* ── Filtered list ───────────────────────────────────────────────────── */

export async function referenceList(ctx: ServiceContext, c: ReferenceSourceConfig & { title_column?: string | null; subtitle_column?: string | null; click_column?: string | null; search?: unknown; limit?: number }, extra: RefExtra): Promise<Record<string, unknown> | Empty> {
  const read = await readReferenceSource(ctx, c, extra)
  if ('type' in read) return read
  const titleKey = c.title_column || defaultColumns(read.records)[0] || '_id'
  const q = (typeof extra.params.q === 'string' && extra.params.q.trim() ? extra.params.q : typeof c.search === 'string' ? c.search : '').trim()
  const { list, total } = refineRecords(read.records, { q, page: 0, size: c.limit ?? 20 })
  return {
    type: 'filtered_list', source: 'reference', table: { id: `reference:${String(c.reference_id)}`, name: read.name }, total,
    items: list.map((r, i) => {
      const id = recordId(r, String(i))
      return { id, title: displayText(pickPath(r, titleKey))?.slice(0, 300) ?? 'Untitled', subtitle: c.subtitle_column ? displayText(pickPath(r, c.subtitle_column))?.slice(0, 300) ?? null : null, value: c.click_column ? displayText(pickPath(r, c.click_column)) : id, row: rowData(r, []) }
    }),
  }
}

/* ── One record ──────────────────────────────────────────────────────── */

/** The one record a record card / record details shows: the object at results_path, else the first row. */
export async function referenceRecord(ctx: ServiceContext, c: ReferenceSourceConfig, extra: RefExtra): Promise<{ read: ReferenceRead; record: Record<string, unknown> | null } | Empty> {
  const read = await readReferenceSource(ctx, c, extra, { cap: 1 })
  if ('type' in read) return read
  const record = read.single ?? read.records[0] ?? null
  // Firestore Read Document: { exists: false } is no record.
  if (record && record.exists === false && Object.keys(record).length <= 3) return { read, record: null }
  return { read, record }
}

export async function referenceRecordCard(ctx: ServiceContext, c: ReferenceSourceConfig & { fields?: string[]; formats?: Record<string, ColumnFormat> | null }, extra: RefExtra): Promise<Record<string, unknown> | Empty> {
  const got = await referenceRecord(ctx, c, extra)
  if ('type' in got) return got
  const keys = c.fields?.length ? c.fields : got.record ? Object.keys(got.record).filter((k) => !k.startsWith('_')).slice(0, 30) : []
  return {
    type: 'record_card', source: 'reference', table: { id: `reference:${String(c.reference_id)}`, name: got.read.name },
    columns: keys.map((key) => ({ key, label: c.formats?.[key]?.label || columnLabel(key), type: got.record ? inferColumnType([got.record], key) : 'text' })),
    row: got.record ? { id: recordId(got.record, 'record'), data: rowData(got.record, keys), created_at: '' } : null, history: null,
  }
}

/* ── Numbers ─────────────────────────────────────────────────────────── */

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : null
}

/** A metric's value from a reference: the number at `field` (aggregate value), the row count, or a sum / average over the rows. */
export function referenceNumber(read: Pick<ReferenceRead, 'records' | 'single'>, aggregate: string, field: string | null | undefined): number | null {
  if (aggregate === 'value') {
    const at = pickPath(read.single ?? read.records[0] ?? {}, field || 'count')
    return num(at)
  }
  if (aggregate === 'count' || !field) return read.records.length
  const values = read.records.map((r) => num(pickPath(r, field))).filter((n): n is number => n !== null)
  if (!values.length) return aggregate === 'sum' ? 0 : null
  const sum = values.reduce((a, b) => a + b, 0)
  return aggregate === 'sum' ? sum : sum / values.length
}

/** numerator ÷ denominator (×100 for a percent format); empty when either is missing or the denominator is 0. */
export function ratioValue(numerator: number | null, denominator: number | null, format?: string | null): number | null {
  if (numerator === null || denominator === null || denominator === 0) return null
  const r = numerator / denominator
  return format === 'percent' ? r * 100 : r
}

type RatioOf = { aggregate?: string; field?: string | null; reference_id?: string | null; reference_inputs?: Record<string, ReferenceInputValue>; results_path?: string | null; reference_where?: ReferenceSourceConfig['reference_where'] }

export async function referenceMetric(ctx: ServiceContext, c: ReferenceSourceConfig & { aggregate: string; field?: string | null; ratio_of?: RatioOf | null; format?: string | null }, extra: RefExtra): Promise<{ value: number | null; truncated: boolean; truncated_note?: string | null; name: string; record: Record<string, unknown> | null; rows: Array<Record<string, unknown>> } | Empty> {
  // A ratio over another reference: both reads run side by side (each through the same path and access).
  const r = c.ratio_of
  const otherRead = r?.reference_id
    ? readReferenceSource(ctx, { reference_id: r.reference_id, reference_inputs: r.reference_inputs ?? {}, results_path: r.results_path ?? null, reference_where: r.reference_where ?? null, allow_viewers: c.allow_viewers, cache_ttl_s: c.cache_ttl_s }, { ...extra, widgetKey: `${extra.widgetKey}:ratio` })
    : null
  otherRead?.catch(() => {})
  const read = await readReferenceSource(ctx, c, extra)
  if ('type' in read) return read
  const value = referenceNumber(read, c.aggregate, c.field)
  // The record a caption reads ({{value.<path>}}): the object at results_path, else the first row.
  const basis = { record: (read.single ?? read.records[0] ?? null) as Record<string, unknown> | null, rows: read.records as Array<Record<string, unknown>> }
  const note = read.truncated && read.truncated_note ? { truncated_note: read.truncated_note } : {}
  if (!r) return { value, truncated: read.truncated, ...note, name: read.name, ...basis }
  // A ratio: over the same rows, or another reference's.
  let den: number | null
  if (otherRead) {
    const other = await otherRead
    den = 'type' in other ? null : referenceNumber(other, r.aggregate ?? 'count', r.field)
  } else den = referenceNumber(read, r.aggregate ?? 'count', r.field)
  return { value: ratioValue(value, den, c.format), truncated: read.truncated, ...note, name: read.name, ...basis }
}

/** Reference rows as chart facts: status / time / a field (dotted paths read as columns). */
export async function referenceFacts(ctx: ServiceContext, c: ReferenceSourceConfig & { date_field?: string | null; field?: string | null; value_field?: string | null; y_field?: string | null; series_field?: string | null }, extra: RefExtra): Promise<{ rows: Array<{ at: string; status: string | null; workflow: null; form: null; person: null; data: Record<string, unknown> }>; truncated: boolean; truncated_note?: string | null }> {
  const read = await readReferenceSource(ctx, c, extra)
  if ('type' in read) return { rows: [], truncated: false }
  const paths = [c.field, c.value_field, c.y_field, c.series_field].filter((p): p is string => !!p && p.includes('.'))
  return {
    truncated: read.truncated,
    ...(read.truncated && read.truncated_note ? { truncated_note: read.truncated_note } : {}),
    rows: read.records.map((r) => {
      const data: Record<string, unknown> = { ...r }
      for (const p of paths) data[p] = pickPath(r, p)
      const at = pickPath(r, c.date_field || 'createdAt')
      return { at: typeof at === 'string' ? at : '', status: displayText(pickPath(r, 'status')), workflow: null, form: null, person: null, data }
    }),
  }
}

/* ── Record details ──────────────────────────────────────────────────── */

export interface DetailsConfig extends ReferenceSourceConfig {
  sections?: Array<{ title?: string | null; columns?: 1 | 2 | 3; fields?: Array<{ key: string; label?: string | null; format?: string; copy?: boolean } & Record<string, unknown>> }>
  publish?: Record<string, string | { path: string; as?: 'text' | 'value' | 'list' | 'record' }>
  title_field?: string | null
  badge_field?: string | null
  empty_text?: string | null
}

/** One record in sections: each field's raw value (formatted in the browser), the heading / badge, and the values published to page variables. */
/** A published value: text (a path, as before), or typed — a value as it is, a list, a record (path "." = the whole record), bounded. */
export function publishedValue(r: Record<string, unknown>, spec: string | { path: string; as?: 'text' | 'value' | 'list' | 'record' }): unknown {
  const path = typeof spec === 'string' ? spec : spec.path
  const as = typeof spec === 'string' ? 'text' : spec.as ?? 'value'
  const v = path === '.' ? r : pickPath(r, path)
  if (as === 'text') return (displayText(v) ?? '').slice(0, 400)
  if (as === 'list') return Array.isArray(v) ? safeValue(v) : v === null || v === undefined || v === '' ? [] : [safeValue(v)]
  if (as === 'record') return v && typeof v === 'object' && !Array.isArray(v) ? safeValue(v) : null
  return v === null || v === undefined ? null : typeof v === 'object' ? safeValue(v) : v
}

export async function referenceDetails(ctx: ServiceContext, c: DetailsConfig, extra: RefExtra): Promise<Record<string, unknown> | Empty> {
  const got = await referenceRecord(ctx, c, extra)
  if ('type' in got) return got
  const computed = (c as { computed?: ComputedColumn[] }).computed
  const r = got.record && computed?.length ? computeColumns([got.record], computed)[0] : got.record
  type Section = NonNullable<DetailsConfig['sections']>[number]
  const sections: Section[] = c.sections?.length ? c.sections : r ? [{ title: null, fields: Object.keys(r).filter((k) => !k.startsWith('_')).slice(0, 30).map((key) => ({ key })) }] : []
  const text = (k: string | null | undefined) => (r && k ? displayText(pickPath(r, k)) : null)
  return {
    type: 'record_details', name: got.read.name, found: !!r, cached: got.read.cached,
    title: text(c.title_field), badge: text(c.badge_field),
    sections: sections.map((s) => ({
      title: s.title ?? null, columns: s.columns ?? 2,
      // An html field keeps up to HTML_PREVIEW_MAX characters (it renders in a sandboxed frame); other text is capped.
      fields: (s.fields ?? []).map((f: any) => {
        // The other fields this field's format reads (second line, avatar image, tone rules): sent with it.
        const reads = r ? formatReadKeys({ [f.key]: f }).all.filter((k) => k !== f.time_zone_field) : []
        return { key: f.key, label: f.label || columnLabel(f.key), value: r ? (f.format === 'html' && typeof pickPath(r, f.key) === 'string' ? String(pickPath(r, f.key)).slice(0, HTML_PREVIEW_MAX) : safeValue(pickPath(r, f.key))) : null, ...(f.time_zone_field && r ? { zone: safeValue(pickPath(r, f.time_zone_field)) } : {}), ...(reads.length ? { reads: Object.fromEntries(reads.map((k) => [k, safeValue(pickPath(r!, k))])) } : {}) }
      }),
    })),
    // Fields other widgets bind to (page variables): text, bounded.
    published: r ? Object.fromEntries(Object.entries(c.publish ?? {}).map(([name, spec]) => [name, publishedValue(r, spec)])) : {},
  }
}

/* ── Conversation / timeline ─────────────────────────────────────────── */

export interface TimelineSource extends ReferenceSourceConfig, TimelineLook {
  label?: string | null
  time_field: string
  title: string
  details?: string | null
  icon?: string | null
  icon_field?: string | null
  icons?: Record<string, string>
  on_click?: { open_page: string; app?: string; filters?: Record<string, string> } | null
}

/** The timeline look options (lib/apps/timeline.ts): title labels, humanise, dot tones, date headings. */
export interface TimelineLook {
  title_labels?: Record<string, string>
  labels?: Record<string, string>
  humanise?: boolean
  tones?: Record<string, string>
  tone_field?: string | null
  tone?: string | null
}


/** A template over one row: {{field}} / {{item.field}} placeholders and {{= expression}}; text, capped. */
export function rowTemplate(template: string | null | undefined, row: Record<string, unknown>, max = 200): string {
  if (!template) return ''
  let v: unknown
  try { v = resolveExpressionValues(template.replace(/\{\{\s*item\./g, '{{'), { ...row, row, item: row }) } catch { v = template }
  return (v === null || v === undefined ? '' : typeof v === 'object' ? displayText(v) ?? '' : String(v)).slice(0, max)
}

/** Time in ms for sorting a timeline item (ISO, epoch, Firestore timestamp), else 0. */
function timeMs(v: unknown): number {
  const d = timeOf(v)
  return d ? d.getTime() : 0
}

/**
 * A timeline merged from several references (conversation sources): each
 * read through the shared reference path (the viewer's access, inputs,
 * cache), mapped to items and merged newest first, up to `limit`.
 */
async function mergedTimeline(ctx: ServiceContext, c: ConversationConfig, extra: RefExtra): Promise<Record<string, unknown> | Empty> {
  const limit = Math.min(c.limit ?? 50, 200)
  const reads = await Promise.all((c.sources ?? []).map(async (src, si) => {
    const read = await readReferenceSource(ctx, src, { ...extra, widgetKey: `${extra.widgetKey}:src${si}` }, { cap: limit }).catch(() => ({ type: 'empty' as const, reason: 'This source isn’t available' }))
    return { src, si, read }
  }))
  const items: Array<Record<string, unknown> & { ms: number }> = []
  let truncated = false
  const notes: string[] = []
  for (const { src, si, read } of reads) {
    if ('type' in read) { notes.push(`${src.label || `Source ${si + 1}`}: ${read.reason}`); continue }
    truncated ||= read.truncated
    read.records.forEach((r, i) => {
      const at = pickPath(r, src.time_field)
      const iconKey = src.icon_field ? displayText(pickPath(r, src.icon_field)) : null
      const icon = (iconKey ? lookupValue(src.icons, iconKey) : undefined) ?? src.icon ?? guessTimelineIcon(iconKey)
      const rendered = rowTemplate(src.title, r) || null
      const toneKey = src.tone_field ? displayText(pickPath(r, src.tone_field)) : iconKey ?? rendered
      const link = src.on_click ? { page: src.on_click.open_page, ...(src.on_click.app ? { app: src.on_click.app } : {}), filters: Object.fromEntries(Object.entries(src.on_click.filters ?? {}).map(([k, t]) => [k, rowTemplate(t, r, 200)])) } : null
      items.push({
        id: `${si}:${recordId(r, String(i))}`, sender: src.label ?? null, role: null, side: 'left', at: safeValue(at), body: '', attachments: [],
        title: timelineTitle(rendered, { labels: titleLabelsOf(src), humanise: src.humanise }), icon, tone: timelineTone(src.tones, toneKey, src.tone),
        details: src.details ? rowTemplate(src.details, r, 2000) || null : null,
        ...(link ? { link } : {}), ms: timeMs(at),
      })
    })
  }
  items.sort((a, b) => b.ms - a.ms)
  return { type: 'conversation', mode: 'timeline', merged: true, group_by_date: !!c.group_by_date, items: items.slice(0, limit).map(({ ms: _ms, ...rest }) => { void _ms; return rest }), truncated: truncated || items.length > limit, name: 'Timeline', ...(notes.length ? { note: notes.join(' · ') } : {}) }
}

export interface ConversationConfig extends ReferenceSourceConfig, TimelineLook {
  sources?: TimelineSource[]
  group_by_date?: boolean
  mode?: 'chat' | 'timeline'
  sender_field?: string | null
  role_field?: string | null
  sides?: Record<string, 'left' | 'right'>
  time_field?: string | null
  body_field?: string | null
  html?: boolean
  attachments_field?: string | null
  title_field?: string | null
  icon_field?: string | null
  icons?: Record<string, string>
  details_field?: string | null
  order?: 'asc' | 'desc'
  limit?: number
  /** The opening message from the record the thread belongs to (e.g. a ticket's description), shown first. */
  lead?: { path?: string | null; body_field: string; sender_field?: string | null; time_field?: string | null; role?: string | null; side?: 'left' | 'right' | null } | null
  /** "My side" from a value: messages whose self_field (default sender_field) equals self_value ({{filter.owner}}, {{me_id}}, {{me_email}}, {{var.x}}) are on the right, others on the left. */
  self_field?: string | null
  self_value?: string | null
}

const SAFE_URL = /^(https:\/\/|\/(?!\/))/i

/** Attachments as { name, url }: a list of URLs, or of objects with url / downloadUrl / href and name / fileName. */
export function attachmentsOf(v: unknown): Array<{ name: string; url: string }> {
  const list = Array.isArray(v) ? v : v ? [v] : []
  const out: Array<{ name: string; url: string }> = []
  for (const a of list.slice(0, 10)) {
    const url = typeof a === 'string' ? a : a && typeof a === 'object' ? String((a as any).url ?? (a as any).downloadUrl ?? (a as any).download_url ?? (a as any).href ?? '') : ''
    if (!SAFE_URL.test(url)) continue
    const name = a && typeof a === 'object' ? String((a as any).name ?? (a as any).fileName ?? (a as any).filename ?? '') : ''
    out.push({ name: (name || decodeURIComponent(url.split('?')[0].split('/').pop() ?? 'Attachment')).slice(0, 120), url: url.slice(0, 2000) })
  }
  return out
}

/** A side for a role value: the map (case-insensitive), else support / agent / admin / staff on the right, others left. */
export function sideOf(role: string | null, sides: Record<string, 'left' | 'right'> | undefined): 'left' | 'right' {
  const v = (role ?? '').toLowerCase()
  for (const [k, side] of Object.entries(sides ?? {})) if (k.toLowerCase() === v) return side
  return /^(support|agent|admin|staff|operator|team|system)$/.test(v) ? 'right' : 'left'
}

/** The record a thread's results path sits in: "data.messages" → "data", "messages" → "" (the whole response). */
export const parentPath = (path: string | null | undefined) => (path ?? '').split('.').slice(0, -1).join('.')

export async function referenceConversation(ctx: ServiceContext, c: ConversationConfig, extra: RefExtra): Promise<Record<string, unknown> | Empty> {
  if (c.mode === 'timeline' && c.sources?.length) return mergedTimeline(ctx, c, extra)
  const leadPath = c.lead?.body_field ? (c.lead.path ?? parentPath(c.results_path)) : null
  const read = await readReferenceSource(ctx, c, extra, { cap: Math.min(c.limit ?? 200, 500), ...(leadPath !== null ? { alsoPaths: [leadPath] } : {}) })
  if ('type' in read) return read
  // "My side" from a value (a page filter, the viewer, a variable): resolved like a reference input.
  let self: string | null = null
  if (c.self_value) {
    const { resolveReferenceInputs } = await import('@/lib/apps/reference-source')
    let email: string | null = null
    if (c.self_value.includes('me_email') && ctx.actorId) {
      const { data: u } = await (ctx.supabase as any).from('users').select('email').eq('id', ctx.actorId).maybeSingle()
      email = u?.email ?? null
    }
    const { normaliseReferenceInputs } = await import('@/lib/apps/reference-source')
    const mapped = normaliseReferenceInputs({ self: c.self_value }) as Record<string, string>
    self = resolveReferenceInputs(mapped, ['self'], { userId: ctx.actorId ?? null, email, filters: extra.filters }).self?.trim().toLowerCase() || null
  }
  const selfField = c.self_field || c.sender_field || null
  const { htmlToText } = await import('@/lib/html-sanitize')
  const records = c.order === 'desc' ? [...read.records].reverse() : read.records
  const items = records.map((r, i) => {
    const raw = c.body_field ? pickPath(r, c.body_field) : (r.body ?? r.message ?? r.text ?? r.content)
    const bodyText = typeof raw === 'string' ? raw : displayText(raw) ?? ''
    const body = (c.html !== false ? htmlToText(bodyText) : bodyText).slice(0, 8000)
    const role = displayText(c.role_field ? pickPath(r, c.role_field) : (r.senderType ?? r.role ?? r.sender_type))
    const at = pickPath(r, c.time_field || 'createdAt') ?? r.timestamp ?? r.created_at
    const icon = displayText(c.icon_field ? pickPath(r, c.icon_field) : r.type)
    const rawTitle = displayText(c.title_field ? pickPath(r, c.title_field) : (r.title ?? r.action ?? r.type))?.slice(0, 200) ?? null
    const toneKey = c.tone_field ? displayText(pickPath(r, c.tone_field)) : (c.icon_field ? icon : rawTitle)
    return {
      id: recordId(r, String(i)),
      sender: displayText(c.sender_field ? pickPath(r, c.sender_field) : (r.senderName ?? r.sender ?? r.author ?? r.from))?.slice(0, 120) ?? null,
      role, side: self !== null ? ((displayText(selfField ? pickPath(r, selfField) : (r.senderId ?? r.sender_id ?? r.from)) ?? '').trim().toLowerCase() === self ? 'right' : 'left') : sideOf(role, c.sides),
      at: safeValue(at),
      body,
      attachments: attachmentsOf(c.attachments_field ? pickPath(r, c.attachments_field) : r.attachments),
      // Timeline titles read as words: title_labels / labels, else snake_case humanised (a chat keeps its titles as they are).
      title: c.mode === 'timeline' ? timelineTitle(rawTitle, { labels: titleLabelsOf(c), humanise: c.humanise })?.slice(0, 200) ?? null : rawTitle,
      icon: lookupValue(c.icons, icon) ?? (c.mode === 'timeline' ? guessTimelineIcon(c.icon_field ? icon : (icon ?? rawTitle)) : null),
      tone: c.mode === 'timeline' ? timelineTone(c.tones, toneKey, c.tone) : null,
      details: c.details_field ? (displayText(pickPath(r, c.details_field)) ?? '').slice(0, 2000) || null : null,
    }
  })
  // The opening message: from the record the thread belongs to (a ticket's description), first.
  const leadRec = leadPath !== null ? read.extras?.[leadPath] : null
  if (c.lead?.body_field && leadRec && typeof leadRec === 'object' && !Array.isArray(leadRec)) {
    const L = c.lead
    const raw = pickPath(leadRec as Record<string, unknown>, L.body_field)
    const text = typeof raw === 'string' ? raw : displayText(raw) ?? ''
    if (text.trim()) {
      const role = L.role ?? null
      const sender = displayText(L.sender_field ? pickPath(leadRec as Record<string, unknown>, L.sender_field) : null)?.slice(0, 120) ?? null
      items.unshift({
        id: '__lead', sender, role, side: L.side ?? (self !== null && sender && sender.trim().toLowerCase() === self ? 'right' : sideOf(role, c.sides)),
        at: safeValue(L.time_field ? pickPath(leadRec as Record<string, unknown>, L.time_field) : null),
        body: (c.html !== false ? htmlToText(text) : text).slice(0, 8000), attachments: [], title: null, icon: null, tone: null, details: null,
      })
    }
  }
  return { type: 'conversation', mode: c.mode ?? 'chat', ...(c.mode === 'timeline' ? { group_by_date: !!c.group_by_date } : {}), items, truncated: read.truncated, name: read.name }
}

/* ── Composer preview ────────────────────────────────────────────────── */

export interface ComposerConfig {
  preview?: (ReferenceSourceConfig & { kind?: 'html' | 'text' | 'push' | 'sms'; html_field?: string | null; text_field?: string | null; subject_field?: string | null; title_field?: string | null; body_field?: string | null }) | null
}

/**
 * A composer's preview: its reference read through the shared path (the
 * viewer's access, declared inputs filled from the draft's variables —
 * {{var.<name>}} — the shared cache), then the record's html / text /
 * subject / title / body fields. HTML is capped here and cleaned again in
 * the browser's sandboxed frame; text fields are plain text.
 */
export async function composerPreview(ctx: ServiceContext, c: ComposerConfig, extra: RefExtra): Promise<Record<string, unknown> | Empty> {
  const p = c.preview
  if (!p?.reference_id) return { type: 'composer', preview: null, name: null, cached: false }
  // The draft's values (var.<name> → up to 20,000 characters) fill {{var.<name>}} inputs; page filters as usual.
  const draft = Object.fromEntries(Object.entries((extra.params as { draft?: Record<string, string> }).draft ?? {}).filter(([k, v]) => /^(var|param)\.[A-Za-z_][A-Za-z0-9_]{0,39}$/.test(k) && typeof v === 'string').slice(0, 20))
  const read = await readReferenceSource(ctx, p, { ...extra, filters: { ...extra.filters, ...draft } as never }, { cap: 1, what: 'composer previews only read', inputMax: 20_000 })
  if ('type' in read) return { type: 'composer', preview: null, name: null, cached: false, reason: read.reason }
  const r = (read.single ?? read.records[0] ?? null) as Record<string, unknown> | null
  const str = (k: string | null | undefined, max: number) => {
    if (!r || !k) return null
    const v = pickPath(r, k)
    return v === null || v === undefined ? null : (typeof v === 'string' ? v : displayText(v) ?? '').slice(0, max)
  }
  const { HTML_PREVIEW_MAX } = await import('@/lib/apps/html-preview')
  const kind = p.kind ?? 'html'
  const htmlField = p.html_field ?? (kind === 'html' ? 'html' : null)
  const preview = { kind, html: str(htmlField, HTML_PREVIEW_MAX), text: str(p.text_field, 20_000), subject: str(p.subject_field, 500), title: str(p.title_field, 300), body: str(p.body_field, 4000) }
  // The reference answered but nothing to show: say why instead of an empty frame.
  if (!r) return { type: 'composer', preview: null, name: read.name, cached: read.cached, reason: `“${read.name ?? 'The API reference'}” returned nothing to preview${p.results_path ? ` at “${p.results_path}”` : ''}.` }
  if (!preview.html && !preview.text && !preview.body && !preview.title && !preview.subject) {
    const wanted = [htmlField, p.text_field, p.body_field, p.title_field, p.subject_field].filter(Boolean).join(', ') || 'html'
    const has = Object.keys(r).slice(0, 12).join(', ')
    return { type: 'composer', preview: null, name: read.name, cached: read.cached, reason: `“${read.name ?? 'The API reference'}” answered, but its response has no ${wanted} field${has ? ` (it has: ${has})` : ''} — set the preview's field names in the widget settings.` }
  }
  return { type: 'composer', name: read.name, cached: read.cached, preview }
}
