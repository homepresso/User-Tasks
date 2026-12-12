/**
 * Favourite apps (F2): the pure rules behind lib/services/app-favorites.ts
 * and the side menu (components/apps/favorite-apps.tsx). Tested in
 * __tests__/app-favorites.test.ts.
 *
 * A favourite is a stored row (app, position, expanded). What the person is
 * shown is the rows whose app they can still open (listApps rules), in their
 * order; rows for apps they lost access to stay stored and hidden, so access
 * coming back restores them.
 */

/** At most this many favourite apps per person per workspace. */
export const MAX_FAVORITE_APPS = 20
/** Highest stored position (the table's CHECK). */
export const MAX_FAVORITE_POSITION = 1000

export interface FavoriteRow { app_id: string; position: number; expanded: boolean; created_at?: string | null }

export interface FavoriteAppSummary {
  id: string
  slug: string
  name: string
  subtitle: string | null
  icon: string | null
  color: string | null
  home_page: string | null
}

export interface FavoriteApp extends FavoriteAppSummary {
  position: number
  /** The app's navigation is shown open in the side menu. */
  expanded: boolean
  favorited_at: string | null
}

export interface FavoriteAppsList {
  apps: FavoriteApp[]
  total: number
  /** The most favourites a person can have in a workspace. */
  max: number
  /** The table is missing (migration not applied): nothing is listed, writes answer 503. */
  migration_pending?: boolean
}

/** Stored order: position, then when it was added, then id (stable). */
export function sortFavoriteRows<T extends FavoriteRow>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.position - b.position || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || a.app_id.localeCompare(b.app_id))
}

/** The favourites the person is shown: stored order, only apps they can open (`visible`), at most the cap. */
export function visibleFavorites(rows: readonly FavoriteRow[], visible: readonly FavoriteAppSummary[]): FavoriteApp[] {
  const byId = new Map(visible.map((a) => [a.id, a]))
  const out: FavoriteApp[] = []
  for (const row of sortFavoriteRows(rows)) {
    const app = byId.get(row.app_id)
    if (!app || out.length >= MAX_FAVORITE_APPS) continue
    out.push({
      id: app.id, slug: app.slug, name: app.name, subtitle: app.subtitle ?? null, icon: app.icon ?? null, color: app.color ?? null, home_page: app.home_page ?? null,
      position: row.position, expanded: !!row.expanded, favorited_at: row.created_at ?? null,
    })
  }
  return out
}

/**
 * The new order after a reorder request: the requested ids that are stored
 * favourites first (in the requested order, duplicates once), then every
 * other stored favourite in its current order (hidden ones included, so
 * they keep their place relative to each other). Returns app ids.
 */
export function reorderedIds(rows: readonly FavoriteRow[], requested: readonly string[]): string[] {
  const stored = sortFavoriteRows(rows).map((r) => r.app_id)
  const known = new Set(stored)
  const first: string[] = []
  for (const id of requested) if (known.has(id) && !first.includes(id)) first.push(id)
  return [...first, ...stored.filter((id) => !first.includes(id))]
}

/** The position for a new favourite: after the last one (renumbering is needed when it would pass the cap: null). */
export function nextFavoritePosition(rows: readonly FavoriteRow[]): number | null {
  const last = rows.reduce((max, r) => Math.max(max, r.position), -1)
  return last + 1 > MAX_FAVORITE_POSITION ? null : last + 1
}

/** Move one favourite up (-1) or down (+1) in the shown list; returns the new id order (unchanged at the ends). */
export function moveFavorite(ids: readonly string[], id: string, delta: -1 | 1): string[] {
  const from = ids.indexOf(id)
  const to = from + delta
  if (from < 0 || to < 0 || to >= ids.length) return [...ids]
  const next = [...ids]
  next.splice(from, 1)
  next.splice(to, 0, id)
  return next
}

/** Drag and drop: move `id` to where `overId` is; returns the new id order. */
export function dropFavorite(ids: readonly string[], id: string, overId: string): string[] {
  const from = ids.indexOf(id)
  const to = ids.indexOf(overId)
  if (from < 0 || to < 0 || from === to) return [...ids]
  const next = [...ids]
  next.splice(from, 1)
  next.splice(to, 0, id)
  return next
}

/** A navigation entry opens outside the app (an absolute link): a new tab. */
export function isExternalHref(href: string): boolean {
  return /^https?:\/\//i.test(href)
}

/** The side-menu entry for the page you're on: same path, no panel open by the entry. */
export function entryIsActive(href: string, pathname: string): boolean {
  if (isExternalHref(href) || href.includes('panel=')) return false
  const path = href.split(/[?#]/)[0]
  try { return decodeURIComponent(path) === decodeURIComponent(pathname) } catch { return path === pathname }
}

/** Entries grouped for display: consecutive entries of the same menu group share one label. */
export function groupEntries<T extends { group: string | null }>(entries: readonly T[]): Array<{ group: string | null; items: T[] }> {
  const out: Array<{ group: string | null; items: T[] }> = []
  for (const entry of entries) {
    const last = out[out.length - 1]
    if (last && last.group === entry.group) last.items.push(entry)
    else out.push({ group: entry.group, items: [entry] })
  }
  return out
}
