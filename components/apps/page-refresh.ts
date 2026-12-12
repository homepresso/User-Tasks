import type { QueryClient } from "@tanstack/react-query"
import { askFresh } from "./widgets/fresh"

/**
 * The app header's Refresh: every widget on the page — including the ones
 * in tabs, drawers and side panels open on it (cross-app panels too) —
 * reads again, past the shared API reference cache (the fresh-read path a
 * widget's own Refresh uses: askFresh, lib/services/reference-read-cache.ts),
 * then the page's "Page refreshed" rules run (APP_PAGE_REFRESHED_EVENT, raised
 * by the page runtime). __tests__/apps-page-refresh.test.ts.
 */
export const APP_PAGE_REFRESHED_EVENT = "usertasks:app-page-refreshed"

export interface PageRefreshedDetail { app: string; page: string | null; at: string }

export async function refreshAppPage(client: QueryClient, app: { id: string }, page: string | null, target: EventTarget | null = typeof window === "undefined" ? null : window): Promise<string> {
  // Every app's widgets ("*"): panels on this page may show another app's page. Only widgets on screen read again.
  askFresh("*")
  await client.invalidateQueries({ queryKey: ["apps", "widget"] })
  const at = new Date().toISOString()
  target?.dispatchEvent(new CustomEvent<PageRefreshedDetail>(APP_PAGE_REFRESHED_EVENT, { detail: { app: app.id, page, at } }))
  return at
}
