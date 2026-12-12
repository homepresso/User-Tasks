/**
 * Pen test DYN-01 / DYN-02 / DYN-08 / F-11: every way of entering a workspace
 * on sign-in (password sign-in with an organisation, /api/auth/verify-tenant,
 * sign-up and built-in email confirmation — all joinInvitedTenant — and the
 * Supabase OAuth callback / OIDC / SAML flow — applyOrgOnSignIn) decides
 * access with ONE predicate, mayJoinOnInvitation: an active membership, or an
 * unaccepted, unexpired invitation. A deactivated member and the holder of an
 * expired or accepted invitation are refused on every path; a suspended
 * workspace is never entered; an existing member is only switched in.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

const serviceHolder: { db: any } = { db: null }
vi.mock('@/lib/providers/db', () => ({ getServiceDb: () => { if (!serviceHolder.db) throw new Error('pass a service db'); return serviceHolder.db } }))
vi.mock('@/lib/api-auth-cache', () => ({ invalidateCredentialCache: async () => undefined }))
vi.mock('@/lib/jobs/delegations', () => ({ disableDelegationsToRemovedDelegates: async () => undefined }))

import { applyOrgOnSignIn, enterOrgOnPasswordSignIn, joinInvitedTenant, mayJoinOnInvitation } from '@/lib/providers/auth/provisioning'
import { revokeDirectoryAccess } from '@/lib/directory-sync/sync'

type Row = Record<string, unknown>

/** In-memory PostgREST-ish fake: eq / is / in / neq filters, single / maybeSingle, insert, update, upsert, delete. */
function fakeDb(tables: Record<string, Row[]>) {
  const writes: Array<{ table: string; op: string; values: Row }> = []
  function builder(table: string) {
    const filters: Array<(r: Row) => boolean> = []
    let op: 'select' | 'update' | 'insert' | 'delete' = 'select'
    let values: Row = {}
    const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
      is: (c: string, v: unknown) => { filters.push((r) => (r[c] ?? null) === v); return q },
      neq: (c: string, v: unknown) => { filters.push((r) => r[c] !== v); return q },
      in: (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return q },
      order: () => q,
      limit: () => q,
      update: (v: Row) => { op = 'update'; values = v; return q },
      delete: () => { op = 'delete'; return q },
      upsert: (v: Row) => {
        const list = (tables[table] ??= [])
        const hit = list.find((r) => r.user_id === v.user_id && r.tenant_id === v.tenant_id)
        if (hit) Object.assign(hit, v); else list.push({ ...v })
        writes.push({ table, op: 'upsert', values: v })
        return Promise.resolve({ data: null, error: null })
      },
      insert: (v: Row) => { op = 'insert'; values = v; writes.push({ table, op, values: v }); (tables[table] ??= []).push({ ...v }); return q },
      single: async () => { const r = rows(); return r.length === 1 ? { data: r[0], error: null } : { data: null, error: { code: 'PGRST116' } } },
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
        if (op === 'update') { for (const r of rows()) Object.assign(r, values); writes.push({ table, op, values }) }
        if (op === 'delete') { const gone = new Set(rows()); tables[table] = (tables[table] ?? []).filter((r) => !gone.has(r)); writes.push({ table, op, values: {} }) }
        return Promise.resolve({ data: op === 'select' ? rows() : null, error: null }).then(res, rej)
      },
    }
    return q
  }
  return { db: { from: builder } as any, writes, tables }
}

const T = 'tenant-acme'
const HOME = 'tenant-home'
const U = 'user-bob'
const EMAIL = 'bob@acme.test'
const FUTURE = '2999-01-01T00:00:00Z'
const PAST = '2000-01-01T00:00:00Z'

function world() {
  return {
    tenants: [{ id: T, name: 'Acme', slug: 'acme', deleted_at: null }, { id: HOME, name: 'Bob Co', slug: 'bobco', deleted_at: null }] as Row[],
    roles: [
      { id: 'role-admin', tenant_id: T, slug: 'admin', is_system: true },
      { id: 'role-member', tenant_id: T, slug: 'member', is_system: true },
      { id: 'role-viewer', tenant_id: T, slug: 'viewer', is_system: true },
    ] as Row[],
    users: [{ id: U, email: EMAIL, tenant_id: HOME, current_tenant_id: HOME }] as Row[],
    user_roles: [] as Row[],
    user_memberships: [{ id: 'm-home', user_id: U, tenant_id: HOME, is_active: true, role: 'owner' }] as Row[],
    invitations: [] as Row[],
    directory_links: [] as Row[],
    scim_resources: [] as Row[],
    object_audit_log: [] as Row[],
  }
}

/** Every sign-in join path, as the app calls it. true = the user got in. */
const PATHS: Record<string, (db: any) => Promise<boolean>> = {
  'password sign-in with ?org (enterOrgOnPasswordSignIn)': async (db) => (await enterOrgOnPasswordSignIn({ id: U, email: EMAIL }, 'acme', null, {}, db)).ok,
  'verify-tenant / sign-up / email confirmation (joinInvitedTenant)': async (db) => (await joinInvitedTenant({ id: U, email: EMAIL }, 'acme', null, db)).ok,
  'OAuth /auth/callback?org= and OIDC / SAML (applyOrgOnSignIn)': async (db) => {
    const outcome = await applyOrgOnSignIn({ id: U, email: EMAIL }, 'acme', db)
    // 'ok' also covers "signed in, but not switched": what matters is that nothing was granted.
    return outcome === 'ok' && db.__t.users[0].current_tenant_id === T
  },
}

function run(t: ReturnType<typeof world>) {
  const f = fakeDb(t)
  f.db.__t = t
  return f
}

const grantsIn = (t: ReturnType<typeof world>) => ({
  roles: t.user_roles.filter((r) => r.user_id === U && r.tenant_id === T),
  active: t.user_memberships.filter((m) => m.user_id === U && m.tenant_id === T && m.is_active === true),
})

describe.each(Object.entries(PATHS))('%s', (_name, join) => {
  it('refuses a deactivated member holding an accepted invitation and a stale role link', async () => {
    const t = world()
    t.user_memberships.push({ id: 'm1', user_id: U, tenant_id: T, is_active: false, role: 'admin' })
    t.invitations.push({ id: 'i1', email: EMAIL, tenant_id: T, role: 'admin', token: 'tok', accepted_at: '2026-01-01T00:00:00Z', expires_at: FUTURE })
    const f = run(t)
    expect(await join(f.db)).toBe(false)
    expect(grantsIn(t)).toEqual({ roles: [], active: [] })
  })

  it('refuses the holder of an expired invitation', async () => {
    const t = world()
    t.invitations.push({ id: 'i1', email: EMAIL, tenant_id: T, role: 'admin', token: 'tok', accepted_at: null, expires_at: PAST })
    const f = run(t)
    expect(await join(f.db)).toBe(false)
    expect(grantsIn(t)).toEqual({ roles: [], active: [] })
  })

  it('never enters a suspended workspace', async () => {
    const t = world()
    t.tenants[0].deleted_at = '2026-12-01T00:00:00Z'
    t.user_memberships.push({ id: 'm1', user_id: U, tenant_id: T, is_active: true, role: 'member' })
    const f = run(t)
    expect(await join(f.db)).toBe(false)
    expect(t.users[0].current_tenant_id).toBe(HOME)
  })

  it('an existing member is only switched in: role label, roles and home are left alone (F-11)', async () => {
    const t = world()
    t.user_memberships.push({ id: 'm1', user_id: U, tenant_id: T, is_active: true, role: 'manager' })
    t.invitations.push({ id: 'i1', email: EMAIL, tenant_id: T, role: 'viewer', token: 'tok', accepted_at: null, expires_at: FUTURE })
    const f = run(t)
    expect(await join(f.db)).toBe(true)
    expect(t.users[0]).toMatchObject({ tenant_id: HOME, current_tenant_id: T })
    expect(t.user_memberships.find((m) => m.tenant_id === T)).toMatchObject({ role: 'manager', is_active: true })
    expect(f.writes.filter((w) => w.table === 'user_roles' || w.table === 'user_memberships')).toEqual([])
  })

  it('a pending invitation is honoured once: joined with the invited role, invitation marked accepted, live home kept', async () => {
    const t = world()
    t.invitations.push({ id: 'i1', email: EMAIL, tenant_id: T, role: 'member', token: 'tok', accepted_at: null, expires_at: FUTURE })
    const f = run(t)
    expect(await join(f.db)).toBe(true)
    expect(t.invitations[0].accepted_at).toBeTruthy()
    expect(grantsIn(t).roles).toEqual([expect.objectContaining({ role_id: 'role-member' })])
    expect(t.users[0]).toMatchObject({ tenant_id: HOME, current_tenant_id: T })
  })
})

describe('mayJoinOnInvitation', () => {
  it('is the predicate: access, else a live invitation (the token one first)', async () => {
    const t = world()
    t.invitations.push(
      { id: 'old', email: EMAIL, tenant_id: T, role: 'viewer', token: 'a', accepted_at: null, expires_at: FUTURE, created_at: '2026-01-01' },
      { id: 'new', email: EMAIL, tenant_id: T, role: 'admin', token: 'b', accepted_at: null, expires_at: FUTURE, created_at: '2026-02-01' },
    )
    const f = run(t)
    expect(await mayJoinOnInvitation(f.db, { id: U, email: EMAIL }, T, 'a')).toMatchObject({ allowed: true, tokenMatched: true, invitation: { id: 'old' } })
    expect(await mayJoinOnInvitation(f.db, { id: U, email: EMAIL }, T, 'nope')).toMatchObject({ allowed: true, tokenMatched: false, invitation: { id: 'new' } })
    expect(await mayJoinOnInvitation(f.db, { id: U, email: null }, T)).toMatchObject({ allowed: false })
  })

  it('a user with no live home has their home moved to the invited workspace', async () => {
    const t = world()
    t.user_memberships[0].is_active = false
    t.invitations.push({ id: 'i1', email: EMAIL, tenant_id: T, role: 'member', token: 'tok', accepted_at: null, expires_at: FUTURE })
    expect((await joinInvitedTenant({ id: U, email: EMAIL }, 'acme', null, run(t).db)).ok).toBe(true)
    expect(t.users[0]).toMatchObject({ tenant_id: T, current_tenant_id: T })
  })
})

describe('deactivation expires the member\'s pending invitations', () => {
  it('revokeDirectoryAccess (deactivateMember, directory deprovisioning) expires them, so no path lets them back in', async () => {
    const t = world()
    t.user_memberships.push({ id: 'm1', user_id: U, tenant_id: T, is_active: true, role: 'admin' })
    t.user_roles.push({ id: 'r1', user_id: U, tenant_id: T, role_id: 'role-admin' })
    t.invitations.push({ id: 'i1', email: EMAIL, tenant_id: T, role: 'admin', token: 'tok', accepted_at: null, expires_at: FUTURE })
    const f = run(t)
    serviceHolder.db = f.db
    await revokeDirectoryAccess(f.db, T, [U])
    serviceHolder.db = null
    expect(new Date(String(t.invitations[0].expires_at)).getTime()).toBeLessThanOrEqual(Date.now())
    for (const join of Object.values(PATHS)) expect(await join(f.db)).toBe(false)
  })
})

describe('every sign-in join path goes through the shared guard', () => {
  const src = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
  it('callers use joinInvitedTenant / applyOrgOnSignIn / enterOrgOnPasswordSignIn, and never write memberships themselves', () => {
    expect(src('app/auth/callback/route.ts')).toMatch(/applyOrgOnSignIn\(/)
    expect(src('lib/providers/auth/sso/flow.ts')).toMatch(/applyOrgOnSignIn\(/)
    expect(src('app/api/auth/verify-tenant/route.ts')).toMatch(/joinInvitedTenant\(/)
    for (const p of ['app/auth/callback/route.ts', 'lib/providers/auth/sso/flow.ts', 'app/api/auth/verify-tenant/route.ts', 'app/actions/auth.ts']) {
      expect(src(p), p).not.toMatch(/from\(['"](user_memberships|user_roles|invitations)['"]\)/)
    }
  })
  it('applyOrgOnSignIn and enterOrgOnPasswordSignIn are thin wrappers over joinInvitedTenant', () => {
    const prov = src('lib/providers/auth/provisioning.ts')
    const body = (name: string) => prov.slice(prov.indexOf(`export async function ${name}(`), prov.indexOf('\n}\n', prov.indexOf(`export async function ${name}(`)))
    for (const name of ['applyOrgOnSignIn', 'enterOrgOnPasswordSignIn']) {
      expect(body(name)).toMatch(/joinInvitedTenant\(/)
      expect(body(name)).not.toMatch(/from\(/)
    }
  })
})
