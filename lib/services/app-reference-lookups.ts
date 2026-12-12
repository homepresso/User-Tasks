/**
 * Lookup, aggregate and computed columns for grids over an API reference
 * (data_grid `lookups` / `computed`; __tests__/apps-reference-lookups.test.ts):
 *
 *  - a lookup reads ANOTHER reference and joins it to each row by a key:
 *     · list mode (no {{key}} in its inputs): the lookup reference is read
 *       once (filters / variables in its inputs as for any widget) and its
 *       rows matched where `match_field` equals the row's `key_field`;
 *     · per-key mode (an input uses {{key}}, e.g. Firestore Read Document
 *       document_path "users/{{key}}"): one read per distinct key of the
 *       rows shown (at most LOOKUP_KEYS_MAX), each cached like any read.
 *    `aggregate`: value (default: the matched row's `field`), or count /
 *    sum / min / max / avg over every matched row (`field` = the summed
 *    field) — per-row related counts ("bookings", "revenue").
 *  - a computed column is an expression over the row's fields after its
 *    lookups: "{{=ROUND(bookings / views * 100, 1)}}", "{{first}} {{last}}".
 *
 * Every lookup read goes through readReferenceSource (read-only references,
 * View integrations or the widget's Allow app viewers, integration grants,
 * declared inputs, cache) — nothing a widget could not read itself.
 */

import type { ReferenceInputValue } from '@/lib/apps/schema'
import { resolveExpressionValues } from '@/lib/expression-resolver'
import type { ServiceContext } from './context'
import { readReferenceSource, type ReferenceReadExtra } from './app-reference-source'

/* eslint-disable @typescript-eslint/no-explicit-any -- response records */

export const LOOKUP_KEYS_MAX = 50
/** Per-key reads in flight at once, across a grid's lookups (tests set 1). */
export const lookupDeps = { concurrency: LOOKUP_KEYS_MAX }
export const LOOKUP_AGGREGATES = ['value', 'count', 'sum', 'min', 'max', 'avg'] as const

export interface LookupColumn {
  column: string
  label?: string | null
  reference_id: string
  reference_inputs?: Record<string, ReferenceInputValue> | null
  results_path?: string | null
  /** The row's field holding the key (e.g. hostId). */
  key_field: string
  /** List mode: the lookup row's field to match the key against (default id, then _id). */
  match_field?: string | null
  /** value: the field shown; count / sum / min / max / avg over the matched rows. */
  aggregate?: (typeof LOOKUP_AGGREGATES)[number] | null
  field?: string | null
}

export interface ComputedColumn { column: string; label?: string | null; expression: string }

const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
function pick(record: any, path: string | null | undefined): unknown {
  if (!record || !path) return undefined
  if (Object.prototype.hasOwnProperty.call(record, path)) return record[path]
  let v = record
  for (const part of path.split('.')) {
    if (v === null || v === undefined || typeof v !== 'object' || FORBIDDEN.has(part)) return undefined
    v = v[part]
  }
  return v
}
const keyText = (v: unknown) => (v === null || v === undefined || v === '' ? null : typeof v === 'object' ? JSON.stringify(v) : String(v))
const usesKey = (inputs: Record<string, ReferenceInputValue> | null | undefined) => JSON.stringify(inputs ?? {}).includes('{{key}}')
const withKey = (inputs: Record<string, ReferenceInputValue> | null | undefined, key: string): Record<string, ReferenceInputValue> =>
  Object.fromEntries(Object.entries(inputs ?? {}).map(([k, v]) => [k, typeof v === 'string' ? v.split('{{key}}').join(key) : v]))

/** The value a lookup gives one row from its matched rows (pure). */
export function aggregateOf(matched: ReadonlyArray<Record<string, unknown>>, l: Pick<LookupColumn, 'aggregate' | 'field'>): unknown {
  const agg = l.aggregate ?? 'value'
  if (agg === 'count') return matched.length
  if (agg === 'value') return matched.length ? (l.field ? pick(matched[0], l.field) : matched[0]) ?? null : null
  const nums = matched.map((r) => Number(pick(r, l.field))).filter((n) => Number.isFinite(n))
  if (!nums.length) return agg === 'sum' ? 0 : null
  if (agg === 'sum') return nums.reduce((a, b) => a + b, 0)
  // A loop, not Math.min(...nums): a key may match tens of thousands of rows under a raised row limit.
  if (agg === 'min') return nums.reduce((a, b) => (b < a ? b : a), Infinity)
  if (agg === 'max') return nums.reduce((a, b) => (b > a ? b : a), -Infinity)
  return nums.reduce((a, b) => a + b, 0) / nums.length
}

/** Rows joined in list mode: the lookup rows grouped by match_field (pure). */
export function joinRows<T extends Record<string, unknown>>(rows: readonly T[], lookupRows: ReadonlyArray<Record<string, unknown>>, l: LookupColumn): Array<T & Record<string, unknown>> {
  const groups = new Map<string, Array<Record<string, unknown>>>()
  for (const r of lookupRows) {
    const k = keyText(l.match_field ? pick(r, l.match_field) : (pick(r, 'id') ?? pick(r, '_id')))
    if (k === null) continue
    const g = groups.get(k)
    if (g) g.push(r); else groups.set(k, [r])
  }
  return rows.map((row) => {
    const k = keyText(pick(row, l.key_field))
    return { ...row, [l.column]: aggregateOf(k === null ? [] : groups.get(k) ?? [], l) }
  })
}

/** Computed columns, in order (a later one may read an earlier one) (pure). */
export function computeColumns<T extends Record<string, unknown>>(rows: readonly T[], computed: readonly ComputedColumn[] | null | undefined): Array<T & Record<string, unknown>> {
  if (!computed?.length) return [...rows]
  return rows.map((row) => {
    const out: Record<string, unknown> = { ...row }
    for (const c of computed) {
      let v: unknown
      try { v = resolveExpressionValues(c.expression, { ...out, row: out }) } catch { v = null }
      out[c.column] = typeof v === 'number' && !Number.isFinite(v) ? null : v === '' ? null : v
    }
    return out as T & Record<string, unknown>
  })
}

/** Lookups whose reference is read once (list mode) — applied before search / sort, so they sort and search too. */
export const listLookups = (lookups: readonly LookupColumn[] | null | undefined) => (lookups ?? []).filter((l) => !usesKey(l.reference_inputs))
/** Lookups read once per key — applied to the rows shown only. */
export const perKeyLookups = (lookups: readonly LookupColumn[] | null | undefined) => (lookups ?? []).filter((l) => usesKey(l.reference_inputs))

interface Parent { allow_viewers?: boolean | null; cache_ttl_s?: number | null }
type LookupRead = Awaited<ReturnType<typeof readReferenceSource>> | null

const baseOf = (l: LookupColumn, parent: Parent) => ({ reference_id: l.reference_id, results_path: l.results_path ?? null, allow_viewers: parent.allow_viewers ?? false, cache_ttl_s: parent.cache_ttl_s ?? 60 })

/**
 * Start the reads of list-mode lookups now (they don't depend on the rows): a grid starts them with its
 * own read, so they run side by side instead of one after another. Pass the result to applyLookups.
 */
export function startListLookups(ctx: ServiceContext, lookups: readonly LookupColumn[], parent: Parent, extra: ReferenceReadExtra): Array<Promise<LookupRead>> {
  return lookups.map((l, i) => (!l.reference_id || !l.key_field || usesKey(l.reference_inputs)
    ? Promise.resolve(null)
    : readReferenceSource(ctx, { ...baseOf(l, parent), reference_inputs: l.reference_inputs ?? {} }, { ...extra, widgetKey: `${extra.widgetKey}:lookup:${i}` }).catch(() => null)))
}

/** Up to `limit` tasks at once. */
async function pool<T>(tasks: ReadonlyArray<() => Promise<T>>, limit: number): Promise<T[]> {
  const out: T[] = new Array(tasks.length)
  let next = 0
  const worker = async () => { while (next < tasks.length) { const i = next++; out[i] = await tasks[i]() } }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), tasks.length) }, worker))
  return out
}

/**
 * Apply lookups (each through the shared read path) to rows; per-key lookups read at most LOOKUP_KEYS_MAX
 * distinct keys. Every read starts at once (per-key reads share one pool of lookupDeps.concurrency); two
 * lookups asking the same reference the same thing share one read (lib/services/reference-read-cache.ts).
 * `started`: the list-mode reads from startListLookups (same lookups, same order).
 */
export async function applyLookups<T extends Record<string, unknown>>(ctx: ServiceContext, rows: readonly T[], lookups: readonly LookupColumn[], parent: Parent, extra: ReferenceReadExtra, started?: Array<Promise<LookupRead>>): Promise<{ rows: T[]; notes: string[] }> {
  const notes: string[] = []
  const listReads = started ?? startListLookups(ctx, lookups, parent, extra)
  // Per-key reads: the distinct keys of each lookup, all through one pool.
  const keysOf = lookups.map((l) => (l.reference_id && l.key_field && usesKey(l.reference_inputs)
    ? [...new Set(rows.map((r) => keyText(pick(r, l.key_field))).filter((k): k is string => k !== null))]
    : []))
  const found = lookups.map(() => new Map<string, Array<Record<string, unknown>>>())
  const tasks: Array<() => Promise<void>> = []
  lookups.forEach((l, i) => {
    for (const key of keysOf[i].slice(0, LOOKUP_KEYS_MAX)) {
      tasks.push(async () => {
        const read = await readReferenceSource(ctx, { ...baseOf(l, parent), reference_inputs: withKey(l.reference_inputs, key) }, { ...extra, widgetKey: `${extra.widgetKey}:lookup:${i}:${key.slice(0, 80)}` }).catch(() => null)
        found[i].set(key, read && !('type' in read) ? read.records : [])
      })
    }
  })
  const [lists] = await Promise.all([Promise.all(listReads), pool(tasks, lookupDeps.concurrency)])
  let out = [...rows]
  for (const [i, l] of lookups.entries()) {
    if (!l.reference_id || !l.key_field) { out = out.map((r) => ({ ...r, [l.column]: null })); continue }
    if (!usesKey(l.reference_inputs)) {
      const read = lists[i]
      if (!read || 'type' in read) { notes.push(`${l.label || l.column}: lookup unavailable`); out = out.map((r) => ({ ...r, [l.column]: null })); continue }
      out = joinRows(out, read.records, l)
      if (read.truncated) notes.push(`${l.label || l.column}: matched against the first ${read.records.length.toLocaleString('en-US')} rows of its source only — raise the row limit on its reference`)
      continue
    }
    if (keysOf[i].length > LOOKUP_KEYS_MAX) notes.push(`${l.label || l.column}: looked up for the first ${LOOKUP_KEYS_MAX} keys`)
    out = out.map((r) => {
      const k = keyText(pick(r, l.key_field))
      return { ...r, [l.column]: k === null ? null : aggregateOf(found[i].get(k) ?? [], l) }
    })
  }
  return { rows: out, notes }
}
