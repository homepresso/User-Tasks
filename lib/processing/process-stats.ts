/**
 * This process's resource snapshot for instance admins (Settings →
 * Infrastructure → Processing, GET /api/v1/admin/processing): memory, the
 * V8 heap limit (NODE_OPTIONS --max-old-space-size), the container's memory
 * limit (cgroup), event-loop delay and the queue jobs this process is running
 * right now. On a small self-hosted machine this is the first thing to look
 * at when heavy workflows slow pages down.
 *
 * Server-only. Cheap: no I/O except reading two tiny cgroup files.
 */
import { readFileSync } from "node:fs"
import os from "node:os"
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks"
import v8 from "node:v8"
import { limitValue } from "@/lib/limits/state"

export interface ProcessSnapshot {
  pid: number
  /** web (Next.js server) or worker (worker.cjs). */
  role: "web" | "worker"
  node: string
  uptime_s: number
  rss_mb: number
  heap_used_mb: number
  heap_total_mb: number
  /** V8 old-space ceiling (NODE_OPTIONS=--max-old-space-size); the process crashes past it. */
  heap_limit_mb: number
  external_mb: number
  /** Container memory limit (cgroup v2/v1), null when unlimited or not in a container. */
  container_limit_mb: number | null
  /** Container memory in use (cgroup), null when unknown. */
  container_used_mb: number | null
  host_total_mb: number
  host_free_mb: number
  load_avg_1m: number
  cpus: number
  /** Event-loop delay since the previous snapshot (ms): what a page request waits behind running work. */
  event_loop_delay_ms: { p50: number; p99: number; max: number } | null
  /** Workflow queue jobs running in this process now, and the configured concurrency. */
  queue_jobs_running: number
  workflow_concurrency: number
  at: string
}

type State = { running: number; histogram: IntervalHistogram | null }
const SLOT = Symbol.for("usertasks.processing.process-stats")
const state: State = ((globalThis as unknown as Record<symbol, State>)[SLOT] ??= { running: 0, histogram: null })

/** The queue processor started / finished a job in this process. */
export function queueJobStarted(): void {
  state.running += 1
}
export function queueJobFinished(): void {
  state.running = Math.max(0, state.running - 1)
}

const mb = (bytes: number) => Math.round(bytes / 2 ** 20)

function readNumber(path: string): number | null {
  try {
    const raw = readFileSync(path, "utf8").trim()
    if (!raw || raw === "max") return null
    const n = Number(raw)
    // cgroup v1 reports "no limit" as a huge number.
    return Number.isFinite(n) && n > 0 && n < 2 ** 60 ? n : null
  } catch {
    return null
  }
}

function containerMemory(): { limit: number | null; used: number | null } {
  const limit = readNumber("/sys/fs/cgroup/memory.max") ?? readNumber("/sys/fs/cgroup/memory/memory.limit_in_bytes")
  const used = readNumber("/sys/fs/cgroup/memory.current") ?? readNumber("/sys/fs/cgroup/memory/memory.usage_in_bytes")
  return { limit, used }
}

export function processSnapshot(role: "web" | "worker" = "web"): ProcessSnapshot {
  if (!state.histogram) {
    // Started on the first snapshot: the first answer has no delay figures yet.
    state.histogram = monitorEventLoopDelay({ resolution: 20 })
    state.histogram.enable()
  }
  const h = state.histogram
  const delay = h.count > 0
    ? { p50: Math.round(h.percentile(50) / 1e6), p99: Math.round(h.percentile(99) / 1e6), max: Math.round(h.max / 1e6) }
    : null
  h.reset()
  const memory = process.memoryUsage()
  const container = containerMemory()
  return {
    pid: process.pid,
    role,
    node: process.version,
    uptime_s: Math.round(process.uptime()),
    rss_mb: mb(memory.rss),
    heap_used_mb: mb(memory.heapUsed),
    heap_total_mb: mb(memory.heapTotal),
    heap_limit_mb: mb(v8.getHeapStatistics().heap_size_limit),
    external_mb: mb(memory.external + memory.arrayBuffers),
    container_limit_mb: container.limit === null ? null : mb(container.limit),
    container_used_mb: container.used === null ? null : mb(container.used),
    host_total_mb: mb(os.totalmem()),
    host_free_mb: mb(os.freemem()),
    load_avg_1m: Math.round(os.loadavg()[0] * 100) / 100,
    cpus: os.cpus().length,
    event_loop_delay_ms: delay,
    queue_jobs_running: state.running,
    workflow_concurrency: limitValue("workflows.queue_concurrency"),
    at: new Date().toISOString(),
  }
}
