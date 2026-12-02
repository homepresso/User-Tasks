/**
 * Kitchen sink suite: the self-test workflow (lib/kitchen-sink/build.ts, 344
 * steps: documents, Excel, PDF, a QuickJS custom activity, inline delays …)
 * installed into the bench tenant through the normal config import, then run
 * in-process through executeWorkflow (the queue processor's call shape:
 * pinned published version, a person as initiator), N times one after the
 * other and K at once.
 *
 * Per batch it records wall time, steps/s, the process's peak RSS / heap
 * (sampled every 50 ms — this process is "the process doing the work", like
 * the Next.js server in production), database round trips and request bytes
 * (fetch counter), rows inserted / updated per table and WAL bytes
 * (pg_stat_user_tables and pg_current_wal_lsn deltas), the run row's size by
 * column, and — while a run is live — the run page's poll
 * (automations.processView through runUiRead, every 2 s, in this process: in
 * production it competes with the run for the same event loop).
 *
 * The poll follows the client protocol of components/automations: the first
 * read is full, later reads pass what the client already has (`known`).
 * Services without the incremental protocol ignore the extra argument (zod
 * strips it) and answer in full, so the same suite measures before and after.
 */
import { Client } from 'pg'
import { createClient } from '@supabase/supabase-js'
import { applyAppEnv, assertLocal, benchEnv, readState } from '../lib/env'
import { FetchCounter, type FetchStats } from '../lib/fetch-counter'
import { summarize, type SuiteResult } from '../lib/results'

export const KICK_SINK = 'http://127.0.0.1:9/bench-kick-sink'

interface MemPeak { rssMb: number; heapMb: number; externalMb: number }

class MemorySampler {
  private timer: NodeJS.Timeout | null = null
  private peak = { rss: 0, heap: 0, external: 0 }
  start() {
    this.peak = { rss: 0, heap: 0, external: 0 }
    const sample = () => {
      const m = process.memoryUsage()
      this.peak.rss = Math.max(this.peak.rss, m.rss)
      this.peak.heap = Math.max(this.peak.heap, m.heapUsed)
      this.peak.external = Math.max(this.peak.external, m.external + m.arrayBuffers)
    }
    sample()
    this.timer = setInterval(sample, 50)
  }
  stop(): MemPeak {
    if (this.timer) clearInterval(this.timer)
    const mb = (n: number) => Math.round(n / 2 ** 20)
    return { rssMb: mb(this.peak.rss), heapMb: mb(this.peak.heap), externalMb: mb(this.peak.external) }
  }
}

interface TableStats { [table: string]: { ins: number; upd: number; del: number; hot: number } }

async function tableStats(db: Client): Promise<TableStats> {
  // Stats are flushed by backends at transaction end / every ~1 s (PG 15+): ask for a fresh snapshot.
  await db.query('SELECT pg_stat_clear_snapshot()')
  const { rows } = await db.query<{ relname: string; ins: string; upd: string; del: string; hot: string }>(
    `SELECT relname, n_tup_ins AS ins, n_tup_upd AS upd, n_tup_del AS del, n_tup_hot_upd AS hot
     FROM pg_stat_user_tables WHERE schemaname IN ('public', 'storage')`,
  )
  return Object.fromEntries(rows.map((r) => [r.relname, { ins: Number(r.ins), upd: Number(r.upd), del: Number(r.del), hot: Number(r.hot) }]))
}

function diffStats(before: TableStats, after: TableStats) {
  const out: Array<{ table: string; ins: number; upd: number; del: number }> = []
  for (const [table, a] of Object.entries(after)) {
    const b = before[table] ?? { ins: 0, upd: 0, del: 0, hot: 0 }
    const d = { table, ins: a.ins - b.ins, upd: a.upd - b.upd, del: a.del - b.del }
    if (d.ins || d.upd || d.del) out.push(d)
  }
  return out.sort((x, y) => (y.ins + y.upd + y.del) - (x.ins + x.upd + x.del))
}

async function walLsn(db: Client): Promise<string> {
  const { rows } = await db.query<{ lsn: string }>('SELECT pg_current_wal_lsn()::text AS lsn')
  return rows[0].lsn
}

async function walBytesSince(db: Client, lsn: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>('SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), $1::pg_lsn)::bigint AS n', [lsn])
  return Number(rows[0].n)
}

async function runRowSize(db: Client, runId: string) {
  const { rows } = await db.query(
    `SELECT pg_column_size(r.*) AS row_bytes,
            coalesce(pg_column_size(r.checkpoint), 0) AS checkpoint,
            coalesce(pg_column_size(r.execution_trace), 0) AS trace,
            coalesce(pg_column_size(r.node_results), 0) AS node_results,
            coalesce(pg_column_size(r.variables), 0) AS variables,
            coalesce(pg_column_size(r.pause_variables), 0) AS pause_variables,
            octet_length(coalesce(r.node_results::text, '')) AS node_results_text
     FROM public.workflow_runs r WHERE id = $1`, [runId],
  )
  return rows[0] ? Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, Number(v)])) : null
}

/** Run page poll while runs of the workflow are live (2 s, like the client while running). */
class PollSimulator {
  private stopped = false
  private loop: Promise<void> | null = null
  samples: Array<{ ms: number; bytes: number; full: boolean }> = []
  private known = new Map<string, unknown>()
  private maxCheckpoint = 0
  constructor(
    private readonly db: Client,
    private readonly workflowId: string,
    private readonly read: (runId: string, known: unknown) => Promise<{ data: any; ms: number; bytes: number }>,
    private readonly mergeKnown: (prev: unknown, data: any) => unknown,
    private readonly intervalMs = 2_000,
  ) {}
  start() {
    this.loop = (async () => {
      while (!this.stopped) {
        await new Promise((r) => setTimeout(r, this.intervalMs))
        if (this.stopped) break
        const { rows } = await this.db.query<{ id: string; ck: string }>(
          `SELECT id, coalesce(pg_column_size(checkpoint), 0) AS ck FROM public.workflow_runs
           WHERE workflow_id = $1 AND status = 'running' ORDER BY started_at DESC LIMIT 1`, [this.workflowId],
        )
        const runId = rows[0]?.id
        if (!runId) continue
        this.maxCheckpoint = Math.max(this.maxCheckpoint, Number(rows[0].ck))
        const prev = this.known.get(runId)
        const { data, ms, bytes } = await this.read(runId, prev)
        this.samples.push({ ms, bytes, full: prev === undefined || !(data?.unchanged?.length) })
        this.known.set(runId, this.mergeKnown(prev, data))
      }
    })()
  }
  async stop() {
    this.stopped = true
    await this.loop
    return { samples: this.samples, maxCheckpointBytes: this.maxCheckpoint }
  }
}

export async function runKitchenSink(opts: { sequential: number; concurrent: number; human: boolean }): Promise<SuiteResult> {
  const env = benchEnv()
  const state = readState()
  applyAppEnv(env, KICK_SINK)
  const counter = new FetchCounter(env.supabaseUrl, KICK_SINK)
  counter.install()
  const db = new Client({ connectionString: env.dbUrl })
  await db.connect()
  const supabase = createClient(env.supabaseUrl, env.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const ctx: any = {
    supabase, db: supabase, tenantId: state.tenantId, actorId: state.ownerId,
    permissions: null, authKind: 'session', source: 'ui',
  }

  const { buildKitchenSink, KITCHEN_SINK_IDS } = await import('../../../lib/kitchen-sink/build')
  const { applyConfig } = await import('../../../lib/services/config')
  const { publishWorkflow } = await import('../../../lib/services/workflows')
  const { executeWorkflow, resumeWorkflow } = await import('../../../lib/workflow-engine')
  const { runUiRead } = await import('../../../lib/services/ui-reads')
  const built = buildKitchenSink()

  const notes: string[] = []
  const data: Record<string, unknown> = {}
  const rows: Array<Array<string | number | null>> = []
  try {
    // ── install (idempotent: adopt_by_name) ──
    const installed = await applyConfig(ctx, { manifest: built.bundle, dry_run: false, adopt_by_name: true, source_label: 'kitchen-sink' } as any)
    if (installed.result?.errors?.length) throw new Error(`install: ${installed.result.errors.map((e: any) => `${e.asset_type}: ${e.error}`).join('; ')}`)
    const ids: Record<string, string> = {}
    for (const sourceId of [KITCHEN_SINK_IDS.subWorkflow, KITCHEN_SINK_IDS.workflow]) {
      const localId = installed.id_map?.workflow?.[sourceId]
      if (!localId) throw new Error(`install: no local id for workflow ${sourceId}`)
      ids[sourceId] = localId
      const { data: row } = await (supabase as any).from('workflows').select('published_version_id').eq('id', localId).maybeSingle()
      if (!row?.published_version_id) await publishWorkflow(ctx, localId, 'bench')
    }
    const workflowId = ids[KITCHEN_SINK_IDS.workflow]
    const { data: wf } = await (supabase as any).from('workflows').select('published_version_id').eq('id', workflowId).single()
    const versionId = wf.published_version_id as string
    notes.push(`Installed kitchen sink ${workflowId} (version ${versionId}); ${built.workflow.nodes.length} steps, ${built.workflow.edges.length} edges, ${built.checks.length} checks.`)

    const runOne = async () => {
      const started = await executeWorkflow(workflowId, undefined, false, opts.human ? {} : { include_human_step: false }, undefined, versionId, undefined, {
        initiator: { userId: state.ownerId, via: 'ui' },
      })
      let result = started
      if (opts.human && started.status === 'waiting_for_event' && started.run_id) {
        const { data: task } = await (supabase as any).from('tasks').select('metadata').eq('workflow_run_id', started.run_id).eq('workflow_step_id', 'human_task').maybeSingle()
        const values = task?.metadata?.template_values ?? {}
        result = await resumeWorkflow(String(started.run_id), { outcome: 'Confirm', task_data: { ...values, ks_ok: true } }) as any
      }
      return result
    }

    const processView = async (runId: string, known: unknown) => {
      const t0 = performance.now()
      const r = await runUiRead(ctx, { name: 'automations.processView', args: known ? { id: runId, known } : { id: runId } } as any)
      const ms = performance.now() - t0
      const body = JSON.stringify(r.ok ? r.data : null)
      return { data: r.ok ? r.data : null, ms, bytes: Buffer.byteLength(body) }
    }
    // The run page's client protocol (lib/automations/process-view-poll): send
    // what it has, merge the answer. Before that module had it, every poll was full.
    const pollLib: any = await import('../../../lib/automations/process-view-poll')
    const mergeKnown = (prev: any, d: any) => (typeof pollLib.mergeProcessView === 'function' ? pollLib.mergeProcessView(prev, d) : d)
    const knownArg = (k: any) => (typeof pollLib.processViewKnown === 'function' ? pollLib.processViewKnown(k) : undefined)

    // Warm-up (module loading, JIT, connection pools) — not measured.
    process.stdout.write('  kitchen-sink warm-up ')
    const warm = await runOne()
    console.log(warm.status)
    if (warm.status !== 'completed') notes.push(`warm-up ended ${warm.status}: ${warm.error ?? ''}`)

    const batch = async (label: string, n: number, parallel: boolean) => {
      global.gc?.()
      // A database checkpoint first (BENCH_ADMIN_DB_URL: a superuser), so every batch starts with the
      // same full-page-image state and WAL bytes compare between runs.
      if (process.env.BENCH_ADMIN_DB_URL) {
        assertLocal(process.env.BENCH_ADMIN_DB_URL, 'Admin database URL')
        const admin = new Client({ connectionString: process.env.BENCH_ADMIN_DB_URL })
        await admin.connect()
        await admin.query('CHECKPOINT').finally(() => admin.end())
      }
      counter.reset()
      const before = await tableStats(db)
      const lsn = await walLsn(db)
      const mem = new MemorySampler()
      const poll = new PollSimulator(db, workflowId, (id, k) => processView(id, knownArg(k)), mergeKnown)
      // Event-loop lag: how late a 20 ms timer fires while the runs execute (page rendering waits the same).
      let lagMax = 0
      const lags: number[] = []
      let expected = performance.now() + 20
      const lagTimer = setInterval(() => {
        const now = performance.now()
        const lag = Math.max(0, now - expected)
        lags.push(lag)
        lagMax = Math.max(lagMax, lag)
        expected = now + 20
      }, 20)
      mem.start()
      poll.start()
      const t0 = performance.now()
      const results: Array<{ status: string; error?: string; run_id?: string }> = []
      if (parallel) results.push(...await Promise.all(Array.from({ length: n }, () => runOne())))
      else for (let i = 0; i < n; i++) { results.push(await runOne()); process.stdout.write('.') }
      const wallMs = performance.now() - t0
      clearInterval(lagTimer)
      const polled = await poll.stop()
      const peak = mem.stop()
      await counter.idle()
      const stats: FetchStats = counter.snapshot()
      const wal = await walBytesSince(db, lsn)
      await new Promise((r) => setTimeout(r, 1200)) // let backends flush their table stats
      const writes = diffStats(before, await tableStats(db))
      const failed = results.filter((r) => r.status !== 'completed')
      if (failed.length) notes.push(`${label}: ${failed.length}/${n} not completed — ${failed[0].status}: ${failed[0].error ?? ''}`)
      const lastRun = results.map((r) => r.run_id).filter(Boolean).pop()
      const size = lastRun ? await runRowSize(db, lastRun) : null
      const { rows: stepRows } = await db.query<{ n: string }>(
        `SELECT coalesce(sum((SELECT count(*) FROM jsonb_object_keys(coalesce(node_results, '{}'::jsonb)))), 0) AS n
         FROM public.workflow_runs WHERE id = ANY($1)`, [results.map((r) => r.run_id).filter(Boolean)],
      )
      const steps = Number(stepRows[0]?.n ?? 0)
      const runsRow = writes.find((w) => w.table === 'workflow_runs')
      const polls = polled.samples
      const later = polls.filter((p) => !p.full)
      const pollMs = summarize(polls.map((p) => p.ms))
      const pollBytes = summarize(polls.map((p) => p.bytes))
      const laterBytes = summarize(later.map((p) => p.bytes))
      const laterMs = summarize(later.map((p) => p.ms))
      const lag = summarize(lags)
      data[label] = {
        runs: n, parallel, wall_ms: Math.round(wallMs), per_run_ms: Math.round(wallMs / n), steps, steps_per_s: Math.round(steps / (wallMs / 1000)),
        peak, event_loop_lag_ms: { p50: lag.p50, p95: lag.p95, max: Math.round(lagMax) },
        db: { round_trips: stats.dbRoundTrips, bytes_sent: stats.bytesSent, rows_written: stats.rowsWritten, wal_bytes: wal, by_op: stats.byOp, table_writes: writes.slice(0, 15) },
        run_row: size, checkpoint_peak_bytes: polled.maxCheckpointBytes,
        poll: { count: polls.length, ms: pollMs, bytes: pollBytes, incremental_bytes: laterBytes, incremental_ms: laterMs },
        statuses: results.map((r) => r.status),
      }
      rows.push([
        label, Math.round(wallMs), Math.round(wallMs / n), Math.round(steps / (wallMs / 1000)), peak.rssMb, peak.heapMb, Math.round(lag.p95), Math.round(lagMax),
        stats.dbRoundTrips, Math.round(stats.bytesSent / 1024), Math.round(wal / 1024), runsRow ? runsRow.upd : 0,
        size ? Math.round(size.row_bytes / 1024) : null, Math.round(polled.maxCheckpointBytes / 1024),
        polls.length, pollMs.p50, Math.round(pollBytes.p50 / 1024), later.length ? Math.round(laterBytes.p50 / 1024) : null, later.length ? laterMs.p50 : null,
      ])
      console.log(` ${label} ${Math.round(wallMs)} ms`)
    }

    await batch(`sequential×${opts.sequential}`, opts.sequential, false)
    await batch(`concurrent×${opts.concurrent}`, opts.concurrent, true)

    // A run waiting on its Human step, its page open: 10 polls back to back
    // (the client's first read, then what it sends on each later poll).
    {
      const started = await executeWorkflow(workflowId, undefined, false, {}, undefined, versionId, undefined, {
        initiator: { userId: state.ownerId, via: 'ui' },
      })
      if (started.status === 'waiting_for_event' && started.run_id) {
        const samples: Array<{ ms: number; bytes: number }> = []
        let prev: any
        for (let i = 0; i < 10; i++) {
          const { data: d, ms, bytes } = await processView(String(started.run_id), knownArg(prev))
          samples.push({ ms, bytes })
          prev = mergeKnown(prev, d)
        }
        const first = samples[0]
        const rest = samples.slice(1)
        const restMs = summarize(rest.map((x) => x.ms))
        const restBytes = summarize(rest.map((x) => x.bytes))
        data.waiting_poll = { first, later_ms: restMs, later_bytes: restBytes }
        rows.push(['waiting run: 10 polls', null, null, null, null, null, null, null, null, null, null, null, null, null, 10,
          Math.round(first.ms), Math.round(first.bytes / 1024), Math.round(restBytes.p50 / 1024), restMs.p50])
        await (supabase as any).from('workflow_runs').update({ status: 'cancelled', completed_at: new Date().toISOString() }).eq('id', started.run_id)
        await (supabase as any).from('tasks').delete().eq('workflow_run_id', started.run_id)
      } else {
        notes.push(`waiting-run poll skipped: the run ended ${started.status}`)
      }
    }

    // Leave the tenant tidy for the other suites (keep the workflows; runs are bench data).
    notes.push('Runs are in-process (this Node process plays the Next.js server). Peak RSS/heap are of this process, incl. the harness (~baseline after warm-up).')
    notes.push('Poll = automations.processView via runUiRead every 2 s while a run of the workflow is running (service role, full run scope); "incr" = polls after the first. "waiting run" row: poll p50 ms/KB columns = the first read; incr = the 9 later reads.')
    notes.push('Event-loop lag = how late a 20 ms timer fired during the batch (what a page request queued behind the run would wait).')
  } finally {
    await db.end()
    counter.uninstall()
  }
  return {
    data,
    tables: [{
      title: `Kitchen sink (in-process executeWorkflow${opts.human ? ', with the Human step' : ', include_human_step=false'})`,
      columns: ['batch', 'wall ms', 'ms/run', 'steps/s', 'peak RSS MB', 'peak heap MB', 'loop lag p95 ms', 'loop lag max ms', 'DB round trips', 'DB KB sent', 'WAL KB', 'workflow_runs updates', 'run row KB', 'checkpoint peak KB', 'polls', 'poll p50 ms', 'poll p50 KB', 'poll incr p50 KB', 'poll incr p50 ms'],
      rows,
    }],
    notes,
  }
}
