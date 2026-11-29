/**
 * Paging shared by the Packages page lists (Installed, Authored here, the
 * gallery picker): one page cut from an already filtered and sorted list,
 * the page clamped to the last one (a filter that shrinks the list never
 * leaves an empty page behind), and the gallery's "Show more" window that
 * starts again whenever the filters change.
 */

export interface Paged<R> {
  rows: R[]
  total: number
  /** The page actually shown (clamped to 1 … last). */
  page: number
  pages: number
}

export function pageOf<R>(rows: readonly R[], page: number, pageSize: number): Paged<R> {
  const size = Math.max(1, Math.floor(pageSize) || 1)
  const pages = Math.max(1, Math.ceil(rows.length / size))
  const current = Math.min(Math.max(1, Math.floor(page) || 1), pages)
  return { rows: rows.slice((current - 1) * size, current * size), total: rows.length, page: current, pages }
}

/** A page number from the URL (`?page=`): a positive integer, else 1. */
export function parsePage(value: string | null | undefined): number {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : 1
}

/** A page size from the URL (`?size=`): one of the offered sizes, else the default. */
export function parsePageSize(value: string | null | undefined, sizes: readonly number[], fallback: number): number {
  const n = Number(value)
  return sizes.includes(n) ? n : fallback
}

/**
 * "Show more" over a list: how many are shown for the current filters. The
 * window is keyed by the filters, so a new search, filter or sort starts
 * again from the first step without an effect (keep `{ key, shown }` in
 * state and pass it through).
 */
export interface ShowMoreState { key: string; shown: number }

export function showMoreWindow(state: ShowMoreState | null, key: string, step: number, total: number): { shown: number; remaining: number; state: ShowMoreState } {
  const base = state && state.key === key ? state.shown : step
  const shown = Math.min(Math.max(step, base), Math.max(total, 0))
  return { shown, remaining: Math.max(0, total - shown), state: { key, shown: Math.max(step, base) } }
}

export function showMore(state: ShowMoreState | null, key: string, step: number): ShowMoreState {
  const base = state && state.key === key ? state.shown : step
  return { key, shown: Math.max(step, base) + step }
}
