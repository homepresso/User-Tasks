/**
 * The side menu's Favourites: favourite apps and favourite reports in one
 * list, in the person's order. The pure rules behind
 * lib/services/favorite-slots.ts, lib/services/report-favorites.ts,
 * lib/services/favorites.ts and components/apps/favorite-apps.tsx. Tested in
 * __tests__/report-favorites.test.ts.
 *
 * Each favourite is a stored row in app_favorites or report_favorites; both
 * tables' `position` share one number space per person per workspace, so
 * the menu is the two lists merged by position (then when added, then kind
 * and id — stable). Reordering writes both tables.
 */

import type { FavoriteApp } from '@/lib/apps/favorites'
import { MAX_FAVORITE_POSITION } from '@/lib/apps/favorites'

export type FavoriteKind = 'app' | 'report'

/** At most this many favourite reports per person per workspace. */
export const MAX_FAVORITE_REPORTS = 20

/** A stored favourite of either kind (its row's place in the person's order). */
export interface FavoriteSlot { kind: FavoriteKind; id: string; position: number; created_at?: string | null }

/** What the menu needs of a report the person can see. */
export interface FavoriteReportSummary {
  id: string
  name: string
  /** The report's visualization (table, bar, line, pie…): picks the menu icon. */
  visualization: string | null
}

export interface FavoriteReport extends FavoriteReportSummary {
  position: number
  favorited_at: string | null
}

export interface FavoriteReportsList {
  reports: FavoriteReport[]
  total: number
  max: number
  /** The table is missing (migration not applied): nothing is listed, writes answer 503. */
  migration_pending?: boolean
}

export type FavoriteMenuItem = ({ kind: 'app' } & FavoriteApp) | ({ kind: 'report' } & FavoriteReport)

export interface FavoritesMenu {
  items: FavoriteMenuItem[]
  total: number
  /** Either table is missing (that kind is not listed). */
  migration_pending?: boolean
}

export interface StoredReportRow { report_id: string; position: number; created_at?: string | null }

/** The key of a favourite in the combined list: `app:<id>` or `report:<id>`. */
export const favoriteKey = (kind: FavoriteKind, id: string): string => `${kind}:${id}`

export function parseFavoriteKey(key: string): { kind: FavoriteKind; id: string } | null {
  const m = /^(app|report):(.+)$/.exec(String(key ?? ''))
  return m ? { kind: m[1] as FavoriteKind, id: m[2].toLowerCase() } : null
}

/** Combined stored order: position, then when it was added, then kind and id. */
export function sortSlots<T extends FavoriteSlot>(slots: readonly T[]): T[] {
  return [...slots].sort((a, b) => a.position - b.position
    || String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''))
    || a.kind.localeCompare(b.kind)
    || a.id.localeCompare(b.id))
}

/** The position for a new favourite of either kind: after the last one (null: renumber first). */
export function nextSlotPosition(slots: readonly FavoriteSlot[]): number | null {
  const last = slots.reduce((max, s) => Math.max(max, s.position), -1)
  return last + 1 > MAX_FAVORITE_POSITION ? null : last + 1
}

/**
 * The combined order after a mixed reorder request (keys `kind:id`): the
 * requested favourites that are stored first, in that order (duplicates
 * once), then every other stored favourite in its current order (hidden
 * ones included, so they keep their place relative to each other).
 */
export function mixedReorder(slots: readonly FavoriteSlot[], requested: readonly string[]): FavoriteSlot[] {
  const stored = sortSlots(slots)
  const byKey = new Map(stored.map((s) => [favoriteKey(s.kind, s.id), s]))
  const first: FavoriteSlot[] = []
  const taken = new Set<string>()
  for (const raw of requested) {
    const parsed = parseFavoriteKey(raw)
    const key = parsed ? favoriteKey(parsed.kind, parsed.id) : ''
    const slot = byKey.get(key)
    if (slot && !taken.has(key)) { first.push(slot); taken.add(key) }
  }
  return [...first, ...stored.filter((s) => !taken.has(favoriteKey(s.kind, s.id)))]
}

/**
 * The combined order when only one kind is reordered (the app-only and
 * report-only endpoints): the places that kind holds in the combined order
 * are filled with `orderedIds` (that kind's ids, all of them), the other
 * kind keeps its places.
 */
export function replaceKindOrder(slots: readonly FavoriteSlot[], kind: FavoriteKind, orderedIds: readonly string[]): FavoriteSlot[] {
  const stored = sortSlots(slots)
  const own = new Map(stored.filter((s) => s.kind === kind).map((s) => [s.id, s]))
  const queue = orderedIds.map((id) => own.get(id)).filter((s): s is FavoriteSlot => !!s)
  for (const s of own.values()) if (!queue.includes(s)) queue.push(s)
  return stored.map((s) => (s.kind === kind ? queue.shift()! : s))
}

/** The favourite reports the person is shown: stored order, only reports they can see, at most the cap. */
export function visibleFavoriteReports(rows: readonly StoredReportRow[], visible: readonly FavoriteReportSummary[]): FavoriteReport[] {
  const byId = new Map(visible.map((r) => [r.id, r]))
  const sorted = [...rows].sort((a, b) => a.position - b.position || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || a.report_id.localeCompare(b.report_id))
  const out: FavoriteReport[] = []
  for (const row of sorted) {
    const report = byId.get(row.report_id)
    if (!report || out.length >= MAX_FAVORITE_REPORTS) continue
    out.push({ id: report.id, name: report.name, visualization: report.visualization ?? null, position: row.position, favorited_at: row.created_at ?? null })
  }
  return out
}

/** The side menu's list: favourite apps and reports merged by position (stable). */
export function mergeFavorites(apps: readonly FavoriteApp[], reports: readonly FavoriteReport[]): FavoriteMenuItem[] {
  const items: FavoriteMenuItem[] = [
    ...apps.map((a) => ({ kind: 'app' as const, ...a })),
    ...reports.map((r) => ({ kind: 'report' as const, ...r })),
  ]
  return items.sort((a, b) => a.position - b.position
    || String(a.favorited_at ?? '').localeCompare(String(b.favorited_at ?? ''))
    || a.kind.localeCompare(b.kind)
    || a.id.localeCompare(b.id))
}

/** A saved report's page. */
export const reportHref = (id: string): string => `/reports/${encodeURIComponent(id)}`

/** The person is on the report's page (or a page under it). */
export function onReportPage(id: string, pathname: string): boolean {
  const href = reportHref(id)
  return pathname === href || pathname.startsWith(`${href}/`)
}
