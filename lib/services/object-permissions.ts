/**
 * Explicit grants on objects (object_permissions): list, set (add or change
 * one grantee's grant) and remove. Shared by the ObjectPermissions panel
 * (server actions in app/actions/object-permissions), GET/POST/DELETE
 * /api/v1/object-permissions and the MCP object_permissions_* tools.
 *
 * Managing grants needs team.change_roles on every surface — or, for a
 * Personal builder whose role may share (roles.can_share, lib/asset-scope.ts),
 * being the object's creator: they share their own workflows, forms, agents,
 * data tables, reports and integrations with people and teams of the
 * workspace (never roles), with View / Edit / Run (Submit) — not Delete. A
creator's share is marked scope_share: it lets the grantee in but never
restricts the object for anyone, and the creator can change or remove only
those shares (an owner's / admin's grants and "Reset to open" stay theirs). Every change is
 * written to the object audit log on the object (`grant` / `revoke`, with the
 * grantee and the granted columns), so a form's access history sits next to
 * its other changes. The object must exist in the caller's workspace, and the
 * grantee (role, team or person) must belong to it too.
 */

import {
  describeGrant, grantColumns, isObjectPermissionType, OBJECT_PERMISSION_META, OBJECT_PERMISSION_TYPES,
  type ObjectPermissionType,
} from '@/lib/object-permission-types'
import type { AuditObjectType } from '@/lib/audit-log'
import { getDb, hasPerm, ServiceError, type ServiceContext } from './context'
import { audit, dbError, serviceRoleClient } from './_shared'
import { buildPermissionsFor, creatorMayManageGrant, isScopedAssetType, SCOPED_ASSET_TABLES } from '@/lib/asset-scope'
import { assetScopeOf, clearObjectAccessCache } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped tables */

const BASE_COLUMNS = 'id, object_type, object_id, role_id, user_id, team_id, can_view, can_edit, can_delete, can_execute, granted_by, created_at, updated_at'
const COLUMNS = `${BASE_COLUMNS}, scope_share`

/** Run a grant select with scope_share, or without it before migration 20270220100000. */
async function selectGrants(run: (columns: string) => PromiseLike<{ data: any; error: any }>): Promise<{ data: any; error: any }> {
  const first = await run(COLUMNS)
  if (first.error && /scope_share/.test(String(first.error.message ?? ''))) return run(BASE_COLUMNS)
  return first
}

const NOT_YOURS = "Forbidden: an owner or admin set this access, so only an owner or admin can change or remove it"
const EMBEDS = 'role:roles(id, name, slug), user:users!object_permissions_user_id_fkey(id, display_name, email), team:teams!object_permissions_team_id_fkey(id, name)'

export interface GrantInput {
  object_type: string
  object_id: string
  role_id?: string | null
  user_id?: string | null
  team_id?: string | null
  can_view?: boolean
  can_edit?: boolean
  can_delete?: boolean
  can_execute?: boolean
}

function checkType(type: unknown): ObjectPermissionType {
  if (!isObjectPermissionType(type)) throw ServiceError.validation(`object_type must be one of: ${OBJECT_PERMISSION_TYPES.join(', ')}`)
  return type
}

async function loadObject(ctx: ServiceContext, type: ObjectPermissionType, id: string, db: any = getDb(ctx)): Promise<{ id: string; name: string }> {
  if (!String(id ?? '').trim()) throw ServiceError.validation('object_id is required')
  const { data, error } = await (db as any).from(OBJECT_PERMISSION_META[type].table).select('id, name')
    .eq('tenant_id', ctx.tenantId).eq('id', id).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound(`${OBJECT_PERMISSION_META[type].label} not found`)
  return { id: String(data.id), name: String(data.name ?? data.id) }
}

async function grantee(ctx: ServiceContext, input: { role_id?: string | null; user_id?: string | null; team_id?: string | null }, client: any = getDb(ctx)) {
  const given = (['role_id', 'team_id', 'user_id'] as const).filter((k) => String(input[k] ?? '').trim())
  if (given.length !== 1) throw ServiceError.validation('Give exactly one of role_id, team_id or user_id')
  const column = given[0]
  const id = String(input[column]).trim()
  const db = client as any
  const kind = column === 'role_id' ? 'role' : column === 'team_id' ? 'team' : 'user'
  const query = kind === 'role' ? db.from('roles').select('id, name').eq('tenant_id', ctx.tenantId).eq('id', id)
    : kind === 'team' ? db.from('teams').select('id, name').eq('tenant_id', ctx.tenantId).eq('id', id)
      // A person in the workspace: a member of it (user_roles) or whose home workspace it is.
      : db.from('users').select('id, display_name, email, tenant_id').eq('id', id)
  const { data, error } = await query.maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound(`${kind[0].toUpperCase()}${kind.slice(1)} not found`)
  if (kind === 'user' && data.tenant_id !== ctx.tenantId) {
    const { data: member } = await db.from('user_roles').select('id').eq('tenant_id', ctx.tenantId).eq('user_id', id).limit(1)
    if (!member?.length) throw ServiceError.notFound('User not found')
  }
  return { column, id, kind, name: String(data.name ?? data.display_name ?? data.email ?? id) }
}

/**
 * Who manages the grants of one object: an owner / admin (team.change_roles,
 * any grantee, the caller's own client), or the object's creator when their
 * Personal builder role may share (people and teams only, no Delete; writes
 * go through the service role after this check — the database lets only
 * team.change_roles write grants).
 */
interface GrantManager {
  db: any
  /** Sharing as the object's creator (not an admin). */
  asOwner: boolean
}

async function requireGrantManager(ctx: ServiceContext, type: ObjectPermissionType, objectId: string): Promise<GrantManager> {
  if (hasPerm(ctx, 'team.change_roles')) return { db: getDb(ctx), asOwner: false }
  const refuse = () => ServiceError.forbidden("Forbidden: managing access needs the 'team.change_roles' permission, or a Personal builder role that may share (on objects you created)")
  if (!ctx.actorId || !isScopedAssetType(type) || !hasPerm(ctx, 'team.view_members')) throw refuse()
  const scope = await assetScopeOf(ctx)
  if (!scope.scoped || !scope.canShare) throw refuse()
  // Sharing is part of building: a creator who can no longer build this type no longer shares it.
  if (!buildPermissionsFor(type).some((p) => hasPerm(ctx, p))) throw refuse()
  const db = await serviceRoleClient(ctx)
  const { table, owner } = SCOPED_ASSET_TABLES[type]
  const { data, error } = await (db as any).from(table).select(`id, ${owner}`).eq('tenant_id', ctx.tenantId).eq('id', objectId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound(`${OBJECT_PERMISSION_META[type].label} not found`)
  if (String(data[owner] ?? '') !== ctx.actorId) throw ServiceError.forbidden(`Forbidden: you can share only the ${OBJECT_PERMISSION_META[type].plural.toLowerCase()} you created`)
  return { db, asOwner: true }
}

/** Is the caller allowed to manage this object's grants (the Access panel's "can share")? */
export async function canManageObjectPermissions(ctx: ServiceContext, objectType: string, objectId: string): Promise<boolean> {
  if (!isObjectPermissionType(objectType)) return false
  try {
    await requireGrantManager(ctx, objectType, objectId)
    return true
  } catch {
    return false
  }
}

function auditType(type: ObjectPermissionType): AuditObjectType {
  return type as AuditObjectType
}

/** Grants on one object, with the role / team / person they name. */
export async function listObjectPermissions(ctx: ServiceContext, objectType: string, objectId: string) {
  const type = checkType(objectType)
  const { db } = await requireGrantManager(ctx, type, objectId)
  const { data, error } = await selectGrants((columns) => db.from('object_permissions').select(`${columns}, ${EMBEDS}`)
    .eq('tenant_id', ctx.tenantId).eq('object_type', type).eq('object_id', objectId).order('created_at'))
  if (error) throw dbError(error)
  return (data ?? []) as Array<Record<string, any>>
}

/**
 * Add or change one grantee's grant on an object. Columns a type does not use
 * (forms: Edit, Delete) are stored false. Returns the grant row.
 */
export async function setObjectPermission(ctx: ServiceContext, input: GrantInput) {
  const type = checkType(input?.object_type)
  const manager = await requireGrantManager(ctx, type, String(input?.object_id ?? '').trim())
  const object = await loadObject(ctx, type, String(input.object_id ?? '').trim(), manager.db)
  const who = await grantee(ctx, input, manager.db)
  if (manager.asOwner && who.kind === 'role') throw ServiceError.forbidden('Share with people or teams: only an owner or admin can grant access to a whole role')
  const used = new Set(grantColumns(type))
  const flags = {
    can_view: used.has('can_view') && input.can_view !== false,
    can_edit: used.has('can_edit') && Boolean(input.can_edit),
    // Sharing as the creator never hands out Delete.
    can_delete: used.has('can_delete') && Boolean(input.can_delete) && !manager.asOwner,
    can_execute: used.has('can_execute') && Boolean(input.can_execute),
  }
  const db = manager.db as any
  const { data: existing, error: findError } = await selectGrants((columns) => db.from('object_permissions').select(columns)
    .eq('tenant_id', ctx.tenantId).eq('object_type', type).eq('object_id', object.id).eq(who.column, who.id).maybeSingle())
  if (findError) throw dbError(findError)
  // A creator changes only their own shares, never an owner's / admin's grant.
  if (existing && manager.asOwner && !creatorMayManageGrant(existing)) throw ServiceError.forbidden(NOT_YOURS)
  // A creator's share gives access without restricting the object (scope_share); an
  // owner / admin keeps the kind of grant they change.
  const write = existing
    ? db.from('object_permissions').update({ ...flags, granted_by: ctx.actorId, updated_at: new Date().toISOString() }).eq('id', existing.id).eq('tenant_id', ctx.tenantId)
    : db.from('object_permissions').insert({ tenant_id: ctx.tenantId, object_type: type, object_id: object.id, [who.column]: who.id, ...flags, granted_by: ctx.actorId, ...(manager.asOwner ? { scope_share: true } : {}) })
  const { data, error } = await write.select(manager.asOwner ? COLUMNS : BASE_COLUMNS).single()
  if (error) throw dbError(error, 'Failed to save the grant')
  const before = existing ? describeGrant(type, existing) : null
  const after = describeGrant(type, flags)
  if (before !== after) {
    await audit(ctx, {
      objectType: auditType(type), objectId: object.id, action: 'grant',
      summary: existing
        ? `Changed ${who.kind} "${who.name}" on ${OBJECT_PERMISSION_META[type].label.toLowerCase()} "${object.name}" from ${before} to ${after}`
        : `Gave ${who.kind} "${who.name}" ${after} on ${OBJECT_PERMISSION_META[type].label.toLowerCase()} "${object.name}"`,
      metadata: {
        grantee_type: who.kind, grantee_id: who.id, grantee_name: who.name, ...flags,
        ...(manager.asOwner ? { shared_by_creator: true } : {}),
        ...(existing ? { before: { can_view: existing.can_view, can_edit: existing.can_edit, can_delete: existing.can_delete, can_execute: existing.can_execute } } : {}),
      },
    })
  }
  clearObjectAccessCache(ctx)
  return data as Record<string, any>
}

async function describeRow(ctx: ServiceContext, row: Record<string, any>, db: any = getDb(ctx)) {
  const kind = row.role_id ? 'role' : row.team_id ? 'team' : 'user'
  const id = row.role_id ?? row.team_id ?? row.user_id
  const { data } = kind === 'role' ? await db.from('roles').select('name').eq('id', id).maybeSingle()
    : kind === 'team' ? await db.from('teams').select('name').eq('id', id).maybeSingle()
      : await db.from('users').select('display_name, email').eq('id', id).maybeSingle()
  return { kind, id: String(id), name: String(data?.name ?? data?.display_name ?? data?.email ?? id) }
}

/** Remove one grant (by its id). */
export async function removeObjectPermission(ctx: ServiceContext, grantId: string) {
  // The grant is looked up first (its object decides who may remove it).
  const lookup = hasPerm(ctx, 'team.change_roles') ? getDb(ctx) as any : await serviceRoleClient(ctx) as any
  const { data: row, error } = await selectGrants((columns) => lookup.from('object_permissions').select(columns).eq('tenant_id', ctx.tenantId).eq('id', grantId).maybeSingle())
  if (error) throw dbError(error)
  if (!row) throw ServiceError.notFound('Grant not found')
  const type = checkType(row.object_type)
  const manager = await requireGrantManager(ctx, type, String(row.object_id))
  // A creator removes only their own shares: lifting an owner's / admin's restriction is theirs.
  if (manager.asOwner && !creatorMayManageGrant(row)) throw ServiceError.forbidden(NOT_YOURS)
  const db = manager.db as any
  const { error: deleteError } = await db.from('object_permissions').delete().eq('tenant_id', ctx.tenantId).eq('id', grantId)
  if (deleteError) throw dbError(deleteError)
  clearObjectAccessCache(ctx)
  const who = await describeRow(ctx, row, db)
  const object = await loadObject(ctx, type, row.object_id, db).catch(() => ({ id: String(row.object_id), name: String(row.object_id) }))
  await audit(ctx, {
    objectType: auditType(type), objectId: String(row.object_id), action: 'revoke',
    summary: `Removed ${who.kind} "${who.name}" from ${OBJECT_PERMISSION_META[type].label.toLowerCase()} "${object.name}"`,
    metadata: { grantee_type: who.kind, grantee_id: who.id, grantee_name: who.name, ...(manager.asOwner ? { shared_by_creator: true } : {}) },
  })
  return { deleted: true as const, id: grantId }
}

/** Remove every grant on an object ("Reset to open"). */
export async function removeAllObjectPermissions(ctx: ServiceContext, objectType: string, objectId: string) {
  const type = checkType(objectType)
  const manager = await requireGrantManager(ctx, type, objectId)
  // "Reset to open" lifts every restriction: owners / admins only.
  if (manager.asOwner) throw ServiceError.forbidden('Forbidden: only an owner or admin can remove every grant at once; remove your shares one by one')
  const object = await loadObject(ctx, type, objectId, manager.db)
  const { count, error } = await (manager.db as any).from('object_permissions').delete({ count: 'exact' })
    .eq('tenant_id', ctx.tenantId).eq('object_type', type).eq('object_id', object.id)
  if (error) throw dbError(error)
  if (count) {
    await audit(ctx, {
      objectType: auditType(type), objectId: object.id, action: 'revoke',
      summary: `Removed all ${count} grant${count === 1 ? '' : 's'} on ${OBJECT_PERMISSION_META[type].label.toLowerCase()} "${object.name}"`,
      metadata: { removed: count },
    })
  }
  clearObjectAccessCache(ctx)
  return { deleted: count ?? 0 }
}
