/**
 * Who may change the design of one workflow or form: the role permission
 * (workflows.edit / forms.edit) as everywhere, OR an explicit Edit grant on
 * that object (object_permissions.can_edit, naming the person, a role they
 * hold or a team they are in — the grants of the object's Access panel).
 *
 * The grant covers the designer's own work on that one object: saving the
 * draft, restoring a version into it, and test runs of the draft. It does
 * NOT cover publishing / activating (workflows.activate, the form's publish),
 * deleting, creating other objects, or anything the role doesn't allow
 * elsewhere. It applies to people signed in only — a session, or the
 * in-app Agent acting on their behalf (ctx.onBehalfOfSession: the Agent can
 * do what the person can do) — API keys and OAuth tokens keep exactly their
 * scopes.
 *
 * This lets an outside authority delegate one object — e.g. "Follow
 * SharePoint permissions": a list manager in SharePoint gets an Edit grant on
 * the workflows and forms bound to their list — without a workspace-wide role.
 *
 * A Personal builder (lib/asset-scope.ts) holds workflows.edit / forms.edit
 * for their OWN objects only: on anyone else's they need the Edit grant.
 */

import type { ObjectPermissionType } from '@/lib/object-permission-types'
import { actsAsSignedInPerson, getDb, hasPerm, ServiceError, type ServiceContext } from './context'
import { canAccessObject, isAssetScoped } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped tables */

export type DesignObjectType = Extract<ObjectPermissionType, 'workflow' | 'form'>

export const DESIGN_PERMISSION: Record<DesignObjectType, string> = { workflow: 'workflows.edit', form: 'forms.edit' }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Does `userId` hold an explicit `can_edit` grant on the object (directly,
 * through a role they hold in the workspace, or a team of the workspace)?
 */
export async function holdsEditGrant(db: any, tenantId: string, userId: string, objectType: DesignObjectType, objectId: string): Promise<boolean> {
  if (!UUID.test(objectId) || !UUID.test(userId)) return false
  const [grants, roles, teams] = await Promise.all([
    db.from('object_permissions').select('user_id, role_id, team_id')
      .eq('tenant_id', tenantId).eq('object_type', objectType).eq('object_id', objectId).eq('can_edit', true),
    db.from('user_roles').select('role_id').eq('tenant_id', tenantId).eq('user_id', userId),
    db.from('user_teams').select('team_id').eq('user_id', userId),
  ])
  for (const r of [grants, roles, teams]) if (r.error) throw new ServiceError('internal', 'Failed to load the object grants')
  const rows = (grants.data ?? []) as any[]
  if (!rows.length) return false
  if (rows.some((g) => g.user_id === userId)) return true
  const roleIds = new Set(((roles.data ?? []) as any[]).map((r) => r.role_id).filter(Boolean))
  if (rows.some((g) => g.role_id && roleIds.has(g.role_id))) return true
  const teamIds = ((teams.data ?? []) as any[]).map((t) => String(t.team_id)).filter(Boolean)
  const granted = rows.map((g) => g.team_id && String(g.team_id)).filter((id): id is string => Boolean(id) && teamIds.includes(id))
  if (!granted.length) return false
  // Teams of this workspace only (user_teams has no tenant column).
  const { data, error } = await db.from('teams').select('id').eq('tenant_id', tenantId).in('id', granted)
  if (error) throw new ServiceError('internal', 'Failed to load teams')
  return ((data ?? []) as any[]).length > 0
}

/** May the caller change the design of this object (role permission, or an Edit grant on it when signed in or through the Agent)? */
export async function canDesignObject(ctx: ServiceContext, objectType: DesignObjectType, objectId: string): Promise<boolean> {
  if (hasPerm(ctx, DESIGN_PERMISSION[objectType])) {
    // Personal builder: the role permission reaches only their own objects and Edit grants.
    if (!(await isAssetScoped(ctx))) return true
    return canAccessObject(ctx, objectType, objectId, 'edit')
  }
  if (!actsAsSignedInPerson(ctx) || !ctx.actorId || !ctx.tenantId) return false
  return holdsEditGrant(getDb(ctx), ctx.tenantId, ctx.actorId, objectType, objectId)
}

/** Throw 403 unless canDesignObject. */
export async function requireDesignAccess(ctx: ServiceContext, objectType: DesignObjectType, objectId: string): Promise<void> {
  if (await canDesignObject(ctx, objectType, objectId)) return
  throw ServiceError.forbidden(`Forbidden: you lack the '${DESIGN_PERMISSION[objectType]}' permission (or an Edit grant on this ${objectType})`)
}

/**
 * The kinds of object the person can design through an Edit grant alone
 * (at least one grant naming them, a role they hold or a team of the
 * workspace), and 'app' when they are named as an editor of an app. Used to offer the Agent's edit tools to grant-only editors;
 * the services still check the one object each call names.
 */
export type DesignGrantKind = DesignObjectType | 'app'

export async function designGrantKinds(db: any, tenantId: string, userId: string): Promise<Set<DesignGrantKind>> {
  const out = new Set<DesignGrantKind>()
  if (!UUID.test(userId)) return out
  const [grants, roles, teams, apps] = await Promise.all([
    db.from('object_permissions').select('object_type, user_id, role_id, team_id')
      .eq('tenant_id', tenantId).in('object_type', ['workflow', 'form']).eq('can_edit', true).limit(5000),
    db.from('user_roles').select('role_id').eq('tenant_id', tenantId).eq('user_id', userId),
    db.from('user_teams').select('team_id').eq('user_id', userId),
    // An app's editors (lib/services/apps.ts) edit that app without Build apps.
    db.from('app_editors').select('app_id').eq('tenant_id', tenantId).eq('user_id', userId).limit(1),
  ])
  if (!apps.error && ((apps.data ?? []) as any[]).length) out.add('app')
  if (grants.error || roles.error || teams.error) return out
  const roleIds = new Set(((roles.data ?? []) as any[]).map((r) => String(r.role_id)))
  const teamIds = ((teams.data ?? []) as any[]).map((t) => String(t.team_id)).filter((id) => UUID.test(id))
  let tenantTeams = new Set<string>()
  if (teamIds.length) {
    const { data } = await db.from('teams').select('id').eq('tenant_id', tenantId).in('id', teamIds)
    tenantTeams = new Set(((data ?? []) as any[]).map((t) => String(t.id)))
  }
  for (const g of (grants.data ?? []) as any[]) {
    const named = g.user_id === userId || (g.role_id && roleIds.has(String(g.role_id))) || (g.team_id && tenantTeams.has(String(g.team_id)))
    if (named && (g.object_type === 'workflow' || g.object_type === 'form')) out.add(g.object_type)
  }
  return out
}
