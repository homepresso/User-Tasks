/* eslint-disable @typescript-eslint/no-explicit-any -- Realtime Database JSON is free-form */
import { assertDatabaseUrl } from '../auth'
import { bad, intIn, isSet, jsonIn, truthy, txt, type FbCtx, type Op, type OpResult } from './common'
import type { GcpResponse } from '../../gcp/client'

/**
 * Realtime Database actions over its REST API (<db URL>/<path>.json) with
 * the service account's token (admin access: security rules do not apply,
 * as with the Admin SDK). Role: roles/firebasedatabase.admin
 * (roles/firebasedatabase.viewer for reads).
 */

/** Database path → URL path: segments checked (no . or .., none of . $ # [ ] in keys), each encoded. */
export function rtdbPath(raw: unknown): string {
  const path = txt(raw).replace(/^\/+|\/+$/g, '')
  if (!path) return ''
  return path.split('/').map((seg) => {
    if (!seg) bad(`Database path "${path}" has an empty segment.`)
    if (seg === '.' || seg === '..') bad(`Database path "${path}" has a relative segment.`)
    if (/[.$#[\]\u0000-\u001f\u007f]/.test(seg)) bad(`Database key "${seg}" contains a character keys cannot have (. $ # [ ] or control characters).`)
    return encodeURIComponent(seg)
  }).join('/')
}

function baseUrl(ctx: FbCtx, values: Record<string, any>): string {
  const url = txt(values.database_url) || ctx.settings.databaseUrl
  if (!url) bad('No Realtime Database URL: set Database URL on the connector.', 'MISSING_INPUT')
  return assertDatabaseUrl(url.replace(/\/+$/, ''))
}

/** Query parameters for a read: orderBy / equalTo / startAt / endAt values are JSON-encoded, as the REST API wants. */
export function rtdbQuery(values: Record<string, any>): URLSearchParams {
  const q = new URLSearchParams()
  const enc = (v: unknown) => {
    if (typeof v === 'string') {
      const s = v.trim()
      // Values typed as text that already are JSON (a number, true, "quoted") keep their type.
      if (/^(-?\d+(\.\d+)?|true|false|null|".*")$/.test(s)) return s
      return JSON.stringify(v)
    }
    return JSON.stringify(v)
  }
  if (isSet(values.order_by)) {
    q.set('orderBy', JSON.stringify(txt(values.order_by)))
  }
  for (const [input, param] of [['equal_to', 'equalTo'], ['start_at', 'startAt'], ['start_after', 'startAfter'], ['end_at', 'endAt'], ['end_before', 'endBefore']] as const) {
    if (values[input] !== undefined && values[input] !== null && values[input] !== '') {
      if (!isSet(values.order_by)) bad(`${input} needs order_by (a child key, $key, $value or $priority).`)
      q.set(param, enc(values[input]))
    }
  }
  const first = intIn(values.limit_to_first, 'limit_to_first', { min: 1, max: 10_000 })
  const last = intIn(values.limit_to_last, 'limit_to_last', { min: 1, max: 10_000 })
  if (first && last) bad('Use limit_to_first or limit_to_last, not both.')
  if ((first || last) && !isSet(values.order_by)) bad('limit_to_first / limit_to_last need order_by.')
  if (first) q.set('limitToFirst', String(first))
  if (last) q.set('limitToLast', String(last))
  if (truthy(values.shallow)) {
    if ([...q.keys()].length) bad('shallow cannot be combined with a query.')
    q.set('shallow', 'true')
  }
  return q
}

function rtdbError(res: GcpResponse): OpResult {
  const message = typeof res.data?.error === 'string' ? res.data.error : res.data?.error?.message ?? res.data?._raw ?? `HTTP ${res.status}`
  const hint = res.status === 401 || res.status === 403
    ? ' Grant the service account roles/firebasedatabase.admin (or firebasedatabase.viewer for reads), and check the Database URL.'
    : res.status === 404 ? ' Check the Database URL (Firebase console → Realtime Database shows it).'
      : res.status === 412 ? ' The value changed since it was read (if_match ETag): read it again and retry.'
        : /index not defined/i.test(String(message)) ? ' Add ".indexOn" for this child in the database rules.' : ''
  const code = res.status === 412 ? 'ETAG_MISMATCH' : res.status === 401 ? 'UNAUTHENTICATED' : res.status === 403 ? 'PERMISSION_DENIED' : res.status === 404 ? 'NOT_FOUND' : res.status === 400 ? 'INVALID_ARGUMENT' : `HTTP_${res.status}`
  return { status: res.status, data: res.data, error_message: `${code} (HTTP ${res.status}): ${String(message).slice(0, 500)}.${hint}` }
}

/** An object keyed by push id → rows [{ _key, ...value }] (non-object values as { _key, value }). */
export function rtdbRows(value: unknown): Record<string, any>[] {
  if (!value || typeof value !== 'object') return []
  const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const).filter(([, v]) => v !== null) : Object.entries(value)
  return entries.map(([key, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? { _key: key, ...v } : { _key: key, value: v }))
}

const read: Op = async (ctx, values) => {
  const path = rtdbPath(values.path)
  const q = rtdbQuery(values)
  const headers: Record<string, string> = truthy(values.with_etag) ? { 'X-Firebase-ETag': 'true' } : {}
  const res = await ctx.client.request('GET', `${baseUrl(ctx, values)}/${path}.json${q.size ? `?${q}` : ''}`, undefined, { headers })
  if (res.status >= 400) return rtdbError(res)
  const value = res.data
  return { status: 200, data: { path: txt(values.path).replace(/^\/+|\/+$/g, ''), exists: value !== null, value, rows: rtdbRows(value), ...(res.headers.etag ? { etag: res.headers.etag } : {}) } }
}

function valueIn(values: Record<string, any>, name = 'value'): unknown {
  const raw = values[name]
  if (raw === undefined) bad(`Input "${name}" is required.`, 'MISSING_INPUT')
  if (typeof raw === 'string') {
    const s = raw.trim()
    if (/^[[{]/.test(s) || /^(-?\d+(\.\d+)?|true|false|null|".*")$/.test(s)) {
      try { return JSON.parse(s) } catch { /* plain text */ }
    }
  }
  return raw
}

/** {".sv": "timestamp"} and {".sv": {"increment": n}} pass through: the server fills them in. */
const write = (method: 'PUT' | 'PATCH' | 'POST'): Op => async (ctx, values) => {
  const path = rtdbPath(values.path)
  const value = method === 'PATCH' ? jsonIn(values.value, 'value') : valueIn(values)
  if (method === 'PATCH' && (!value || typeof value !== 'object' || Array.isArray(value))) bad('Update needs value as an object of child: value (paths like "a/b" allowed as keys).')
  if (method === 'PATCH') for (const k of Object.keys(value)) rtdbPath(k)
  if (method === 'PUT' && !path && !truthy(values.confirm_root)) bad('Writing at the database root replaces the whole database: give a path (or confirm_root: true).')
  const headers: Record<string, string> = {}
  if (isSet(values.if_match) && method === 'PUT') headers['if-match'] = txt(values.if_match)
  const res = await ctx.client.request(method, `${baseUrl(ctx, values)}/${path}.json${method === 'POST' ? '' : '?print=silent'}`, value, { headers })
  if (res.status >= 400) return rtdbError(res)
  if (method === 'POST') {
    const key = res.data?.name ?? null
    const p = txt(values.path).replace(/^\/+|\/+$/g, '')
    return { status: 200, data: { key, path: key ? `${p ? `${p}/` : ''}${key}` : null } }
  }
  return { status: 200, data: { path: txt(values.path).replace(/^\/+|\/+$/g, ''), written: true } }
}

const remove: Op = async (ctx, values) => {
  const path = rtdbPath(values.path)
  if (!path) bad('Deleting the database root is not allowed here: give a path.')
  const headers: Record<string, string> = {}
  if (isSet(values.if_match)) headers['if-match'] = txt(values.if_match)
  const res = await ctx.client.request('DELETE', `${baseUrl(ctx, values)}/${path}.json?print=silent`, undefined, { headers })
  if (res.status >= 400) return rtdbError(res)
  return { status: 200, data: { path: txt(values.path).replace(/^\/+|\/+$/g, ''), deleted: true } }
}

export const RTDB_OPS: Record<string, Op> = {
  rtdb_get: read,
  rtdb_query: read,
  rtdb_set: write('PUT'),
  rtdb_update: write('PATCH'),
  rtdb_push: write('POST'),
  rtdb_delete: remove,
}
