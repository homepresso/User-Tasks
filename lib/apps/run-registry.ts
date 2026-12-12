/**
 * Background runs executing in THIS process (lib/services/workflow-start.ts
 * startInBackground): run id → the engine's promise, so the run status
 * endpoint (lib/services/app-run-status.ts) answers a long-polling page the
 * moment the run returns, without polling the database. Entries leave a
 * minute after the run settles; another instance falls back to reading the
 * run row. Server only; holds no tenant data beyond the promise.
 */

interface Entry { promise: Promise<unknown>; settledAt: number | null }

const runs = new Map<string, Entry>()
const KEEP_MS = 60_000
const MAX = 2000

export function trackRun(runId: string, promise: Promise<unknown>): void {
  if (!runId) return
  if (runs.size >= MAX) { const first = runs.keys().next().value; if (first) runs.delete(first) }
  const entry: Entry = { promise: promise.catch(() => undefined), settledAt: null }
  runs.set(runId, entry)
  void entry.promise.then(() => {
    entry.settledAt = Date.now()
    const t = setTimeout(() => { if (runs.get(runId) === entry) runs.delete(runId) }, KEEP_MS)
    ;(t as { unref?: () => void }).unref?.()
  })
}

/** Resolves when the run settles (this process) or after `ms`; false when this process doesn't run it. */
export async function awaitTrackedRun(runId: string, ms: number): Promise<boolean> {
  const entry = runs.get(runId)
  if (!entry) return false
  if (entry.settledAt !== null) return true
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([entry.promise, new Promise((r) => { timer = setTimeout(r, ms) })])
  if (timer) clearTimeout(timer)
  return true
}

export function isTrackedRun(runId: string): boolean {
  return runs.has(runId)
}

/** Tests. */
export function _resetRunRegistry(): void {
  runs.clear()
}
