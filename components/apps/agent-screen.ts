"use client"

import { useEffect, useMemo, useRef } from "react"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import { registerAppScreen } from "@/lib/assistants/client-registry"
import { recordSummaryOf, rowSummary, shortText, widgetFilterKeys } from "@/lib/assistants/screen-context"
import type { AppScreenPage } from "@/lib/assistants/types"
import { bindingValues, type AppScope } from "@/lib/apps/variables"
import { decodePanels, defaultTitle } from "@/lib/apps/panels"
import { previewArgsOf } from "@/lib/apps/versions"
import type { FilterValues } from "@/lib/apps/widgets"
import type { AppDetail, AppPage, AppWidget, WidgetConfig } from "@/lib/apps/schema"

/**
 * The Agent sees the app page on screen (lib/assistants/screen-context.ts):
 * the page runtime (components/apps/runtime.tsx) calls this once per page —
 * the main page and each page opened in a panel. It registers how to read
 * the page's CURRENT values when a message is sent (filters, parameters,
 * variables, the values widget reads bind to, the record the page is about,
 * clicked rows, active tabs, widgets a rule hid) and keeps the "Looking at"
 * chip's record title up to date from what the record widget loaded.
 *
 * Nothing is fetched for the Agent here: the record comes from the widget's
 * own cached read (react-query), so it is exactly what the person sees. The
 * snapshot goes only to this person's own Agent request.
 */

interface Live { app: AppDetail; page: AppPage; scope: AppScope; filters: FilterValues; hidden: ReadonlySet<string> }

const RECORD_TYPES = new Set(["record_details", "record_card"])

/** The widget that says which record the page is about: a record details / record card bound to a filter, parameter or variable. */
export function recordWidgetOf(widgets: readonly AppWidget[]): AppWidget | null {
  return widgets.find((w) => RECORD_TYPES.has(w.type) && widgetFilterKeys(w.config).length > 0) ?? null
}

/** The current values for binding keys: page filter ids from the filters, var. / param. / sys. keys from the scope. */
function valuesFor(keys: readonly string[], live: Live): Record<string, string | null> {
  const scoped = keys.filter((k) => /^(param|var|sys)\./.test(k))
  const out: Record<string, string | null> = scoped.length ? bindingValues(scoped, live.scope) : {}
  for (const k of keys) {
    if (k in out) continue
    const v = live.filters[k]
    out[k] = v === null || v === undefined || v === "" ? null : typeof v === "string" ? v.slice(0, 200) : JSON.stringify(v).slice(0, 200)
  }
  return out
}

/** The record widget's loaded data for the current key (its cached read), or null. */
function cachedRecord(client: QueryClient, live: Live, widget: AppWidget) {
  const key = valuesFor(widgetFilterKeys(widget.config), live)
  const queries = client.getQueryCache().findAll({ queryKey: ["apps", "widget", live.app.id, live.page.id, widget.id] })
  let best: { data: unknown; at: number } | null = null
  for (const q of queries) {
    if (q.state.data === undefined) continue
    const sent = (q.queryKey[5] ?? {}) as Record<string, unknown>
    const same = Object.entries(key).every(([k, v]) => {
      const s = sent[k]
      return (s === undefined || s === null || s === "" ? null : typeof s === "string" ? s.slice(0, 200) : JSON.stringify(s).slice(0, 200)) === v
    })
    if (!same) continue
    if (!best || q.state.dataUpdatedAt > best.at) best = { data: q.state.data, at: q.state.dataUpdatedAt }
  }
  const summary = best ? recordSummaryOf(best.data) : null
  return { key, summary }
}

/** The tab a tabs widget shows: the last one the person picked here, else the URL's ?t.<id>, else their remembered one, else the first. */
function activeTab(widget: AppWidget, scope: AppScope): number {
  const c = widget.config as WidgetConfig<"tabs">
  const count = c.tabs?.length ?? 0
  const picked = (scope.widget?.[widget.id] as { tab?: unknown } | undefined)?.tab
  if (Number.isInteger(picked) && (picked as number) >= 0 && (picked as number) < count) return picked as number
  if (typeof window === "undefined" || !c.remember) return 0
  const fromUrl = Number(new URLSearchParams(window.location.search).get(`t.${widget.id}`))
  if (Number.isInteger(fromUrl) && fromUrl >= 0 && fromUrl < count) return fromUrl
  try { const v = Number(window.localStorage.getItem(`ut:apps:tab:${widget.id}`)); if (Number.isInteger(v) && v >= 0 && v < count) return v } catch { /* storage unavailable */ }
  return 0
}

const textValues = (o: Record<string, unknown> | undefined) => Object.fromEntries(Object.entries(o ?? {}).slice(0, 40).map(([k, v]) => [k, shortText(v, 200) || null]))

/** The page's values as they are now (lib/assistants/types.ts AppScreenPage). */
export function appScreenSnapshot(live: Live, client: QueryClient, inPanel: boolean): AppScreenPage {
  const { app, page, scope, filters, hidden } = live
  const widgets = page.layout.widgets
  const title = (id: string) => shortText(widgets.find((w) => w.id === id)?.title, 80) || null
  // What widget reads bind to (var. / param. / sys. keys), as the page sends them.
  const scoped = [...new Set(widgets.flatMap((w) => widgetFilterKeys(w.config)).filter((k) => /^(param|var|sys)\./.test(k)))]
  const recordWidget = recordWidgetOf(widgets)
  const record = recordWidget ? cachedRecord(client, live, recordWidget) : null
  const selected = Object.entries(scope.widget ?? {}).flatMap(([id, st]) => {
    const s = st as { selected?: unknown; value?: unknown }
    if (s.selected === undefined && s.value === undefined) return []
    if ((s.selected === null || s.selected === undefined) && (s.value === null || s.value === undefined)) return []
    return [{ widget_id: id, widget_title: title(id), value: shortText(s.value, 200) || null, ...(s.selected && typeof s.selected === "object" ? { row: rowSummary(s.selected) } : {}) }]
  }).slice(0, 6)
  const tabs = widgets.filter((w) => w.type === "tabs").slice(0, 8).map((w) => {
    const index = activeTab(w, scope)
    return { widget_id: w.id, widget_title: shortText(w.title, 80) || null, index, label: shortText((w.config as WidgetConfig<"tabs">).tabs?.[index]?.label, 40) }
  })
  const preview = previewArgsOf(app)
  return {
    app_id: app.id, app_name: app.name, app_slug: app.slug,
    page_id: page.id, page_slug: page.slug, page_title: page.title,
    ...(inPanel ? { in_panel: true } : {}),
    ...(preview.draft ? { draft: true } : {}),
    ...(preview.as_role ? { as_role: preview.as_role } : {}),
    filters: Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined).slice(0, 40)) as AppScreenPage["filters"],
    filter_labels: Object.fromEntries(page.filters.map((f) => [f.id, shortText((f as { label?: unknown }).label, 60) || f.id])),
    params: textValues(scope.param),
    variables: textValues(scope.var),
    bindings: scoped.length ? bindingValues(scoped.slice(0, 40), scope) : {},
    record: recordWidget && record ? {
      widget_id: recordWidget.id, widget_title: shortText(recordWidget.title, 80) || null, key: record.key,
      title: record.summary?.title ?? null, subtitle: record.summary?.subtitle ?? null, fields: record.summary?.fields ?? [],
    } : null,
    selected,
    tabs,
    hidden: [...hidden].slice(0, 40),
  }
}

/** Other panels open over the page (a form, a record, a task…), from the URL's panel stack. */
export function openPanelsOf(search: string): string[] {
  const raw = new URLSearchParams(search).get("panel")
  return decodePanels(raw).filter((p) => p.target.t !== "page").map((p) => {
    const t = p.target
    const id = t.t === "record" ? `table ${t.table}${t.row ? `, row ${t.row}` : ", new record"}` : "id" in t ? `id ${t.id}` : ""
    return `${p.title || defaultTitle(t)} (${t.t}${id ? `, ${id}` : ""})`
  }).slice(0, 5)
}

/** Register the page with the Agent (the page runtime calls it; nothing in the builder's canvas preview). */
export function useAgentAppScreen({ app, page, scope, filters, hidden, inPanel, preview }: Live & { inPanel: boolean; preview: boolean }) {
  const client = useQueryClient()
  const live = useRef<Live>({ app, page, scope, filters, hidden })
  useEffect(() => { live.current = { app, page, scope, filters, hidden } })
  const recordWidget = useMemo(() => recordWidgetOf(page.layout.widgets), [page.layout.widgets])
  const where = `${app.name} › ${page.title}`
  useEffect(() => {
    if (preview) return
    const reg = registerAppScreen({ inPanel, chip: where, snapshot: () => appScreenSnapshot(live.current, client, inPanel), open: () => (inPanel ? [] : openPanelsOf(window.location.search)) })
    if (!recordWidget) return reg.unregister
    const update = () => {
      const title = cachedRecord(client, live.current, recordWidget).summary?.title
      reg.setChip(title ? `${title} · ${where}` : where)
    }
    update()
    const unsubscribe = client.getQueryCache().subscribe((e) => {
      const k = e.query.queryKey
      if (k[0] === "apps" && k[1] === "widget" && k[4] === recordWidget.id) update()
    })
    return () => { unsubscribe(); reg.unregister() }
  }, [preview, inPanel, client, recordWidget, where])
}
