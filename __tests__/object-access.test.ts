/**
 * Object grants enforcement core (lib/services/object-access.ts): objects
 * without grants are unrestricted; objects with grants are usable only by
 * the people granted (directly, a role they hold, a team of the workspace)
 * for the capability granted; Manage roles (owners / admins) and ungated
 * contexts bypass; tenant keys reach a restricted table only through their
 * explicit allowlist; workflow runs act as the publisher (tests: the tester).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- query builder fake */
import { describe, expect, it } from 'vitest'
import {
  assertRunMayUseObject, canAccessObject, capabilityColumns, delegatedMayUse, deniedObjectIds, deniedObjectIdsForUser,
  filterAccessibleObjects, requireObjectAccess, userMayAccess,
} from '@/lib/services/object-access'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const OTHER_T = '22222222-2222-4222-8222-222222222222'
const U = '33333333-3333-4333-8333-333333333333'
const U2 = '33333333-3333-4333-8333-333333333334'
const TBL = '44444444-4444-4444-8444-444444444444'
const TBL2 = '55555555-5555-4555-8555-555555555555'
const ROLE = '66666666-6666-4666-8666-666666666666'
const TEAM = '77777777-7777-4777-8777-777777777777'
const RUN = '88888888-8888-4888-8888-888888888888'
const VER = '99999999-9999-4999-8999-999999999999'

type Row = Record<string, unknown>

export function fakeDb(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = []
      const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      const q: any = {
        select: () => q,
        eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return q },
        in: (col: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[col])); return q },
        maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
        then: (resolve: (v: unknown) => void) => resolve({ data: rows(), error: null }),
      }
      return q
    },
  }
}

function grant(extra: Row): Row {
  return { tenant_id: T, object_type: 'data_table', object_id: TBL, user_id: null, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false, ...extra }
}

const membership = { user_roles: [{ tenant_id: T, user_id: U, role_id: ROLE }], user_teams: [{ user_id: U, team_id: TEAM }], teams: [{ id: TEAM, tenant_id: T }] }

function ctx(db: unknown, over: Partial<ServiceContext> = {}): ServiceContext {
  return { supabase: db, db, tenantId: T, actorId: U, permissions: new Set(['data.view', 'data.manage_rows']), authKind: 'session', source: 'ui', ...over } as unknown as ServiceContext
}

describe('capabilities', () => {
  it('view is any grant; execute on types without an Execute column means view', () => {
    expect(capabilityColumns('data_table', 'view')).toEqual(['can_view', 'can_edit', 'can_delete', 'can_execute'])
    expect(capabilityColumns('data_table', 'execute')).toEqual(capabilityColumns('data_table', 'view'))
    expect(capabilityColumns('agent', 'execute')).toEqual(['can_execute'])
    expect(capabilityColumns('report', 'edit')).toEqual(['can_edit'])
  })
})

describe('no grants: unchanged', () => {
  it('everyone with the role permission may use an object without grants', async () => {
    const c = ctx(fakeDb({ ...membership }))
    expect(await canAccessObject(c, 'data_table', TBL)).toBe(true)
    expect(await canAccessObject(c, 'data_table', TBL, 'edit')).toBe(true)
    await expect(requireObjectAccess(c, 'agent', TBL, 'execute')).resolves.toBeUndefined()
    expect(await filterAccessibleObjects(c, 'data_table', [{ id: TBL }, { id: TBL2 }])).toHaveLength(2)
  })

  it('grants in another workspace or on another type do not restrict', async () => {
    const c = ctx(fakeDb({ object_permissions: [grant({ tenant_id: OTHER_T, user_id: U2 }), grant({ object_type: 'report', user_id: U2 })] }))
    expect(await canAccessObject(c, 'data_table', TBL)).toBe(true)
  })
})

describe('with grants: only the people granted', () => {
  it('a grant to the person, a role they hold or a team of the workspace allows', async () => {
    for (const g of [grant({ user_id: U }), grant({ role_id: ROLE }), grant({ team_id: TEAM })]) {
      const c = ctx(fakeDb({ ...membership, object_permissions: [g] }))
      expect(await canAccessObject(c, 'data_table', TBL), JSON.stringify(g)).toBe(true)
    }
  })

  it('someone outside the grant is denied and trimmed from lists; other objects stay', async () => {
    const c = ctx(fakeDb({ ...membership, object_permissions: [grant({ user_id: U2 })] }))
    expect(await canAccessObject(c, 'data_table', TBL)).toBe(false)
    expect(await filterAccessibleObjects(c, 'data_table', [{ id: TBL }, { id: TBL2 }])).toEqual([{ id: TBL2 }])
    await expect(requireObjectAccess(c, 'data_table', TBL)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('a team of another workspace or a role held elsewhere does not count', async () => {
    const c1 = ctx(fakeDb({ user_teams: [{ user_id: U, team_id: TEAM }], teams: [{ id: TEAM, tenant_id: OTHER_T }], object_permissions: [grant({ team_id: TEAM })] }))
    expect(await canAccessObject(c1, 'data_table', TBL)).toBe(false)
    const c2 = ctx(fakeDb({ user_roles: [{ tenant_id: OTHER_T, user_id: U, role_id: ROLE }], object_permissions: [grant({ role_id: ROLE })] }))
    expect(await canAccessObject(c2, 'data_table', TBL)).toBe(false)
  })

  it('the capability must be granted: View does not allow Edit / Execute', async () => {
    const c = ctx(fakeDb({ ...membership, object_permissions: [grant({ object_type: 'agent', user_id: U })] }))
    expect(await canAccessObject(c, 'agent', TBL, 'view')).toBe(true)
    expect(await canAccessObject(c, 'agent', TBL, 'execute')).toBe(false)
    await expect(requireObjectAccess(c, 'agent', TBL, 'execute')).rejects.toMatchObject({ code: 'forbidden' })
    const e = ctx(fakeDb({ ...membership, object_permissions: [grant({ object_type: 'agent', user_id: U, can_view: false, can_execute: true })] }))
    expect(await canAccessObject(e, 'agent', TBL, 'view')).toBe(true)
    expect(await canAccessObject(e, 'agent', TBL, 'execute')).toBe(true)
  })

  it('owners / admins (Manage roles) and ungated contexts always keep access', async () => {
    const db = fakeDb({ object_permissions: [grant({ user_id: U2 })] })
    expect(await canAccessObject(ctx(db, { permissions: new Set(['data.view', 'team.change_roles']) }), 'data_table', TBL, 'delete')).toBe(true)
    expect(await canAccessObject(ctx(db, { permissions: null }), 'data_table', TBL)).toBe(true)
  })

  it('tenant keys: only through an explicit table allowlist', async () => {
    const db = fakeDb({ object_permissions: [grant({ user_id: U2 })] })
    const key = { actorId: null, authKind: 'api_key' as const, source: 'api' as const, keyType: 'tenant' as const }
    expect(await canAccessObject(ctx(db, key), 'data_table', TBL)).toBe(false)
    expect(await canAccessObject(ctx(db, { ...key, resourceScopes: { workflow_ids: [], table_ids: [TBL] } }), 'data_table', TBL)).toBe(true)
  })

  it('caches per context: one grants query per type', async () => {
    let reads = 0
    const base = fakeDb({ ...membership, object_permissions: [grant({ user_id: U2 })] })
    const db = { from: (t: string) => { if (t === 'object_permissions') reads++; return base.from(t) } }
    const c = ctx(db)
    await deniedObjectIds(c, 'data_table')
    await canAccessObject(c, 'data_table', TBL)
    await filterAccessibleObjects(c, 'data_table', [{ id: TBL }])
    expect(reads).toBe(1)
  })
})

describe('a specific person (no request context)', () => {
  const people = {
    ...membership,
    user_memberships: [{ tenant_id: T, user_id: U, is_active: true }, { tenant_id: T, user_id: U2, is_active: true }],
  }

  it('userMayAccess / deniedObjectIdsForUser', async () => {
    const db = fakeDb({ ...people, object_permissions: [grant({ user_id: U })] })
    expect((await userMayAccess(db as any, T, U, 'data_table', TBL)).ok).toBe(true)
    expect(await userMayAccess(db as any, T, U2, 'data_table', TBL)).toEqual({ ok: false, reason: 'no_grant' })
    expect(await userMayAccess(db as any, T, null, 'data_table', TBL)).toEqual({ ok: false, reason: 'no_person' })
    expect([...await deniedObjectIdsForUser(db as any, T, U2, 'data_table')]).toEqual([TBL])
    expect([...await deniedObjectIdsForUser(db as any, T, U, 'data_table')]).toEqual([])
    const inactive = fakeDb({ ...people, user_memberships: [{ tenant_id: T, user_id: U, is_active: false }], object_permissions: [grant({ user_id: U })] })
    expect(await userMayAccess(inactive as any, T, U, 'data_table', TBL)).toEqual({ ok: false, reason: 'not_member' })
  })

  it('workflow runs act as the publisher; test runs as the tester', async () => {
    const run = { id: RUN, tenant_id: T, started_by: U2, started_via: 'form', version_id: VER }
    const tables = (publisher: string) => ({ ...people, workflow_runs: [run], workflow_versions: [{ id: VER, tenant_id: T, published_by: publisher }], object_permissions: [grant({ user_id: U, can_edit: true })] })
    const check = (db: unknown, over: Partial<Parameters<typeof assertRunMayUseObject>[0]> = {}) => assertRunMayUseObject({ db: db as any, tenantId: T, runId: RUN, isTest: false, type: 'data_table', objectId: TBL, capability: 'edit', step: 'Update Data Table', ...over })
    await expect(check(fakeDb(tables(U)))).resolves.toBeUndefined()
    await expect(check(fakeDb({ ...tables(U2), workflow_runs: [{ ...run, id: '88888888-8888-4888-8888-888888888889' }] }), { runId: '88888888-8888-4888-8888-888888888889' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(check(fakeDb(tables(U2)), { isTest: true, testerId: U })).resolves.toBeUndefined()
    await expect(check(fakeDb(tables(U)), { isTest: true, testerId: U2 })).rejects.toThrow(/person testing/)
    // No grants on the object: always passes.
    await expect(check(fakeDb({ workflow_runs: [run] }), { objectId: TBL2 })).resolves.toBeUndefined()
  })

  it('delegated reads: the person, else the author vouches; anonymous needs the author', async () => {
    const db = fakeDb({ ...people, object_permissions: [grant({ user_id: U })] })
    expect(await delegatedMayUse(ctx(db, { actorId: U2 }), db as any, 'data_table', TBL, 'view', [U])).toBe(true)
    expect(await delegatedMayUse(ctx(db, { actorId: U2 }), db as any, 'data_table', TBL, 'view', [U2, null])).toBe(false)
    expect(await delegatedMayUse(ctx(db, { actorId: null, authKind: 'anonymous', permissions: new Set(['forms.submit']) }), db as any, 'data_table', TBL, 'view', [U])).toBe(true)
  })
})
