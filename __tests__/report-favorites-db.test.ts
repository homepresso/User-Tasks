/**
 * Favourite reports against the real schema and RLS (migration
 * 20270212100000_report_favorites, applied inside this test's transaction —
 * twice, it is idempotent — and rolled back):
 *
 *  - the tenant always comes from the report (trigger), whatever the writer says;
 *  - the session client can't write report_favorites (the service writes it);
 *  - RLS: a person reads their own rows in the workspace they are in, never
 *    another person's and never another workspace's;
 *  - the service (UI read reports.favorites, the writes, the combined list):
 *    adding another person's private report is not found, a favourite
 *    disappears (no name) when the report stops being shared and comes back
 *    with it, apps and reports share one order, deleting a report removes
 *    its favourites (cascade).
 *
 * Runs only against a LOCAL database — set EVENT_STREAM_DB_URL, e.g.
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npx vitest run __tests__/report-favorites-db.test.ts
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client, type Pool } from 'pg'
import { createPgQuery } from '@user-tasks/pg-query'
import type { ServiceContext } from '@/lib/services/context'

/* eslint-disable @typescript-eslint/no-explicit-any -- fixture rows */

let serviceClient: any = null
vi.mock('@/lib/cron-auth', async (orig) => ({ ...(await orig() as object), createServiceClient: () => serviceClient }))
// serviceRoleClient reaches the service client through a dynamic import of lib/cron-auth; the grant
// reads ask for it several times at once, and a concurrent first dynamic import can get the real
// module, whose own connection then waits on this test's open transaction. Pin it here.
vi.mock('@/lib/services/_shared', async (orig) => ({
  ...(await orig() as object),
  serviceRoleClient: async (ctx: any) => (ctx.authKind === 'session' ? serviceClient : ctx.db ?? ctx.supabase),
}))
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
const reportFavorites = await import('@/lib/services/report-favorites')
const appFavorites = await import('@/lib/services/app-favorites')
const menu = await import('@/lib/services/favorites')
const { runUiRead } = await import('@/lib/services/ui-reads')

const DB_URL = process.env.EVENT_STREAM_DB_URL
const APPS_MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270120090000_apps.sql'), 'utf8')
const DRAFTS_MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270123090000_app_drafts.sql'), 'utf8')
const APP_FAVORITES_MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270209120000_app_favorites.sql'), 'utf8')
const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270212100000_report_favorites.sql'), 'utf8')

function uid(key: string): string {
  const h = createHash('md5').update(`report-favorites-db:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const TENANT = { A: uid('tenant:A'), B: uid('tenant:B') }
const U = { member: uid('u:member'), other: uid('u:other') }
const ROLE = { A: uid('role:A'), B: uid('role:B') }
const REPORT = { own: uid('r:own'), shared: uid('r:shared'), secret: uid('r:secret'), b: uid('r:b'), doomed: uid('r:doomed') }
const APP = { hr: uid('app:hr') }

function savepointPool(client: Client): Pool {
  let chain: Promise<unknown> = Promise.resolve()
  let statements: Promise<unknown> = Promise.resolve()
  const query = (text: any, values?: any) => {
    const next = statements.then(() => client.query(text, values))
    statements = next.catch(() => {})
    return next
  }
  return {
    query,
    async connect() {
      let release!: () => void
      const turn = chain.then(() => undefined)
      chain = turn.then(() => new Promise<void>((r) => { release = r }))
      await turn
      return {
        query(text: any, values?: any) {
          if (typeof text === 'string' && /^BEGIN\b/.test(text)) return query('SAVEPOINT pgq')
          if (text === 'COMMIT') return query('RELEASE SAVEPOINT pgq; RESET ROLE')
          if (text === 'ROLLBACK') return query('ROLLBACK TO SAVEPOINT pgq; RELEASE SAVEPOINT pgq')
          return query(text, values)
        },
        release: () => release(),
      }
    },
  } as unknown as Pool
}

describe.skipIf(!DB_URL)('favourite reports (local DB, RLS)', () => {
  const db = new Client({ connectionString: DB_URL })
  let pgq: ReturnType<typeof createPgQuery>
  const as = (user: string) => pgq.client({ role: 'authenticated', claims: { sub: user, role: 'authenticated', aud: 'authenticated' } }) as any
  const PERMS = ['reports.view', 'tasks.view_all', 'apps.view', 'tasks.view_own']
  const ctx = (user: string, tenant: string): ServiceContext => {
    const client = as(user)
    return { db: client, supabase: client, tenantId: tenant, actorId: user, permissions: new Set(PERMS), authKind: 'session', source: 'ui' }
  }
  const shown = async (user: string, tenant: string) => {
    const res = await runUiRead(ctx(user, tenant), { name: 'reports.favorites', args: {} })
    if (!res.ok) throw new Error(JSON.stringify(res))
    return ((res.data as any).reports as any[]).map((r) => r.name)
  }

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    await db.query(APPS_MIGRATION)
    await db.query(APP_FAVORITES_MIGRATION)
    await db.query(MIGRATION)
    await db.query(MIGRATION)
    for (const k of ['A', 'B'] as const) {
      await db.query('INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3)', [TENANT[k], `favreports ${k}`, `favreports-db-${k.toLowerCase()}`])
    }
    for (const user of [U.member, U.other]) {
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [user, `${user.slice(0, 8)}@favreports-db.test`])
      await db.query('DELETE FROM public.user_memberships WHERE user_id = $1', [user])
      await db.query('DELETE FROM public.user_roles WHERE user_id = $1', [user])
      await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [user, TENANT.A])
      await db.query('INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home) VALUES ($1, $2, $3, true)', [user, TENANT.A, 'member'])
    }
    await db.query('INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home) VALUES ($1, $2, $3, false)', [U.member, TENANT.B, 'member'])
    await db.query('INSERT INTO public.roles (id, tenant_id, name, slug, permissions) VALUES ($1, $2, $3, $4, $5), ($6, $7, $3, $8, $5)', [
      ROLE.A, TENANT.A, 'Report readers', 'favreports-a', PERMS, ROLE.B, TENANT.B, 'favreports-b',
    ])
    await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3), ($1, $4, $3), ($5, $2, $6)', [TENANT.A, U.member, ROLE.A, U.other, TENANT.B, ROLE.B])
    const config = JSON.stringify({ data_source: 'tasks', visualization: 'bar', columns: [], filters: [] })
    await db.query(`INSERT INTO public.reports (id, tenant_id, created_by, name, config, is_shared) VALUES
      ($1, $6, $7, 'My pipeline', $9, false), ($2, $6, $8, 'Team ageing', $9, true), ($3, $6, $8, 'Secret salaries', $9, false),
      ($4, $10, $7, 'Elsewhere', $9, true), ($5, $6, $7, 'Doomed', $9, false)`,
    [REPORT.own, REPORT.shared, REPORT.secret, REPORT.b, REPORT.doomed, TENANT.A, U.member, U.other, config, TENANT.B])
    await db.query(`INSERT INTO public.apps (id, tenant_id, slug, name, created_by, menu) VALUES ($1, $2, 'favrep-hr', 'HR', $3, '[]')`, [APP.hr, TENANT.A, U.other])
    await db.query(`INSERT INTO public.app_pages (tenant_id, app_id, slug, title, position, layout) VALUES ($1, $2, 'home', 'HR home', 0, '{"widgets":[]}')`, [TENANT.A, APP.hr])
    await db.query(`INSERT INTO public.app_audience (tenant_id, app_id, principal_type, principal_id) VALUES ($1, $2, 'user', $3)`, [TENANT.A, APP.hr, U.member])
    await db.query(DRAFTS_MIGRATION)
    pgq = createPgQuery({ pool: savepointPool(db), maxRows: 1000 })
    serviceClient = pgq.client({ role: 'service_role', claims: { role: 'service_role' } })
  }, 60_000)

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => {})
    await db.end()
  })

  it('the tenant comes from the report, whatever the writer gives', async () => {
    await db.query('SAVEPOINT t')
    await db.query('INSERT INTO public.report_favorites (tenant_id, user_id, report_id) VALUES ($1, $2, $3)', [TENANT.B, U.other, REPORT.shared])
    const { rows } = await db.query('SELECT tenant_id FROM public.report_favorites WHERE user_id = $1 AND report_id = $2', [U.other, REPORT.shared])
    expect(rows).toEqual([{ tenant_id: TENANT.A }])
    await db.query('ROLLBACK TO SAVEPOINT t')
  })

  it('the session client can’t write report_favorites', async () => {
    const ins = await as(U.member).from('report_favorites').insert({ tenant_id: TENANT.A, user_id: U.member, report_id: REPORT.own })
    expect(ins.error).toBeTruthy()
    const { rows } = await db.query('SELECT count(*)::int AS n FROM public.report_favorites WHERE user_id = $1', [U.member])
    expect(rows[0].n).toBe(0)
  })

  it('add and remove through the service; another person’s private report is not found', async () => {
    const member = ctx(U.member, TENANT.A)
    expect(await reportFavorites.setReportFavorite(member, REPORT.shared, true)).toEqual({ report_id: REPORT.shared, favorite: true })
    await reportFavorites.setReportFavorite(member, REPORT.own, true)
    expect(await shown(U.member, TENANT.A)).toEqual(['Team ageing', 'My pipeline'])
    await expect(reportFavorites.setReportFavorite(member, REPORT.secret, true)).rejects.toMatchObject({ status: 404 })
    await expect(reportFavorites.setReportFavorite(member, REPORT.b, true)).rejects.toMatchObject({ status: 404 })
  })

  it('apps and reports in one order; drag across kinds is stored in both tables', async () => {
    const member = ctx(U.member, TENANT.A)
    await appFavorites.setAppFavorite(member, APP.hr, true)
    expect((await menu.listFavorites(member)).items.map((i) => `${i.kind}:${i.name}`)).toEqual(['report:Team ageing', 'report:My pipeline', 'app:HR'])
    await menu.reorderFavorites(member, [`app:${APP.hr}`, `report:${REPORT.own}`])
    expect((await menu.listFavorites(member)).items.map((i) => `${i.kind}:${i.name}`)).toEqual(['app:HR', 'report:My pipeline', 'report:Team ageing'])
    const { rows } = await db.query(`SELECT 'app' AS k, position FROM public.app_favorites WHERE user_id = $1 UNION ALL SELECT 'report', position FROM public.report_favorites WHERE user_id = $1 ORDER BY position`, [U.member])
    expect(rows.map((r: any) => [r.k, r.position])).toEqual([['app', 0], ['report', 1], ['report', 2]])
  })

  it('RLS: own rows in the current workspace only', async () => {
    // Added in workspace B (the person switched to it: reports RLS follows the current workspace).
    await db.query('UPDATE public.users SET current_tenant_id = $2 WHERE id = $1', [U.member, TENANT.B])
    await reportFavorites.setReportFavorite(ctx(U.member, TENANT.B), REPORT.b, true)
    expect(await shown(U.member, TENANT.B)).toEqual(['Elsewhere'])
    expect(((await as(U.member).from('report_favorites').select('report_id')).data ?? []).map((r: any) => r.report_id)).toEqual([REPORT.b])
    await db.query('UPDATE public.users SET current_tenant_id = $2 WHERE id = $1', [U.member, TENANT.A])
    // Back in A: only A's rows, never another person's.
    const own = await as(U.member).from('report_favorites').select('report_id, tenant_id')
    expect(((own.data ?? []) as any[]).map((r) => r.report_id).sort()).toEqual([REPORT.own, REPORT.shared].sort())
    expect(((await as(U.other).from('report_favorites').select('report_id')).data ?? [])).toEqual([])
    expect(await shown(U.member, TENANT.A)).toEqual(['My pipeline', 'Team ageing'])
  })

  it('a favourite disappears (no name) when the report stops being shared, and comes back with it', async () => {
    await db.query('UPDATE public.reports SET is_shared = false WHERE id = $1', [REPORT.shared])
    const res = await runUiRead(ctx(U.member, TENANT.A), { name: 'reports.favorites', args: {} })
    expect(JSON.stringify(res)).not.toContain('Team ageing')
    expect(await shown(U.member, TENANT.A)).toEqual(['My pipeline'])
    await db.query('UPDATE public.reports SET is_shared = true WHERE id = $1', [REPORT.shared])
    expect(await shown(U.member, TENANT.A)).toEqual(['My pipeline', 'Team ageing'])
  })

  it('deleting a report removes its favourites', async () => {
    await reportFavorites.setReportFavorite(ctx(U.member, TENANT.A), REPORT.doomed, true)
    await db.query('DELETE FROM public.reports WHERE id = $1', [REPORT.doomed])
    const { rows } = await db.query('SELECT count(*)::int AS n FROM public.report_favorites WHERE report_id = $1', [REPORT.doomed])
    expect(rows[0].n).toBe(0)
  })
})
