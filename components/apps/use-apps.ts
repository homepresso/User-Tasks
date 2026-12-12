"use client"

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { serverQuery } from "@/lib/server-read"
import { usePermissions } from "@/lib/permissions-context"
import { useWorkspaceId } from "@/lib/dashboard-auth-context"
import { pushRecent } from "@/lib/apps/access"
import type { AppSummary } from "@/lib/apps/schema"
import { MAX_FAVORITE_APPS, type FavoriteApp, type FavoriteAppSummary, type FavoriteAppsList } from "@/lib/apps/favorites"
import type { NavSearchEntry } from "@/lib/apps/nav-search"
import { MAX_FAVORITE_REPORTS, favoriteKey, mergeFavorites, type FavoriteMenuItem, type FavoriteReport, type FavoriteReportSummary, type FavoriteReportsList } from "@/lib/favorites/menu"
import { reorderFavoriteApps, reorderFavorites, setAppFavorite, setFavoriteAppExpanded, setReportFavorite } from "@/app/actions/apps"

export const MY_APPS_QUERY_KEY = ["apps", "mine"] as const

/** The apps the signed-in person can open (one cached query: Apps menu, Apps page). */
export function useMyApps() {
  const query = useQuery({
    queryKey: MY_APPS_QUERY_KEY,
    queryFn: async () => ((await serverQuery("apps.mine", {})) ?? []) as AppSummary[],
    staleTime: 60_000,
  })
  return { apps: query.data ?? [], loading: query.isPending, error: query.error }
}

export function useInvalidateApps() {
  const client = useQueryClient()
  return useCallback(() => client.invalidateQueries({ queryKey: ["apps"] }), [client])
}

/**
 * Per person and per workspace (B3: apps of workspace A never show as recent
 * in B). The old unkeyed `ut:apps:recent:<user>` entries are no longer read
 * (they were per browser, across workspaces) and are removed on first use.
 */
export const recentAppsKey = (userId: string | null, workspaceId: string | null) => `ut:apps:recent:${userId ?? "anon"}:${workspaceId ?? "none"}`
const legacyRecentKey = (userId: string | null) => `ut:apps:recent:${userId ?? "anon"}`

const RECENT_EVENT = "ut:apps:recent"

function subscribeRecent(onChange: () => void) {
  window.addEventListener("storage", onChange)
  window.addEventListener(RECENT_EVENT, onChange)
  return () => { window.removeEventListener("storage", onChange); window.removeEventListener(RECENT_EVENT, onChange) }
}

function readStorage(key: string): string {
  try { return window.localStorage.getItem(key) ?? "[]" } catch { return "[]" }
}

function parseRecent(raw: string): string[] {
  try {
    const value = JSON.parse(raw)
    return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string").slice(0, 8) : []
  } catch { return [] }
}

/** Recently opened app ids (most recent first), per person and workspace, in this browser. */
export function useRecentApps(): [string[], (id: string) => void] {
  const { userId } = usePermissions()
  const workspaceId = useWorkspaceId()
  const key = recentAppsKey(userId, workspaceId)
  useEffect(() => {
    try { window.localStorage.removeItem(legacyRecentKey(userId)) } catch { /* storage unavailable */ }
  }, [userId])
  const raw = useSyncExternalStore(subscribeRecent, () => readStorage(key), () => "[]")
  const recent = useMemo(() => parseRecent(raw), [raw])
  const remember = useCallback((id: string) => {
    if (!workspaceId) return
    const next = pushRecent(parseRecent(readStorage(key)), id)
    try { window.localStorage.setItem(key, JSON.stringify(next)) } catch { /* storage unavailable */ }
    window.dispatchEvent(new Event(RECENT_EVENT))
  }, [key, workspaceId])
  return [recent, remember]
}

export function appHref(app: Pick<AppSummary, "slug" | "home_page">, page?: string | null): string {
  const target = page ?? app.home_page
  return target ? `/apps/${app.slug}/${target}` : `/apps/${app.slug}`
}

/* ── Favourite apps (side menu Favourites, stars) ─────────────────────── */

/** Per workspace (the list differs per workspace; ["apps"] invalidation refreshes it). */
export const favoriteAppsQueryKey = (workspaceId: string | null) => ["apps", "favorites", workspaceId ?? "none"] as const
export const appNavQueryKey = (workspaceId: string | null, app: string) => ["apps", "nav", workspaceId ?? "none", app] as const

const EMPTY_FAVORITES: FavoriteAppsList = { apps: [], total: 0, max: MAX_FAVORITE_APPS }

/** My favourite apps I can still open, in my order (one cached query: side menu, stars). */
export function useFavoriteApps() {
  const { can } = usePermissions()
  const workspaceId = useWorkspaceId()
  const enabled = can("apps.view" as never) || can("apps.manage" as never)
  const query = useQuery({
    queryKey: favoriteAppsQueryKey(workspaceId),
    queryFn: async () => ((await serverQuery("apps.favorites", {})) ?? EMPTY_FAVORITES) as FavoriteAppsList,
    enabled,
    staleTime: 60_000,
  })
  const data = query.data ?? EMPTY_FAVORITES
  return { favorites: data.apps, max: data.max, migrationPending: !!data.migration_pending, loading: enabled && query.isPending, enabled }
}

/** One app's navigation (links the caller may open), read when `enabled` (a favourite expanded). */
export function useAppNav(app: string, enabled: boolean) {
  const workspaceId = useWorkspaceId()
  const query = useQuery({
    queryKey: appNavQueryKey(workspaceId, app),
    queryFn: async () => ((await serverQuery("apps.nav", { app })) ?? { entries: [] }) as { app_id: string; slug: string; entries: NavSearchEntry[] },
    enabled,
    staleTime: 60_000,
  })
  return { entries: query.data?.entries ?? [], loading: enabled && query.isPending, error: query.isError }
}

/** Star / unstar, reorder and expand favourites: optimistic, rolled back when the server refuses. */
export function useFavoriteAppActions() {
  const client = useQueryClient()
  const workspaceId = useWorkspaceId()
  return useMemo(() => {
    const key = favoriteAppsQueryKey(workspaceId)
    const current = () => client.getQueryData<FavoriteAppsList>(key) ?? EMPTY_FAVORITES
    const apply = async <T,>(next: FavoriteApp[], call: () => Promise<{ ok: boolean; error?: string } & T>): Promise<string | null> => {
      const previous = current()
      await client.cancelQueries({ queryKey: key })
      client.setQueryData<FavoriteAppsList>(key, { ...previous, apps: next, total: next.length })
      const result = await call()
      if (!result.ok) client.setQueryData(key, previous)
      void client.invalidateQueries({ queryKey: key })
      return result.ok ? null : result.error ?? "Could not update your favourite apps."
    }
    return {
      /** Add (true) or remove (false); returns an error message or null. */
      toggle: (app: FavoriteAppSummary, on: boolean) => {
        const list = current().apps.filter((f) => f.id !== app.id)
        const next = on ? [...list, { ...app, subtitle: app.subtitle ?? null, icon: app.icon ?? null, color: app.color ?? null, home_page: app.home_page ?? null, position: Math.max(list.length - 1, ...list.map((f) => f.position), ...(client.getQueryData<FavoriteReportsList>(favoriteReportsQueryKey(workspaceId))?.reports ?? []).map((r) => r.position)) + 1, expanded: false, favorited_at: new Date().toISOString() }] : list
        return apply(next, () => setAppFavorite(app.id, on))
      },
      /** The new order of the shown favourites (app ids). */
      reorder: (ids: string[]) => {
        const byId = new Map(current().apps.map((f) => [f.id, f]))
        const next = ids.flatMap((id, position) => { const f = byId.get(id); return f ? [{ ...f, position }] : [] })
        return apply(next, () => reorderFavoriteApps(ids))
      },
      setExpanded: (id: string, expanded: boolean) => {
        const next = current().apps.map((f) => (f.id === id ? { ...f, expanded } : f))
        return apply(next, () => setFavoriteAppExpanded(id, expanded))
      },
    }
  }, [client, workspaceId])
}

/* ── Favourite reports (side menu Favourites with apps, stars) ────────── */

/** Per workspace (["reports"] invalidation — report edits, sharing, deletes — refreshes it). */
export const favoriteReportsQueryKey = (workspaceId: string | null) => ["reports", "favorites", workspaceId ?? "none"] as const

const EMPTY_FAVORITE_REPORTS: FavoriteReportsList = { reports: [], total: 0, max: MAX_FAVORITE_REPORTS }

/** My favourite reports I can still see, in my order (one cached query: side menu, stars). */
export function useFavoriteReports() {
  const { can } = usePermissions()
  const workspaceId = useWorkspaceId()
  const enabled = can("reports.view" as never)
  const query = useQuery({
    queryKey: favoriteReportsQueryKey(workspaceId),
    queryFn: async () => ((await serverQuery("reports.favorites", {})) ?? EMPTY_FAVORITE_REPORTS) as FavoriteReportsList,
    enabled,
    staleTime: 60_000,
  })
  const data = query.data ?? EMPTY_FAVORITE_REPORTS
  return { favorites: data.reports, max: data.max, migrationPending: !!data.migration_pending, loading: enabled && query.isPending, enabled }
}

/** The side menu's Favourites: apps and reports in one list, in my order. */
export function useFavoritesMenu(): FavoriteMenuItem[] {
  const { favorites: apps } = useFavoriteApps()
  const { favorites: reports } = useFavoriteReports()
  return useMemo(() => mergeFavorites(apps, reports), [apps, reports])
}

/** Star / unstar a report and reorder the combined list: optimistic, rolled back when the server refuses. */
export function useFavoriteReportActions() {
  const client = useQueryClient()
  const workspaceId = useWorkspaceId()
  return useMemo(() => {
    const reportsKey = favoriteReportsQueryKey(workspaceId)
    const appsKey = favoriteAppsQueryKey(workspaceId)
    const currentReports = () => client.getQueryData<FavoriteReportsList>(reportsKey) ?? EMPTY_FAVORITE_REPORTS
    const currentApps = () => client.getQueryData<FavoriteAppsList>(appsKey) ?? EMPTY_FAVORITES
    const topPosition = () => Math.max(-1, ...currentApps().apps.map((a) => a.position), ...currentReports().reports.map((r) => r.position))
    return {
      /** Add (true) or remove (false); returns an error message or null. */
      toggle: async (report: FavoriteReportSummary, on: boolean): Promise<string | null> => {
        const previous = currentReports()
        const list = previous.reports.filter((f) => f.id !== report.id)
        const next: FavoriteReport[] = on ? [...list, { id: report.id, name: report.name, visualization: report.visualization ?? null, position: topPosition() + 1, favorited_at: new Date().toISOString() }] : list
        await client.cancelQueries({ queryKey: reportsKey })
        client.setQueryData<FavoriteReportsList>(reportsKey, { ...previous, reports: next, total: next.length })
        const result = await setReportFavorite(report.id, on)
        if (!result.ok) client.setQueryData(reportsKey, previous)
        void client.invalidateQueries({ queryKey: reportsKey })
        return result.ok ? null : result.error ?? "Could not update your favourite reports."
      },
      /** The new order of the whole Favourites list (keys app:<id> / report:<id>). */
      reorder: async (keys: string[]): Promise<string | null> => {
        const prevApps = currentApps()
        const prevReports = currentReports()
        const place = new Map(keys.map((k, i) => [k, i]))
        const apps = prevApps.apps.map((a) => ({ ...a, position: place.get(favoriteKey("app", a.id)) ?? a.position }))
        const reports = prevReports.reports.map((r) => ({ ...r, position: place.get(favoriteKey("report", r.id)) ?? r.position }))
        await Promise.all([client.cancelQueries({ queryKey: appsKey }), client.cancelQueries({ queryKey: reportsKey })])
        client.setQueryData<FavoriteAppsList>(appsKey, { ...prevApps, apps: [...apps].sort((a, b) => a.position - b.position) })
        client.setQueryData<FavoriteReportsList>(reportsKey, { ...prevReports, reports: [...reports].sort((a, b) => a.position - b.position) })
        const result = await reorderFavorites(keys)
        if (!result.ok) { client.setQueryData(appsKey, prevApps); client.setQueryData(reportsKey, prevReports) }
        void client.invalidateQueries({ queryKey: appsKey })
        void client.invalidateQueries({ queryKey: reportsKey })
        return result.ok ? null : result.error ?? "Could not reorder your favourites."
      },
    }
  }, [client, workspaceId])
}
