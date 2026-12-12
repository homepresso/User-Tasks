/**
 * Results as tables (R2): the pure model behind <ResultView> — any reference,
 * object or workflow value shown as rows and columns by default, with JSON one
 * click away — and behind the shared level / column picker (new reference
 * wizard, object builder, app rules' "Keep part of it").
 *
 *  - resultTable: a value → a table. A list of records → rows; an object → the
 *    most likely list of records inside it (detectRowArrays), every other list
 *    offered as a "Rows from" choice, else the object as one record (Field |
 *    Value); a primitive → one cell. Nested objects are flattened one level
 *    (`owner.name`); deeper objects and lists stay as values (chips).
 *  - levelOptions / levelFields: the levels of a sample a designer can pick
 *    (lists and objects, with counts) and the fields inside one.
 *  - columnNameFor / defaultColumns: output names from paths, unique.
 *  - pagingSummary: what a response says about further pages, so a chosen
 *    level never truncates silently.
 *
 * Pure and isomorphic (built on lib/data-sources/api-rows helpers).
 */

import { inferSchema, splitPath, valueAtPath, type SchemaNode } from '@/lib/response-schema'
import { collectionAt, collectionItemFields, pagingHints, type PagingHint } from '@/lib/response-collections'
import { detectRowArrays, inferColumnType, rowFieldOrder } from '@/lib/data-sources/api-rows'
import type { DataTableColumnType } from '@/lib/forms/data-table'

export const RESULT_LIMITS = {
  /** Rows a table shows (the rest: "Showing 100 of N"). */
  rows: 100,
  /** Columns a table shows. */
  columns: 60,
  /** Rows scanned for columns and types. */
  scan: 200,
  /** Levels offered by the level picker. */
  levels: 40,
  /** Fields offered by the column picker for one level. */
  fields: 120,
} as const

export type ResultTableMode = 'rows' | 'record' | 'value' | 'empty'

export interface ResultColumn {
  /** Path inside one row (`owner.name`); read with resultCell. */
  key: string
  /** Header text: the key itself (results are data, not a designed table). */
  label: string
  type: DataTableColumnType
  /** Nested-by-source rows (`{ customers: {…}, orders: {…} }`): the top-level key, for grouped headers. */
  group?: string
}

export interface ResultLevel {
  /** Collection path ('' = the whole value). */
  path: string
  /** A list of records, a list of values, or one object. */
  kind: 'records' | 'values' | 'object'
  count?: number
  /** Inside a record of another list (`orders[].lines`). */
  nested: boolean
  label: string
}

export interface ResultTable {
  mode: ResultTableMode
  /** The level the rows come from ('' = the value itself; null when not a rows table). */
  rowsPath: string | null
  /** Every list the value holds (for a "Rows from" choice), most likely first. */
  levels: ResultLevel[]
  columns: ResultColumn[]
  /** Rows shown (at most `maxRows`); in record mode `{ field, value }` rows. */
  rows: Array<Record<string, unknown>>
  /** Rows at the level before the display cap. */
  total: number
  /** More columns than shown. */
  columnsTruncated: boolean
  /** Paging keys next to the rows (`next`, `total`, `has_more` …) when the rows are inside a wrapper. */
  paging: PagingHint[]
  /** A primitive value (value mode). */
  value?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A cell of a row: an own key wins (flattened `owner.name` may be a real key), else the path. */
export function resultCell(row: Record<string, unknown> | null | undefined, key: string): unknown {
  if (!row) return undefined
  if (Object.prototype.hasOwnProperty.call(row, key)) return row[key]
  return valueAtPath(row, key)
}

/** Short text for a cell: '—' for empty, a summary for lists and objects. */
export function resultCellText(value: unknown, max = 200): string {
  if (value === undefined || value === null || value === '') return '—'
  if (Array.isArray(value)) return `[…] ${value.length} ${value.length === 1 ? 'item' : 'items'}`
  if (isRecord(value)) {
    const n = Object.keys(value).length
    return `{…} ${n} ${n === 1 ? 'field' : 'fields'}`
  }
  const text = typeof value === 'string' ? value : String(value)
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** Is a cell a list or object (shown as a chip that opens it)? */
export function isNestedCell(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : isRecord(value) && Object.keys(value).length > 0
}

/** Column keys of rows: one level of nested objects flattened (`owner.name`), in first-seen order. */
function rowKeys(rows: Array<Record<string, unknown>>, order: string[]): { keys: string[]; groups: Map<string, string> } {
  const seen = new Map<string, number>()
  const groups = new Map<string, string>()
  const add = (k: string) => { if (!seen.has(k)) seen.set(k, seen.size) }
  // Top-level keys whose values are objects (or null) in every scanned row: nested-by-source rows.
  const scanned = rows.slice(0, RESULT_LIMITS.scan)
  const objectKeys = new Set<string>()
  const scalarKeys = new Set<string>()
  for (const row of scanned) {
    for (const [k, v] of Object.entries(row)) {
      if (isRecord(v)) objectKeys.add(k)
      else if (v !== null && v !== undefined) scalarKeys.add(k)
    }
  }
  for (const row of scanned) {
    for (const [k, v] of Object.entries(row)) {
      if (objectKeys.has(k) && !scalarKeys.has(k)) {
        if (isRecord(v)) {
          const inner = Object.keys(v)
          if (!inner.length) add(k)
          for (const ik of inner) { add(`${k}.${ik}`); groups.set(`${k}.${ik}`, k) }
        }
        continue
      }
      add(k)
    }
  }
  // Keys that only ever held null: still a column.
  for (const k of objectKeys) if (![...seen.keys()].some((s) => s === k || s.startsWith(`${k}.`))) add(k)
  const rank = new Map(order.map((k, i) => [k, i]))
  const keys = [...seen.keys()].sort((a, b) => (rank.get(a) ?? 1e6 + seen.get(a)!) - (rank.get(b) ?? 1e6 + seen.get(b)!))
  return { keys, groups }
}

function levelLabel(path: string, kind: ResultLevel['kind'], count: number | undefined): string {
  const where = path || 'the whole response'
  if (kind === 'object') return `${where} · one record`
  return `${where}${count !== undefined ? ` · ${count} ${kind === 'records' ? (count === 1 ? 'row' : 'rows') : (count === 1 ? 'value' : 'values')}` : ''}`
}

/** Lists in a value (most likely first) as levels. */
function listLevels(root: SchemaNode, value: unknown): ResultLevel[] {
  return detectRowArrays(root, value).candidates.slice(0, RESULT_LIMITS.levels).map((c) => {
    const kind = c.objectItems ? 'records' as const : 'values' as const
    const count = c.count ?? (c.nested ? collectionAt(value, c.path).length : undefined)
    return { path: c.path, kind, ...(count !== undefined ? { count } : {}), nested: c.nested, label: levelLabel(c.path, kind, count) }
  })
}

/**
 * A value as a table. `rowsPath` picks the level (undefined = automatic, ''
 * = the value itself: an object is then one record).
 */
export function resultTable(value: unknown, options: { rowsPath?: string | null; maxRows?: number } = {}): ResultTable {
  const maxRows = Math.max(1, options.maxRows ?? RESULT_LIMITS.rows)
  const empty = (mode: ResultTableMode, extra: Partial<ResultTable> = {}): ResultTable => ({ mode, rowsPath: null, levels: [], columns: [], rows: [], total: 0, columnsTruncated: false, paging: [], ...extra })
  if (value === undefined || value === null || value === '') return empty('empty')
  if (typeof value !== 'object') return empty('value', { value })

  const root = inferSchema(value)
  const levels = Array.isArray(value) ? [] : listLevels(root, value)
  let path: string | null
  if (Array.isArray(value)) path = ''
  else if (options.rowsPath !== undefined && options.rowsPath !== null) path = options.rowsPath
  else {
    // Automatic: the best list of records outside other lists; a lone record otherwise.
    const best = levels.find((l) => l.kind === 'records' && !l.nested)
    path = best ? best.path : ''
  }

  const at = path ? valueAtPath(value, path.replace(/\[\]$/, '')) : value
  if (!Array.isArray(value) && path && !path.includes('[]') && isRecord(at)) {
    // An object level: one record.
    return { ...recordTable(at), levels, rowsPath: path, paging: [] }
  }
  if (!Array.isArray(value) && !path) return { ...recordTable(value as Record<string, unknown>), levels, rowsPath: '' }

  const items = Array.isArray(value) ? value : collectionAt(value, path)
  const records = items.map((item) => (isRecord(item) ? item : { value: item }))
  const order = rowFieldOrder(root, path)
  const { keys, groups } = rowKeys(records, order)
  const shownKeys = keys.slice(0, RESULT_LIMITS.columns)
  const columns: ResultColumn[] = shownKeys.map((key) => {
    const values = records.slice(0, RESULT_LIMITS.scan).map((r) => resultCell(r, key))
    const scalar = values.filter((v) => v === null || v === undefined || typeof v !== 'object')
    const { type } = scalar.length === values.length ? inferColumnType(key, values) : { type: 'text' as DataTableColumnType }
    return { key, label: key, type, ...(groups.has(key) ? { group: groups.get(key) } : {}) }
  })
  const paging = path && !Array.isArray(value) && !path.includes('[]') ? pagingHints(parentSchema(root, path)) : []
  return {
    mode: 'rows', rowsPath: path, levels, columns, rows: records.slice(0, maxRows), total: records.length,
    columnsTruncated: keys.length > shownKeys.length, paging,
  }
}

/** The model of the object that holds a list (paging keys sit next to it: `{ items, next }`, `{ data: { items, total } }`). */
function parentSchema(root: SchemaNode, path: string): SchemaNode | null {
  const segs = splitPath(path)
  segs.pop()
  let node: SchemaNode | null = root
  for (const s of segs) {
    if (!node || node.type !== 'object') return null
    node = node.fields?.find((f) => f.name === s) ?? null
  }
  return node
}

function recordTable(record: Record<string, unknown>): ResultTable {
  const rows: Array<Record<string, unknown>> = []
  for (const [k, v] of Object.entries(record)) {
    if (isRecord(v) && Object.keys(v).length && Object.keys(v).length <= 12 && Object.values(v).every((x) => !isRecord(x) && !Array.isArray(x))) {
      for (const [ik, iv] of Object.entries(v)) rows.push({ field: `${k}.${ik}`, value: iv })
    } else rows.push({ field: k, value: v })
  }
  return {
    mode: 'record', rowsPath: '', levels: [],
    columns: [{ key: 'field', label: 'Field', type: 'text' }, { key: 'value', label: 'Value', type: 'text' }],
    rows: rows.slice(0, RESULT_LIMITS.rows * 2), total: rows.length, columnsTruncated: false, paging: pagingHints(inferSchema(record)),
  }
}

/* ── Levels and columns (the shared picker) ───────────────────────────── */

/**
 * The levels of a sample a designer can pick: the whole value, every list
 * (records first) and the objects on the way (`data`, `data.user`). Lists
 * inside list items (`orders[].lines`) flatten.
 */
export function levelOptions(sample: unknown): ResultLevel[] {
  if (sample === undefined || sample === null || typeof sample !== 'object') return []
  const root = inferSchema(sample)
  const lists = Array.isArray(sample) ? [] : listLevels(root, sample)
  const out: ResultLevel[] = [{
    path: '', kind: Array.isArray(sample) ? (sample.some(isRecord) ? 'records' : 'values') : 'object',
    ...(Array.isArray(sample) ? { count: sample.length } : {}), nested: false,
    label: Array.isArray(sample) ? levelLabel('', sample.some(isRecord) ? 'records' : 'values', sample.length) : 'the whole response · one record',
  }]
  out.push(...lists.filter((l) => l.path !== ''))
  // Objects (not inside lists), a few levels down.
  const objects: ResultLevel[] = []
  const walk = (node: SchemaNode, prefix: string, depth: number) => {
    if (depth > 3 || node.type !== 'object') return
    for (const f of node.fields ?? []) {
      const p = prefix ? `${prefix}.${f.name}` : f.name
      if (f.type === 'object' && (f.fields ?? []).length) {
        objects.push({ path: p, kind: 'object', nested: false, label: levelLabel(p, 'object', undefined) })
        walk(f, p, depth + 1)
      }
    }
  }
  if (!Array.isArray(sample)) walk(root, '', 0)
  out.push(...objects)
  return out.slice(0, RESULT_LIMITS.levels)
}

/** The most likely level of a sample: the best list of records, else the whole value. */
export function suggestLevel(sample: unknown): string {
  if (Array.isArray(sample) || sample === null || typeof sample !== 'object') return ''
  const levels = listLevels(inferSchema(sample), sample).filter((l) => l.kind === 'records' && !l.nested)
  // Connector actions that return flat `rows` next to their raw items (Firebase: documents + rows) mean rows.
  return (levels.find((l) => l.path === 'rows') ?? levels[0])?.path ?? ''
}

export interface LevelField {
  /** Path inside one row (`owner.name`). */
  path: string
  type: SchemaNode['type']
  example?: unknown
  /** Nesting level (0 = top-level field of a row). */
  depth: number
}

/** The fields of one row at a level (nested objects up to 3 levels; containers left out). */
export function levelFields(sample: unknown, level: string | null | undefined): LevelField[] {
  if (sample === undefined || sample === null) return []
  const at = level ? valueAtPath(sample, level.replace(/\[\]$/, '')) : sample
  const items = level && level.includes('[]') ? collectionAt(sample, level) : Array.isArray(at) ? at : isRecord(at) ? [at] : []
  const records = items.filter(isRecord).slice(0, 50)
  if (!records.length) return []
  // One model over several items, so fields only some rows carry still show.
  const schema = inferSchema(records)
  const item = schema.type === 'array' ? schema.items : null
  return collectionItemFields(item, 3).filter((f) => !f.container).slice(0, RESULT_LIMITS.fields).map((f) => ({
    path: f.path, type: f.type, depth: f.level, ...(f.example !== undefined ? { example: f.example } : {}),
  }))
}

/** A column name from a path ("customer.name" → "name", taken: "customer_name"). */
export function columnNameFor(path: string, taken: readonly string[]): string {
  const segs = path.replace(/\[\d*\]/g, '').split('.').filter(Boolean)
  let name = (segs[segs.length - 1] ?? 'value').replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1').slice(0, 40) || 'value'
  if (taken.includes(name)) name = segs.join('_').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 40)
  let n = 2
  const base = name
  while (taken.includes(name)) name = `${base.slice(0, 37)}_${n++}`
  return name
}

export interface PickedColumn {
  /** Group (an object source's alias) — absent for a single source. */
  group?: string
  /** Path inside one row of the group. */
  path: string
  /** Output name. */
  name: string
  type?: string
}

/** The first `n` fields as columns, with unique names. */
export function defaultColumns(fields: ReadonlyArray<Pick<LevelField, 'path' | 'type'>>, n = 8): PickedColumn[] {
  const out: PickedColumn[] = []
  for (const f of fields.slice(0, n)) out.push({ path: f.path, name: columnNameFor(f.path, out.map((c) => c.name)), ...(f.type && f.type !== 'any' && f.type !== 'null' ? { type: f.type } : {}) })
  return out
}

export interface PagingSummary {
  /** The response pages (a next link, cursor or has_more flag). */
  pages: boolean
  /** A total next to the rows. */
  total: PagingHint | null
  /** A next-page link (followable by the executor's `next_link`). */
  nextLink: PagingHint | null
  cursor: PagingHint | null
  hasMore: PagingHint | null
  hints: PagingHint[]
}

/** What a sample says about further pages (paging keys at the top level and one object down). */
export function pagingSummary(sample: unknown): PagingSummary {
  const hints = sample && typeof sample === 'object' && !Array.isArray(sample) ? pagingHints(inferSchema(sample)) : []
  const find = (kind: PagingHint['kind']) => hints.find((h) => h.kind === kind) ?? null
  const nextLink = find('next_link')
  const cursor = find('cursor')
  const hasMore = find('has_more')
  return { pages: Boolean(nextLink || cursor || hasMore), total: find('total'), nextLink, cursor, hasMore, hints }
}
