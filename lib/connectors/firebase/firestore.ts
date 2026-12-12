/* eslint-disable @typescript-eslint/no-explicit-any -- Firestore REST JSON is free-form */
import { fromFirestoreValue, toFirestoreFields, toFirestoreValue, type FirestoreValue, type ToFirestoreOptions } from '../firestore-values'

/**
 * Firestore request builders for the firebase connector (pure, no I/O):
 *
 *  - Paths: collection / document paths checked (no empty, "." or ".."
 *    segments; documents have an even number of segments), field paths
 *    backtick-quoted where Firestore needs it.
 *  - buildStructuredQuery: plain JSON (collection, where, order_by, limit,
 *    start_after …) → a REST structuredQuery with typed values.
 *  - buildWrites: plain operations (set / merge / update / create / delete,
 *    with $serverTimestamp, $increment, $arrayUnion, $arrayRemove, $maximum,
 *    $minimum and $delete field sentinels and preconditions) → commit writes.
 *  - Cursor paging: the cursor after the last document of a page.
 *  - Aggregations: count / sum / avg specs → structuredAggregationQuery, and
 *    the answer back as plain numbers.
 */

export class FirestoreInputError extends Error {
  readonly code = 'INVALID_INPUT'
  readonly status = 400
  constructor(message: string) {
    super(message)
    this.name = 'FirestoreInputError'
  }
}

export const MAX_BATCH_WRITES = 500
export const MAX_BATCH_GET = 300
export const DEFAULT_QUERY_PAGE = 300
export const DEFAULT_MAX_PAGES = 10
export const HARD_MAX_PAGES = 50
export const HARD_MAX_DOCUMENTS = 5_000

// ─── Paths ────────────────────────────────────────────────────────────────

function segments(path: unknown, what: string): string[] {
  const raw = String(path ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (!raw) throw new FirestoreInputError(`${what} is required.`)
  const parts = raw.split('/')
  for (const p of parts) {
    if (!p) throw new FirestoreInputError(`${what} "${raw}" has an empty segment (//).`)
    if (p === '.' || p === '..') throw new FirestoreInputError(`${what} "${raw}" has a relative path segment.`)
    if (p.length > 1500) throw new FirestoreInputError(`${what} has a segment longer than 1500 characters.`)
  }
  return parts
}

/** A document path (users/alice, companies/acme/orders/o1): even number of segments. */
export function documentPath(path: unknown, what = 'Document path'): string {
  const parts = segments(path, what)
  if (parts.length % 2 !== 0) throw new FirestoreInputError(`${what} "${parts.join('/')}" names a collection; a document path has an even number of segments (collection/document).`)
  return parts.join('/')
}

/** A collection path (users, companies/acme/orders): odd number of segments. */
export function collectionPath(path: unknown, what = 'Collection path'): string {
  const parts = segments(path, what)
  if (parts.length % 2 !== 1) throw new FirestoreInputError(`${what} "${parts.join('/')}" names a document; a collection path has an odd number of segments.`)
  return parts.join('/')
}

/** Optional parent document path ('' = the database root). */
export function parentPath(path: unknown): string {
  const raw = String(path ?? '').trim().replace(/^\/+|\/+$/g, '')
  return raw ? documentPath(raw, 'Parent document path') : ''
}

/** URL-encode each segment of a checked path. */
export function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

const SIMPLE_FIELD = /^[A-Za-z_][A-Za-z0-9_]*$/

/** One field path segment, backtick-quoted when it is not a simple name. */
export function quoteSegment(segment: string): string {
  if (SIMPLE_FIELD.test(segment)) return segment
  return `\`${segment.replace(/\\/g, '\\\\').replace(/`/g, '\\`')}\``
}

/**
 * A field path as typed ("address.city", "__name__", or already quoted
 * "`first name`") → the Firestore field path. Dots separate segments unless
 * inside backticks.
 */
export function fieldPath(path: unknown): string {
  const raw = String(path ?? '').trim()
  if (!raw) throw new FirestoreInputError('A field path is empty.')
  if (raw === '__name__') return raw
  const out: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '`') { quoted = !quoted; continue }
    if (ch === '\\' && quoted && i + 1 < raw.length) { current += raw[++i]; continue }
    if (ch === '.' && !quoted) {
      if (!current) throw new FirestoreInputError(`Field path "${raw}" has an empty segment.`)
      out.push(current)
      current = ''
      continue
    }
    current += ch
  }
  if (quoted) throw new FirestoreInputError(`Field path "${raw}" has an unclosed backtick.`)
  if (!current) throw new FirestoreInputError(`Field path "${raw}" has an empty segment.`)
  out.push(current)
  return out.map(quoteSegment).join('.')
}

/** Field path from segments that are already split (keys of a nested object). */
export function fieldPathFromSegments(parts: string[]): string {
  return parts.map(quoteSegment).join('.')
}

// ─── Structured queries ───────────────────────────────────────────────────

const FIELD_OPS: Record<string, string> = {
  '==': 'EQUAL', '=': 'EQUAL', eq: 'EQUAL', equal: 'EQUAL',
  '!=': 'NOT_EQUAL', '<>': 'NOT_EQUAL', ne: 'NOT_EQUAL', not_equal: 'NOT_EQUAL',
  '<': 'LESS_THAN', lt: 'LESS_THAN', less_than: 'LESS_THAN',
  '<=': 'LESS_THAN_OR_EQUAL', lte: 'LESS_THAN_OR_EQUAL', less_than_or_equal: 'LESS_THAN_OR_EQUAL',
  '>': 'GREATER_THAN', gt: 'GREATER_THAN', greater_than: 'GREATER_THAN',
  '>=': 'GREATER_THAN_OR_EQUAL', gte: 'GREATER_THAN_OR_EQUAL', greater_than_or_equal: 'GREATER_THAN_OR_EQUAL',
  'array-contains': 'ARRAY_CONTAINS', array_contains: 'ARRAY_CONTAINS',
  in: 'IN',
  'not-in': 'NOT_IN', not_in: 'NOT_IN',
  'array-contains-any': 'ARRAY_CONTAINS_ANY', array_contains_any: 'ARRAY_CONTAINS_ANY',
}
const INEQUALITY = new Set(['LESS_THAN', 'LESS_THAN_OR_EQUAL', 'GREATER_THAN', 'GREATER_THAN_OR_EQUAL', 'NOT_EQUAL', 'NOT_IN'])

export interface WhereClause { field: string; op?: string; value?: unknown }
export interface OrderClause { field: string; direction?: string }

export interface PlainQuery {
  /** Collection id (or path relative to parent) to query. */
  collection: string
  /** Query every collection with this id at any depth (collection group). */
  all_descendants?: boolean
  where?: Array<WhereClause | { or: any[] } | { and: any[] }> | Record<string, unknown> | { or: any[] } | { and: any[] }
  order_by?: OrderClause[] | string | string[]
  limit?: number
  offset?: number
  select?: string[] | string
  start_at?: unknown[]
  start_after?: unknown[]
  end_at?: unknown[]
  end_before?: unknown[]
}

function opOf(op: unknown): string {
  const key = String(op ?? '==').trim().toLowerCase()
  const mapped = FIELD_OPS[key] ?? FIELD_OPS[String(op ?? '').trim()] ?? (Object.values(FIELD_OPS).includes(String(op).toUpperCase()) ? String(op).toUpperCase() : null)
  if (!mapped) throw new FirestoreInputError(`Unknown where operator "${String(op)}". Use ==, !=, <, <=, >, >=, array-contains, array-contains-any, in or not-in.`)
  return mapped
}

function oneFilter(clause: any, opts: ToFirestoreOptions): any {
  if (clause && typeof clause === 'object' && !Array.isArray(clause)) {
    if (Array.isArray(clause.or)) return composite('OR', clause.or, opts)
    if (Array.isArray(clause.and)) return composite('AND', clause.and, opts)
  }
  if (!clause || typeof clause !== 'object' || typeof clause.field !== 'string') {
    throw new FirestoreInputError('Each where clause needs a field, an op and a value: {"field": "status", "op": "==", "value": "open"}.')
  }
  const field = { fieldPath: fieldPath(clause.field) }
  const op = opOf(clause.op)
  const value = clause.value
  // Firestore: == null / != null and NaN are unary filters.
  if ((op === 'EQUAL' || op === 'NOT_EQUAL') && (value === null || (typeof value === 'number' && Number.isNaN(value)))) {
    const isNull = value === null
    return { unaryFilter: { field, op: op === 'EQUAL' ? (isNull ? 'IS_NULL' : 'IS_NAN') : (isNull ? 'IS_NOT_NULL' : 'IS_NOT_NAN') } }
  }
  if (['IN', 'NOT_IN', 'ARRAY_CONTAINS_ANY'].includes(op)) {
    if (!Array.isArray(value) || value.length === 0) throw new FirestoreInputError(`The "${clause.op}" operator needs a non-empty array value.`)
    if (value.length > 30) throw new FirestoreInputError(`The "${clause.op}" operator takes at most 30 values.`)
  }
  return { fieldFilter: { field, op, value: fieldValue(field.fieldPath, value, opts) } }
}

/** __name__ compares with document references: accept plain paths there. */
function fieldValue(path: string, value: unknown, opts: ToFirestoreOptions): FirestoreValue {
  if (path === '__name__') {
    const asRef = (v: unknown) => (typeof v === 'string' ? toFirestoreValue({ $reference: v }, opts) : toFirestoreValue(v, opts))
    return Array.isArray(value) ? { arrayValue: { values: value.map(asRef) } } : asRef(value)
  }
  return toFirestoreValue(value, opts)
}

function composite(op: 'AND' | 'OR', clauses: any[], opts: ToFirestoreOptions): any {
  if (!clauses.length) throw new FirestoreInputError(`An "${op.toLowerCase()}" filter needs at least one clause.`)
  const filters = clauses.map((c) => oneFilter(c, opts))
  return filters.length === 1 && op === 'AND' ? filters[0] : { compositeFilter: { op, filters } }
}

/** where as given → a list of clauses (object shorthand {"status": "open"} = equality). */
function whereClauses(where: PlainQuery['where']): any[] {
  if (where === undefined || where === null || where === '' as unknown) return []
  if (Array.isArray(where)) return where
  if (typeof where === 'object') {
    if (Array.isArray((where as any).or) || Array.isArray((where as any).and)) return [where]
    if (typeof (where as any).field === 'string') return [where]
    return Object.entries(where).map(([field, value]) => ({ field, op: '==', value }))
  }
  throw new FirestoreInputError('where must be a list of clauses or an object of field: value.')
}

export function buildFilter(where: PlainQuery['where'], opts: ToFirestoreOptions = {}): any | undefined {
  const clauses = whereClauses(where)
  if (!clauses.length) return undefined
  return composite('AND', clauses, opts)
}

const ORDER_HINT = 'order_by is "field", "field desc", "a, b desc", {"field": "createdAt", "direction": "desc"}, {"createdAt": "desc"} or a list of those.'

/**
 * Sort clauses from every way people write them: "field desc" text (comma
 * separated), one {"field", "direction"} object, a {"<field>": "asc"|"desc"}
 * map, or a list of any of these. Anything else is an error, never a sort
 * on "[object Object]" that silently matches nothing.
 */
export function orderClauses(order: PlainQuery['order_by'] | Record<string, unknown>): OrderClause[] {
  if (order === undefined || order === null || order === '') return []
  const one = (o: any): OrderClause[] => {
    if (typeof o === 'string') {
      return o.split(',').map((part) => part.trim()).filter(Boolean).map((part) => {
        const [field, dir] = part.split(/\s+/)
        return { field, direction: dir }
      })
    }
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      if (typeof o.field === 'string') return [{ field: o.field, direction: o.direction ?? o.dir ?? o.order }]
      const entries = Object.entries(o)
      if (entries.length && entries.every(([, d]) => typeof d === 'string' && /^(asc|desc)/i.test(d))) {
        return entries.map(([field, d]) => ({ field, direction: String(d) }))
      }
    }
    throw new FirestoreInputError(ORDER_HINT)
  }
  const list = Array.isArray(order) ? order : [order]
  const out = list.flatMap(one).filter((o) => o.field)
  for (const o of out) {
    if (o.direction !== undefined && o.direction !== null && o.direction !== '' && !/^(asc|desc)/i.test(String(o.direction))) throw new FirestoreInputError(`order_by direction "${o.direction}" for ${o.field}: use asc or desc. ${ORDER_HINT}`)
  }
  return out
}

/** order_by as the "field desc, other" text the Firestore REST list call takes. */
export function orderByText(order: unknown): string {
  return orderClauses(order as PlainQuery['order_by']).map((o) => (/^desc/i.test(String(o.direction ?? '')) ? `${o.field} desc` : o.field)).join(', ')
}

function direction(d: unknown): 'ASCENDING' | 'DESCENDING' {
  return /^desc/i.test(String(d ?? '')) ? 'DESCENDING' : 'ASCENDING'
}

function cursor(values: unknown, before: boolean, opts: ToFirestoreOptions, orderFields: string[]): any {
  if (values === undefined || values === null || values === '') return undefined
  const list = Array.isArray(values) ? values : [values]
  if (!list.length) return undefined
  return { values: list.map((v, i) => fieldValue(orderFields[i] ?? '', v, opts)), before }
}

/** Fields that have an inequality filter (Firestore orders by them first). */
function inequalityFields(filter: any, out: string[] = []): string[] {
  if (!filter) return out
  if (filter.fieldFilter && INEQUALITY.has(filter.fieldFilter.op)) out.push(filter.fieldFilter.field.fieldPath)
  if (filter.unaryFilter && /NOT/.test(filter.unaryFilter.op)) out.push(filter.unaryFilter.field.fieldPath)
  for (const f of filter.compositeFilter?.filters ?? []) inequalityFields(f, out)
  return out
}

/**
 * Plain query JSON → { structuredQuery }. collection may be a path below the
 * parent (orders, or companies/acme/orders: the last segment is the
 * collection id, the rest is added to the parent).
 */
export function buildStructuredQuery(q: PlainQuery, opts: ToFirestoreOptions & { forPaging?: boolean } = {}): { structuredQuery: any; parentSuffix: string } {
  const coll = collectionPath(q.collection, 'collection')
  const parts = coll.split('/')
  const collectionId = parts.pop()!
  const parentSuffix = parts.join('/')
  if (q.all_descendants && parentSuffix) throw new FirestoreInputError('A collection group query takes a collection id (orders), not a path; put the path in parent_path.')
  const sq: any = { from: [{ collectionId, ...(q.all_descendants ? { allDescendants: true } : {}) }] }
  const filter = buildFilter(q.where, opts)
  if (filter) sq.where = filter
  let orders = orderClauses(q.order_by).map((o) => ({ field: { fieldPath: fieldPath(o.field) }, direction: direction(o.direction) }))
  if (opts.forPaging) {
    // Stable cursors need a total order: the inequality field first (as
    // Firestore would order implicitly), then the document name.
    const ineq = inequalityFields(filter)
    if (ineq.length && !orders.length) orders = [{ field: { fieldPath: ineq[0] }, direction: 'ASCENDING' }]
    if (!orders.some((o) => o.field.fieldPath === '__name__')) {
      orders.push({ field: { fieldPath: '__name__' }, direction: orders.length ? orders[orders.length - 1].direction : 'ASCENDING' })
    }
  }
  if (orders.length) sq.orderBy = orders
  const select = Array.isArray(q.select) ? q.select : typeof q.select === 'string' && q.select.trim() ? q.select.split(',') : []
  if (select.length) sq.select = { fields: select.map((f) => ({ fieldPath: fieldPath(String(f).trim()) })) }
  const orderFields = orders.map((o) => o.field.fieldPath)
  if (q.start_at !== undefined && q.start_after !== undefined) throw new FirestoreInputError('Use start_at or start_after, not both.')
  if (q.end_at !== undefined && q.end_before !== undefined) throw new FirestoreInputError('Use end_at or end_before, not both.')
  const startAt = cursor(q.start_at, true, opts, orderFields) ?? cursor(q.start_after, false, opts, orderFields)
  if (startAt) sq.startAt = startAt
  const endAt = cursor(q.end_at, false, opts, orderFields) ?? cursor(q.end_before, true, opts, orderFields)
  if (endAt) sq.endAt = endAt
  const limit = Math.floor(Number(q.limit))
  if (q.limit !== undefined && q.limit !== null && String(q.limit) !== '') {
    if (!Number.isFinite(limit) || limit < 1) throw new FirestoreInputError('limit must be a positive whole number.')
    sq.limit = limit
  }
  const offset = Math.floor(Number(q.offset))
  if (Number.isFinite(offset) && offset > 0) sq.offset = offset
  return { structuredQuery: sq, parentSuffix }
}

/** The raw typed value at a field path in a REST document (for cursors). */
export function typedValueAt(doc: { name?: string; fields?: Record<string, FirestoreValue> }, path: string): FirestoreValue {
  if (path === '__name__') return { referenceValue: String(doc.name ?? '') }
  const parts = splitFieldPath(path)
  let fields: Record<string, any> | undefined = doc.fields
  let value: any
  for (let i = 0; i < parts.length; i++) {
    value = fields?.[parts[i]]
    if (value === undefined) return { nullValue: null }
    if (i < parts.length - 1) fields = value?.mapValue?.fields
  }
  return value ?? { nullValue: null }
}

/** "a.`b c`.d" → ["a", "b c", "d"]. */
export function splitFieldPath(path: string): string[] {
  const out: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < path.length; i++) {
    const ch = path[i]
    if (ch === '`') { quoted = !quoted; continue }
    if (ch === '\\' && quoted && i + 1 < path.length) { current += path[++i]; continue }
    if (ch === '.' && !quoted) { out.push(current); current = ''; continue }
    current += ch
  }
  out.push(current)
  return out
}

/** The startAt cursor that continues after `last` for a query with these orderBy clauses. */
export function cursorAfter(structuredQuery: any, last: { name?: string; fields?: Record<string, FirestoreValue> }): any {
  const orders: any[] = structuredQuery.orderBy ?? []
  return { values: orders.map((o) => typedValueAt(last, o.field.fieldPath)), before: false }
}

export function maxPagesOf(value: unknown): number {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? Math.min(n, HARD_MAX_PAGES) : DEFAULT_MAX_PAGES
}

export function maxDocumentsOf(value: unknown): number {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? Math.min(n, HARD_MAX_DOCUMENTS) : HARD_MAX_DOCUMENTS
}

// ─── Aggregations ─────────────────────────────────────────────────────────

export interface AggregationSpec { op: 'count' | 'sum' | 'avg'; field?: string; alias?: string; up_to?: number }

export function aggregationSpecs(raw: unknown): AggregationSpec[] {
  let list: any[]
  if (raw === undefined || raw === null || raw === '') list = [{ op: 'count' }]
  else if (Array.isArray(raw)) list = raw
  else if (typeof raw === 'object') list = Object.entries(raw as Record<string, any>).map(([alias, spec]) => (typeof spec === 'string' ? { alias, ...parseAggString(spec) } : { alias, ...spec }))
  else list = String(raw).split(',').map((s) => parseAggString(s))
  if (!list.length) list = [{ op: 'count' }]
  if (list.length > 5) throw new FirestoreInputError('A Firestore aggregation query takes at most 5 aggregations.')
  return list.map((a: any, i: number) => {
    const op = String(a.op ?? a.type ?? '').toLowerCase()
    if (!['count', 'sum', 'avg'].includes(op)) throw new FirestoreInputError(`Aggregation ${i + 1}: op must be count, sum or avg.`)
    if (op !== 'count' && !a.field) throw new FirestoreInputError(`Aggregation ${i + 1}: ${op} needs a field.`)
    const alias = String(a.alias ?? (op === 'count' ? 'count' : `${op}_${String(a.field).replace(/[^A-Za-z0-9_]/g, '_')}`))
    if (!SIMPLE_FIELD.test(alias)) throw new FirestoreInputError(`Aggregation alias "${alias}" must be a simple name (letters, digits, _).`)
    return { op: op as AggregationSpec['op'], ...(a.field ? { field: String(a.field) } : {}), alias, ...(a.up_to ? { up_to: Number(a.up_to) } : {}) }
  })
}

function parseAggString(s: string): { op: string; field?: string } {
  const m = /^\s*(count|sum|avg)\s*(?:\(\s*([^)]*?)\s*\))?\s*$/i.exec(s)
  if (!m) throw new FirestoreInputError(`Aggregation "${s}" should look like count, sum(amount) or avg(rating).`)
  return { op: m[1].toLowerCase(), ...(m[2] ? { field: m[2] } : {}) }
}

export function buildAggregationQuery(structuredQuery: any, specs: AggregationSpec[]): any {
  return {
    structuredAggregationQuery: {
      structuredQuery,
      aggregations: specs.map((a) => ({
        alias: a.alias,
        ...(a.op === 'count' ? { count: a.up_to ? { upTo: String(Math.floor(a.up_to)) } : {} } : { [a.op]: { field: { fieldPath: fieldPath(a.field) } } }),
      })),
    },
  }
}

/** runAggregationQuery answer ([{ result: { aggregateFields } , readTime }]) → plain { alias: number }. */
export function aggregationResult(answer: any): { values: Record<string, unknown>; readTime: string | null } {
  const items = Array.isArray(answer) ? answer : [answer]
  const hit = items.find((i: any) => i?.result?.aggregateFields) ?? items[0] ?? {}
  const values: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(hit?.result?.aggregateFields ?? {})) values[k] = fromFirestoreValue(v as FirestoreValue)
  return { values, readTime: hit?.readTime ?? null }
}

// ─── Writes ───────────────────────────────────────────────────────────────

const SENTINELS = new Set(['$serverTimestamp', '$increment', '$maximum', '$minimum', '$arrayUnion', '$arrayRemove', '$delete'])

function sentinelOf(value: unknown): { kind: string; arg: unknown } | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const keys = Object.keys(value)
  if (keys.length !== 1 || !SENTINELS.has(keys[0])) return null
  return { kind: keys[0], arg: (value as Record<string, unknown>)[keys[0]] }
}

export interface WriteOperation {
  /** set (replace; with merge: only the given fields), update (must exist; only the given fields), create (must not exist), delete. */
  op: 'set' | 'update' | 'create' | 'delete'
  path: string
  data?: Record<string, unknown>
  /** set only: true = merge every given field; a list = merge only these field paths. */
  merge?: boolean | string[]
  precondition?: { exists?: boolean; update_time?: string }
}

/**
 * Split data into plain fields, the update mask (leaf paths for merges, top
 * level keys for update) and field transforms from sentinels.
 */
function splitData(data: Record<string, unknown>, opts: ToFirestoreOptions, deep: boolean): { fields: Record<string, unknown>; mask: string[]; transforms: any[]; deletes: number } {
  const transforms: any[] = []
  const mask: string[] = []
  let deletes = 0
  const walk = (obj: Record<string, unknown>, prefix: string[]): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined) continue
      // Dotted keys in update data address nested fields ("address.city": "Paris").
      const parts = prefix.length === 0 && !deep && key.includes('.') ? splitFieldPath(fieldPath(key)) : [key]
      const pathParts = [...prefix, ...parts]
      const sentinel = sentinelOf(value)
      if (sentinel) {
        const fp = fieldPathFromSegments(pathParts)
        if (sentinel.kind === '$delete') { mask.push(fp); deletes++; continue }
        transforms.push(fieldTransform(fp, sentinel.kind, sentinel.arg, opts))
        continue
      }
      const isMap = value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date) && !Object.keys(value).some((k) => k.startsWith('$'))
      if (deep && isMap && Object.keys(value as object).length > 0) {
        const inner = walk(value as Record<string, unknown>, pathParts)
        if (Object.keys(inner).length) setNested(out, parts, inner)
        continue
      }
      if (prefix.length === 0 && parts.length > 1) {
        setNested(out, parts, value)
      } else out[key] = value
      mask.push(fieldPathFromSegments(pathParts))
    }
    return out
  }
  const fields = walk(data ?? {}, [])
  return { fields: toFirestoreFields(fields, opts), mask, transforms, deletes }
}

function setNested(target: Record<string, unknown>, parts: string[], value: unknown) {
  // Field paths come from workflow data: own properties only, and `__proto__`
  // (a reserved `__…__` name in Firestore anyway) is refused, so a key like
  // "__proto__.x" can never reach Object.prototype (pen test 2026-12-09 IMP-1).
  if (parts.some((p) => p === '__proto__')) throw new Error('Firestore field names of the form __…__ are reserved')
  const own = (node: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(node, key)
  const define = (node: Record<string, unknown>, key: string, v: unknown) => Object.defineProperty(node, key, { value: v, writable: true, enumerable: true, configurable: true })
  let node = target
  for (let i = 0; i < parts.length - 1; i++) {
    const child = own(node, parts[i]) ? node[parts[i]] : undefined
    if (!child || typeof child !== 'object') define(node, parts[i], {})
    node = node[parts[i]] as Record<string, unknown>
  }
  const last = parts[parts.length - 1]
  const current = own(node, last) ? node[last] : undefined
  if (value && typeof value === 'object' && !Array.isArray(value) && current && typeof current === 'object') {
    define(node, last, { ...(current as object), ...(value as object) })
  } else define(node, last, value)
}

export function fieldTransform(fp: string, kind: string, arg: unknown, opts: ToFirestoreOptions = {}): any {
  switch (kind) {
    case '$serverTimestamp':
      return { fieldPath: fp, setToServerValue: 'REQUEST_TIME' }
    case '$increment':
    case '$maximum':
    case '$minimum': {
      const n = Number(arg)
      if (!Number.isFinite(n)) throw new FirestoreInputError(`${kind} on ${fp} needs a number.`)
      return { fieldPath: fp, [kind.slice(1)]: toFirestoreValue(n, opts) }
    }
    case '$arrayUnion':
    case '$arrayRemove': {
      const values = Array.isArray(arg) ? arg : [arg]
      return { fieldPath: fp, [kind === '$arrayUnion' ? 'appendMissingElements' : 'removeAllFromArray']: { values: values.map((v) => toFirestoreValue(v, opts)) } }
    }
    default:
      throw new FirestoreInputError(`Unknown field transform ${kind}.`)
  }
}

function precondition(op: WriteOperation): any | undefined {
  if (op.precondition?.update_time) return { updateTime: String(op.precondition.update_time) }
  if (op.precondition && typeof op.precondition.exists === 'boolean') return { exists: op.precondition.exists }
  if (op.op === 'create') return { exists: false }
  if (op.op === 'update') return { exists: true }
  return undefined
}

/** One plain operation → a REST Write (documentRoot = projects/<p>/databases/<d>/documents). */
export function buildWrite(op: WriteOperation, documentRoot: string, opts: ToFirestoreOptions = {}): any {
  const kind = String(op?.op ?? '').toLowerCase()
  if (!['set', 'update', 'create', 'delete'].includes(kind)) throw new FirestoreInputError(`Write op "${String(op?.op)}" is not one of set, update, create, delete.`)
  const name = `${documentRoot}/${documentPath(op.path, 'Write path')}`
  const valueOpts = { ...opts, documentRoot }
  const pre = precondition({ ...op, op: kind as WriteOperation['op'] })
  if (kind === 'delete') return { delete: name, ...(pre ? { currentDocument: pre } : {}) }
  if (op.data !== undefined && (typeof op.data !== 'object' || op.data === null || Array.isArray(op.data))) {
    throw new FirestoreInputError(`Write data for ${op.path} must be an object of fields.`)
  }
  const data = (op.data ?? {}) as Record<string, unknown>
  const merge = kind === 'set' ? op.merge : undefined
  if (kind === 'update' || (kind === 'set' && merge)) {
    const split = splitData(data, valueOpts, kind === 'set')
    let mask = split.mask
    if (Array.isArray(merge)) mask = merge.map((f) => fieldPath(f))
    return {
      update: { name, fields: split.fields },
      updateMask: { fieldPaths: mask },
      ...(split.transforms.length ? { updateTransforms: split.transforms } : {}),
      ...(pre ? { currentDocument: pre } : {}),
    }
  }
  const split = splitData(data, valueOpts, true)
  if (split.deletes) {
    throw new FirestoreInputError('$delete is only allowed in update or set with merge.')
  }
  return {
    update: { name, fields: split.fields },
    ...(split.transforms.length ? { updateTransforms: split.transforms } : {}),
    ...(pre ? { currentDocument: pre } : {}),
  }
}

export function buildWrites(ops: unknown, documentRoot: string, opts: ToFirestoreOptions = {}): any[] {
  if (!Array.isArray(ops) || ops.length === 0) throw new FirestoreInputError('writes must be a non-empty list of {"op": "set" | "update" | "create" | "delete", "path": "...", "data": {...}}.')
  if (ops.length > MAX_BATCH_WRITES) throw new FirestoreInputError(`A batch takes at most ${MAX_BATCH_WRITES} writes (got ${ops.length}); split it into several batches.`)
  return ops.map((op, i) => {
    try { return buildWrite(op as WriteOperation, documentRoot, opts) } catch (e: any) {
      throw new FirestoreInputError(`Write ${i + 1}: ${e?.message ?? e}`)
    }
  })
}
