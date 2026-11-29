/**
 * Agent trial credit against a real Postgres (migration
 * 20270205130000_agent_trial): agent_trial_reserve / agent_trial_settle are
 * atomic under concurrent calls (separate connections, as parallel runs
 * are), stop at $0 left, release / expire reservations, and only the
 * service role may call them or read the tables.
 *
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:55504/usertasks_gate npx vitest run __tests__/agent-trial-db.test.ts
 *
 * Commits rows (concurrency needs separate transactions) in two throwaway
 * tenants and deletes them afterwards.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client, Pool } from 'pg'
import { dbCapabilities, setRoleSql } from './helpers/db-capabilities'

const DB_URL = process.env.EVENT_STREAM_DB_URL
// Managed PostgreSQL may not give service_role BYPASSRLS: the app (pg-query)
// then runs service-role calls as the schema owner, and so does this test.
const CAPS = await dbCapabilities()
const uid = (key: string) => {
  const h = createHash('md5').update(`agent-trial-db:${key}:${process.pid}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const A = uid('tenant:A')
const B = uid('tenant:B')

describe.skipIf(!DB_URL)('agent trial credit (postgres)', () => {
  const pool = new Pool({ connectionString: DB_URL, max: 25 })
  const reserve = async (tenant: string, amount: number, budget = 10, min = 0, stale = 900) =>
    (await pool.query('SELECT public.agent_trial_reserve($1, $2, $3, $4, $5) AS r', [tenant, amount, min, budget, stale])).rows[0].r
  const settle = async (id: string | null, tenant: string, cost: number, usage: unknown) =>
    (await pool.query('SELECT public.agent_trial_settle($1, $2, $3, $4, $5, $6) AS r', [id, tenant, cost, null, 'claude-sonnet-5-5', usage === null ? null : JSON.stringify(usage)])).rows[0].r
  const spent = async (tenant: string) => Number((await pool.query('SELECT spent_usd FROM public.agent_trial_credits WHERE tenant_id = $1', [tenant])).rows[0]?.spent_usd ?? 0)
  const open = async (tenant: string) => Number((await pool.query('SELECT coalesce(sum(amount_usd), 0) AS s FROM public.agent_trial_reservations WHERE tenant_id = $1', [tenant])).rows[0].s)

  beforeAll(async () => {
    for (const [id, slug] of [[A, `atr-a-${process.pid}`], [B, `atr-b-${process.pid}`]]) await pool.query('INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $2)', [id, slug])
  }, 60_000)

  afterAll(async () => {
    await pool.query('DELETE FROM public.tenants WHERE id = ANY($1)', [[A, B]]).catch(() => undefined)
    await pool.end()
  })

  it('50 concurrent calls of one workspace never reserve or spend past the budget', async () => {
    // Each call may cost up to $0.30 (actual $0.25): $10 fits 33 reservations, never more.
    const results = await Promise.all(Array.from({ length: 50 }, () => reserve(A, 0.3, 10, 0.3)))
    const granted = results.filter((r) => r.ok)
    expect(granted.length).toBe(33)
    expect(results.filter((r) => !r.ok).every((r) => r.reason === 'in_use')).toBe(true)
    expect(await open(A)).toBeLessThanOrEqual(10)
    // Settle them all concurrently at $0.25 each.
    await Promise.all(granted.map((r) => settle(r.reservation_id, A, 0.25, { input_tokens: 1000, output_tokens: 100 })))
    expect(await open(A)).toBe(0)
    expect(await spent(A)).toBeCloseTo(33 * 0.25, 6)
    const ledger = (await pool.query('SELECT count(*)::int AS n, sum(cost_usd) AS s FROM public.agent_trial_usage WHERE tenant_id = $1', [A])).rows[0]
    expect(ledger.n).toBe(33)
    expect(Number(ledger.s)).toBeCloseTo(8.25, 6)
  })

  it('a second wave races to the remaining $1.75 and the workspace ends at $0 left, then every call is refused as exhausted', async () => {
    const wave = await Promise.all(Array.from({ length: 30 }, () => reserve(A, 0.3, 10, 0.05)))
    const granted = wave.filter((r) => r.ok)
    const reservedTotal = granted.reduce((n, r) => n + Number(r.reserved_usd), 0)
    expect(reservedTotal).toBeLessThanOrEqual(1.75 + 1e-9)
    // Each charged what it reserved (the worst case).
    await Promise.all(granted.map((r) => settle(r.reservation_id, A, Number(r.reserved_usd), { output_tokens: 1 })))
    expect(await spent(A)).toBeCloseTo(10, 6)
    const after = await reserve(A, 0.01)
    expect(after).toMatchObject({ ok: false, reason: 'exhausted' })
    expect(Number(after.remaining_usd)).toBe(0)
    expect((await pool.query('SELECT exhausted_at FROM public.agent_trial_credits WHERE tenant_id = $1', [A])).rows[0].exhausted_at).not.toBeNull()
    // The other workspace is untouched.
    expect(await reserve(B, 0.01)).toMatchObject({ ok: true })
  })

  it('a failed call releases its reservation without a charge; a prompt larger than the credit left is refused', async () => {
    const r = await reserve(B, 1)
    expect(r.ok).toBe(true)
    const before = await spent(B)
    await settle(r.reservation_id, B, 0, null)
    expect(await spent(B)).toBe(before)
    expect((await pool.query('SELECT count(*)::int AS n FROM public.agent_trial_reservations WHERE id = $1', [r.reservation_id])).rows[0].n).toBe(0)
    // $10 budget minus the open $0.01 from the previous test: a prompt estimated at $11 is refused outright.
    expect(await reserve(B, 12, 10, 11)).toMatchObject({ ok: false, reason: 'in_use' })
  })

  it('abandoned reservations expire and stop holding credit', async () => {
    const r = await reserve(B, 9.5)
    expect(r.ok).toBe(true)
    expect(await reserve(B, 1, 10, 1)).toMatchObject({ ok: false })
    await pool.query("UPDATE public.agent_trial_reservations SET created_at = now() - interval '2 hours' WHERE tenant_id = $1", [B])
    expect(await reserve(B, 1, 10, 1, 900)).toMatchObject({ ok: true })
  })

  it('only the service role may call the functions or read the tables', async () => {
    const c = new Client({ connectionString: DB_URL })
    await c.connect()
    try {
      for (const role of ['anon', 'authenticated']) {
        await c.query('BEGIN')
        await c.query(`SET LOCAL ROLE ${role}`)
        await expect(c.query('SELECT public.agent_trial_reserve($1, 1, 0, 10, 900)', [B])).rejects.toThrow(/permission denied/)
        await c.query('ROLLBACK')
        await c.query('BEGIN')
        await c.query(`SET LOCAL ROLE ${role}`)
        await expect(c.query('SELECT * FROM public.agent_trial_credits')).rejects.toThrow(/permission denied/)
        await c.query('ROLLBACK')
      }
      await c.query('BEGIN')
      await c.query(setRoleSql('service_role', CAPS))
      expect((await c.query('SELECT public.agent_trial_reserve($1, 0.01, 0, 10, 900) AS r', [B])).rows[0].r.ok).toBe(true)
      await c.query('ROLLBACK')
    } finally {
      await c.end()
    }
  })
})
