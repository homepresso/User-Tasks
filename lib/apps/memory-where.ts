/* eslint-disable @typescript-eslint/no-explicit-any -- records are free-form JSON */
import type { ReferenceClause, ReferenceInputValue } from './schema'
import { buildWhere, type ResolveContext } from './reference-source'

/**
 * Filtering reference rows IN MEMORY, after the read (pure, client-safe;
 * __tests__/apps-memory-where.test.ts). For the filters an API can't serve:
 *  - a callable or endpoint that takes no filter inputs (a ledger, a list of
 *    gift cards) — the widget's `reference_where` clauses;
 *  - a where clause the source refuses or can't combine (Firestore needs a
 *    composite index for status + date order) — a `where.build` clause with
 *    `apply: "memory"` is not sent and is applied here instead; and when a
 *    read fails for a missing index, the widget retries once with every
 *    built clause applied here (lib/services/app-reference-source.ts).
 * Clauses are the same { field, op, value | from: { filter, part?, as? } }
 * as built where lists, bound to page filters / variables, a clause with no
 * value dropped. Values compare as dates when both sides read as dates (ISO
 * text, epoch milliseconds, Firestore timestamps { seconds | _seconds },
 * { $timestamp }), as numbers when both are numeric, else as text
 * (equality ignores case). Applied to at most the rows one read keeps
 * (its row limit: the widget's max_rows, else the reference's — rowCapOf).
 */

export type MemoryClause = ReferenceClause & { apply?: 'server' | 'memory' }

/** The widget's inputs without memory clauses, and the clauses to apply in memory (reference_where + apply: "memory"). */
export function splitMemoryClauses(inputs: Record<string, ReferenceInputValue> | null | undefined, where: readonly MemoryClause[] | null | undefined): { inputs: Record<string, ReferenceInputValue>; memory: MemoryClause[] } {
  const memory: MemoryClause[] = [...(where ?? [])]
  const out: Record<string, ReferenceInputValue> = {}
  for (const [name, v] of Object.entries(inputs ?? {})) {
    if (v && typeof v === 'object' && 'build' in v) {
      // is_set / is_not_set are never sent: no API filters on a missing field.
      const inMemory = (c: MemoryClause) => c.apply === 'memory' || c.op === 'is_set' || c.op === 'is_not_set'
      const server = (v.build as MemoryClause[]).filter((c) => !inMemory(c))
      memory.push(...(v.build as MemoryClause[]).filter(inMemory))
      out[name] = { build: server } as ReferenceInputValue
    } else out[name] = v
  }
  return { inputs: out, memory }
}

/** Every built clause moved to memory (the retry after a missing-index error). */
export function allClausesInMemory(inputs: Record<string, ReferenceInputValue> | null | undefined, where: readonly MemoryClause[] | null | undefined): { inputs: Record<string, ReferenceInputValue>; memory: MemoryClause[]; moved: number } {
  const memory: MemoryClause[] = [...(where ?? [])]
  const out: Record<string, ReferenceInputValue> = {}
  let moved = 0
  for (const [name, v] of Object.entries(inputs ?? {})) {
    if (v && typeof v === 'object' && 'build' in v) { memory.push(...(v.build as MemoryClause[])); moved += v.build.length; continue }
    out[name] = v
  }
  return { inputs: out, memory, moved }
}

/** Does any input build a where list? */
export const buildsWhere = (inputs: Record<string, ReferenceInputValue> | null | undefined) => Object.values(inputs ?? {}).some((v) => !!v && typeof v === 'object' && 'build' in v && v.build.length > 0)

/** An error text that says the source needs an index for this query (Firestore FAILED_PRECONDITION). */
export const isMissingIndexError = (text: unknown) => /FAILED_PRECONDITION|requires an index|needs? (a )?composite index|create_composite/i.test(String(text ?? ''))

function readPath(record: any, path: string): unknown {
  if (record && typeof record === 'object' && path in record) return record[path]
  let v = record
  for (const part of path.replace(/\[(\d+)\]/g, '.$1').split('.')) {
    if (v === null || v === undefined) return undefined
    v = v[part]
  }
  return v
}

/** Milliseconds when the value reads as a date / time, else null. */
function asTime(v: unknown): number | null {
  if (v instanceof Date) return v.getTime()
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>
    if (typeof o.$timestamp === 'string') return asTime(o.$timestamp)
    const s = typeof o.seconds === 'number' ? o.seconds : typeof o._seconds === 'number' ? o._seconds : null
    if (s !== null) return s * 1000 + Math.floor(Number(o.nanoseconds ?? o._nanoseconds ?? 0) / 1e6)
    return null
  }
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(v.trim())) {
    const t = Date.parse(v.trim())
    return Number.isNaN(t) ? null : t
  }
  return null
}

const EPOCH_MS_MIN = 946_684_800_000 // 2000-01-01: a number this large next to a date is epoch milliseconds
const asNumber = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null)

/** -1 / 0 / 1, or null when the two can't be ordered. */
function compare(a: unknown, b: unknown): number | null {
  if (a === null || a === undefined || b === null || b === undefined) return null
  const ta = asTime(a), tb = asTime(b)
  if (ta !== null || tb !== null) {
    const x = ta ?? (asNumber(a) !== null && asNumber(a)! >= EPOCH_MS_MIN ? asNumber(a) : null)
    const y = tb ?? (asNumber(b) !== null && asNumber(b)! >= EPOCH_MS_MIN ? asNumber(b) : null)
    if (x !== null && y !== null) return Math.sign(x - y)
  }
  const na = asNumber(a), nb = asNumber(b)
  if (na !== null && nb !== null && (typeof a === 'number' || typeof b === 'number' || (typeof a === 'string' && typeof b === 'string'))) return Math.sign(na - nb)
  if (typeof a === 'boolean' || typeof b === 'boolean') return String(a).toLowerCase() === String(b).toLowerCase() ? 0 : null
  if (typeof a === 'object' || typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b) ? 0 : null
  const sa = String(a).toLowerCase(), sb = String(b).toLowerCase()
  return sa === sb ? 0 : sa < sb ? -1 : 1
}

const equal = (a: unknown, b: unknown) => compare(a, b) === 0

/** Missing, null, blank text or an empty list. */
const notSet = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0)

/** Does one record satisfy one resolved clause? */
export function matchesClause(record: Record<string, unknown>, clause: { field: string; op: string; value: unknown }): boolean {
  const v = readPath(record, clause.field)
  const want = clause.value
  const list = Array.isArray(want) ? want : [want]
  switch (clause.op) {
    case '==': return equal(v, want)
    case '!=': return !equal(v, want)
    case '<': { const c = compare(v, want); return c !== null && c < 0 }
    case '<=': { const c = compare(v, want); return c !== null && c <= 0 }
    case '>': { const c = compare(v, want); return c !== null && c > 0 }
    case '>=': { const c = compare(v, want); return c !== null && c >= 0 }
    case 'in': return list.some((w) => equal(v, w))
    case 'not-in': return !list.some((w) => equal(v, w))
    case 'array-contains': return Array.isArray(v) && v.some((x) => equal(x, want))
    case 'array-contains-any': return Array.isArray(v) && v.some((x) => list.some((w) => equal(x, w)))
    case 'is_set': return !notSet(v)
    case 'is_not_set': return notSet(v)
    default: return true
  }
}

/** The records that satisfy every clause (clauses resolved against the page's filters; one without a value is dropped). */
export function filterInMemory<T extends Record<string, unknown>>(records: readonly T[], clauses: readonly MemoryClause[] | null | undefined, ctx: ResolveContext): T[] {
  if (!clauses?.length) return [...records]
  const where = buildWhere(clauses, ctx)
  if (!where) return [...records]
  return records.filter((r) => where.every((c) => matchesClause(r, c)))
}
