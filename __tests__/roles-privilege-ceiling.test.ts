/**
 * Pen test F-4 / F-5: role changes respect a privilege ceiling on every
 * entry point (lib/services/roles.ts is shared by REST, the governance
 * actions, MCP roles_manage and the bulk jobs).
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/api-auth-cache', () => ({ invalidateCredentialCache: vi.fn(async () => {}) }))

import type { ServiceContext } from '@/lib/services/context'
import * as roles from '@/lib/services/roles'
import { createMemorySupabase } from './fixtures/supabase-memory'

const T = 'tenant-a'
const OWNER_PERMS = ['team.view_members', 'team.change_roles', 'team.remove', 'settings.edit', 'workflows.edit', 'data.view']
const MANAGER_PERMS = ['team.view_members', 'team.change_roles']

function seed() {
  return createMemorySupabase({
    roles: [
      { id: 'r-owner', tenant_id: T, name: 'Owner', slug: 'owner', permissions: OWNER_PERMS, is_system: true },
      { id: 'r-mgr', tenant_id: T, name: 'Role manager', slug: 'role-manager', permissions: MANAGER_PERMS, is_system: false },
      { id: 'r-small', tenant_id: T, name: 'Viewer-ish', slug: 'viewerish', permissions: ['team.view_members'], is_system: false },
      { id: 'r-big', tenant_id: T, name: 'Settings', slug: 'settings', permissions: ['settings.edit'], is_system: false },
    ],
    users: ['owner', 'owner2', 'mgr', 'bob', 'boss'].map((u) => ({ id: u, tenant_id: T, email: `${u}@a.test`, display_name: u, deleted_at: null })),
    user_memberships: ['owner', 'owner2', 'mgr', 'bob', 'boss'].map((u) => ({ id: `m-${u}`, tenant_id: T, user_id: u, is_active: true })),
    user_roles: [
      { id: 'ur1', tenant_id: T, user_id: 'owner', role_id: 'r-owner' },
      { id: 'ur2', tenant_id: T, user_id: 'mgr', role_id: 'r-mgr' },
      { id: 'ur3', tenant_id: T, user_id: 'boss', role_id: 'r-big' },
    ],
    permission_audit_log: [],
    object_audit_log: [],
  })
}

const ctxAs = (db: ReturnType<typeof createMemorySupabase>, actorId: string, permissions: string[] | null): ServiceContext => ({
  supabase: db as never, tenantId: T, actorId, permissions: permissions ? new Set(permissions) : null, authKind: 'session', source: 'ui',
})

describe('role privilege ceiling (F-4)', () => {
  it('team.change_roles alone cannot create or widen a role beyond its own permissions', async () => {
    const db = seed()
    const mgr = ctxAs(db, 'mgr', MANAGER_PERMS)
    await expect(roles.createRole(mgr, { name: 'All', permissions: ['settings.edit'] })).rejects.toMatchObject({ status: 403 })
    await expect(roles.updateRole(mgr, 'r-small', { permissions: ['team.view_members', 'settings.edit'] })).rejects.toMatchObject({ status: 403 })
    await expect(roles.deleteRole(mgr, 'r-big')).rejects.toMatchObject({ status: 403 })
    expect(await roles.createRole(mgr, { name: 'Readers', permissions: ['team.view_members'] })).toMatchObject({ name: 'Readers' })
  })

  it('no editing a role you hold, and no changing your own assignments', async () => {
    const db = seed()
    const mgr = ctxAs(db, 'mgr', MANAGER_PERMS)
    await expect(roles.updateRole(mgr, 'r-mgr', { description: 'mine' })).rejects.toMatchObject({ status: 403 })
    await expect(roles.assignRole(mgr, 'mgr', 'r-small')).rejects.toMatchObject({ status: 403 })
    await expect(roles.bulkAssignRole(mgr, ['bob', 'mgr'], 'r-small')).rejects.toMatchObject({ status: 403 })
    await expect(roles.removeUserRole(mgr, 'mgr', 'r-mgr')).rejects.toMatchObject({ status: 403 })
  })

  it('cannot hand out a role carrying permissions you lack (single and bulk)', async () => {
    const db = seed()
    const mgr = ctxAs(db, 'mgr', MANAGER_PERMS)
    await expect(roles.assignRole(mgr, 'bob', 'r-big')).rejects.toMatchObject({ status: 403 })
    await expect(roles.bulkAssignRole(mgr, ['bob'], 'r-big')).rejects.toMatchObject({ status: 403 })
    expect(await roles.assignRole(mgr, 'bob', 'r-small')).toMatchObject({ assigned: true })
  })

  it('cannot take a role away from someone who outranks you', async () => {
    const db = seed()
    const mgr = ctxAs(db, 'mgr', MANAGER_PERMS)
    await roles.assignRole(ctxAs(db, 'owner', OWNER_PERMS), 'boss', 'r-small')
    await expect(roles.removeUserRole(mgr, 'boss', 'r-small')).rejects.toMatchObject({ status: 403 })
    await expect(roles.bulkRemoveUserRole(mgr, ['boss'], 'r-small')).rejects.toMatchObject({ status: 403 })
  })

  it('only an Owner assigns or removes the Owner role', async () => {
    const db = seed()
    const admin = ctxAs(db, 'boss', OWNER_PERMS) // every permission, but not an Owner
    await expect(roles.assignRole(admin, 'bob', 'r-owner')).rejects.toMatchObject({ status: 403 })
    await expect(roles.bulkAssignRole(admin, ['bob'], 'r-owner')).rejects.toMatchObject({ status: 403 })
    expect(await roles.assignRole(ctxAs(db, 'owner', OWNER_PERMS), 'owner2', 'r-owner')).toMatchObject({ assigned: true })
    await expect(roles.removeUserRole(admin, 'owner2', 'r-owner')).rejects.toMatchObject({ status: 403 })
  })
})

describe('owners and system roles (F-5)', () => {
  it('the last active Owner keeps the role (single and bulk)', async () => {
    const db = seed()
    const internal = ctxAs(db, 'job', null)
    await expect(roles.removeUserRole(internal, 'owner', 'r-owner')).rejects.toMatchObject({ status: 409 })
    await expect(roles.bulkRemoveUserRole(internal, ['owner', 'bob'], 'r-owner')).rejects.toMatchObject({ status: 409 })
    await roles.assignRole(ctxAs(db, 'owner', OWNER_PERMS), 'owner2', 'r-owner')
    expect(await roles.removeUserRole(ctxAs(db, 'owner2', OWNER_PERMS), 'owner', 'r-owner')).toMatchObject({ removed: true })
  })

  it('system role permissions are immutable, even for an Owner', async () => {
    const db = seed()
    await expect(roles.updateRole(ctxAs(db, 'owner2', OWNER_PERMS), 'r-owner', { permissions: ['team.view_members'] })).rejects.toMatchObject({ status: 400 })
  })
})
