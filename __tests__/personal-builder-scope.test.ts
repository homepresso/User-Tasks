/**
 * Personal builder (lib/asset-scope.ts) in the services: the role template
 * (capability picker), the scope rule in lib/services/object-access.ts
 * (own + shared only, owners / admins never scoped), design access, workflow
 * runs acting as a scoped publisher, the role service's checks and sharing
 * by the creator (lib/services/object-permissions.ts).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- query builder fake */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/services/_shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/_shared')>()
  return { ...actual, serviceRoleClient: async (ctx: any) => ctx.db, audit: vi.fn(async () => {}), syncChange: vi.fn(async () => {}) }
})
vi.mock('@/lib/api-auth-cache', () => ({ invalidateCredentialCache: async () => {} }))

import {
  BUILDER_BASE_PERMISSIONS, builderCapabilitiesOf, creatorMayManageGrant, describeAssetScope, personalBuilderPermissions, scopeConflicts, withBuilderCapability,
} from '@/lib/asset-scope'
import {
  applyIdFilter, assertRunMayUseObject, canAccessObject, clearAssetScopeCache, deniedObjectIds, filterAccessibleObjects,
  isScopeDeniedSet, requireObjectAccess, scopeAllowedIdsWith, scopeFromRoles, userMayAccess,
} from '@/lib/services/object-access'
import { canDesignObject } from '@/lib/services/design-access'
import { createRole, updateRole } from '@/lib/services/roles'
import { setObjectPermission, removeObjectPermission, removeAllObjectPermissions } from '@/lib/services/object-permissions'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const BUILDER = '33333333-3333-4333-8333-333333333331'
const OTHER = '33333333-3333-4333-8333-333333333332'
const ADMIN = '33333333-3333-4333-8333-333333333333'
const MATE = '33333333-3333-4333-8333-333333333334'
const PB_ROLE = '66666666-6666-4666-8666-666666666661'
const ADMIN_ROLE = '66666666-6666-4666-8666-666666666662'
const TEAM = '77777777-7777-4777-8777-777777777777'
const id = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, '0')}`
const OWN_WF = id(1), OTHER_WF = id(2), SHARED_WF = id(3), TEAM_WF = id(4)
const OWN_TBL = id(11), OTHER_TBL = id(12), SHARED_TBL = id(13)

type Row = Record<string, unknown>

function fakeDb(tables: Record<string, Row[]>) {
  const log: Array<{ table: string; op: string; payload?: unknown }> = []
  const db = {
    log,
    tables,
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = []
      let op = 'select'
      let payload: any = null
      const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      const run = () => {
        log.push({ table, op, payload })
        if (op === 'insert') {
          const row = { id: id(900 + (tables[table]?.length ?? 0)), ...payload }
          ;(tables[table] ??= []).push(row)
          return { data: row, error: null }
        }
        if (op === 'update') {
          const hit = rows()
          for (const r of hit) Object.assign(r, payload)
          return { data: hit[0] ?? null, error: null }
        }
        if (op === 'delete') {
          const hit = rows()
          tables[table] = (tables[table] ?? []).filter((r) => !hit.includes(r))
          return { data: hit, error: null, count: hit.length }
        }
        return { data: rows(), error: null }
      }
      const q: any = {
        select: () => q, order: () => q, limit: () => q, range: () => q,
        eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return q },
        in: (col: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[col])); return q },
        not: () => q,
        insert: (p: unknown) => { op = 'insert'; payload = p; return q },
        update: (p: unknown) => { op = 'update'; payload = p; return q },
        delete: () => { op = 'delete'; return q },
        maybeSingle: () => { const r = run(); return Promise.resolve({ data: Array.isArray(r.data) ? r.data[0] ?? null : r.data, error: null }) },
        single: () => { const r = run(); const d = Array.isArray(r.data) ? r.data[0] : r.data; return Promise.resolve(d ? { data: d, error: null } : { data: null, error: { message: 'none' } }) },
        then: (resolve: (v: unknown) => void) => resolve(run()),
      }
      return q
    },
  }
  return db
}

function seed(extra: Partial<Record<string, Row[]>> = {}) {
  return fakeDb({
    roles: [
      { id: PB_ROLE, tenant_id: T, name: 'PB', slug: 'pb', permissions: personalBuilderPermissions(['workflows', 'data']), is_system: false, asset_scope: 'own_and_shared', can_share: true },
      { id: ADMIN_ROLE, tenant_id: T, name: 'Admin', slug: 'admin', permissions: ['team.change_roles'], is_system: true, asset_scope: 'all', can_share: false },
    ],
    user_roles: [
      { tenant_id: T, user_id: BUILDER, role_id: PB_ROLE },
      { tenant_id: T, user_id: MATE, role_id: PB_ROLE },
      { tenant_id: T, user_id: ADMIN, role_id: ADMIN_ROLE },
    ],
    user_memberships: [BUILDER, OTHER, ADMIN, MATE].map((u) => ({ tenant_id: T, user_id: u, is_active: true })),
    user_teams: [{ user_id: BUILDER, team_id: TEAM }],
    teams: [{ id: TEAM, tenant_id: T, name: 'Design' }],
    users: [BUILDER, OTHER, ADMIN, MATE].map((u) => ({ id: u, tenant_id: T, display_name: u.slice(-1), email: `${u.slice(-1)}@x.test` })),
    workflows: [
      { id: OWN_WF, tenant_id: T, name: 'Mine', created_by: BUILDER },
      { id: OTHER_WF, tenant_id: T, name: 'Theirs', created_by: OTHER },
      { id: SHARED_WF, tenant_id: T, name: 'Shared', created_by: OTHER },
      { id: TEAM_WF, tenant_id: T, name: 'Team', created_by: OTHER },
    ],
    custom_tables: [
      { id: OWN_TBL, tenant_id: T, name: 'Mine', created_by: BUILDER },
      { id: OTHER_TBL, tenant_id: T, name: 'Theirs', created_by: OTHER },
      { id: SHARED_TBL, tenant_id: T, name: 'Shared', created_by: OTHER },
    ],
    object_permissions: [
      { id: id(501), tenant_id: T, object_type: 'workflow', object_id: SHARED_WF, user_id: BUILDER, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: true },
      { id: id(502), tenant_id: T, object_type: 'workflow', object_id: TEAM_WF, user_id: null, role_id: null, team_id: TEAM, can_view: true, can_edit: true, can_delete: false, can_execute: false },
      { id: id(503), tenant_id: T, object_type: 'data_table', object_id: SHARED_TBL, user_id: BUILDER, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false },
    ],
    ...extra,
  } as Record<string, Row[]>)
}

function ctxFor(db: unknown, actorId: string, perms: string[]): ServiceContext {
  return { supabase: db, db, tenantId: T, actorId, permissions: new Set(perms), authKind: 'session', source: 'ui' } as unknown as ServiceContext
}
const builderPerms = personalBuilderPermissions(['workflows', 'data'])

beforeEach(() => clearAssetScopeCache())

describe('the Personal builder template', () => {
  it('builds permissions from the picked capabilities on top of the base set', () => {
    const perms = personalBuilderPermissions(['workflows', 'forms'])
    for (const p of BUILDER_BASE_PERMISSIONS) expect(perms).toContain(p)
    expect(perms).toContain('workflows.edit')
    expect(perms).toContain('forms.edit')
    expect(perms).not.toContain('agents.view')
    expect(builderCapabilitiesOf(perms)).toEqual(['workflows', 'forms'])
    expect(scopeConflicts(perms)).toEqual([])
  })

  it('toggles one capability without touching the base or another capability', () => {
    const perms = personalBuilderPermissions(['workflows', 'forms'])
    const withoutForms = withBuilderCapability(perms, 'forms', false)
    expect(builderCapabilitiesOf(withoutForms)).toEqual(['workflows'])
    // forms.submit is a base permission: it stays.
    expect(withoutForms).toContain('forms.submit')
    expect(builderCapabilitiesOf(withBuilderCapability(withoutForms, 'agents', true))).toEqual(['workflows', 'agents'])
  })

  it('names the permissions a scoped role cannot carry, and describes the scope', () => {
    expect(scopeConflicts(['team.change_roles', 'workflows.view', 'apps.manage'])).toEqual(['team.change_roles', 'apps.manage'])
    expect(describeAssetScope('own_and_shared', personalBuilderPermissions(['agents', 'data']))).toBe('Personal builder: ai agents, data tables')
    expect(describeAssetScope('all', [])).toBe('All assets')
  })

  it('a person is scoped by any own_and_shared role, unless they hold Manage roles', () => {
    expect(scopeFromRoles([{ asset_scope: 'all' }, { asset_scope: 'own_and_shared', can_share: false }], new Set())).toEqual({ scoped: true, canShare: false })
    expect(scopeFromRoles([{ asset_scope: 'own_and_shared', can_share: true }], new Set(['team.change_roles']))).toEqual({ scoped: false, canShare: false })
    expect(scopeFromRoles([{ asset_scope: 'all' }], new Set())).toEqual({ scoped: false, canShare: false })
  })
})

describe('the scope rule (lib/services/object-access)', () => {
  it('a builder uses only their own and shared workflows (person and team grants)', async () => {
    const db = seed()
    const ctx = ctxFor(db, BUILDER, builderPerms)
    const denied = await deniedObjectIds(ctx, 'workflow')
    expect(isScopeDeniedSet(denied)).toBe(true)
    const visible = await filterAccessibleObjects(ctx, 'workflow', db.tables.workflows)
    expect(visible.map((w) => w.name)).toEqual(['Mine', 'Shared', 'Team'])
    // The denied set can't be listed (fail closed); queries filter to the allowed ids.
    expect(() => [...denied]).toThrow(/cannot be listed/)
    const calls: unknown[][] = []
    applyIdFilter({ in: (...args: unknown[]) => { calls.push(args); return null } }, denied)
    expect(calls[0][0]).toBe('id')
    expect([...(calls[0][1] as string[])].sort()).toEqual([OWN_WF, SHARED_WF, TEAM_WF].sort())
  })

  it('capabilities follow the grant; their own objects allow everything', async () => {
    const ctx = ctxFor(seed(), BUILDER, builderPerms)
    expect(await canAccessObject(ctx, 'workflow', OWN_WF, 'delete')).toBe(true)
    expect(await canAccessObject(ctx, 'workflow', SHARED_WF, 'execute')).toBe(true)
    expect(await canAccessObject(ctx, 'workflow', SHARED_WF, 'edit')).toBe(false)
    expect(await canAccessObject(ctx, 'workflow', TEAM_WF, 'edit')).toBe(true)
    await expect(requireObjectAccess(ctx, 'workflow', OTHER_WF)).rejects.toMatchObject({ code: 'not_found' })
    await expect(requireObjectAccess(ctx, 'workflow', SHARED_WF, 'edit')).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('data tables: own and shared only, even without grants on the others', async () => {
    const ctx = ctxFor(seed(), BUILDER, builderPerms)
    expect(await canAccessObject(ctx, 'data_table', OWN_TBL)).toBe(true)
    expect(await canAccessObject(ctx, 'data_table', SHARED_TBL)).toBe(true)
    expect(await canAccessObject(ctx, 'data_table', OTHER_TBL)).toBe(false)
  })

  it('an object created during the request is theirs (not in the cached list yet)', async () => {
    const db = seed()
    const ctx = ctxFor(db, BUILDER, builderPerms)
    await deniedObjectIds(ctx, 'workflow')
    db.tables.workflows.push({ id: id(5), tenant_id: T, name: 'New', created_by: BUILDER })
    expect(await canAccessObject(ctx, 'workflow', id(5))).toBe(true)
  })

  it('people without a scoped role, and admins, are unchanged', async () => {
    const db = seed()
    expect((await deniedObjectIds(ctxFor(db, OTHER, ['workflows.view']), 'workflow')).size).toBe(0)
    expect((await deniedObjectIds(ctxFor(db, ADMIN, ['team.change_roles', 'workflows.view']), 'workflow')).size).toBe(0)
    // A workspace without any Personal builder role costs no role reads.
    clearAssetScopeCache()
    const plain = seed({ roles: [], user_roles: [], object_permissions: [] })
    expect((await deniedObjectIds(ctxFor(plain, OTHER, ['data.view']), 'data_table')).size).toBe(0)
    expect(plain.log.filter((l) => l.table === 'user_roles')).toEqual([])
  })

  it('design access: workflows.edit reaches only their own workflows and Edit grants', async () => {
    const ctx = ctxFor(seed(), BUILDER, builderPerms)
    expect(await canDesignObject(ctx, 'workflow', OWN_WF)).toBe(true)
    expect(await canDesignObject(ctx, 'workflow', TEAM_WF)).toBe(true)
    expect(await canDesignObject(ctx, 'workflow', SHARED_WF)).toBe(false)
    expect(await canDesignObject(ctx, 'workflow', OTHER_WF)).toBe(false)
  })

  it('a scoped publisher vouches only for their own and shared objects (runs, no request context)', async () => {
    const db = seed({
      workflow_runs: [{ id: id(700), tenant_id: T, started_by: BUILDER, started_via: 'api', version_id: id(701) }],
      workflow_versions: [{ id: id(701), tenant_id: T, published_by: BUILDER }],
    })
    expect((await userMayAccess(db as any, T, BUILDER, 'data_table', OTHER_TBL, 'view')).ok).toBe(false)
    expect((await userMayAccess(db as any, T, BUILDER, 'data_table', OWN_TBL, 'view')).ok).toBe(true)
    expect((await userMayAccess(db as any, T, OTHER, 'data_table', OTHER_TBL, 'view')).ok).toBe(true)
    await expect(assertRunMayUseObject({ db: db as any, tenantId: T, runId: id(700), isTest: false, type: 'data_table', objectId: OTHER_TBL, capability: 'view', step: 'Query Data Table' }))
      .rejects.toThrow(/Query Data Table/)
    await expect(assertRunMayUseObject({ db: db as any, tenantId: T, runId: id(700), isTest: false, type: 'data_table', objectId: SHARED_TBL, capability: 'view', step: 'Query Data Table' }))
      .resolves.toBeUndefined()
  })
})

describe('roles (lib/services/roles)', () => {
  const adminCtx = (db: unknown) => ctxFor(db, ADMIN, ['team.change_roles', 'team.view_members', ...builderPerms, 'apps.manage'])

  it('creates a Personal builder role and refuses permissions that reach every asset', async () => {
    const db = seed()
    const role = await createRole(adminCtx(db), { name: 'Builders', permissions: builderPerms, asset_scope: 'own_and_shared', can_share: true })
    expect(role).toMatchObject({ asset_scope: 'own_and_shared', can_share: true })
    await expect(createRole(adminCtx(db), { name: 'Bad', permissions: [...builderPerms, 'apps.manage'], asset_scope: 'own_and_shared' }))
      .rejects.toMatchObject({ code: 'validation_error' })
    // can_share only means something for a scoped role.
    expect(await createRole(adminCtx(db), { name: 'Plain', permissions: ['tasks.view_own'], can_share: true })).toMatchObject({ asset_scope: 'all', can_share: false })
  })

  it('system roles keep the all scope', async () => {
    const db = seed()
    await expect(updateRole(adminCtx(db), ADMIN_ROLE, { asset_scope: 'own_and_shared' })).rejects.toMatchObject({ code: 'validation_error' })
  })
})

describe('sharing by the creator (lib/services/object-permissions)', () => {
  const sharerPerms = [...builderPerms]

  it('a builder whose role may share grants their own workflow to a person or team, never Delete or a role', async () => {
    const db = seed()
    const ctx = ctxFor(db, BUILDER, sharerPerms)
    const grant = await setObjectPermission(ctx, { object_type: 'workflow', object_id: OWN_WF, user_id: MATE, can_view: true, can_edit: true, can_delete: true, can_execute: true })
    expect(grant).toMatchObject({ user_id: MATE, can_edit: true, can_delete: false, can_execute: true, granted_by: BUILDER })
    await expect(setObjectPermission(ctx, { object_type: 'workflow', object_id: OWN_WF, role_id: PB_ROLE })).rejects.toMatchObject({ code: 'forbidden' })
    expect(await setObjectPermission(ctx, { object_type: 'workflow', object_id: OWN_WF, team_id: TEAM })).toMatchObject({ team_id: TEAM })
    await removeObjectPermission(ctx, String(grant.id))
    expect(db.tables.object_permissions.some((g) => g.id === grant.id)).toBe(false)
  })

  it('refuses objects they did not create, and builders whose role may not share', async () => {
    const db = seed()
    await expect(setObjectPermission(ctxFor(db, BUILDER, sharerPerms), { object_type: 'workflow', object_id: TEAM_WF, user_id: MATE }))
      .rejects.toMatchObject({ code: 'forbidden' })
    await expect(removeObjectPermission(ctxFor(db, BUILDER, sharerPerms), id(502))).rejects.toMatchObject({ code: 'forbidden' })
    const noShare = seed()
    noShare.tables.roles[0].can_share = false
    await expect(setObjectPermission(ctxFor(noShare, BUILDER, sharerPerms), { object_type: 'workflow', object_id: OWN_WF, user_id: MATE }))
      .rejects.toMatchObject({ code: 'forbidden' })
    // People who aren't Personal builders still need Manage roles.
    await expect(setObjectPermission(ctxFor(db, OTHER, ['workflows.edit', 'team.view_members']), { object_type: 'workflow', object_id: OTHER_WF, user_id: MATE }))
      .rejects.toMatchObject({ code: 'forbidden' })
  })
  it("a creator changes and removes only their own shares: an admin's grants and Reset to open stay the admin's", async () => {
    const adminGrant = { id: id(510), tenant_id: T, object_type: 'data_table', object_id: OWN_TBL, user_id: null, role_id: ADMIN_ROLE, team_id: null, can_view: true, can_edit: true, can_delete: true, can_execute: false, granted_by: ADMIN, scope_share: false }
    const adminUserGrant = { id: id(511), tenant_id: T, object_type: 'data_table', object_id: OWN_TBL, user_id: MATE, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false, granted_by: ADMIN, scope_share: false }
    const db = seed({ object_permissions: [adminGrant, adminUserGrant] })
    const ctx = ctxFor(db, BUILDER, sharerPerms)
    await expect(removeObjectPermission(ctx, id(510))).rejects.toMatchObject({ code: 'forbidden' })
    await expect(removeObjectPermission(ctx, id(511))).rejects.toMatchObject({ code: 'forbidden' })
    await expect(setObjectPermission(ctx, { object_type: 'data_table', object_id: OWN_TBL, user_id: MATE, can_view: true, can_edit: true })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(removeAllObjectPermissions(ctx, 'data_table', OWN_TBL)).rejects.toMatchObject({ code: 'forbidden' })
    expect(db.tables.object_permissions.map((g) => g.id)).toEqual([id(510), id(511)])
    // Their own share: marked scope_share, and theirs to change and remove.
    const share = await setObjectPermission(ctx, { object_type: 'data_table', object_id: OWN_TBL, user_id: OTHER, can_view: true })
    expect(db.tables.object_permissions.find((g) => g.id === share.id)).toMatchObject({ scope_share: true, granted_by: BUILDER })
    expect(await setObjectPermission(ctx, { object_type: 'data_table', object_id: OWN_TBL, user_id: OTHER, can_view: true, can_edit: true })).toMatchObject({ can_edit: true })
    await removeObjectPermission(ctx, String(share.id))
    expect(db.tables.object_permissions.some((g) => g.id === share.id)).toBe(false)
    // An admin still removes everything.
    expect(await removeAllObjectPermissions(ctxFor(db, ADMIN, ['team.change_roles', 'team.view_members']), 'data_table', OWN_TBL)).toMatchObject({ deleted: 2 })
  })

  it("a creator's share lets people in without restricting the object for anyone else", async () => {
    const db = seed({ object_permissions: [] })
    await setObjectPermission(ctxFor(db, BUILDER, sharerPerms), { object_type: 'data_table', object_id: OWN_TBL, user_id: MATE, can_view: true })
    clearAssetScopeCache()
    // A manager who could use the table before still can; the shared builder now can.
    expect(await canAccessObject(ctxFor(db, OTHER, ['data.view']), 'data_table', OWN_TBL)).toBe(true)
    expect(await canAccessObject(ctxFor(db, MATE, builderPerms), 'data_table', OWN_TBL)).toBe(true)
    // An admin's grant does restrict.
    db.tables.object_permissions.push({ id: id(520), tenant_id: T, object_type: 'data_table', object_id: OWN_TBL, user_id: ADMIN, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false, scope_share: false })
    expect(await canAccessObject(ctxFor(db, OTHER, ['data.view']), 'data_table', OWN_TBL)).toBe(false)
  })

  it('a creator who can no longer build the type no longer shares it', async () => {
    const db = seed()
    const viewOnly = sharerPerms.filter((p) => !p.startsWith('workflows.') || p === 'workflows.view')
    await expect(setObjectPermission(ctxFor(db, BUILDER, viewOnly), { object_type: 'workflow', object_id: OWN_WF, user_id: MATE }))
      .rejects.toMatchObject({ code: 'forbidden' })
  })

  it('creatorMayManageGrant: only person / team shares the creator made, never Delete', () => {
    expect(creatorMayManageGrant({ scope_share: true })).toBe(true)
    expect(creatorMayManageGrant({ scope_share: false })).toBe(false)
    expect(creatorMayManageGrant({})).toBe(false)
    expect(creatorMayManageGrant({ scope_share: true, role_id: PB_ROLE })).toBe(false)
    expect(creatorMayManageGrant({ scope_share: true, can_delete: true })).toBe(false)
  })
})

describe('form submissions and transient failures', () => {
  it('a Submit-only grant shows the form but does not read other people\'s submissions to it', async () => {
    const db = seed({
      forms: [{ id: id(601), tenant_id: T, name: 'Own', created_by: BUILDER }, { id: id(602), tenant_id: T, name: 'Viewed', created_by: OTHER }, { id: id(603), tenant_id: T, name: 'Submit only', created_by: OTHER }],
      object_permissions: [
        { id: id(610), tenant_id: T, object_type: 'form', object_id: id(602), user_id: BUILDER, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false },
        { id: id(611), tenant_id: T, object_type: 'form', object_id: id(603), user_id: BUILDER, role_id: null, team_id: null, can_view: false, can_edit: false, can_delete: false, can_execute: true },
      ],
    })
    const ctx = ctxFor(db, BUILDER, personalBuilderPermissions(['forms']))
    expect(await canAccessObject(ctx, 'form', id(603))).toBe(true)
    expect([...(await scopeAllowedIdsWith(ctx, 'form', ['can_view', 'can_edit', 'can_delete']))!].sort()).toEqual([id(601), id(602)])
    expect(await scopeAllowedIdsWith(ctxFor(db, OTHER, ['forms.edit']), 'form', ['can_view'])).toBeNull()
  })

  it('the role-scope lookup retries once, then fails closed with a 503-style error', async () => {
    const db = seed()
    const realFrom = (db as any).from.bind(db)
    let failures = 0
    ;(db as any).from = (table: string) => {
      if (table === 'roles' && failures < 2) {
        failures++
        const failing: any = new Proxy({}, { get: (_t, key) => (key === 'then' ? (resolve: (v: unknown) => void) => resolve({ data: null, error: { code: '57014', message: 'canceling statement' } }) : () => failing) })
        return failing
      }
      return realFrom(table)
    }
    await expect(deniedObjectIds(ctxFor(db, BUILDER, builderPerms), 'workflow')).rejects.toMatchObject({ status: 503 })
    clearAssetScopeCache()
    failures = 1 // one transient failure: the retry answers
    expect((await deniedObjectIds(ctxFor(db, BUILDER, builderPerms), 'workflow')).has(OTHER_WF)).toBe(true)
  })
})
