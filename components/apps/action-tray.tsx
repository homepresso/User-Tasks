"use client"

import { useSyncExternalStore } from "react"
import type { QueryClient } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { runFailure } from "@/lib/apps/optimistic"
import { JOBS_TOAST_EVENT, type JobsToastDetail } from "@/lib/user-jobs/types"
import { invalidateSources } from "./optimistic-cache"

/**
 * The action tray: background runs of app actions (start_workflow run
 * "background" — lib/apps/optimistic.ts), tracked for the whole tab, not a
 * page (__tests__/apps-action-tray.test.ts).
 *
 * Completion delivery: ONE long poll for every pending run of the tab —
 * POST /api/internal/apps/run-status { tickets, wait_ms: 20 s } — which the
 * server answers the moment any run ends (at once when the run executes on
 * the same instance: lib/apps/run-registry.ts; else it reads the run row
 * every 250 ms → 1 s). A run added meanwhile restarts the poll with it.
 * Network trouble backs off (1 → 10 s); a run unheard-of for 15 minutes is
 * given up on (the page says so; the run itself carries on).
 *
 * On completion, whatever page the person is on:
 *  - every cached widget reading what the action changed (its target
 *    widgets' references / tables, on any page or app) is marked for a fresh
 *    read and re-read if on screen (optimistic-cache invalidateSources);
 *  - the page that started it (still open) runs the rest of its rule
 *    (messages, on_result, refresh) and raises "Background run finished"; a
 *    page left behind can't, so the tray shows the outcome as a toast and
 *    other open pages of the same app raise "Background run finished" for
 *    their app rules (APP_RUN_FINISHED_EVENT).
 */

export const APP_RUN_FINISHED_EVENT = "usertasks:app-run-finished"
export const RUN_STATUS_URL = "/api/internal/apps/run-status"
const POLL_WAIT_MS = 20_000
const GIVE_UP_MS = 15 * 60 * 1000

export interface RunFinishedDetail {
  app: string
  page: string
  rule: string
  widget: string | null
  button: number | null
  label: string
  result: Record<string, unknown>
  /** The page that started it was still open (it ran its own messages). */
  handled: boolean
}

export interface TrayRun {
  id: string
  ticket: string
  label: string
  app: string
  page: string
  rule: string
  widget: string | null
  button: number | null
  sources: Set<string>
  startedAt: number
  client: QueryClient
  resolve: (result: Record<string, unknown>) => void
}

type Fetcher = (body: { tickets: string[]; wait_ms: number }, signal: AbortSignal) => Promise<{ runs: Array<Record<string, unknown> & { index: number; done: boolean }> }>

const runs = new Map<string, TrayRun>()
const listeners = new Set<() => void>()
const mountedPages = new Map<string, number>()
let snapshot: TrayRun[] = []
let seq = 0
let loop: Promise<void> | null = null
let controller: AbortController | null = null

export const trayDeps: { fetch: Fetcher; sleep: (ms: number) => Promise<void>; now: () => number; toast: (d: JobsToastDetail) => void } = {
  fetch: async (body, signal) => {
    const res = await fetch(RUN_STATUS_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal })
    if (!res.ok) throw new Error(`Run status ${res.status}`)
    return res.json()
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
  toast: (detail) => { if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<JobsToastDetail>(JOBS_TOAST_EVENT, { detail })) },
}

const emit = () => { snapshot = [...runs.values()]; for (const l of listeners) l() }

/** A page of an app is on screen (its runtime is mounted): its own rule handles its runs' outcome. */
export function pageMounted(page: string): () => void {
  mountedPages.set(page, (mountedPages.get(page) ?? 0) + 1)
  return () => { const n = (mountedPages.get(page) ?? 1) - 1; if (n > 0) mountedPages.set(page, n); else mountedPages.delete(page) }
}
export const isPageMounted = (page: string) => (mountedPages.get(page) ?? 0) > 0

/** Track a background run; resolves with its finished result ({ status, run_id, error, result variables }). */
export function trackBackgroundRun(client: QueryClient, input: Omit<TrayRun, "id" | "startedAt" | "client" | "resolve">): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const id = `run-${++seq}`
    runs.set(id, { ...input, id, startedAt: trayDeps.now(), client, resolve })
    emit()
    controller?.abort() // a poll in flight restarts with the new run
    ensureLoop()
  })
}

function ensureLoop() {
  if (loop) return
  loop = poll().finally(() => { loop = null; if (runs.size) ensureLoop() })
}

function finish(run: TrayRun, result: Record<string, unknown>) {
  if (!runs.delete(run.id)) return
  emit()
  invalidateSources(run.client, run.sources, isPageMounted(run.page) ? null : run.app)
  const handled = isPageMounted(run.page)
  if (!handled) {
    const failed = runFailure(result)
    trayDeps.toast(failed
      ? { tone: "error", title: `${run.label}: that didn’t work`, body: failed }
      : { tone: "success", title: `${run.label}: done`, body: typeof result.result_message === "string" && result.result_message ? result.result_message : null })
  }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent<RunFinishedDetail>(APP_RUN_FINISHED_EVENT, { detail: { app: run.app, page: run.page, rule: run.rule, widget: run.widget, button: run.button, label: run.label, result, handled } }))
  run.resolve(result)
}

async function poll(): Promise<void> {
  let backoff = 1000
  while (runs.size) {
    const list = [...runs.values()].slice(0, 20)
    for (const r of list) if (trayDeps.now() - r.startedAt > GIVE_UP_MS) finish(r, { started: true, status: "failed", run_id: null, error: "No answer from the run for 15 minutes: it may still finish — refresh later to see" })
    const live = list.filter((r) => runs.has(r.id))
    if (!live.length) continue
    controller = new AbortController()
    try {
      const { runs: answers } = await trayDeps.fetch({ tickets: live.map((r) => r.ticket), wait_ms: POLL_WAIT_MS }, controller.signal)
      backoff = 1000
      for (const a of answers ?? []) {
        const run = live[a.index]
        if (!run || !a.done) continue
        const { index: _i, done: _d, ...rest } = a
        void _i; void _d
        finish(run, { started: true, ...rest })
      }
    } catch (error) {
      if ((error as { name?: string })?.name === "AbortError") continue
      await trayDeps.sleep(backoff)
      backoff = Math.min(10_000, backoff * 2)
    } finally {
      controller = null
    }
  }
}

export function pendingRuns(): TrayRun[] {
  return snapshot
}

/** Tests. */
export function _resetTray(): void {
  runs.clear(); mountedPages.clear(); snapshot = []; controller?.abort(); controller = null; loop = null
}

/** The tray's pending runs, bottom left: "Saving… <label>" with a spinner (the app shell mounts it once). */
export function ActionTray() {
  const list = useSyncExternalStore((l) => { listeners.add(l); return () => listeners.delete(l) }, pendingRuns, () => [] as TrayRun[])
  if (!list.length) return null
  const shown = list.slice(0, 3)
  return (
    <div className="pointer-events-none fixed bottom-4 left-4 z-[999] flex flex-col gap-1.5" role="status" aria-live="polite" data-action-tray>
      {shown.map((r) => (
        <div key={r.id} className="pointer-events-auto inline-flex items-center gap-2 rounded-full border border-border bg-elevated px-3 py-1.5 text-xs text-fg shadow-elev-2" data-action-tray-run={r.rule}>
          <Loader2 className="size-3.5 animate-spin text-fg-muted motion-reduce:animate-none" aria-hidden />
          <span>Saving… {r.label}</span>
        </div>
      ))}
      {list.length > shown.length && <span className="text-2xs text-fg-muted">+{list.length - shown.length} more</span>}
    </div>
  )
}
