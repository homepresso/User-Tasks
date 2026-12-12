import { describe, expect, it } from 'vitest'
import { enterOrgOnPasswordSignIn } from '@/lib/providers/auth/provisioning'

/** A tiny in-memory stand-in for the service client: equality filters only. */
function fakeDb(tables: Record<string, Array<Record<string, unknown>>>) {
  const updates: Array<{ table: string; values: Record<string, unknown>; where: Record<string, unknown> }> = []
  const query = (table: string) => {
    const where: Record<string, unknown> = {}
    let nullCol: string | null = null
    let pendingUpdate: Record<string, unknown> | null = null
    const rows = () => (tables[table] ?? []).filter((r) => Object.entries(where).every(([k, v]) => r[k] === v) && (!nullCol || r[nullCol] == null))
    const api: any = {
      select: () => api,
      update: (values: Record<string, unknown>) => { pendingUpdate = values; return api },
      insert: async () => ({ error: null }),
      eq: (col: string, val: unknown) => {
        where[col] = val
        if (pendingUpdate) {
          const values = pendingUpdate
          return { then: (resolve: (v: unknown) => void) => { updates.push({ table, values, where: { ...where } }); for (const r of rows()) Object.assign(r, values); resolve({ error: null }) } }
        }
        return api
      },
      is: (col: string) => { nullCol = col; return api },
      limit: () => api,
      order: () => api,
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      single: async () => ({ data: rows()[0] ?? null, error: rows()[0] ? null : { message: 'none' } }),
      then: (resolve: (v: unknown) => void) => resolve({ data: rows(), error: null }),
    }
    return api
  }
  return { db: { from: query } as any, updates, tables }
}

const tenants = [{ id: 't-home', slug: 'acme' }, { id: 't-globex', slug: 'globex' }, { id: 't-other', slug: 'other' }]

describe('enterOrgOnPasswordSignIn', () => {
  it('a member of several organisations is switched into the one named, home workspace kept', async () => {
    const f = fakeDb({
      tenants,
      users: [{ id: 'u-1', tenant_id: 't-home', current_tenant_id: 't-home' }],
      user_memberships: [{ user_id: 'u-1', tenant_id: 't-home', is_active: true }, { user_id: 'u-1', tenant_id: 't-globex', is_active: true }],
      user_roles: [], invitations: [],
    })
    expect(await enterOrgOnPasswordSignIn({ id: 'u-1', email: 'a@x.test' }, 'Globex', null, {}, f.db)).toEqual({ ok: true, tenantId: 't-globex' })
    expect(f.tables.users[0]).toMatchObject({ tenant_id: 't-home', current_tenant_id: 't-globex' })
  })

  it('no access to the named organisation: refused, current workspace untouched', async () => {
    const f = fakeDb({
      tenants,
      users: [{ id: 'u-1', tenant_id: 't-home', current_tenant_id: 't-home' }],
      user_memberships: [{ user_id: 'u-1', tenant_id: 't-home', is_active: true }],
      user_roles: [], invitations: [],
    })
    expect(await enterOrgOnPasswordSignIn({ id: 'u-1', email: 'a@x.test' }, 'other', null, {}, f.db)).toMatchObject({ ok: false })
    expect(f.updates).toEqual([])
    expect(f.tables.users[0].current_tenant_id).toBe('t-home')
  })

  it('a deactivated membership is refused even with a stale role link', async () => {
    const f = fakeDb({
      tenants,
      users: [{ id: 'u-1', tenant_id: 't-home', current_tenant_id: 't-home' }],
      user_memberships: [{ user_id: 'u-1', tenant_id: 't-globex', is_active: false }],
      user_roles: [{ id: 'r-1', user_id: 'u-1', tenant_id: 't-globex' }], invitations: [],
    })
    expect(await enterOrgOnPasswordSignIn({ id: 'u-1', email: 'a@x.test' }, 'globex', null, {}, f.db)).toMatchObject({ ok: false })
    expect(f.updates).toEqual([])
  })

  it('an unknown organisation is refused', async () => {
    const f = fakeDb({ tenants, users: [], user_memberships: [], user_roles: [], invitations: [] })
    expect(await enterOrgOnPasswordSignIn({ id: 'u-1' }, 'nope', null, {}, f.db)).toMatchObject({ ok: false })
  })
})
