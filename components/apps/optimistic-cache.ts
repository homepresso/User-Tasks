"use client"

import type { Query, QueryClient } from "@tanstack/react-query"
import { applyOptimisticOps, type ApplyOptions, type OptimisticOp } from "@/lib/apps/optimistic"
import { askFresh, markDirty } from "./widgets/fresh"

/**
 * Optimistic changes in the React Query cache of app widgets
 * (lib/apps/optimistic.ts; __tests__/apps-optimistic-cache.test.ts).
 *
 *  - apply: every cached read of the target widgets on this page (any filter,
 *    search or page of rows) gets the change, marked pending; reads in
 *    flight are cancelled so an older answer can't overwrite it.
 *  - while pending, a read that lands (a timer, a refresh rule, the grid's
 *    own refresh after its row action) gets the change again on top.
 *  - done: the change is dropped and the target widgets are read fresh
 *    (past the shared read cache) — the real rows replace the pending ones.
 *  - fail: rolled back — each read we changed goes back to the latest server
 *    answer (or, if someone else changed it since, is read fresh).
 *
 * Cross-page invalidation: pages register what their widgets read (a
 * reference / table id); when an action finishes, every cached widget of
 * any page or app reading the same source is marked dirty (its next read is
 * fresh, however much later) and re-read if on screen.
 */

type Key = readonly unknown[]
interface Written { key: Key; before: unknown; after: unknown }
interface Pending {
  id: string
  app: string
  page: string
  ops: OptimisticOp[]
  options: Map<string, ApplyOptions>
  written: Map<string, Written>
}

const pending = new Map<string, Pending>()
const produced = new WeakSet<object>()
const subscribed = new WeakSet<QueryClient>()
let seq = 0

const isWidgetQuery = (key: Key, app: string, page: string, widget: string) =>
  key[0] === "apps" && key[1] === "widget" && key[2] === app && key[3] === page && key[4] === widget && key[5] !== "badges"

function applyTo(client: QueryClient, p: Pending, q: Query): void {
  const before = q.state.data
  if (before === undefined || before === null || (typeof before === "object" && produced.has(before as object))) return
  const widget = String(q.queryKey[4])
  const after = applyOptimisticOps(before, p.ops, widget, p.options.get(widget))
  if (after === before || !after || typeof after !== "object") return
  client.setQueryData(q.queryKey, after)
  // What the cache stored (structural sharing may keep a different object than `after`) is ours: never re-applied on.
  const stored = client.getQueryData(q.queryKey)
  if (stored && typeof stored === "object") produced.add(stored as object)
  // The latest server answer is what a rollback restores.
  p.written.set(q.queryHash, { key: q.queryKey, before, after: stored })
}

function matching(client: QueryClient, p: Pending): Query[] {
  const widgets = new Set(p.ops.map((o) => o.widget))
  return client.getQueryCache().findAll({ predicate: (q) => [...widgets].some((w) => isWidgetQuery(q.queryKey, p.app, p.page, w)) })
}

function subscribe(client: QueryClient): void {
  if (subscribed.has(client)) return
  subscribed.add(client)
  client.getQueryCache().subscribe((event) => {
    if (event.type !== "updated" || event.action.type !== "success" || !pending.size) return
    const q = event.query
    const data = q.state.data
    if (data && typeof data === "object" && produced.has(data as object)) return
    // A read landed while changes are pending: put them back on top (after this notification).
    queueMicrotask(() => {
      for (const p of pending.values()) if (p.ops.some((o) => isWidgetQuery(q.queryKey, p.app, p.page, o.widget))) applyTo(client, p, q)
    })
  })
}

export interface OptimisticCacheHandle {
  id: string
  /** The widgets it changes. */
  widgets: string[]
  done: () => void
  fail: () => void
}

/** Apply changes to a page's widget reads; the handle confirms (fresh re-read) or rolls back. */
export function applyOptimistic(client: QueryClient, input: { app: string; page: string; ops: OptimisticOp[]; options?: Map<string, ApplyOptions> }): OptimisticCacheHandle {
  subscribe(client)
  const p: Pending = { id: `opt-${++seq}`, app: input.app, page: input.page, ops: input.ops, options: input.options ?? new Map(), written: new Map() }
  const widgets = [...new Set(input.ops.map((o) => o.widget))]
  if (input.ops.length) {
    pending.set(p.id, p)
    for (const q of matching(client, p)) {
      void client.cancelQueries({ queryKey: q.queryKey, exact: true })
      applyTo(client, p, q)
    }
  }
  const refetch = () => {
    if (!widgets.length) return
    askFresh(input.app, widgets)
    void client.invalidateQueries({ predicate: (q) => widgets.some((w) => isWidgetQuery(q.queryKey, input.app, input.page, w)) })
  }
  let settled = false
  return {
    id: p.id,
    widgets,
    done: () => { if (settled) return; settled = true; pending.delete(p.id); refetch() },
    fail: () => {
      if (settled) return
      settled = true
      pending.delete(p.id)
      for (const w of p.written.values()) {
        // Ours still on screen: back to the latest server answer; changed since: read it again.
        if (client.getQueryData(w.key) === w.after) client.setQueryData(w.key, w.before)
      }
      refetch()
    },
  }
}

/** Pending changes (tests, the tray). */
export function pendingOptimistic(): number {
  return pending.size
}

/* ── Sources: what each widget reads, for cross-page / cross-app invalidation ── */

const sources = new Map<string, Set<string>>()
const widgetKey = (app: string, page: string, widget: string) => `${app}:${page}:${widget}`

/** The source keys of a widget's config: the reference / data table it reads. */
export function widgetSourceKeys(config: unknown): string[] {
  const c = (config ?? {}) as Record<string, unknown>
  const out: string[] = []
  if (typeof c.reference_id === "string" && c.reference_id) out.push(`reference:${c.reference_id}`)
  if (typeof c.table_id === "string" && c.table_id) out.push(`table:${c.table_id}`)
  return out
}

/** A page tells what its widgets read (each render of the page; cheap). */
export function registerWidgetSources(app: string, page: string, widgets: ReadonlyArray<{ id: string; config?: unknown }>): void {
  for (const w of widgets) {
    const keys = widgetSourceKeys(w.config)
    if (keys.length) sources.set(widgetKey(app, page, w.id), new Set(keys))
  }
}

/** The sources some widgets of a page read. */
export function sourcesOf(app: string, page: string, widgetIds: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const id of widgetIds) for (const k of sources.get(widgetKey(app, page, id)) ?? []) out.add(k)
  return out
}

/**
 * Every cached app widget (any page, any app) reading one of these sources:
 * its next read is fresh (markDirty) and, when on screen, it reads again now.
 * `alsoApp`: every widget of this app too (a whole-page refresh after the person left it).
 */
export function invalidateSources(client: QueryClient, keys: ReadonlySet<string>, alsoApp?: string | null): number {
  let n = 0
  const hit = (q: Query) => {
    const k = q.queryKey
    if (k[0] !== "apps" || k[1] !== "widget" || typeof k[2] !== "string") return false
    const own = sources.get(widgetKey(String(k[2]), String(k[3]), String(k[4])))
    const match = (!!alsoApp && k[2] === alsoApp) || (!!own && [...own].some((s) => keys.has(s)))
    if (match && typeof k[4] === "string") { markDirty(String(k[2]), k[4]); n++ }
    return match
  }
  if (!keys.size && !alsoApp) return 0
  void client.invalidateQueries({ predicate: hit })
  return n
}

/** Tests. */
export function _resetOptimisticCache(): void {
  pending.clear()
  sources.clear()
}
