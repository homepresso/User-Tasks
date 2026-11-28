/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */
/**
 * "All pages" for Google list calls: every API pages with
 * pageToken → nextPageToken; the item array's name differs (items,
 * services, instances, topics …) and Compute's aggregated lists return a map
 * of scope → { instances: [...] }. mergePages concatenates whatever arrays a
 * page carries, one level into such maps too.
 */

export const DEFAULT_MAX_PAGES = 10
export const HARD_MAX_PAGES = 50
export const HARD_MAX_ITEMS = 5_000

const isPlain = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v)

export function maxPagesOf(value: unknown): number {
  const n = Math.floor(Number(value))
  return Number.isFinite(n) && n > 0 ? Math.min(n, HARD_MAX_PAGES) : DEFAULT_MAX_PAGES
}

/** Number of list items a page (or merged result) carries. */
export function countItems(page: Record<string, any>): number {
  let n = 0
  for (const v of Object.values(page)) {
    if (Array.isArray(v)) n += v.length
    else if (isPlain(v)) for (const inner of Object.values(v)) if (isPlain(inner)) for (const arr of Object.values(inner)) if (Array.isArray(arr)) n += arr.length
  }
  return n
}

export function mergePages(acc: Record<string, any>, page: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...acc }
  for (const [key, value] of Object.entries(page)) {
    const prev = out[key]
    if (Array.isArray(value)) out[key] = Array.isArray(prev) ? [...prev, ...value] : value
    else if (key === 'items' && isPlain(value) && isPlain(prev)) {
      // Compute aggregated list: { "zones/us-central1-a": { instances: [...] } | { warning } }
      const merged: Record<string, any> = { ...prev }
      for (const [scope, entry] of Object.entries(value)) {
        const before = merged[scope]
        if (isPlain(entry) && isPlain(before)) {
          const combined: Record<string, any> = { ...before, ...entry }
          for (const [k, arr] of Object.entries(entry)) if (Array.isArray(arr) && Array.isArray(before[k])) combined[k] = [...before[k], ...arr]
          merged[scope] = combined
        } else merged[scope] = entry
      }
      out[key] = merged
    } else if (!(key in out) || key === 'nextPageToken') out[key] = value
  }
  if (!('nextPageToken' in page)) delete out.nextPageToken
  return out
}
