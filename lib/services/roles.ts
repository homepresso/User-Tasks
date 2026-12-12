/**
 * Roles, user role assignments and the user directory. Shared by
 * /api/v1/roles, /api/v1/users, the MCP roles/users tools and the governance
 * server actions.
 *
 * Permissions match the governance UI: reading roles and users needs
 * team.view_members, every change needs team.change_roles. System roles
 * (seeded per tenant) keep their name and permissions and cannot be
 * deleted; their description stays editable.
 *
 * Privilege ceiling (pen test F-4 / F-5), on every entry point (REST,
 * governance actions, MCP roles_manage, bulk jobs): nobody creates, edits,
 * deletes or hands out a role carrying permissions they don't hold
 * themselves (permissionsBeyond); nobody changes their own role
 * assignments or edits a role they hold; only an Owner assigns or removes
 * the Owner role; the last active Owner can't lose it; removing a role
 * from someone who holds permissions you don't is refused. Internal
 * contexts (permissions null) are trusted as before.
 * Permission lists are filtered to known PERMISSION_KEYS (plus extension
 * permissions `ext.<id>.<key>`, lib/extensions/permissions).
 *
 * Asset scope (Personal builder, lib/asset-scope.ts): a role may limit its
 * holders to their own and shared assets (asset_scope 'own_and_shared',
 * optionally can_share). Such a role can't carry the permissions that reach
 * every asset by design (scopeConflicts). Before migration 20270220100000
 * the columns don't exist: reads fall back to 'all' and a scoped role can't
 * be saved.
 *
 * Role changes write both the governance log (permission_audit_log, shown on
 * the governance page) and the unified object audit log, and roles are a
 * GitHub-sync asset.
 */

import { privilegedDb } from '@/lib/providers/db/user-scoped'
import { invalidateCredentialCache } from '@/lib/api-auth-cache'
import { isStorablePermission } from '@/lib/permissions'
import { describeAssetScope, isAssetScope, scopeConflicts, type AssetScope } from '@/lib/asset-scope'
import { clearAssetScopeCache } from './object-access'
import { requirePerm, ServiceError, type ServiceContext } from './context'
import { applyPage, audit, dbError, ilikeTerm, syncChange, type Page } from './_shared'
import { toKeySlug } from '@/lib/utils/slug'
import { activeOwnerIds, permissionsBeyond } from './members'

/* eslint-disable @typescript-eslint/no-explicit-any -- roles/user_roles are not in the generated Database types */

const BASE_ROLE_COLUMNS = 'id, name, slug, description, permissions, is_system, base_role, created_at, updated_at'
const ROLE_COLUMNS = `${BASE_ROLE_COLUMNS}, asset_scope, can_share`
const USER_COLUMNS = 'id, display_name, email, role, timezone, available_hours_week, created_at'
export const BULK_ROLE_LIMIT = 500

export interface RoleRow {
  id: string
  name: string
  slug: string
  description: string | null
  permissions: string[]
  is_system: boolean
  base_role: string | null
  /** 'all', or 'own_and_shared' (Personal builder: only their own and shared assets). */
  asset_scope: AssetScope
  /** Personal builder: may share the assets they own. */
  can_share: boolean
  created_at: string
  updated_at: string
}

export interface RoleInput {
  name: string
  description?: string | null
  permissions?: string[]
  asset_scope?: AssetScope
  can_share?: boolean
}

export type RoleUpdateInput = Partial<RoleInput>

function cleanName(raw: unknown): string {
  const name = String(raw ?? '').trim()
  if (!name) throw ServiceError.validation('Role name is required')
  if (name.length > 100) throw ServiceError.validation('Role name too long (max 100 characters)')
  return name
}

/** Known permission keys only, de-duplicated (unknown keys are dropped, as in the UI). */
export function cleanPermissions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return Array.from(new Set(raw.map((p) => String(p ?? '').trim()).filter((p) => isStorablePermission(p))))
}

/** Missing roles.asset_scope / can_share (migration 20270220100000 not applied yet). */
function isMissingScopeColumns(error: { code?: string; message?: string } | null | undefined): boolean {
  return Boolean(error && (error.code === '42703' || error.code === 'PGRST204' || /asset_scope|can_share/.test(error.message ?? '')))
}

/** A role row with its scope (defaults when the columns are missing). */
function withScope<T extends Record<string, any>>(row: T): T & { asset_scope: AssetScope; can_share: boolean } {
  return { ...row, asset_scope: isAssetScope(row?.asset_scope) ? row.asset_scope : 'all', can_share: row?.can_share === true }
}

/** Run a roles select with the scope columns, or without them before the migration. */
async function selectRoles<T>(run: (columns: string) => PromiseLike<{ data: T; error: any }>): Promise<{ data: T; error: any }> {
  const first = await run(ROLE_COLUMNS)
  if (first.error && isMissingScopeColumns(first.error)) return run(BASE_ROLE_COLUMNS)
  return first
}

function cleanScope(raw: unknown): AssetScope | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isAssetScope(raw)) throw ServiceError.validation("asset_scope must be 'all' or 'own_and_shared'")
  return raw
}

/** A Personal builder role can't carry permissions that reach every asset (lib/asset-scope.ts). */
function assertScopeCompatible(scope: AssetScope, permissions: readonly string[]): void {
  if (scope !== 'own_and_shared') return
  const conflicts = scopeConflicts(permissions)
  if (conflicts.length) {
    throw ServiceError.validation(`A Personal builder role (own and shared assets only) can't include ${conflicts.join(', ')}: each reaches every asset of the workspace. Remove them or use the 'all' scope.`)
  }
}

const scopeMigrationMissing = () => ServiceError.validation('Personal builder roles need database migration 20270220100000_personal_builder_scope: ask your administrator to apply it')

const isUniqueViolation = (error: { code?: string; message?: string } | null) =>
  Boolean(error && (error.code === '23505' || /unique|duplicate/i.test(error.message ?? '')))

/** Governance log row (permission_audit_log needs a user actor; skipped for tenant keys). */
async function governanceLog(ctx: ServiceContext, action: string, fields: { targetUserId?: string; roleId?: string; details?: unknown }) {
  const actorId = ctx.actorId ?? ctx.credentialOwnerId ?? null
  if (!actorId) return
  try {
    await (privilegedDb(ctx.supabase) as any).from('permission_audit_log').insert({
      tenant_id: ctx.tenantId,
      actor_id: actorId,
      action,
      target_user_id: fields.targetUserId ?? null,
      role_id: fields.roleId ?? null,
      details: fields.details ?? null,
    })
  } catch (error) {
    console.warn('[roles] permission_audit_log insert failed:', error)
  }
}

async function loadRole(ctx: ServiceContext, roleId: string, select?: string): Promise<RoleRow> {
  const run = (columns: string) => (ctx.supabase as any).from('roles')
    .select(columns).eq('id', roleId).eq('tenant_id', ctx.tenantId).maybeSingle()
  const { data, error } = select ? await run(select) : await selectRoles(run)
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Role not found')
  return (select ? data : withScope(data)) as RoleRow
}

/** Ids among `userIds` with an ACTIVE membership of this workspace (not their home workspace: pen test F-10). */
async function activeMemberIds(ctx: ServiceContext, userIds: string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set()
  const { data, error } = await (ctx.supabase as any).from('user_memberships')
    .select('user_id').eq('tenant_id', ctx.tenantId).eq('is_active', true).in('user_id', userIds)
  if (error) throw dbError(error)
  return new Set(((data ?? []) as any[]).map((m) => String(m.user_id)))
}

async function loadTenantUser(ctx: ServiceContext, userId: string) {
  if (!(await activeMemberIds(ctx, [userId])).has(userId)) throw ServiceError.notFound('User not found')
  const { data, error } = await (ctx.supabase as any).from('users')
    .select('id, display_name, email').eq('id', userId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('User not found')
  return data as { id: string; display_name: string | null; email: string | null }
}

/* ── Privilege ceiling (pen test F-4 / F-5) ── */

/** The person acting (a session user, or the person behind a credential). */
const actingPerson = (ctx: ServiceContext): string | null => ctx.actorId ?? ctx.credentialOwnerId ?? null
/** Internal contexts (jobs, provisioning) carry no permission set and are trusted. */
const unrestricted = (ctx: ServiceContext) => ctx.permissions === null

const isOwnerRole = (role: { slug?: string | null; is_system?: boolean | null }) => Boolean(role.is_system && role.slug === 'owner')

/** Refuse permissions the acting person doesn't hold themselves. */
function assertWithinCeiling(ctx: ServiceContext, permissions: Iterable<string>, what: string): void {
  const beyond = permissionsBeyond(ctx.permissions, permissions)
  if (beyond.length) {
    throw ServiceError.forbidden(`${what} carries permissions you don't hold (${beyond.slice(0, 5).join(', ')}${beyond.length > 5 ? '…' : ''})`)
  }
}

/** Never your own role assignments. */
function assertNotSelf(ctx: ServiceContext, userIds: string[]): void {
  if (unrestricted(ctx)) return
  const me = actingPerson(ctx)
  if (me && userIds.includes(me)) throw ServiceError.forbidden('You can\'t change your own roles: ask another admin')
}

/** Only an Owner hands out or takes away the Owner role. */
async function assertOwnerForOwnerRole(ctx: ServiceContext, role: { slug?: string | null; is_system?: boolean | null }): Promise<string[] | null> {
  if (!isOwnerRole(role)) return null
  const owners = await activeOwnerIds(ctx)
  if (unrestricted(ctx)) return owners
  const me = actingPerson(ctx)
  if (!me || !owners.includes(me)) throw ServiceError.forbidden('Only an Owner can assign or remove the Owner role')
  return owners
}

/** Refuse editing a role the acting person holds. */
async function assertNotOwnRole(ctx: ServiceContext, roleId: string): Promise<void> {
  if (unrestricted(ctx)) return
  const me = actingPerson(ctx)
  if (!me) return
  const { data } = await (ctx.supabase as any).from('user_roles').select('id').eq('tenant_id', ctx.tenantId).eq('user_id', me).eq('role_id', roleId).limit(1).maybeSingle()
  if (data) throw ServiceError.forbidden('You can\'t edit a role you hold: ask another admin')
}

/** Permissions each of these users holds here (union of their roles). */
async function permissionsByUser(ctx: ServiceContext, userIds: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  if (!userIds.length) return out
  const { data: rows, error } = await (ctx.supabase as any).from('user_roles').select('user_id, role_id').eq('tenant_id', ctx.tenantId).in('user_id', userIds)
  if (error) throw dbError(error)
  const roleIds = [...new Set(((rows ?? []) as any[]).map((r) => String(r.role_id)))]
  const perms = new Map<string, string[]>()
  if (roleIds.length) {
    const { data: roles, error: roleError } = await (ctx.supabase as any).from('roles').select('id, permissions').eq('tenant_id', ctx.tenantId).in('id', roleIds)
    if (roleError) throw dbError(roleError)
    for (const r of (roles ?? []) as any[]) perms.set(String(r.id), (r.permissions ?? []).map(String))
  }
  for (const r of (rows ?? []) as any[]) {
    const set = out.get(String(r.user_id)) ?? new Set<string>()
    for (const p of perms.get(String(r.role_id)) ?? []) set.add(p)
    out.set(String(r.user_id), set)
  }
  return out
}

/** Refuse taking a role from someone who holds permissions the acting person doesn't. */
async function assertOutranksTargets(ctx: ServiceContext, userIds: string[]): Promise<void> {
  if (unrestricted(ctx)) return
  for (const [userId, perms] of await permissionsByUser(ctx, userIds)) {
    const beyond = permissionsBeyond(ctx.permissions, perms)
    if (beyond.length) throw ServiceError.forbidden(`A selected person (${userId}) holds permissions you don't (${beyond.slice(0, 5).join(', ')}${beyond.length > 5 ? '…' : ''}): only someone with at least their access can change their roles`)
  }
}

/** The last active Owner keeps the role. */
function assertOwnersRemain(owners: string[] | null, removing: string[]): void {
  if (!owners) return
  const left = owners.filter((id) => !removing.includes(id))
  if (owners.length > 0 && left.length === 0) throw ServiceError.conflict('This is the workspace\'s last owner: make someone else an owner first')
}

/* ── Roles ── */

export async function listRoles(ctx: ServiceContext) {
  requirePerm(ctx, 'team.view_members')
  const { data, error } = await selectRoles((columns) => (ctx.supabase as any).from('roles')
    .select(columns).eq('tenant_id', ctx.tenantId)
    .order('is_system', { ascending: false }).order('name'))
  if (error) throw dbError(error)
  const roles = ((data ?? []) as any[]).map(withScope) as RoleRow[]
  return { roles, total: roles.length }
}

export async function getRole(ctx: ServiceContext, roleId: string) {
  requirePerm(ctx, 'team.view_members')
  return loadRole(ctx, roleId)
}

export async function createRole(ctx: ServiceContext, input: RoleInput) {
  requirePerm(ctx, 'team.change_roles')
  const name = cleanName(input.name)
  const permissions = cleanPermissions(input.permissions)
  const assetScope = cleanScope(input.asset_scope) ?? 'all'
  const canShare = assetScope === 'own_and_shared' && input.can_share === true
  assertScopeCompatible(assetScope, permissions)
  assertWithinCeiling(ctx, permissions, 'That role')
  const row = {
    tenant_id: ctx.tenantId,
    name,
    slug: toKeySlug(name),
    description: String(input.description ?? '').trim() || null,
    permissions,
    is_system: false,
  }
  const scoped = assetScope !== 'all' || canShare
  let { data, error } = await (ctx.supabase as any).from('roles').insert({ ...row, ...(scoped ? { asset_scope: assetScope, can_share: canShare } : {}) }).select(ROLE_COLUMNS).single()
  if (error && isMissingScopeColumns(error)) {
    if (scoped) throw scopeMigrationMissing()
    ;({ data, error } = await (ctx.supabase as any).from('roles').insert(row).select(BASE_ROLE_COLUMNS).single())
  }
  if (isUniqueViolation(error)) throw ServiceError.conflict('A role with that name already exists')
  if (error || !data) throw dbError(error, 'Failed to create role')
  const role = withScope(data) as RoleRow
  clearAssetScopeCache()
  const scopeDetails = role.asset_scope === 'all' ? {} : { asset_scope: role.asset_scope, can_share: role.can_share }
  await governanceLog(ctx, 'role_created', { roleId: role.id, details: { name, permissions, ...scopeDetails } })
  await audit(ctx, { objectType: 'role', objectId: role.id, action: 'create', summary: `Created role "${name}" (${describeAssetScope(role.asset_scope, permissions)})`, metadata: { permissions, ...scopeDetails } })
  await syncChange(ctx, 'role', role)
  return role
}

export async function updateRole(ctx: ServiceContext, roleId: string, input: RoleUpdateInput) {
  requirePerm(ctx, 'team.change_roles')
  const existing = await loadRole(ctx, roleId)
  const updates: Record<string, unknown> = {}
  if (input.name !== undefined) {
    const name = cleanName(input.name)
    if (name !== existing.name) {
      if (existing.is_system) throw ServiceError.validation('System role names cannot be changed')
      updates.name = name
      updates.slug = toKeySlug(name)
    }
  }
  if (input.description !== undefined) updates.description = String(input.description ?? '').trim() || null
  if (input.permissions !== undefined) {
    const next = cleanPermissions(input.permissions)
    const same = next.length === (existing.permissions ?? []).length && next.every((p) => (existing.permissions ?? []).includes(p))
    if (!same) {
      if (existing.is_system) throw ServiceError.validation('System role permissions cannot be changed: create a custom role instead')
      updates.permissions = next
    }
  }
  const nextScope = cleanScope(input.asset_scope)
  if (nextScope !== undefined && nextScope !== existing.asset_scope) {
    if (existing.is_system) throw ServiceError.validation('System roles always reach every asset: create a custom role for a Personal builder')
    updates.asset_scope = nextScope
  }
  const scopeAfter = (updates.asset_scope as AssetScope | undefined) ?? existing.asset_scope
  if (input.can_share !== undefined || scopeAfter !== existing.asset_scope) {
    const share = scopeAfter === 'own_and_shared' && (input.can_share ?? existing.can_share) === true
    if (share !== existing.can_share) updates.can_share = share
  }
  assertScopeCompatible(scopeAfter, (updates.permissions as string[] | undefined) ?? existing.permissions ?? [])
  if (Object.keys(updates).length === 0) return existing
  // Ceiling: the role as it is and as it will be, and never a role you hold.
  assertWithinCeiling(ctx, existing.permissions ?? [], 'That role')
  if (updates.permissions) assertWithinCeiling(ctx, updates.permissions as string[], 'The new permission list')
  await assertNotOwnRole(ctx, roleId)
  updates.updated_at = new Date().toISOString()

  let { data, error } = await (ctx.supabase as any).from('roles')
    .update(updates).eq('id', roleId).eq('tenant_id', ctx.tenantId).select(ROLE_COLUMNS).single()
  if (error && isMissingScopeColumns(error)) {
    if ('asset_scope' in updates || 'can_share' in updates) throw scopeMigrationMissing()
    ;({ data, error } = await (ctx.supabase as any).from('roles')
      .update(updates).eq('id', roleId).eq('tenant_id', ctx.tenantId).select(BASE_ROLE_COLUMNS).single())
  }
  if (isUniqueViolation(error)) throw ServiceError.conflict('A role with that name already exists')
  if (error || !data) throw dbError(error, 'Failed to update role')
  await invalidateCredentialCache()
  clearAssetScopeCache()
  const role = withScope(data) as RoleRow
  const fields = Object.keys(updates).filter((key) => key !== 'updated_at' && key !== 'slug')
  await governanceLog(ctx, 'role_updated', { roleId, details: updates })
  await audit(ctx, {
    objectType: 'role', objectId: roleId, action: 'update', summary: `Updated role "${role.name}"`,
    metadata: { fields },
    diff: {
      ...(updates.permissions ? { permissions: { before: existing.permissions, after: role.permissions } } : {}),
      ...('asset_scope' in updates ? { asset_scope: { before: existing.asset_scope, after: role.asset_scope } } : {}),
      ...('can_share' in updates ? { can_share: { before: existing.can_share, after: role.can_share } } : {}),
    },
  })
  await syncChange(ctx, 'role', role)
  return role
}

export async function deleteRole(ctx: ServiceContext, roleId: string) {
  requirePerm(ctx, 'team.change_roles')
  const role = await loadRole(ctx, roleId, 'id, name, is_system, permissions')
  if (role.is_system) throw ServiceError.conflict('System roles cannot be deleted')
  assertWithinCeiling(ctx, role.permissions ?? [], 'That role')
  await assertNotOwnRole(ctx, roleId)
  const unassign = await (ctx.supabase as any).from('user_roles').delete().eq('role_id', roleId).eq('tenant_id', ctx.tenantId)
  if (unassign.error) throw dbError(unassign.error)
  const { error } = await (ctx.supabase as any).from('roles').delete().eq('id', roleId).eq('tenant_id', ctx.tenantId)
  await invalidateCredentialCache()
  clearAssetScopeCache()
  if (error) throw dbError(error, 'Failed to delete role')
  await governanceLog(ctx, 'role_deleted', { roleId, details: { name: role.name } })
  await audit(ctx, { objectType: 'role', objectId: roleId, action: 'delete', summary: `Deleted role "${role.name}"` })
  await syncChange(ctx, 'role', role, 'delete')
  return { deleted: true as const, id: roleId }
}

/* ── Assignments ── */

/** Give `userId` the role. Idempotent: an existing assignment returns `already_assigned`. */
export async function assignRole(ctx: ServiceContext, userId: string, roleId: string) {
  requirePerm(ctx, 'team.change_roles')
  const role = await loadRole(ctx, roleId, 'id, name, slug, is_system, permissions')
  await loadTenantUser(ctx, userId)
  assertNotSelf(ctx, [userId])
  assertWithinCeiling(ctx, role.permissions ?? [], `The role "${role.name}"`)
  await assertOwnerForOwnerRole(ctx, role)
  const { data: existing } = await (ctx.supabase as any).from('user_roles')
    .select('id').eq('tenant_id', ctx.tenantId).eq('user_id', userId).eq('role_id', roleId).maybeSingle()
  if (existing) return { assigned: true, already_assigned: true, user_id: userId, role_id: roleId }
  const { error } = await (ctx.supabase as any).from('user_roles').insert({ tenant_id: ctx.tenantId, user_id: userId, role_id: roleId })
  if (isUniqueViolation(error)) return { assigned: true, already_assigned: true, user_id: userId, role_id: roleId }
  if (error) throw dbError(error, 'Failed to assign role')
  await invalidateCredentialCache()
  clearAssetScopeCache()
  await governanceLog(ctx, 'user_role_assigned', { targetUserId: userId, roleId })
  await audit(ctx, { objectType: 'role', objectId: roleId, action: 'grant', summary: `Assigned role "${role.name}"`, metadata: { user_id: userId } })
  return { assigned: true, already_assigned: false, user_id: userId, role_id: roleId }
}

export async function removeUserRole(ctx: ServiceContext, userId: string, roleId: string) {
  requirePerm(ctx, 'team.change_roles')
  const role = await loadRole(ctx, roleId, 'id, name, slug, is_system, permissions')
  assertNotSelf(ctx, [userId])
  assertWithinCeiling(ctx, role.permissions ?? [], `The role "${role.name}"`)
  await assertOutranksTargets(ctx, [userId])
  assertOwnersRemain(await assertOwnerForOwnerRole(ctx, role), [userId])
  const { data, error } = await (ctx.supabase as any).from('user_roles')
    .delete().eq('tenant_id', ctx.tenantId).eq('user_id', userId).eq('role_id', roleId).select('id')
  if (error) throw dbError(error, 'Failed to remove role')
  await invalidateCredentialCache()
  clearAssetScopeCache()
  const removed = (data ?? []).length > 0
  if (removed) {
    await governanceLog(ctx, 'user_role_removed', { targetUserId: userId, roleId })
    await audit(ctx, { objectType: 'role', objectId: roleId, action: 'revoke', summary: `Removed role "${role.name}"`, metadata: { user_id: userId } })
  }
  return { removed, user_id: userId, role_id: roleId }
}

function checkBulkIds(userIds: string[]): string[] {
  const ids = Array.from(new Set((userIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean)))
  if (ids.length === 0) throw ServiceError.validation('Select at least one user')
  if (ids.length > BULK_ROLE_LIMIT) throw ServiceError.validation(`Too many users — select ${BULK_ROLE_LIMIT} or fewer at a time`)
  return ids
}

/** Assign a role to many users; every user must belong to the tenant. */
export async function bulkAssignRole(ctx: ServiceContext, userIds: string[], roleId: string) {
  requirePerm(ctx, 'team.change_roles')
  const ids = checkBulkIds(userIds)
  const role = await loadRole(ctx, roleId, 'id, name, slug, is_system, permissions')
  assertNotSelf(ctx, ids)
  assertWithinCeiling(ctx, role.permissions ?? [], `The role "${role.name}"`)
  await assertOwnerForOwnerRole(ctx, role)
  // Active members of THIS workspace (not their home workspace).
  const valid = await activeMemberIds(ctx, ids)
  const bad = ids.filter((id) => !valid.has(id))
  if (bad.length > 0) throw ServiceError.validation(`${bad.length} selected user${bad.length !== 1 ? 's' : ''} are not in your tenant`)

  const { data: existing } = await (ctx.supabase as any).from('user_roles')
    .select('user_id').eq('tenant_id', ctx.tenantId).eq('role_id', roleId).in('user_id', ids)
  const already = new Set((existing ?? []).map((r: any) => r.user_id))
  const toInsert = ids.filter((id) => !already.has(id))
  if (toInsert.length === 0) return { assigned: 0, skipped: ids.length }

  const { error } = await (ctx.supabase as any).from('user_roles')
    .insert(toInsert.map((userId) => ({ tenant_id: ctx.tenantId, user_id: userId, role_id: roleId })))
  if (error) throw dbError(error, 'Failed to assign role')
  await invalidateCredentialCache()
  clearAssetScopeCache()
  await governanceLog(ctx, 'user_role_bulk_assigned', { roleId, details: { role_name: role.name, user_ids: toInsert, count: toInsert.length } })
  await audit(ctx, { objectType: 'role', objectId: roleId, action: 'grant', summary: `Assigned role "${role.name}" to ${toInsert.length} users`, metadata: { user_ids: toInsert } })
  return { assigned: toInsert.length, skipped: already.size }
}

export async function bulkRemoveUserRole(ctx: ServiceContext, userIds: string[], roleId: string) {
  requirePerm(ctx, 'team.change_roles')
  const ids = checkBulkIds(userIds)
  const role = await loadRole(ctx, roleId, 'id, name, slug, is_system, permissions')
  assertNotSelf(ctx, ids)
  assertWithinCeiling(ctx, role.permissions ?? [], `The role "${role.name}"`)
  await assertOutranksTargets(ctx, ids)
  assertOwnersRemain(await assertOwnerForOwnerRole(ctx, role), ids)
  const { data, error } = await (ctx.supabase as any).from('user_roles')
    .delete().eq('tenant_id', ctx.tenantId).eq('role_id', roleId).in('user_id', ids).select('user_id')
  if (error) throw dbError(error, 'Failed to remove role')
  await invalidateCredentialCache()
  clearAssetScopeCache()
  const removed = (data ?? []).map((r: any) => r.user_id as string)
  await governanceLog(ctx, 'user_role_bulk_removed', { roleId, details: { role_name: role.name, user_ids: removed, count: removed.length } })
  if (removed.length) {
    await audit(ctx, { objectType: 'role', objectId: roleId, action: 'revoke', summary: `Removed role "${role.name}" from ${removed.length} users`, metadata: { user_ids: removed } })
  }
  return { removed: removed.length }
}

/* ── Users ── */

export interface UserListFilters {
  search?: string
  include_roles?: boolean
  include_teams?: boolean
}

/** Users of the tenant (optionally with their roles and teams). */
export async function listUsers(ctx: ServiceContext, filters: UserListFilters = {}, page: Page) {
  requirePerm(ctx, 'team.view_members')
  let query = (ctx.supabase as any).from('users')
    .select(USER_COLUMNS, { count: 'exact' })
    .eq('tenant_id', ctx.tenantId)
    .is('deleted_at', null)
    .order('display_name')
  if (filters.search?.trim()) {
    const term = ilikeTerm(filters.search)
    query = query.or(`display_name.ilike.%${term}%,email.ilike.%${term}%`)
  }
  const { data, count, error } = await applyPage(query, page)
  if (error) throw dbError(error)
  const users = (data ?? []) as Array<Record<string, any>>
  const ids = users.map((user) => user.id)

  const rolesByUser = new Map<string, any[]>()
  if (filters.include_roles && ids.length) {
    const { data: assignments, error: roleError } = await (ctx.supabase as any).from('user_roles')
      .select('user_id, role_id, role:roles(id, name, slug, is_system)').eq('tenant_id', ctx.tenantId).in('user_id', ids)
    if (roleError) throw dbError(roleError)
    for (const a of assignments ?? []) {
      const role = Array.isArray(a.role) ? a.role[0] : a.role
      rolesByUser.set(a.user_id, [...(rolesByUser.get(a.user_id) ?? []), role ?? { id: a.role_id }])
    }
  }
  const teamsByUser = new Map<string, any[]>()
  if (filters.include_teams && ids.length) {
    // user_teams has no tenant column: restrict to this tenant's teams.
    const { data: teams, error: teamError } = await (ctx.supabase as any).from('teams').select('id, name').eq('tenant_id', ctx.tenantId)
    if (teamError) throw dbError(teamError)
    const teamById = new Map<string, any>((teams ?? []).map((t: any) => [t.id, t]))
    if (teamById.size) {
      const { data: memberships, error: memberError } = await (ctx.supabase as any).from('user_teams')
        .select('user_id, team_id, role').in('user_id', ids).in('team_id', [...teamById.keys()])
      if (memberError) throw dbError(memberError)
      for (const m of memberships ?? []) {
        teamsByUser.set(m.user_id, [...(teamsByUser.get(m.user_id) ?? []), { ...teamById.get(m.team_id), member_role: m.role ?? 'member' }])
      }
    }
  }

  return {
    users: users.map((user) => ({
      ...user,
      ...(filters.include_roles ? { roles: rolesByUser.get(user.id) ?? [] } : {}),
      ...(filters.include_teams ? { teams: teamsByUser.get(user.id) ?? [] } : {}),
    })),
    total: (count ?? users.length) as number,
  }
}

/** Governance-page shape: every user with their role assignment rows. */
export async function listUserRoleAssignments(ctx: ServiceContext) {
  requirePerm(ctx, 'team.view_members')
  const { data: users, error } = await (ctx.supabase as any).from('users')
    .select('id, display_name, email, role').eq('tenant_id', ctx.tenantId).order('display_name')
  if (error) throw dbError(error)
  const { data: assignments, error: assignmentError } = await (ctx.supabase as any).from('user_roles')
    .select('id, user_id, role_id, role:roles(id, name, slug, is_system)').eq('tenant_id', ctx.tenantId)
  if (assignmentError) throw dbError(assignmentError)
  const byUser = new Map<string, any[]>()
  for (const a of assignments ?? []) byUser.set(a.user_id, [...(byUser.get(a.user_id) ?? []), a])
  return (users ?? []).map((u: any) => ({ ...u, assignments: byUser.get(u.id) ?? [] }))
}

/** Live role permissions of a tenant user (union of their roles). */
export async function userRolePermissions(ctx: ServiceContext, userId: string): Promise<Set<string>> {
  const { data, error } = await (ctx.supabase as any).from('user_roles')
    .select('role_id, role:roles(permissions)').eq('tenant_id', ctx.tenantId).eq('user_id', userId)
  if (error) throw dbError(error)
  const out = new Set<string>()
  const roleIds: string[] = []
  for (const row of data ?? []) {
    const roles = Array.isArray(row?.role) ? row.role : row?.role ? [row.role] : []
    if (roles.length === 0 && row?.role_id) roleIds.push(row.role_id)
    for (const role of roles) for (const p of role?.permissions ?? []) out.add(String(p))
  }
  // Clients that don't embed (test doubles) fall back to a direct lookup.
  if (roleIds.length) {
    const { data: roles } = await (ctx.supabase as any).from('roles').select('id, permissions').eq('tenant_id', ctx.tenantId).in('id', roleIds)
    for (const role of roles ?? []) for (const p of role?.permissions ?? []) out.add(String(p))
  }
  return out
}

/* ── Governance log ── */

/** permission_audit_log rows (role and assignment changes), newest first. Needs team.change_roles, as on the governance page. */
export async function listGovernanceLog(ctx: ServiceContext, filters: { action?: string; limit?: number } = {}) {
  requirePerm(ctx, 'team.change_roles')
  let query = (ctx.supabase as any).from('permission_audit_log')
    .select('id, action, actor_id, target_user_id, role_id, details, created_at')
    .eq('tenant_id', ctx.tenantId)
    .order('created_at', { ascending: false })
    .limit(Math.max(1, Math.min(filters.limit ?? 50, 500)))
  if (filters.action) query = query.eq('action', filters.action)
  const { data, error } = await query
  if (error) throw dbError(error)
  return (data ?? []) as Array<Record<string, any>>
}
