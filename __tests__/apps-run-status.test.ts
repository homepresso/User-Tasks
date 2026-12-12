import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

process.env.WORKFLOW_SIGNING_SECRET = 'test-signing-secret-for-run-tickets-0123456789'

import { getAppRunStatus, runStatusDeps, signRunTicket, verifyRunTicket } from '@/lib/services/app-run-status'
import { _resetRunRegistry, trackRun } from '@/lib/apps/run-registry'
import type { ServiceContext } from '@/lib/services/context'

const RUN = '11111111-1111-4111-8111-111111111111'
const U1 = '77777777-7777-4777-8777-777777777777'
const ctx = (over: Partial<ServiceContext> = {}): ServiceContext => ({ tenantId: 'tenant-a', actorId: U1, authKind: 'session', permissions: new Set(), source: 'ui', ...over } as ServiceContext)

/** A fake db: workflow_runs / workflow_queue rows by id. */
function fakeDb(rows: { runs: Record<string, Record<string, unknown>>; jobs?: Record<string, Record<string, unknown>> }) {
  const reads: string[] = []
  return {
    reads,
    from: (table: string) => {
      const eqs: Record<string, unknown> = {}
      const q: Record<string, unknown> = {
        select: () => q,
        eq: (k: string, v: unknown) => { eqs[k] = v; return q },
        maybeSingle: async () => {
          reads.push(table)
          const src = table === 'workflow_runs' ? rows.runs : rows.jobs ?? {}
          const row = src[String(eqs.id)]
          return { data: row && row.tenant_id === eqs.tenant_id ? row : null, error: null }
        },
      }
      return q
    },
  }
}

beforeEach(() => { _resetRunRegistry(); runStatusDeps.now = () => Date.now(); runStatusDeps.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) })
afterEach(() => vi.restoreAllMocks())

describe('run tickets', () => {
  it('verify for the same tenant and person only, unexpired and untampered', () => {
    const t = signRunTicket(ctx(), { run_id: RUN, job_id: null }, ['result_ok', 'result_message'])
    expect(verifyRunTicket(ctx(), t)).toMatchObject({ r: RUN, v: ['result_ok', 'result_message'] })
    expect(verifyRunTicket(ctx({ actorId: '88888888-8888-4888-8888-888888888888' }), t)).toBeNull()
    expect(verifyRunTicket(ctx({ tenantId: 'tenant-b' }), t)).toBeNull()
    expect(verifyRunTicket(ctx(), t, Date.now() + 25 * 3600_000)).toBeNull()
    const [body, sig] = t.split('.')
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), v: ['secret_key'] })).toString('base64url')
    expect(verifyRunTicket(ctx(), `${forged}.${sig}`)).toBeNull()
    expect(verifyRunTicket(ctx(), 'nonsense')).toBeNull()
  })
})

describe('run status (long poll)', () => {
  it('a finished run: its status, error and only the ticket\'s variables (a sensitive one never)', async () => {
    const db = fakeDb({ runs: { [RUN]: { id: RUN, tenant_id: 'tenant-a', status: 'completed', error: null, variables: { result_ok: true, result_message: 'Banned', other: 'x', new_key: { $sensitive: true } } } } })
    runStatusDeps.db = async () => db
    const t = signRunTicket(ctx(), { run_id: RUN, job_id: null }, ['result_ok', 'result_message', 'new_key'])
    const r = await getAppRunStatus(ctx(), { tickets: [t] })
    expect(r.runs[0]).toEqual({ index: 0, done: true, status: 'completed', run_id: RUN, result_ok: true, result_message: 'Banned', new_key: null })
  })

  it('a foreign or forged ticket is "not available" (no hint), another tenant\'s run is never read', async () => {
    const db = fakeDb({ runs: { [RUN]: { id: RUN, tenant_id: 'tenant-b', status: 'completed', variables: {} } } })
    runStatusDeps.db = async () => db
    const mine = signRunTicket(ctx(), { run_id: RUN, job_id: null }, [])
    const theirs = signRunTicket(ctx({ actorId: '88888888-8888-4888-8888-888888888888' }), { run_id: RUN, job_id: null }, [])
    const r = await getAppRunStatus(ctx(), { tickets: [theirs, mine], wait_ms: 0 })
    expect(r.runs[0]).toMatchObject({ done: true, status: 'failed', error: 'This run isn’t available' })
    expect(r.runs[1]).toMatchObject({ done: false, status: 'queued' }) // tenant-a can't see tenant-b's row
    await expect(getAppRunStatus(ctx({ authKind: 'anonymous' } as never), { tickets: [mine] })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('waits for a run executing in this process and answers the moment it returns', async () => {
    const rows: Record<string, Record<string, unknown>> = { [RUN]: { id: RUN, tenant_id: 'tenant-a', status: 'running', variables: {} } }
    runStatusDeps.db = async () => fakeDb({ runs: rows })
    runStatusDeps.sleep = (ms) => new Promise((r) => setTimeout(r, ms))
    let finish: () => void = () => undefined
    trackRun(RUN, new Promise<void>((r) => { finish = r }))
    const t = signRunTicket(ctx(), { run_id: RUN, job_id: null }, [])
    const started = Date.now()
    setTimeout(() => { rows[RUN] = { ...rows[RUN], status: 'completed' }; finish() }, 120)
    const r = await getAppRunStatus(ctx(), { tickets: [t], wait_ms: 10_000 })
    expect(r.runs[0]).toMatchObject({ done: true, status: 'completed' })
    expect(Date.now() - started).toBeLessThan(1500)
  })

  it('a queued job resolves to its run; a dead job reports its error; still running: not done after wait_ms', async () => {
    const JOB = 'job-1'
    runStatusDeps.db = async () => fakeDb({ runs: { [RUN]: { id: RUN, tenant_id: 'tenant-a', status: 'waiting', variables: { result_ok: true } } }, jobs: { [JOB]: { id: JOB, tenant_id: 'tenant-a', status: 'completed', run_id: RUN }, dead: { id: 'dead', tenant_id: 'tenant-a', status: 'dead', error: 'Licence expired' }, q: { id: 'q', tenant_id: 'tenant-a', status: 'pending' } } })
    const r = await getAppRunStatus(ctx(), { tickets: [signRunTicket(ctx(), { run_id: null, job_id: JOB }, ['result_ok']), signRunTicket(ctx(), { run_id: null, job_id: 'dead' }, []), signRunTicket(ctx(), { run_id: null, job_id: 'q' }, [])], wait_ms: 0 })
    expect(r.runs[0]).toMatchObject({ done: true, status: 'waiting', run_id: RUN, result_ok: true })
    expect(r.runs[1]).toMatchObject({ done: true, status: 'failed', error: 'Licence expired' })
    expect(r.runs[2]).toMatchObject({ done: false, status: 'queued' })
  })
})
