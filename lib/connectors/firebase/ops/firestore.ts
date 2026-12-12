/* eslint-disable @typescript-eslint/no-explicit-any -- Firestore REST JSON is free-form */
import { randomBytes } from 'node:crypto'
import { firestoreRow, fromFirestoreDocument, ISO_TIMESTAMP } from '../../firestore-values'
import {
  aggregationResult, aggregationSpecs, buildAggregationQuery, buildStructuredQuery, buildWrites, collectionPath, cursorAfter,
  DEFAULT_QUERY_PAGE, documentPath, encodePath, fieldPath, MAX_BATCH_GET, maxDocumentsOf, maxPagesOf, orderByText, parentPath,
  type PlainQuery,
} from '../firestore'
import { api, bad, fail, intIn, isSet, jsonIn, listIn, project, required, truthy, txt, type FbCtx, type Op, type OpResult } from './common'

/**
 * Firestore actions with plain JSON in and out: documents come back as
 * { id, path, data, createTime, updateTime } and as flat rows
 * ({ _id, _path, ...fields }) for tables, pickers and lookups; values go in
 * as plain JSON (typed values with {"$timestamp": …}, {"$reference": …}).
 */

function database(ctx: FbCtx, values: Record<string, any>): string {
  const d = txt(values.database_id) || ctx.settings.databaseId
  if (d !== '(default)' && !/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(d)) bad('database_id must be (default) or a Firestore database ID.')
  return d
}

/** projects/<p>/databases/<d>/documents */
export function documentRoot(ctx: FbCtx, values: Record<string, any>): string {
  return `projects/${project(ctx, values)}/databases/${database(ctx, values)}/documents`
}

function docsUrl(ctx: FbCtx, values: Record<string, any>): string {
  const root = documentRoot(ctx, values)
  const [, p, , d] = root.split('/')
  return `${api(ctx, 'firestore')}/v1/projects/${encodeURIComponent(p)}/databases/${encodeURIComponent(d)}/documents`
}

const opts = (ctx: FbCtx, values: Record<string, any>) => ({ documentRoot: documentRoot(ctx, values), timestamps: truthy(values.iso_strings_as_timestamps) })

function plainDocs(docs: any[]) {
  return { documents: docs.map((d) => fromFirestoreDocument(d)), rows: docs.map((d) => firestoreRow(d)) }
}

function maskQuery(fields: unknown): string {
  return listIn(fields).map((f) => `mask.fieldPaths=${encodeURIComponent(fieldPath(f))}`).join('&')
}

/** An auto id like the client SDKs make (20 characters of [A-Za-z0-9]). */
export function autoId(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = randomBytes(40)
  let id = ''
  for (let i = 0; i < bytes.length && id.length < 20; i++) if (bytes[i] < 248) id += chars[bytes[i] % 62]
  return id.padEnd(20, 'A')
}

// ── Reads ────────────────────────────────────────────────────────────────

const getDocument: Op = async (ctx, values) => {
  const path = documentPath(required(values, 'document_path'))
  const q = [maskQuery(values.fields), isSet(values.transaction) ? `transaction=${encodeURIComponent(txt(values.transaction))}` : '', isSet(values.read_time) ? `readTime=${encodeURIComponent(txt(values.read_time))}` : ''].filter(Boolean).join('&')
  const res = await ctx.client.request('GET', `${docsUrl(ctx, values)}/${encodePath(path)}${q ? `?${q}` : ''}`)
  if (res.status === 404 && truthy(values.missing_ok)) return { status: 200, data: { exists: false, id: path.split('/').pop(), path, data: null } }
  if (res.status >= 400) return fail(res)
  const doc = fromFirestoreDocument(res.data)
  return { status: 200, data: { exists: true, ...doc, row: firestoreRow(res.data) } }
}

const getMany: Op = async (ctx, values) => {
  const ids = listIn(values.document_ids)
  const coll = ids.length ? collectionPath(required(values, 'collection_path')) : ''
  const paths = [...listIn(values.document_paths), ...ids.map((id) => `${coll}/${id}`)].map((p) => documentPath(p))
  if (!paths.length) bad('Give document_paths, or collection_path with document_ids.', 'MISSING_INPUT')
  if (paths.length > MAX_BATCH_GET) bad(`Get Many Documents reads at most ${MAX_BATCH_GET} documents per call.`)
  const root = documentRoot(ctx, values)
  const mask = listIn(values.fields)
  const body: any = { documents: paths.map((p) => `${root}/${p}`) }
  if (mask.length) body.mask = { fieldPaths: mask.map((f) => fieldPath(f)) }
  if (isSet(values.transaction)) body.transaction = txt(values.transaction)
  const res = await ctx.client.request('POST', `${docsUrl(ctx, values)}:batchGet`, body)
  if (res.status >= 400) return fail(res)
  const items: any[] = Array.isArray(res.data) ? res.data : []
  const byName = new Map<string, any>()
  const missing: string[] = []
  for (const item of items) {
    if (item?.found) byName.set(item.found.name, item.found)
    else if (item?.missing) missing.push(String(item.missing).slice(root.length + 1))
  }
  // In the order asked for.
  const found = paths.map((p) => byName.get(`${root}/${p}`)).filter(Boolean)
  return { status: 200, data: { ...plainDocs(found), missing, found_count: found.length, missing_count: missing.length } }
}

const listDocuments: Op = async (ctx, values) => {
  const coll = collectionPath(required(values, 'collection_path'))
  const pageSize = intIn(values.page_size, 'page_size', { min: 1, max: 1000 }) ?? DEFAULT_QUERY_PAGE
  const all = truthy(values.all_pages)
  const maxPages = maxPagesOf(values.max_pages)
  const cap = maxDocumentsOf(values.max_documents)
  const base = `${docsUrl(ctx, values)}/${encodePath(coll)}`
  const fixed = [`pageSize=${pageSize}`, isSet(values.order_by) ? `orderBy=${encodeURIComponent(orderByText(typeof values.order_by === 'string' && /^[[{]/.test(values.order_by.trim()) ? jsonIn(values.order_by, 'order_by') : values.order_by))}` : '', maskQuery(values.fields), truthy(values.show_missing) ? 'showMissing=true' : ''].filter(Boolean)
  const docs: any[] = []
  let token = txt(values.page_token)
  let pages = 0
  do {
    const res = await ctx.client.request('GET', `${base}?${[...fixed, token ? `pageToken=${encodeURIComponent(token)}` : ''].filter(Boolean).join('&')}`)
    if (res.status >= 400) return fail(res)
    docs.push(...(res.data?.documents ?? []))
    token = txt(res.data?.nextPageToken)
    pages++
  } while (all && token && pages < maxPages && docs.length < cap && ctx.client.remainingMs() > 1_500)
  const kept = docs.slice(0, cap)
  return { status: 200, data: { ...plainDocs(kept), count: kept.length, nextPageToken: token || null, pages, truncated: Boolean(token) || docs.length > cap } }
}

/** Plain query input: query_json (object) or the separate collection / where / order_by … inputs. */
export function plainQueryOf(values: Record<string, any>): PlainQuery {
  const fromJson = jsonIn(values.query_json, 'query_json') ?? {}
  const pick = (k: string, jsonKey = k) => (isSet(values[k]) ? (typeof values[k] === 'string' && /^[[{]/.test(values[k].trim()) ? jsonIn(values[k], k) : values[k]) : fromJson[jsonKey])
  const q: PlainQuery = {
    collection: txt(values.collection ?? values.collection_id) || fromJson.collection || fromJson.collection_id,
    all_descendants: isSet(values.collection_group) ? truthy(values.collection_group) : Boolean(fromJson.all_descendants ?? fromJson.collection_group),
    where: pick('where'),
    order_by: pick('order_by'),
    limit: isSet(values.limit) ? Number(values.limit) : fromJson.limit,
    offset: isSet(values.offset) ? Number(values.offset) : fromJson.offset,
    select: pick('select'),
    start_at: pick('start_at'),
    start_after: pick('start_after'),
    end_at: pick('end_at'),
    end_before: pick('end_before'),
  }
  if (!q.collection) bad('Input "collection" is required (the collection id or path to query).', 'MISSING_INPUT')
  // Prefix search ("starts with"): field >= prefix and < prefix + U+F8FF, ordered by that field.
  const prefixField = txt(values.prefix_field)
  if (prefixField && isSet(values.prefix)) {
    const prefix = String(values.prefix)
    const extra = [{ field: prefixField, op: '>=', value: prefix }, { field: prefixField, op: '<', value: `${prefix}\uf8ff` }]
    const w: any = q.where
    q.where = Array.isArray(w) ? [...w, ...extra] : w && typeof w === 'object' ? (typeof w.field === 'string' || w.or || w.and ? [w, ...extra] : [...Object.entries(w).map(([field, value]) => ({ field, op: '==', value })), ...extra]) : extra
    if (!q.order_by || (Array.isArray(q.order_by) && !q.order_by.length)) q.order_by = [{ field: prefixField, direction: 'asc' }]
  }
  return q
}

function queryUrl(ctx: FbCtx, values: Record<string, any>, parentSuffix: string, verb: 'runQuery' | 'runAggregationQuery'): string {
  const parent = [parentPath(values.parent_path), parentSuffix].filter(Boolean).join('/')
  if (parent) documentPath(parent, 'Query parent')
  return `${docsUrl(ctx, values)}${parent ? `/${encodePath(parent)}` : ''}:${verb}`
}

/**
 * Plain values of the orderBy fields of a document: a start_after cursor a
 * caller can pass back. Values plain JSON cannot type keep their marker
 * ({"$timestamp": …}, {"$reference": …}, …), so they go back as the same
 * type: a timestamp sent back as text would sort after every timestamp and
 * the next page would start over (a newest-first audit log repeated page 1).
 */
function plainCursor(structuredQuery: any, last: any): unknown[] {
  return (structuredQuery.orderBy ?? []).map((o: any) => {
    if (o.field.fieldPath === '__name__') return fromFirestoreDocument(last).path
    return typedPlain(cursorAfter({ orderBy: [o] }, last).values[0])
  })
}

/** A typed Firestore value → plain JSON that toFirestoreValue turns back into the same type. */
function typedPlain(v: any): unknown {
  if (v && typeof v === 'object') {
    if ('timestampValue' in v) return { $timestamp: String(v.timestampValue) }
    if ('referenceValue' in v) return { $reference: String(v.referenceValue) }
    if ('bytesValue' in v) return { $bytes: String(v.bytesValue) }
    if ('geoPointValue' in v) return { $geopoint: v.geoPointValue }
  }
  return fromFirestoreDocument({ fields: { v } }).data.v
}

const runQuery: Op = async (ctx, values) => {
  const q = plainQueryOf(values)
  const all = truthy(values.all_pages)
  const o = opts(ctx, values)
  const built = buildStructuredQuery(q, { ...o, forPaging: true })
  const sq = built.structuredQuery
  const url = queryUrl(ctx, values, built.parentSuffix, 'runQuery')
  const pageSize = intIn(values.page_size, 'page_size', { min: 1, max: 1000 }) ?? DEFAULT_QUERY_PAGE
  const cap = Math.min(q.limit ? Number(q.limit) : Infinity, maxDocumentsOf(values.max_documents))
  const maxPages = all ? maxPagesOf(values.max_pages) : 1
  const docs: any[] = []
  let pages = 0
  let more = false
  let readTime: string | null = null
  const extra: any = {}
  if (isSet(values.transaction)) extra.transaction = txt(values.transaction)
  else if (isSet(values.read_time)) extra.readTime = txt(values.read_time)
  while (true) {
    const want = Math.min(all ? pageSize : (q.limit ? Number(q.limit) : pageSize), cap - docs.length)
    const pageQuery = { ...sq, limit: want }
    if (pages > 0) { pageQuery.startAt = cursorAfter(sq, docs[docs.length - 1]); delete pageQuery.offset }
    const res = await ctx.client.request('POST', url, { structuredQuery: pageQuery, ...extra })
    if (res.status >= 400) {
      const needsIndex = /index/i.test(JSON.stringify(res.data ?? ''))
      return fail(res, needsIndex ? 'Firestore needs a composite index for this query: open the link in the error to create it.' : undefined)
    }
    const items: any[] = Array.isArray(res.data) ? res.data : []
    const page = items.filter((i) => i?.document).map((i) => i.document)
    readTime = items.find((i) => i?.readTime)?.readTime ?? readTime
    docs.push(...page)
    pages++
    more = page.length >= want
    if (!all || !more || docs.length >= cap || pages >= maxPages || ctx.client.remainingMs() < 1_500) break
  }
  // A full last page may have more behind it, unless the caller's own limit was reached.
  const truncated = more && !(q.limit && docs.length >= Number(q.limit))
  const last = docs[docs.length - 1]
  return {
    status: 200,
    data: {
      ...plainDocs(docs),
      count: docs.length,
      pages,
      truncated: Boolean(truncated),
      next_cursor: last && truncated ? plainCursor(sq, last) : null,
      read_time: readTime,
    },
  }
}

const aggregate: Op = async (ctx, values) => {
  const q = plainQueryOf(values)
  const built = buildStructuredQuery(q, opts(ctx, values))
  const raw = values.aggregations
  const specs = aggregationSpecs(typeof raw === 'string' && /^\s*[[{]/.test(raw) ? jsonIn(raw, 'aggregations') : raw)
  const body = buildAggregationQuery(built.structuredQuery, specs)
  if (isSet(values.transaction)) body.transaction = txt(values.transaction)
  const res = await ctx.client.request('POST', queryUrl(ctx, values, built.parentSuffix, 'runAggregationQuery'), body)
  if (res.status >= 400) return fail(res)
  const out = aggregationResult(res.data)
  return { status: 200, data: { ...out.values, values: out.values, read_time: out.readTime } }
}

const listCollections: Op = async (ctx, values) => {
  const parent = parentPath(values.parent_path)
  const url = `${docsUrl(ctx, values)}${parent ? `/${encodePath(parent)}` : ''}:listCollectionIds`
  const ids: string[] = []
  let token = txt(values.page_token)
  let pages = 0
  const maxPages = maxPagesOf(values.max_pages)
  do {
    const res = await ctx.client.request('POST', url, { pageSize: 300, ...(token ? { pageToken: token } : {}) })
    if (res.status >= 400) return fail(res)
    ids.push(...(res.data?.collectionIds ?? []))
    token = txt(res.data?.nextPageToken)
    pages++
  } while (token && pages < maxPages && ctx.client.remainingMs() > 1_500)
  return { status: 200, data: { collection_ids: ids, rows: ids.map((id) => ({ id, path: parent ? `${parent}/${id}` : id })), count: ids.length, nextPageToken: token || null } }
}

// ── Writes ───────────────────────────────────────────────────────────────

async function commit(ctx: FbCtx, values: Record<string, any>, ops: any[], transaction?: string): Promise<OpResult & { writes?: any[] }> {
  const writes = buildWrites(ops, documentRoot(ctx, values), opts(ctx, values))
  const body: any = { writes }
  if (transaction) body.transaction = transaction
  const res = await ctx.client.request('POST', `${docsUrl(ctx, values)}:commit`, body)
  if (res.status >= 400) {
    const pre = res.status === 409 || /FAILED_PRECONDITION|ALREADY_EXISTS|NOT_FOUND/.test(JSON.stringify(res.data ?? ''))
    return fail(res, pre ? 'A precondition failed: the document already exists (create), does not exist (update), or changed since update_time.' : undefined)
  }
  return { status: 200, data: res.data, writes }
}

function singleResult(res: OpResult, path: string): OpResult {
  if (res.status >= 400) return res
  const wr = res.data?.writeResults?.[0] ?? {}
  return { status: 200, data: { id: path.split('/').pop(), path, update_time: wr.updateTime ?? res.data?.commitTime ?? null, commit_time: res.data?.commitTime ?? null } }
}

function dataIn(values: Record<string, any>): Record<string, unknown> {
  const data = jsonIn(values.data, 'data')
  if (data === undefined) return {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) bad('data must be a JSON object of fields, e.g. {"name": "Ada", "age": 36}.')
  return data
}

const precond = (values: Record<string, any>) => (isSet(values.current_update_time) ? { update_time: txt(values.current_update_time) } : undefined)

const setDocument: Op = async (ctx, values) => {
  const path = documentPath(required(values, 'document_path'))
  const mergeFields = listIn(values.merge_fields)
  const merge = mergeFields.length ? mergeFields : truthy(values.merge)
  return singleResult(await commit(ctx, values, [{ op: 'set', path, data: dataIn(values), merge, precondition: precond(values) }]), path)
}

const updateFields: Op = async (ctx, values) => {
  const path = documentPath(required(values, 'document_path'))
  const data = dataIn(values)
  if (!Object.keys(data).length) bad('data needs at least one field to update.', 'MISSING_INPUT')
  return singleResult(await commit(ctx, values, [{ op: 'update', path, data, precondition: precond(values) }]), path)
}

const addDocument: Op = async (ctx, values) => {
  const coll = collectionPath(required(values, 'collection_path'))
  const id = txt(values.document_id) || autoId()
  const path = documentPath(`${coll}/${id}`)
  return singleResult(await commit(ctx, values, [{ op: 'create', path, data: dataIn(values) }]), path)
}

const batchWrite: Op = async (ctx, values) => {
  const ops = jsonIn(values.writes, 'writes')
  const transaction = txt(values.transaction) || undefined
  const res = await commit(ctx, values, ops, transaction)
  if (res.status >= 400) return res
  const results = (res.data?.writeResults ?? []).map((r: any, i: number) => ({ path: String(ops[i]?.path ?? ''), op: String(ops[i]?.op ?? ''), update_time: r?.updateTime ?? null }))
  return { status: 200, data: { committed: true, write_count: results.length, commit_time: res.data?.commitTime ?? null, results, transaction: transaction ?? null } }
}

const beginTransaction: Op = async (ctx, values) => {
  const readOnly = truthy(values.read_only)
  const body = readOnly
    ? { options: { readOnly: isSet(values.read_time) ? { readTime: txt(values.read_time) } : {} } }
    : { options: { readWrite: isSet(values.retry_transaction) ? { retryTransaction: txt(values.retry_transaction) } : {} } }
  const res = await ctx.client.request('POST', `${docsUrl(ctx, values)}:beginTransaction`, body)
  if (res.status >= 400) return fail(res)
  return { status: 200, data: { transaction: res.data?.transaction ?? null, read_only: readOnly } }
}

const rollback: Op = async (ctx, values) => {
  const transaction = required(values, 'transaction')
  const res = await ctx.client.request('POST', `${docsUrl(ctx, values)}:rollback`, { transaction })
  if (res.status >= 400) return fail(res)
  return { status: 200, data: { rolled_back: true, transaction } }
}

const deleteDocuments: Op = async (ctx, values) => {
  const paths = listIn(values.document_paths).map((p) => documentPath(p))
  if (!paths.length) bad('document_paths needs at least one document path.', 'MISSING_INPUT')
  const res = await commit(ctx, values, paths.map((path) => ({ op: 'delete', path })))
  if (res.status >= 400) return res
  return { status: 200, data: { deleted: paths, count: paths.length, commit_time: res.data?.commitTime ?? null } }
}

// ── Polling trigger ─────────────────────────────────────────────────────

/**
 * Documents whose timestamp field is after `since` (or the last
 * lookback_minutes): for a scheduled workflow when a Cloud Function trigger
 * cannot be deployed. Firestore cannot filter on a document's own
 * updateTime, so the collection needs a field the app sets on every write
 * (updatedAt: serverTimestamp()). next_since is the newest value seen: pass
 * it as since next time to pick up only later changes.
 */
const changesSince: Op = async (ctx, values) => {
  const field = txt(values.timestamp_field) || 'updatedAt'
  let since = txt(values.since)
  if (!since) {
    const minutes = intIn(values.lookback_minutes, 'lookback_minutes', { min: 1, max: 60 * 24 * 31 }) ?? 15
    since = new Date((ctx.now?.() ?? new Date()).getTime() - minutes * 60_000).toISOString()
  }
  if (!ISO_TIMESTAMP.test(since)) bad('since must be an ISO-8601 date-time, e.g. 2026-12-01T10:00:00Z.')
  const asString = truthy(values.timestamp_is_string)
  const result = await runQuery(ctx, {
    ...values,
    collection: required(values, 'collection'),
    where: [{ field, op: '>', value: asString ? since : { $timestamp: since } }, ...(jsonIn(values.where, 'where') ?? [])],
    order_by: [{ field, direction: 'asc' }],
    all_pages: true,
    limit: values.max_documents ?? 1000,
    max_documents: values.max_documents ?? 1000,
  })
  if (result.status >= 400) return result
  const docs: any[] = result.data.documents
  const parts = fieldPath(field).split('.')
  const valueOf = (d: any) => parts.reduce((o: any, k: string) => (o == null ? undefined : o[k.replace(/^`|`$/g, '')]), d.data)
  const newest = docs.length ? valueOf(docs[docs.length - 1]) : null
  return {
    status: 200,
    data: { ...result.data, since, next_since: typeof newest === 'string' && newest ? newest : since, changed: docs.length > 0, checked_at: (ctx.now?.() ?? new Date()).toISOString() },
  }
}

export const FIRESTORE_OPS: Record<string, Op> = {
  fs_get: getDocument,
  fs_get_many: getMany,
  fs_list: listDocuments,
  fs_query: runQuery,
  fs_aggregate: aggregate,
  fs_list_collections: listCollections,
  fs_set: setDocument,
  fs_update: updateFields,
  fs_add: addDocument,
  fs_batch_write: batchWrite,
  fs_begin_transaction: beginTransaction,
  fs_rollback: rollback,
  fs_delete_many: deleteDocuments,
  fs_changes_since: changesSince,
}

