/*
 * Explicit refreshes (the widget's Refresh, a page "refresh" rule, after an action or a task outcome) ask the
 * server for a fresh answer: API reference reads otherwise answer from their shared cache (cache_ttl_s, then
 * stale-while-revalidate). A request counts as fresh for a few seconds after it was asked for.
 *
 * markDirty (an action changed what a widget shows, possibly on another page or app — components/apps/
 * optimistic-cache.ts): the widget's next read is fresh however much later it happens (going back to the
 * page), then the mark is consumed.
 */
const FRESH_WINDOW_MS = 10_000
const freshAsked = new Map<string, number>()
const dirty = new Set<string>()
/** Ask the next reads of these widgets (none given: every widget of the app; app "*": every app) for fresh data. */
export function askFresh(app: string, widgetIds?: readonly string[]) {
  const now = Date.now()
  if (!widgetIds?.length) freshAsked.set(app, now)
  else for (const id of widgetIds) freshAsked.set(`${app}:${id}`, now)
}
export function wantsFresh(app: string, widgetId: string): boolean {
  if (dirty.has(`${app}:${widgetId}`)) return true
  const at = Math.max(freshAsked.get("*") ?? 0, freshAsked.get(app) ?? 0, freshAsked.get(`${app}:${widgetId}`) ?? 0)
  return Date.now() - at < FRESH_WINDOW_MS
}
/** The widget's next read is fresh, whenever it happens. */
export function markDirty(app: string, widgetId: string) {
  dirty.add(`${app}:${widgetId}`)
}
/** A fresh read of the widget landed: its dirty mark is used up. */
export function consumeFresh(app: string, widgetId: string) {
  dirty.delete(`${app}:${widgetId}`)
}
