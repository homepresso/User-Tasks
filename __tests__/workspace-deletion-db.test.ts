/**
 * Workspace and person deletion (migration 20270213100000) against a LOCAL
 * database: a suspended workspace is hidden by the membership functions and
 * cannot be entered; purge_tenant_step deletes its rows in steps, hands
 * back the people whose only workspace it was (delete_user_account), moves
 * members of other workspaces, and deletes the workspace — and nothing of
 * another workspace. Runs in one transaction that is rolled back.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (the gate's pg-gate.env).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'

const DB_URL = process.env.EVENT_STREAM_DB_URL

const A = 'de1e7e00-0000-4000-8000-0000000000a1'
const B = 'de1e7e00-0000-4000-8000-0000000000b1'
const SOLE = 'd51e0c01-0000-4000-8000-0000000000c1'
const BOTH = 'd52e0c02-0000-4000-8000-0000000000c2'
const KEEP = 'd53e0c03-0000-4000-8000-0000000000c3'
const AGENT_A = 'de1e7e00-0000-4000-8000-0000000000d1'
const AGENT_B = 'de1e7e00-0000-4000-8000-0000000000d2'

describe.skipIf(!DB_URL)('workspace deletion (local database)', () => {
  const db = new Client({ connectionString: DB_URL })

  const as = async <T>(sub: string, fn: () => Promise<T>): Promise<T> => {
    await db.query('SAVEPOINT caller')
    await db.query('SET LOCAL ROLE authenticated')
    await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub, role: 'authenticated', aud: 'authenticated' })])
    try { return await fn() } finally { await db.query('ROLLBACK TO SAVEPOINT caller') }
  }

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    for (const [id, slug] of [[A, 'del-a'], [B, 'del-b']]) await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $2)`, [id, slug])
    const users: Array<[string, string]> = [[SOLE, A], [BOTH, A], [KEEP, B]]
    for (const [u] of users) {
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [u, `${u}@del.test`])
    }
    await db.query('DELETE FROM public.user_memberships WHERE user_id = ANY($1)', [users.map((u) => u[0])])
    for (const [u, t] of users) {
      await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [u, t])
      await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'member', true)`, [u, t])
    }
    await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'member', true)`, [BOTH, B])
    await db.query(`INSERT INTO public.agents (id, tenant_id, name, output_config, created_by) VALUES ($1, $2, 'A agent', '{"variables":[]}', $3), ($4, $5, 'B agent', '{"variables":[]}', $6)`, [AGENT_A, A, SOLE, AGENT_B, B, BOTH])
  }, 60_000)

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => undefined)
    await db.end()
  })

  it('a suspended workspace is hidden and cannot be entered', async () => {
    await db.query(`UPDATE public.tenants SET deleted_at = now(), purge_after = now(), purge_status = 'scheduled' WHERE id = $1`, [A])
    // What scheduleWorkspaceDeletion does next: members of another workspace move there (home and current).
    await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [BOTH, B])
    const tenants = await as(BOTH, async () => (await db.query('SELECT public.get_user_tenant_ids() AS id')).rows.map((r) => r.id))
    expect(tenants).toContain(B)
    expect(tenants).not.toContain(A)
    const current = await as(SOLE, async () => (await db.query('SELECT public.get_current_tenant_id() AS id')).rows[0].id)
    expect(current).toBeNull()
    await expect(as(BOTH, () => db.query('SELECT public.switch_tenant($1)', [A]))).rejects.toThrow(/Not a member/)
    const agents = await as(BOTH, async () => (await db.query('SELECT id FROM public.agents WHERE id = ANY($1)', [[AGENT_A, AGENT_B]])).rows.map((r) => r.id))
    expect(agents).not.toContain(AGENT_A)
  })

  it('refuses to purge a workspace that is not suspended', async () => {
    await db.query('SAVEPOINT p')
    await expect(db.query('SELECT public.purge_tenant_step($1)', [B])).rejects.toThrow(/workspace_not_suspended/)
    await db.query('ROLLBACK TO SAVEPOINT p')
  })

  it('purges in steps: rows, then sole members, then the workspace; the other workspace is untouched', async () => {
    let done = false
    for (let i = 0; i < 20 && !done; i++) {
      const step = (await db.query('SELECT public.purge_tenant_step($1, 5000, 1000) AS r', [A])).rows[0].r
      if (step.done) { done = true; break }
      for (const id of step.people ?? []) {
        const r = (await db.query('SELECT public.delete_user_account($1) AS r', [id])).rows[0].r
        expect(['deleted', 'anonymised']).toContain(r.mode)
      }
    }
    expect(done).toBe(true)
    expect((await db.query('SELECT 1 FROM public.tenants WHERE id = $1', [A])).rowCount).toBe(0)
    expect((await db.query('SELECT 1 FROM public.agents WHERE id = $1', [AGENT_A])).rowCount).toBe(0)
    expect((await db.query('SELECT 1 FROM public.agents WHERE id = $1', [AGENT_B])).rowCount).toBe(1)
    expect((await db.query('SELECT 1 FROM public.users WHERE id = $1', [SOLE])).rowCount).toBe(0)
    expect((await db.query('SELECT 1 FROM auth.users WHERE id = $1', [SOLE])).rowCount).toBe(0)
    const both = (await db.query('SELECT tenant_id, current_tenant_id FROM public.users WHERE id = $1', [BOTH])).rows[0]
    expect(both).toEqual({ tenant_id: B, current_tenant_id: B })
    expect((await db.query('SELECT 1 FROM public.users WHERE id = $1', [KEEP])).rowCount).toBe(1)
  })

  it('delete_user_account removes a person whose records stay in another workspace', async () => {
    const r = (await db.query('SELECT public.delete_user_account($1) AS r', [BOTH])).rows[0].r
    expect(['deleted', 'anonymised']).toContain(r.mode)
    expect((await db.query('SELECT 1 FROM public.agents WHERE id = $1', [AGENT_B])).rowCount).toBe(1)
    expect((await db.query('SELECT 1 FROM public.user_memberships WHERE user_id = $1', [BOTH])).rowCount).toBe(0)
    if (r.mode === 'anonymised') {
      const u = (await db.query('SELECT email, display_name, deleted_at FROM public.users WHERE id = $1', [BOTH])).rows[0]
      expect(u.display_name).toBe('Deleted user')
      expect(u.email).toMatch(/@deleted\.invalid$/)
    }
  })

  it('only service_role may call the purge functions', async () => {
    await expect(as(KEEP, () => db.query('SELECT public.purge_tenant_step($1)', [B]))).rejects.toThrow(/permission denied/)
    await expect(as(KEEP, () => db.query('SELECT public.delete_user_account($1)', [KEEP]))).rejects.toThrow(/permission denied/)
  })
})
