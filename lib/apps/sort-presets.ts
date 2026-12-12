import { z } from 'zod'

/**
 * Named sorts picked by a page filter (pure, client-safe;
 * __tests__/apps-sort-presets.test.ts): a data_grid / card_view lists
 * sort_presets [{ value, label, sort: [{ field, dir, nulls }] }] and names
 * the text filter holding the choice (sort_filter). Compound keys apply in
 * order; nulls first or last (default last). A viewer's header click still
 * wins on grids. Applied to the rows in memory (API reference / report
 * sources; a data table uses the first key).
 */

const field = z.string().trim().min(1).max(120)
export const sortKeySchema = z.object({ field, dir: z.enum(['asc', 'desc']).default('asc'), nulls: z.enum(['first', 'last']).optional() }).strict()
export const sortPresetsShape = {
  sort_presets: z.array(z.object({ value: z.string().trim().min(1).max(80), label: z.string().trim().max(80).nullable().optional(), sort: z.array(sortKeySchema).min(1).max(4) }).strict()).max(12).optional(),
  /** The page filter (a text filter, e.g. with these preset values as options) that picks the preset; its default picks the first sort. */
  sort_filter: z.string().max(40).nullable().optional(),
}
export type SortKey = { field: string; dir?: 'asc' | 'desc'; nulls?: 'first' | 'last' }
export type SortPresets = { sort_presets?: Array<{ value: string; label?: string | null; sort: SortKey[] }>; sort_filter?: string | null }

/** The keys of the preset the filter picks (else the first preset), or null when there are none. */
export function presetSort(c: SortPresets, filters: Record<string, unknown> | null | undefined): SortKey[] | null {
  const presets = c.sort_presets ?? []
  if (!presets.length) return null
  const raw = c.sort_filter ? filters?.[c.sort_filter] : null
  const want = typeof raw === 'string' ? raw : null
  return (presets.find((p) => p.value === want) ?? presets[0]).sort
}

const pick = (r: unknown, p: string): unknown => (r && typeof r === 'object' && p in (r as object) ? (r as Record<string, unknown>)[p] : p.split('.').reduce((v: any, k) => (v == null || k === '__proto__' ? undefined : v[k]), r))
const blank = (v: unknown) => v === null || v === undefined || v === ''
const asNum = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null)
const asTime = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? Date.parse(v) : v && typeof v === 'object' && typeof (v as { seconds?: unknown }).seconds === 'number' ? (v as { seconds: number }).seconds * 1000 : v && typeof v === 'object' && typeof (v as { _seconds?: unknown })._seconds === 'number' ? (v as { _seconds: number })._seconds * 1000 : null)

function compare(a: unknown, b: unknown): number {
  const na = asNum(a), nb = asNum(b)
  if (na !== null && nb !== null) return na - nb
  const ta = asTime(a), tb = asTime(b)
  if (ta !== null && tb !== null && !Number.isNaN(ta) && !Number.isNaN(tb)) return ta - tb
  if (typeof a === 'boolean' || typeof b === 'boolean') return Number(!!a) - Number(!!b)
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
}

/** Rows sorted by the keys in order (stable; empty values first / last per key). */
export function sortByKeys<T>(rows: readonly T[], keys: readonly SortKey[]): T[] {
  return rows.map((r, i) => ({ r, i })).sort((x, y) => {
    for (const k of keys) {
      const a = pick(x.r, k.field), b = pick(y.r, k.field)
      const ea = blank(a), eb = blank(b)
      if (ea || eb) {
        if (ea && eb) continue
        const nullsFirst = k.nulls === 'first'
        return ea ? (nullsFirst ? -1 : 1) : (nullsFirst ? 1 : -1)
      }
      const c = compare(a, b)
      if (c) return k.dir === 'desc' ? -c : c
    }
    return x.i - y.i
  }).map((e) => e.r)
}
