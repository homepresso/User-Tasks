/**
 * Favourite apps against the real schema and RLS (migration
 * 20270209120000_app_favorites, applied inside this test's transaction and
 * rolled back):
 *
 *  - the tenant always comes from the app (trigger), whatever the writer says;
 *  - the session client can't write app_favorites (the service writes it);
 *  - RLS: a person reads their own rows in the workspace they are in, never
 *    another person's and never another workspace's;
 *  - the service (UI reads apps.favorites / apps.nav and the writes): adding
 *    an app the person can't open is not found, a favourite disappears when
 *    access is lost and comes back with it, another workspace's favourites
 *    never show, and an expanded favourite's navigation is read as the viewer.
 *
 * Runs only against a LOCAL database — set EVENT_STREAM_DB_URL, e.g.
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npx vitest run __tests__/app-favorites-db.test.ts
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
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
const favorites = await import('@/lib/services/app-favorites')
const { runUiRead } = await import('@/lib/services/ui-reads')

const DB_URL = process.env.EVENT_STREAM_DB_URL
const APPS_MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270120090000_apps.sql'), 'utf8')
const DRAFTS_MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270123090000_app_drafts.sql'), 'utf8')
const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270209120000_app_favorites.sql'), 'utf8')

function uid(key: string): string {
  const h = createHash('md5').update(`app-favorites-db:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const TENANT = { A: uid('tenant:A'), B: uid('tenant:B') }
const U = { member: uid('u:member'), outsider: uid('u:outsider') }
const ROLE = { A: uid('role:A'), B: uid('role:B') }
const APP = { claims: uid('app:claims'), secret: uid('app:secret'), hr: uid('app:hr'), b: uid('app:b') }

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

describe.skipIf(!DB_URL)('favourite apps (local DB, RLS)', () => {
  const db = new Client({ connectionString: DB_URL })
  let pgq: ReturnType<typeof createPgQuery>
  const as = (user: string) => pgq.client({ role: 'authenticated', claims: { sub: user, role: 'authenticated', aud: 'authenticated' } }) as any
  const PERMS = ['apps.view', 'tasks.view_own']
  const ctx = (user: string, tenant: string): ServiceContext => {
    const client = as(user)
    return { db: client, supabase: client, tenantId: tenant, actorId: user, permissions: new Set(PERMS), authKind: 'session', source: 'ui' }
  }
  const shown = async (user: string, tenant: string) => {
    const res = await runUiRead(ctx(user, tenant), { name: 'apps.favorites', args: {} })
    if (!res.ok) throw new Error(JSON.stringify(res))
    return ((res.data as any).apps as any[]).map((a) => a.slug)
  }

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    await db.query(APPS_MIGRATION)
    await db.query(MIGRATION)
    for (const k of ['A', 'B'] as const) {
      await db.query('INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3)', [TENANT[k], `favapps ${k}`, `favapps-db-${k.toLowerCase()}`])
    }
    for (const user of [U.member, U.outsider]) {
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [user, `${user.slice(0, 8)}@favapps-db.test`])
      await db.query('DELETE FROM public.user_memberships WHERE user_id = $1', [user])
      await db.query('DELETE FROM public.user_roles WHERE user_id = $1', [user])
      await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [user, TENANT.A])
      await db.query('INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home) VALUES ($1, $2, $3, true)', [user, TENANT.A, 'member'])
    }
    // The member also belongs to workspace B.
    await db.query('INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home) VALUES ($1, $2, $3, false)', [U.member, TENANT.B, 'member'])
    await db.query('INSERT INTO public.roles (id, tenant_id, name, slug, permissions) VALUES ($1, $2, $3, $4, $5), ($6, $7, $3, $8, $5)', [
      ROLE.A, TENANT.A, 'App users', 'favapps-use-a', PERMS, ROLE.B, TENANT.B, 'favapps-use-b',
    ])
    await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3), ($1, $4, $3), ($5, $2, $6)', [TENANT.A, U.member, ROLE.A, U.outsider, TENANT.B, ROLE.B])
    const menu = [{ kind: 'url', label: 'Handbook', url: 'https://example.com/handbook' }, { kind: 'page', label: 'Contributors-only shortcut', page_slug: 'detail' }]
    await db.query(`INSERT INTO public.apps (id, tenant_id, slug, name, created_by, menu) VALUES
      ($1, $5, 'fav-claims', 'Claims', $6, $7), ($2, $5, 'fav-secret', 'Secret', $6, '[]'), ($3, $5, 'fav-hr', 'HR', $6, '[]'), ($4, $8, 'fav-b', 'B app', $6, '[]')`,
    [APP.claims, APP.secret, APP.hr, APP.b, TENANT.A, U.outsider, JSON.stringify(menu), TENANT.B])
    await db.query(`INSERT INTO public.app_pages (tenant_id, app_id, slug, title, position, layout) VALUES
      ($1, $2, 'overview', 'Overview', 0, '{"widgets":[]}'), ($1, $2, 'detail', 'Claim detail', 1, '{"widgets":[],"options":{"hidden":true,"min_role":"contributor"}}'),
      ($1, $3, 'home', 'Secret home', 0, '{"widgets":[]}'), ($1, $4, 'home', 'HR home', 0, '{"widgets":[]}'), ($5, $6, 'home', 'B home', 0, '{"widgets":[]}')`,
    [TENANT.A, APP.claims, APP.secret, APP.hr, TENANT.B, APP.b])
    await db.query(`INSERT INTO public.app_audience (tenant_id, app_id, principal_type, principal_id) VALUES
      ($1, $2, 'user', $5), ($1, $3, 'user', $6), ($1, $4, 'user', $5), ($7, $8, 'user', $5)`,
    [TENANT.A, APP.claims, APP.secret, APP.hr, U.member, U.outsider, TENANT.B, APP.b])
    // Publishes the fixture apps as version 1 (the backfill).
    await db.query(DRAFTS_MIGRATION)
    pgq = createPgQuery({ pool: savepointPool(db), maxRows: 1000 })
    serviceClient = pgq.client({ role: 'service_role', claims: { role: 'service_role' } })
  }, 60_000)

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => {})
    await db.end()
  })

  it('the tenant comes from the app, whatever the writer gives', async () => {
    await db.query('SAVEPOINT t')
    await db.query('INSERT INTO public.app_favorites (tenant_id, user_id, app_id) VALUES ($1, $2, $3)', [TENANT.B, U.outsider, APP.secret])
    const { rows } = await db.query('SELECT tenant_id FROM public.app_favorites WHERE user_id = $1 AND app_id = $2', [U.outsider, APP.secret])
    expect(rows).toEqual([{ tenant_id: TENANT.A }])
    await db.query('ROLLBACK TO SAVEPOINT t')
  })

  it('the session client can’t write app_favorites', async () => {
    const ins = await as(U.member).from('app_favorites').insert({ tenant_id: TENANT.A, user_id: U.member, app_id: APP.claims })
    expect(ins.error).toBeTruthy()
    const { rows } = await db.query('SELECT count(*)::int AS n FROM public.app_favorites WHERE user_id = $1', [U.member])
    expect(rows[0].n).toBe(0)
  })

  it('add, reorder, expand and remove through the service; no favourite for an app you can’t open', async () => {
    const member = ctx(U.member, TENANT.A)
    expect(await favorites.setAppFavorite(member, 'fav-hr', true)).toEqual({ app_id: APP.hr, favorite: true })
    await favorites.setAppFavorite(member, APP.claims, true)
    expect(await shown(U.member, TENANT.A)).toEqual(['fav-hr', 'fav-claims'])
    await favorites.reorderFavoriteApps(member, [APP.claims])
    expect(await shown(U.member, TENANT.A)).toEqual(['fav-claims', 'fav-hr'])
    await favorites.setFavoriteAppExpanded(member, 'fav-claims', true)
    const { rows } = await db.query('SELECT app_id, position, expanded FROM public.app_favorites WHERE user_id = $1 ORDER BY position', [U.member])
    expect(rows).toEqual([{ app_id: APP.claims, position: 0, expanded: true }, { app_id: APP.hr, position: 1, expanded: false }])
    await expect(favorites.setAppFavorite(member, APP.secret, true)).rejects.toMatchObject({ status: 404 })
    await expect(favorites.setAppFavorite(member, APP.b, true)).rejects.toMatchObject({ status: 404 })
    await favorites.setAppFavorite(member, APP.hr, false)
    expect(await shown(U.member, TENANT.A)).toEqual(['fav-claims'])
  })

  it('RLS: own rows in the current workspace only', async () => {
    // A favourite in workspace B, added there.
    await favorites.setAppFavorite(ctx(U.member, TENANT.B), 'fav-b', true)
    const own = await as(U.member).from('app_favorites').select('app_id, tenant_id')
    expect(((own.data ?? []) as any[]).map((r) => r.app_id)).toEqual([APP.claims])
    expect(((await as(U.outsider).from('app_favorites').select('app_id')).data ?? [])).toEqual([])
    // The service lists per workspace too.
    expect(await shown(U.member, TENANT.A)).toEqual(['fav-claims'])
    expect(await shown(U.member, TENANT.B)).toEqual(['fav-b'])
  })

  it('a favourite disappears when access is lost, and comes back with it', async () => {
    await db.query('DELETE FROM public.app_audience WHERE app_id = $1 AND principal_id = $2', [APP.claims, U.member])
    expect(await shown(U.member, TENANT.A)).toEqual([])
    expect(await runUiRead(ctx(U.member, TENANT.A), { name: 'apps.nav', args: { app: 'fav-claims' } })).toMatchObject({ ok: false, status: 404 })
    await db.query(`INSERT INTO public.app_audience (tenant_id, app_id, principal_type, principal_id) VALUES ($1, $2, 'user', $3)`, [TENANT.A, APP.claims, U.member])
    expect(await shown(U.member, TENANT.A)).toEqual(['fav-claims'])
  })

  it('an expanded favourite’s navigation: the pages and entries the viewer may open', async () => {
    const res = await runUiRead(ctx(U.member, TENANT.A), { name: 'apps.nav', args: { app: 'fav-claims' } })
    expect(res.ok).toBe(true)
    const entries = (res as any).data.entries as any[]
    expect(entries.map((e) => [e.label, e.href])).toEqual([['Overview', '/apps/fav-claims/overview'], ['Handbook', 'https://example.com/handbook']])
  })
})
