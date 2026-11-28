/**
 * SQL-level checks for supabase/migrations/20270201120000_queue_fairness_and_probe.sql:
 *  - claim_jobs gives each workspace with a due job a place in the batch (a
 *    workspace with a large backlog no longer makes every other workspace's
 *    new job wait behind all of it), priority still wins inside a workspace,
 *    one workspace alone is claimed in the old order, the lease / attempt /
 *    retry rules are unchanged, a head another worker holds is skipped (not
 *    waited for) and no job is claimed twice by workers claiming at once;
 *  - cron_tick_probe answers the same for workflow_queue from the heads of
 *    the pending and retry indexes.
 *
 * Runs only against a LOCAL database with the migrations applied — set
 * EVENT_STREAM_DB_URL (see queue-leases-db.test.ts). Never point it at a
 * shared or live database: the concurrency tests commit rows (deleted
 * afterwards) and the probe test parks every queued job inside its
 * (rolled-back) transaction.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Client } from 'pg'

const DB_URL = process.env.EVENT_STREAM_DB_URL

const A = '0f000000-0000-4000-8000-00000000000a'
const B = '0f000000-0000-4000-8000-00000000000b'
const OTHERS = ['c', 'd', 'e'].map((x) => `0f000000-0000-4000-8000-00000000000${x}`)
const wf = (tenant: string) => tenant.replace('0f000000', '0f0000ff')
/** Above anything else a local database may hold, so these jobs are the head of the queue. */
const TOP = 2_100_000

async function seedTenants(db: Client, tenants: string[]) {
  for (const tenant of tenants) {
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $2)`, [tenant, `fair-${tenant.slice(-1)}`])
    await db.query(`INSERT INTO public.workflows (id, tenant_id, name, is_active, trigger_type) VALUES ($1, $2, 'F', true, 'manual')`, [wf(tenant), tenant])
  }
}

async function cleanup(db: Client, tenants: string[]) {
  await db.query(`DELETE FROM public.workflow_queue WHERE tenant_id = ANY($1)`, [tenants])
  await db.query(`DELETE FROM public.workflows WHERE tenant_id = ANY($1)`, [tenants])
  await db.query(`DELETE FROM public.tenants WHERE id = ANY($1)`, [tenants])
}

type JobOpts = { priority?: number; ago?: string; status?: string; attempts?: number; maxAttempts?: number; retryIn?: string | null; lockedBy?: string | null; leaseIn?: string | null }

/** One job; `ago` is how long it has been due (negative = due in the future). */
async function job(db: Client, tenant: string, o: JobOpts = {}): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO public.workflow_queue (workflow_id, tenant_id, trigger_type, status, priority, scheduled_for, attempts, max_attempts, next_retry_at, locked_by, locked_at, lease_expires_at)
     VALUES ($1, $2, 'manual', $3, $4, now() - $5::interval, $6, $7,
       CASE WHEN $8::interval IS NULL THEN NULL ELSE now() + $8::interval END,
       $9, CASE WHEN $9::text IS NULL THEN NULL ELSE now() END,
       CASE WHEN $10::interval IS NULL THEN NULL ELSE now() + $10::interval END)
     RETURNING id`,
    [wf(tenant), tenant, o.status ?? 'pending', o.priority ?? TOP, o.ago ?? '1 minute', o.attempts ?? 0, o.maxAttempts ?? 3, o.retryIn ?? null, o.lockedBy ?? null, o.leaseIn ?? null],
  )
  return rows[0].id
}

/** `count` due jobs of one workspace in one statement, oldest first in the returned list. */
async function backlog(db: Client, tenant: string, count: number, priority = TOP): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `WITH ins AS (
       INSERT INTO public.workflow_queue (workflow_id, tenant_id, trigger_type, status, priority, scheduled_for)
       SELECT $1, $2, 'manual', 'pending', $3, now() - interval '1 hour' - (g || ' seconds')::interval
       FROM generate_series(1, $4::int) g
       RETURNING id, scheduled_for)
     SELECT id FROM ins ORDER BY scheduled_for`,
    [wf(tenant), tenant, priority, count],
  )
  return rows.map((r) => r.id)
}

const claim = async (db: Client, worker: string, limit: number, lease: number | null = 60) =>
  (await db.query(`SELECT * FROM public.claim_jobs($1, $2, $3)`, [worker, limit, lease])).rows

describe.skipIf(!DB_URL)('claim_jobs fairness between workspaces (local DB)', () => {
  const db = new Client({ connectionString: DB_URL })
  beforeAll(async () => { await db.connect() })
  afterAll(async () => { await db.end() })
  beforeEach(async () => {
    await db.query('BEGIN')
    await seedTenants(db, [A, B, ...OTHERS])
  })
  afterEach(async () => { await db.query('ROLLBACK') })

  it('a workspace with a 5,000-job backlog does not hold up another workspace\'s new job: it is in the first batch', async () => {
    const backlogA = await backlog(db, A, 5000)
    const fresh = await job(db, B, { ago: '0 seconds' })
    const batch = await claim(db, 'w1', 10)
    expect(batch).toHaveLength(10)
    expect(batch.map((r) => r.id)).toContain(fresh)
    // The other nine are workspace A's oldest nine: its own order is unchanged.
    expect(batch.filter((r) => r.tenant_id === A).map((r) => r.id).sort()).toEqual(backlogA.slice(0, 9).sort())
    // The claimed job of the small workspace carries the same lease and bookkeeping as any other.
    const claimed = batch.find((r) => r.id === fresh)
    expect(claimed).toMatchObject({ status: 'processing', locked_by: 'w1', last_lease_owner: 'w1', attempts: 1 })
    expect(claimed.lease_expires_at.getTime()).toBeGreaterThan(Date.now() + 30_000)
    expect(claimed.started_at).not.toBeNull()
  })

  it('a single claim (limit 1) still takes the highest priority job of the instance', async () => {
    await backlog(db, A, 50)
    const urgent = await job(db, B, { priority: TOP + 1, ago: '0 seconds' })
    expect((await claim(db, 'w1', 1)).map((r) => r.id)).toEqual([urgent])
  })

  it('priority wins inside a workspace: its place goes to its highest priority job, not its oldest', async () => {
    const backlogA = await backlog(db, A, 50, TOP + 5)
    const old = await job(db, B, { priority: TOP, ago: '2 hours' })
    const urgent = await job(db, B, { priority: TOP + 1, ago: '0 seconds' })
    const batch = (await claim(db, 'w1', 4)).map((r) => r.id)
    expect(batch).toHaveLength(4)
    expect(batch).toContain(urgent)
    expect(batch).not.toContain(old)
    expect(batch.filter((id) => id !== urgent).sort()).toEqual(backlogA.slice(0, 3).sort())
  })

  it('one workspace alone: the batch is the first jobs in priority, then age order, as before', async () => {
    await backlog(db, A, 30)
    await backlog(db, A, 5, TOP + 2)
    await job(db, A, { ago: '-1 hour', priority: TOP + 9 }) // not due yet
    const { rows: expected } = await db.query(
      `SELECT id FROM public.workflow_queue WHERE tenant_id = $1 AND scheduled_for <= now() ORDER BY priority DESC, scheduled_for LIMIT 8`, [A])
    const batch = await claim(db, 'w1', 8)
    expect(batch.map((r) => r.id).sort()).toEqual(expected.map((r) => r.id).sort())
    expect(batch.filter((r) => r.priority === TOP + 2)).toHaveLength(5)
  })

  it('retries: a due retry can be a workspace\'s place; one not due yet, out of attempts or scheduled later never is', async () => {
    await backlog(db, A, 20)
    const waiting = await job(db, B, { status: 'failed', attempts: 1, retryIn: '10 minutes', priority: TOP + 3 })
    const spent = await job(db, B, { status: 'failed', attempts: 3, maxAttempts: 3, retryIn: '-1 minute', priority: TOP + 3 })
    const later = await job(db, B, { ago: '-10 minutes', priority: TOP + 3 })
    const first = (await claim(db, 'w1', 4)).map((r) => r.id)
    expect(first).toHaveLength(4)
    for (const id of [waiting, spent, later]) expect(first).not.toContain(id)

    const due = await job(db, B, { status: 'failed', attempts: 1, retryIn: '-1 second', ago: '3 hours' })
    const second = await claim(db, 'w1', 4)
    const retried = second.find((r) => r.id === due)
    expect(retried).toMatchObject({ status: 'processing', attempts: 2 })
  })

  it('more workspaces waiting than places: every one of them is reached (60 single-place claims)', async () => {
    for (const tenant of OTHERS) await backlog(db, tenant, 20)
    await backlog(db, A, 20)
    const fresh = await job(db, B, { ago: '0 seconds' })
    let reached = 0
    for (let i = 0; i < 60; i++) {
      await db.query('SAVEPOINT round')
      // Limit 2 = one fair place for five waiting workspaces, one place in the old order.
      if ((await claim(db, 'w1', 2)).some((r) => r.id === fresh)) reached += 1
      await db.query('ROLLBACK TO SAVEPOINT round')
    }
    expect(reached).toBeGreaterThan(0)
    expect(reached).toBeLessThan(60)
  })

  it('never more than the limit, and nothing claimed twice in one batch', async () => {
    for (const tenant of [A, B, ...OTHERS]) await backlog(db, tenant, 4)
    for (const limit of [1, 2, 3, 7]) {
      const batch = await claim(db, 'w1', limit)
      expect(batch).toHaveLength(limit)
      expect(new Set(batch.map((r) => r.id)).size).toBe(limit)
    }
    const rest = await claim(db, 'w1', 100)
    expect(rest.filter((r) => [A, B, ...OTHERS].includes(r.tenant_id))).toHaveLength(20 - 13)
  })

  it('cron_tick_probe: workflow_queue is true exactly when a job is due, a retry is due or a job is stuck', async () => {
    // Park whatever else this local database holds (rolled back with the test).
    await db.query(`UPDATE public.workflow_queue SET status = 'completed' WHERE status IN ('pending', 'failed', 'processing')`)
    const probe = async () => (await db.query(`SELECT public.cron_tick_probe() AS p`)).rows[0].p
    const withJob = async (o: JobOpts) => {
      await db.query('SAVEPOINT one')
      await job(db, A, o)
      const result = (await probe()).workflow_queue
      await db.query('ROLLBACK TO SAVEPOINT one')
      return result
    }
    const empty = await probe()
    expect(empty.workflow_queue).toBe(false)
    expect(Object.keys(empty).sort()).toEqual([
      'agent_queue', 'deletions', 'directory_sync', 'escalations', 'esign_waits', 'github_deployments', 'github_sync',
      'log_destinations', 'media_jobs', 'oauth_connectors', 'reminders', 'schedules', 'sla', 'workflow_queue',
    ])
    expect(await withJob({ ago: '1 second' })).toBe(true)
    expect(await withJob({ ago: '-1 hour' })).toBe(false)
    expect(await withJob({ status: 'failed', attempts: 1, retryIn: '-1 second' })).toBe(true)
    expect(await withJob({ status: 'failed', attempts: 1, retryIn: '1 hour' })).toBe(false)
    expect(await withJob({ status: 'failed', attempts: 1, retryIn: null })).toBe(false)
    expect(await withJob({ status: 'failed', attempts: 3, maxAttempts: 3, retryIn: '-1 second' })).toBe(false)
    expect(await withJob({ status: 'processing', lockedBy: 'w', leaseIn: '-1 second' })).toBe(true)
    expect(await withJob({ status: 'processing', lockedBy: 'w', leaseIn: '1 minute' })).toBe(false)
    expect(await withJob({ status: 'completed' })).toBe(false)
    // A due job behind many that are not due yet is still seen.
    await db.query('SAVEPOINT many')
    for (let i = 0; i < 20; i++) await job(db, B, { ago: `-${i + 1} hours` })
    await job(db, A, { ago: '1 second' })
    expect((await probe()).workflow_queue).toBe(true)
    await db.query('ROLLBACK TO SAVEPOINT many')
  })
})

describe.skipIf(!DB_URL)('claim_jobs fairness under concurrent workers (local DB, committed rows)', () => {
  const a = new Client({ connectionString: DB_URL })
  const b = new Client({ connectionString: DB_URL })
  const tenants = [A, B, ...OTHERS]

  beforeAll(async () => {
    await Promise.all([a.connect(), b.connect()])
    await cleanup(a, tenants)
    await seedTenants(a, tenants)
  })
  afterEach(async () => { await a.query(`DELETE FROM public.workflow_queue WHERE tenant_id = ANY($1)`, [tenants]) })
  afterAll(async () => {
    await cleanup(a, tenants)
    await Promise.all([a.end(), b.end()])
  })

  it('a head job another worker holds is skipped, not waited for; the place goes to the old order', async () => {
    const backlogA = await backlog(a, A, 10)
    const held = await job(a, B, { ago: '0 seconds' })
    await b.query('BEGIN')
    try {
      await b.query(`SELECT id FROM public.workflow_queue WHERE id = $1 FOR UPDATE`, [held])
      const started = Date.now()
      const batch = (await claim(a, 'worker-a', 4)).map((r) => r.id)
      expect(Date.now() - started).toBeLessThan(2000)
      expect(batch).not.toContain(held)
      expect(batch.filter((id) => backlogA.includes(id)).sort()).toEqual(backlogA.slice(0, 4).sort())
    } finally {
      await b.query('ROLLBACK')
    }
    // Released: the next claim takes it.
    expect((await claim(a, 'worker-a', 4)).map((r) => r.id)).toContain(held)
  })

  it('two workers claiming at once: every job claimed by exactly one of them, every workspace served from the first round', async () => {
    const all: string[] = []
    for (const tenant of tenants) all.push(...await backlog(a, tenant, tenant === A ? 60 : 4))
    const claims: Array<{ id: string; tenant_id: string; round: number }> = []
    for (let round = 0; round < 12; round++) {
      const [ra, rb] = await Promise.all([claim(a, 'worker-a', 10), claim(b, 'worker-b', 10)])
      for (const r of [...ra, ...rb]) claims.push({ id: r.id, tenant_id: r.tenant_id, round })
    }
    const ours = claims.filter((c) => all.includes(c.id))
    expect(new Set(ours.map((c) => c.id)).size).toBe(ours.length) // no job handed to two workers
    expect(ours).toHaveLength(all.length) // 76 jobs, 20 places a round
    // Round 0: each worker has five fair places for the five workspaces, so each of the four small
    // ones is served although workspace A's 56 older jobs are ahead of theirs in the old order.
    for (const tenant of tenants.filter((t) => t !== A)) {
      expect(ours.some((c) => c.round === 0 && c.tenant_id === tenant), tenant).toBe(true)
    }
    const { rows } = await a.query(`SELECT count(*)::int AS n FROM public.workflow_queue WHERE id = ANY($1) AND status = 'processing' AND attempts = 1`, [all])
    expect(rows[0].n).toBe(all.length)
  })
})
