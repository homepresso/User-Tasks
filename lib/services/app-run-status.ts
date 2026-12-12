/**
 * Background runs of app actions (start_workflow run "background",
 * lib/apps/optimistic.ts): the run ticket and the run status endpoint
 * (POST /api/v1/apps/runs/status — the page's action tray long-polls it).
 *
 * Security model:
 *  - The ticket is issued by the rule-action endpoint after it started the
 *    run with every governance check (lib/services/app-rule-actions.ts). It
 *    is HMAC-signed (the internal signing key) over the tenant, the person,
 *    the run / queue job, and the run variables the SAVED rule reads back.
 *  - The status endpoint answers only for a ticket whose signature verifies,
 *    for the same tenant and person, unexpired (24 h): the run's status, its
 *    error (500 characters) and only the variables named in the ticket. A
 *    sensitive variable is never read back (null; a reveal shows it once).
 *  - Long poll: up to 25 s, answering as soon as any run ended — at once when
 *    the run executes in this process (lib/apps/run-registry.ts), else by
 *    reading the run row with a growing interval (250 ms → 1 s).
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { requireSigningKey, signingKeys } from '@/lib/config/signing'
import { isSensitiveMarker } from '@/lib/workflow-secrets'
import { RUN_ACTIVE_STATUSES } from '@/lib/apps/optimistic'
import { isPlainObject } from '@/lib/utils/guards'
import { ServiceError, type ServiceContext } from './context'

/* eslint-disable @typescript-eslint/no-explicit-any -- run rows */

const TICKET_TTL_MS = 24 * 60 * 60 * 1000
export const RUN_STATUS_MAX_WAIT_MS = 25_000
export const RUN_STATUS_MAX_TICKETS = 20
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface RunTicket {
  /** tenant, user, run id, queue job id, variables, expiry (ms). */
  t: string
  u: string
  r: string | null
  j: string | null
  v: string[]
  e: number
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url')
const mac = (key: Buffer, body: string) => createHmac('sha256', key).update(`app-run-ticket\n${body}`).digest()

export function signRunTicket(ctx: Pick<ServiceContext, 'tenantId' | 'actorId'>, run: { run_id: string | null; job_id: string | null }, variables: readonly string[], now = Date.now()): string {
  if (!ctx.actorId) throw ServiceError.forbidden('Background runs are for signed-in people')
  const body = b64(JSON.stringify({ t: ctx.tenantId, u: ctx.actorId, r: run.run_id, j: run.job_id, v: variables.slice(0, 10), e: now + TICKET_TTL_MS } satisfies RunTicket))
  return `${body}.${mac(requireSigningKey(), body).toString('base64url')}`
}

/** The ticket, when its signature verifies (any configured key) for this tenant and person and it hasn't expired; else null. */
export function verifyRunTicket(ctx: Pick<ServiceContext, 'tenantId' | 'actorId'>, ticket: unknown, now = Date.now()): RunTicket | null {
  if (typeof ticket !== 'string' || ticket.length > 2000) return null
  const [body, sig] = ticket.split('.')
  if (!body || !sig) return null
  const given = Buffer.from(sig, 'base64url')
  let ok = false
  for (const { key } of signingKeys()) { const m = mac(key, body); if (m.length === given.length && timingSafeEqual(m, given)) ok = true }
  if (!ok) return null
  let t: RunTicket
  try { t = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { return null }
  if (!t || t.t !== ctx.tenantId || !ctx.actorId || t.u !== ctx.actorId || typeof t.e !== 'number' || t.e < now) return null
  if (t.r !== null && !UUID_RE.test(String(t.r))) return null
  if (!t.r && !t.j) return null
  return { ...t, v: Array.isArray(t.v) ? t.v.filter((n) => typeof n === 'string').slice(0, 10) : [] }
}

export interface RunStatus {
  /** The ticket's index in the request. */
  index: number
  done: boolean
  status: string
  run_id: string | null
  error?: string
  /** The ticket's variables ({{result.<name>}}), once done. */
  [variable: string]: unknown
}

/** Test seams. */
export const runStatusDeps = {
  db: async (_ctx: ServiceContext): Promise<any> => (await import('@/lib/cron-auth')).createServiceClient(),
  awaitTracked: async (runId: string, ms: number) => (await import('@/lib/apps/run-registry')).awaitTrackedRun(runId, ms),
  sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  now: () => Date.now(),
}

async function readOne(db: any, ctx: ServiceContext, t: RunTicket, index: number): Promise<RunStatus> {
  let runId = t.r
  if (!runId && t.j) {
    const { data: job } = await db.from('workflow_queue').select('status, error, run_id, result').eq('id', t.j).eq('tenant_id', ctx.tenantId).maybeSingle()
    if (!job) return { index, done: true, status: 'failed', run_id: null, error: 'The run could not be found' }
    runId = job.run_id ?? (isPlainObject(job.result) ? (job.result as any).run_id ?? null : null)
    if (!runId) {
      const dead = job.status === 'dead' || job.status === 'failed'
      return dead ? { index, done: true, status: 'failed', run_id: null, error: String(job.error ?? 'The run could not start').slice(0, 500) } : { index, done: false, status: 'queued', run_id: null }
    }
  }
  const { data: run } = await db.from('workflow_runs').select('id, status, error, variables').eq('id', runId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (!run) return { index, done: false, status: 'queued', run_id: runId }
  const status = String(run.status ?? 'running')
  if (RUN_ACTIVE_STATUSES.has(status)) return { index, done: false, status, run_id: runId }
  const vars = isPlainObject(run.variables) ? run.variables as Record<string, unknown> : {}
  const picked = Object.fromEntries(t.v.filter((n) => n in vars && !['index', 'done', 'status', 'run_id', 'error'].includes(n)).map((n) => [n, isSensitiveMarker(vars[n]) ? null : vars[n]]))
  return { index, done: true, status, run_id: runId, ...(run.error ? { error: String(run.error).slice(0, 500) } : {}), ...picked }
}

/**
 * The status of background runs by ticket. `wait_ms` (≤ 25 s): wait until
 * at least one ended (or the time is up). Unknown / foreign tickets: a
 * failed entry ("not available"), never a hint whose run it is.
 */
export async function getAppRunStatus(ctx: ServiceContext, input: { tickets: unknown; wait_ms?: number | null }): Promise<{ runs: RunStatus[] }> {
  if (ctx.authKind === 'anonymous' || !ctx.actorId) throw ServiceError.forbidden('Background runs are for signed-in people')
  const list = Array.isArray(input.tickets) ? input.tickets.slice(0, RUN_STATUS_MAX_TICKETS) : []
  if (!list.length) throw ServiceError.validation('tickets: at least one run ticket')
  const tickets = list.map((x) => verifyRunTicket(ctx, x, runStatusDeps.now()))
  const db = await runStatusDeps.db(ctx)
  const deadline = runStatusDeps.now() + Math.max(0, Math.min(Number(input.wait_ms) || 0, RUN_STATUS_MAX_WAIT_MS))
  let interval = 250
  for (;;) {
    const runs = await Promise.all(tickets.map((t, i) => (t ? readOne(db, ctx, t, i) : Promise.resolve<RunStatus>({ index: i, done: true, status: 'failed', run_id: null, error: 'This run isn’t available' }))))
    const left = deadline - runStatusDeps.now()
    if (runs.some((r) => r.done) || left <= 0) return { runs }
    // A run executing in this process wakes us the moment it returns; others are read again shortly.
    const tracked = runs.filter((r) => !r.done && r.run_id).map((r) => runStatusDeps.awaitTracked(r.run_id!, Math.min(interval, left)))
    const waits = await Promise.all(tracked)
    // Woken by a run of this process: read again almost at once (the engine wrote its row before returning).
    await runStatusDeps.sleep(waits.some(Boolean) ? Math.min(5, left) : Math.min(interval, left))
    interval = Math.min(1000, Math.round(interval * 1.6))
  }
}
