/**
 * Object grants, enforced (security trimming) for data tables, agents,
 * integrations, reports and API keys — the object types whose Access panel
 * grants were saved but never read before 2026-11-29 (owner decision: "We
 * will have to enforce it, as security trimming is important").
 *
 * Semantics (one rule for every surface — UI, REST, OData, MCP, the Agent,
 * report sources, form and app bindings, workflow steps):
 *
 *  - An object with NO grants is unrestricted: anyone whose ROLE permission
 *    allows the object type may use it (data.view for a table, …). The role
 *    permission is checked by the caller as before (requirePerm).
 *  - An object WITH grants (object_permissions rows) may be used only by the
 *    people granted — directly, through a role they hold in the workspace or a
 *    team of the workspace — for the capability granted, ON TOP of their role
 *    permission:
 *       view    → any grant on the object (View, Edit, Delete or Execute)
 *       edit    → can_edit   (change the object; table rows; references)
 *       delete  → can_delete
 *       execute → can_execute (run an agent, call an integration); for types
 *                 without an Execute column (tables, reports, API keys) it
 *                 means view.
 *  - Owners and admins always keep access so nobody is locked out: whoever
 *    holds Manage roles (team.change_roles — the permission that manages
 *    grants; Owner and Admin by default) bypasses grants, as does an
 *    ungated internal context (permissions === null).
 *  - A credential without a person (tenant-wide API key) is nobody a grant
 *    can name: it reaches a restricted object only when it holds
 *    team.change_roles, or (data tables) its table allowlist names the table
 *    explicitly — an admin scoped that key to that table on purpose.
 *  - Workflows, forms and apps keep their own grant semantics (run
 *    visibility, design access, Available forms, app audiences); this module
 *    does not change them.
 *
 * Who counts when nobody is signed in (`accessForUser`): a workflow run acts
 * as the WORKFLOW — the person who published the running version must have
 * access (person-started test runs: the person testing), the same rule as the
 * governance steps (lib/services/workflow-governance.ts). Reads a form
 * authorises itself (open access, anonymous read, task-authorised lookups)
 * act as the form's author. See lib/object-access-actor.ts.
 *
 * Reads go through the service client when one is configured (a session
 * client's RLS only shows grants of the CURRENT workspace — a context opened
 * on another workspace must not read "no grants" and fail open), with
 * explicit tenant filters. Results are cached per context object (one
 * request) so lists and repeated checks cost one query per type.
 */

import { hasServiceDb } from '@/lib/providers/db'
import { OBJECT_PERMISSION_META, type ObjectPermissionType } from '@/lib/object-permission-types'
import { expandPermissions } from '@/lib/permissions'
import { getDb, hasPerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { serviceRoleClient } from './_shared'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped tables */

/** Object types whose grants this module enforces. */
export const ENFORCED_OBJECT_TYPES = ['data_table', 'agent', 'integration', 'report', 'api_key'] as const
export type EnforcedObjectType = (typeof ENFORCED_OBJECT_TYPES)[number]

export type ObjectCapability = 'view' | 'edit' | 'delete' | 'execute'

/** The permission that bypasses grants (manages them): Owner and Admin by default. */
export const GRANT_BYPASS_PERMISSION = 'team.change_roles'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isEnforcedObjectType(type: unknown): type is EnforcedObjectType {
  return typeof type === 'string' && (ENFORCED_OBJECT_TYPES as readonly string[]).includes(type)
}

/** The grant columns that satisfy a capability on a type. */
export function capabilityColumns(type: ObjectPermissionType, capability: ObjectCapability): Array<'can_view' | 'can_edit' | 'can_delete' | 'can_execute'> {
  if (capability === 'view') return ['can_view', 'can_edit', 'can_delete', 'can_execute']
  if (capability === 'execute' && !OBJECT_PERMISSION_META[type].execute) return capabilityColumns(type, 'view')
  return [`can_${capability}` as 'can_edit' | 'can_delete' | 'can_execute']
}

export interface GrantRow {
  object_id: string
  user_id: string | null
  role_id: string | null
  team_id: string | null
  can_view: boolean
  can_edit: boolean
  can_delete: boolean
  can_execute: boolean
}

/** Who a grant may name: a person, the roles they hold and the teams they are in (this workspace). */
export interface GrantPrincipal {
  userId: string | null
  roleIds: ReadonlySet<string>
  teamIds: ReadonlySet<string>
}

/** Does this grant name the principal? */
export function grantNames(grant: Pick<GrantRow, 'user_id' | 'role_id' | 'team_id'>, who: GrantPrincipal): boolean {
  return Boolean((who.userId && grant.user_id === who.userId)
    || (grant.role_id && who.roleIds.has(String(grant.role_id)))
    || (grant.team_id && who.teamIds.has(String(grant.team_id))))
}

/**
 * Pure: the object ids (among those with grants) the principal may NOT use
 * for `capability`. Objects without grants never appear (unrestricted).
 */
export function deniedFromGrants(type: ObjectPermissionType, grants: readonly GrantRow[], who: GrantPrincipal, capability: ObjectCapability, extraAllowed?: ReadonlySet<string>): Set<string> {
  const cols = capabilityColumns(type, capability)
  const restricted = new Set<string>()
  const allowed = new Set<string>()
  for (const g of grants) {
    const id = String(g.object_id)
    restricted.add(id)
    if (allowed.has(id)) continue
    if (grantNames(g, who) && cols.some((c) => g[c] === true)) allowed.add(id)
  }
  const denied = new Set<string>()
  for (const id of restricted) if (!allowed.has(id) && !extraAllowed?.has(id)) denied.add(id)
  return denied
}

/* ── Reads ───────────────────────────────────────────────────────────── */

/**
 * The client grant reads use: for a session, the service client when one is
 * configured (explicit tenant filters) — through serviceRoleClient, the same
 * seam every service uses (lib/cron-auth), so it stays on the request's
 * connection where that is set up (tests' transactions, pg-query); else the
 * context's own client.
 */
export async function grantReadDb(ctx: ServiceContext): Promise<AnySupabaseClient> {
  if (ctx.authKind === 'session' && hasServiceDb()) return serviceRoleClient(ctx)
  return getDb(ctx)
}

const GRANT_COLUMNS = 'object_id, user_id, role_id, team_id, can_view, can_edit, can_delete, can_execute'

/** Every grant of one type in the workspace (optionally only on `objectIds`). */
export async function loadGrants(db: AnySupabaseClient, tenantId: string, type: ObjectPermissionType, objectIds?: readonly string[]): Promise<GrantRow[]> {
  let q = (db as any).from('object_permissions').select(GRANT_COLUMNS).eq('tenant_id', tenantId).eq('object_type', type)
  if (objectIds) {
    const ids = objectIds.filter((id) => UUID.test(String(id)))
    if (!ids.length) return []
    q = q.in('object_id', ids)
  }
  const { data, error } = await q
  if (error) throw new ServiceError('internal', 'Failed to load the object grants')
  return ((data ?? []) as any[]).map((g) => ({
    object_id: String(g.object_id), user_id: g.user_id ?? null, role_id: g.role_id ?? null, team_id: g.team_id ?? null,
    can_view: g.can_view === true, can_edit: g.can_edit === true, can_delete: g.can_delete === true, can_execute: g.can_execute === true,
  }))
}

/** The roles and teams of one person in the workspace. */
export async function loadPrincipal(db: AnySupabaseClient, tenantId: string, userId: string): Promise<GrantPrincipal> {
  if (!UUID.test(userId)) return { userId: null, roleIds: new Set(), teamIds: new Set() }
  const [roles, teams] = await Promise.all([
    (db as any).from('user_roles').select('role_id').eq('tenant_id', tenantId).eq('user_id', userId),
    (db as any).from('user_teams').select('team_id').eq('user_id', userId),
  ])
  for (const r of [roles, teams]) if (r.error) throw new ServiceError('internal', 'Failed to load the object grants')
  const roleIds = new Set<string>(((roles.data ?? []) as any[]).map((r) => String(r.role_id)).filter(Boolean))
  const all = ((teams.data ?? []) as any[]).map((t) => String(t.team_id)).filter((id) => UUID.test(id))
  let teamIds = new Set<string>()
  if (all.length) {
    // Teams of this workspace only (user_teams has no tenant column).
    const { data, error } = await (db as any).from('teams').select('id').eq('tenant_id', tenantId).in('id', all)
    if (error) throw new ServiceError('internal', 'Failed to load teams')
    teamIds = new Set(((data ?? []) as any[]).map((t) => String(t.id)))
  }
  return { userId, roleIds, teamIds }
}

/* ── Per-request cache ───────────────────────────────────────────────── */

interface CtxCache {
  grants: Map<string, Promise<GrantRow[]>>
  principal?: Promise<GrantPrincipal>
}

const cache = new WeakMap<object, CtxCache>()

function cacheOf(ctx: ServiceContext): CtxCache {
  let c = cache.get(ctx)
  if (!c) { c = { grants: new Map() }; cache.set(ctx, c) }
  return c
}

/** Forget cached grants for a context (after it changed grants itself). */
export function clearObjectAccessCache(ctx: ServiceContext): void {
  cache.delete(ctx)
}

function grantsFor(ctx: ServiceContext, type: ObjectPermissionType): Promise<GrantRow[]> {
  const c = cacheOf(ctx)
  let p = c.grants.get(type)
  if (!p) {
    p = grantReadDb(ctx).then((db) => loadGrants(db, ctx.tenantId, type))
    p.catch(() => c.grants.delete(type))
    c.grants.set(type, p)
  }
  return p
}

function principalFor(ctx: ServiceContext): Promise<GrantPrincipal> {
  const c = cacheOf(ctx)
  if (!c.principal) {
    c.principal = ctx.actorId ? grantReadDb(ctx).then((db) => loadPrincipal(db, ctx.tenantId, ctx.actorId as string)) : Promise.resolve({ userId: null, roleIds: new Set(), teamIds: new Set() })
    c.principal.catch(() => { c.principal = undefined })
  }
  return c.principal
}

/* ── The check ───────────────────────────────────────────────────────── */

/** Owners / admins (Manage roles) and ungated internal contexts are never restricted by grants. */
export function bypassesGrants(ctx: Pick<ServiceContext, 'permissions'>): boolean {
  return ctx.permissions === null || hasPerm(ctx as ServiceContext, GRANT_BYPASS_PERMISSION)
}

/**
 * The ids of `type` the context may NOT use for `capability` (only objects
 * that carry grants can appear). Empty when the context bypasses grants.
 */
export async function deniedObjectIds(ctx: ServiceContext, type: EnforcedObjectType, capability: ObjectCapability = 'view'): Promise<Set<string>> {
  if (bypassesGrants(ctx)) return new Set()
  const grants = await grantsFor(ctx, type)
  if (!grants.length) return new Set()
  const who = await principalFor(ctx)
  // A tenant key's explicit table allowlist names the table on purpose.
  const extra = !ctx.actorId && type === 'data_table' && ctx.resourceScopes?.table_ids?.length ? new Set(ctx.resourceScopes.table_ids) : undefined
  return deniedFromGrants(type, grants, who, capability, extra)
}

/** May the context use this object for `capability` (grants only — the role permission is the caller's check)? */
export async function canAccessObject(ctx: ServiceContext, type: EnforcedObjectType, id: string | null | undefined, capability: ObjectCapability = 'view'): Promise<boolean> {
  if (!id) return true
  return !(await deniedObjectIds(ctx, type, capability)).has(String(id))
}

const VERB: Record<ObjectCapability, string> = { view: 'see', edit: 'change', delete: 'delete', execute: 'run' }

/**
 * Throw unless the context may use the object: not_found when it may not
 * even see it (restricted objects are trimmed, so their existence isn't
 * revealed), forbidden when it may see it but lacks the capability.
 */
export async function requireObjectAccess(ctx: ServiceContext, type: EnforcedObjectType, id: string | null | undefined, capability: ObjectCapability = 'view'): Promise<void> {
  if (!id || bypassesGrants(ctx)) return
  const label = OBJECT_PERMISSION_META[type].label
  if (!(await canAccessObject(ctx, type, id, 'view'))) throw ServiceError.notFound(`${label} not found`)
  if (capability !== 'view' && !(await canAccessObject(ctx, type, id, capability))) {
    throw ServiceError.forbidden(`Forbidden: this ${label.toLowerCase()} is restricted, and you don't have a grant to ${VERB[capability]} it. Ask an owner or admin.`)
  }
}

/** The rows the context may use (security trimming of lists, counts and search results). */
export async function filterAccessibleObjects<T>(ctx: ServiceContext, type: EnforcedObjectType, rows: readonly T[], capability: ObjectCapability = 'view', idOf: (row: T) => unknown = (row) => (row as any)?.id): Promise<T[]> {
  if (!rows.length) return [...rows]
  const denied = await deniedObjectIds(ctx, type, capability)
  if (!denied.size) return [...rows]
  return rows.filter((row) => !denied.has(String(idOf(row) ?? '')))
}

/** Ids of the list the context may use (convenience over filterAccessibleObjects). */
export async function filterAccessibleIds(ctx: ServiceContext, type: EnforcedObjectType, ids: readonly string[], capability: ObjectCapability = 'view'): Promise<string[]> {
  return filterAccessibleObjects(ctx, type, ids, capability, (id) => id)
}

/* ── A specific person (no request context: workflow steps, delegated reads) ── */

export interface UserAccess {
  /** The person whose access counts, or null (nobody vouches). */
  userId: string | null
  /** Their expanded role permissions in the workspace (null = inactive / not a member). */
  permissions: Set<string> | null
}

/** One person's active-membership permissions in the workspace (null when not an active member). */
export async function memberPermissions(db: AnySupabaseClient, tenantId: string, userId: string | null | undefined): Promise<Set<string> | null> {
  if (!userId || !UUID.test(userId)) return null
  const [{ data: membership }, { data: roles }] = await Promise.all([
    (db as any).from('user_memberships').select('user_id, is_active').eq('tenant_id', tenantId).eq('user_id', userId).maybeSingle(),
    (db as any).from('user_roles').select('role_id, role:roles(permissions)').eq('tenant_id', tenantId).eq('user_id', userId),
  ])
  if (!membership || membership.is_active === false) return null
  const out = new Set<string>()
  for (const row of (roles ?? []) as any[]) {
    const list = Array.isArray(row?.role) ? row.role : row?.role ? [row.role] : []
    for (const role of list) for (const p of role?.permissions ?? []) out.add(String(p))
  }
  return new Set(expandPermissions(out))
}

/**
 * Pure check for a known person's grants (db reads done by the caller):
 * bypass when they hold team.change_roles.
 */
export async function userMayAccess(db: AnySupabaseClient, tenantId: string, userId: string | null | undefined, type: EnforcedObjectType, objectId: string, capability: ObjectCapability = 'view', known?: { permissions?: Set<string> | null }): Promise<{ ok: boolean; reason?: 'no_person' | 'not_member' | 'no_grant' }> {
  if (!objectId) return { ok: true }
  const grants = await loadGrants(db, tenantId, type, [objectId])
  if (!grants.length) return { ok: true }
  if (!userId) return { ok: false, reason: 'no_person' }
  const perms = known?.permissions !== undefined ? known.permissions : await memberPermissions(db, tenantId, userId)
  if (!perms) return { ok: false, reason: 'not_member' }
  if (perms.has(GRANT_BYPASS_PERMISSION)) return { ok: true }
  const who = await loadPrincipal(db, tenantId, userId)
  return deniedFromGrants(type, grants, who, capability).has(objectId) ? { ok: false, reason: 'no_grant' } : { ok: true }
}

/* ── Workflow steps: the run acts as the workflow ─────────────────────── */

export interface RunAccessCheck {
  /** Service-role client. */
  db: AnySupabaseClient
  tenantId: string
  runId: string | null | undefined
  isTest: boolean
  /** Test runs: the person testing (trusted start options). */
  testerId?: string | null
  type: EnforcedObjectType
  objectId: string | null | undefined
  capability: ObjectCapability
  /** The step's name for the error ("Update Data Table"). */
  step: string
}

/** Per-run cache of whose access counts (published runs: the publisher), so a loop doesn't re-read the run. */
const runActorCache = new Map<string, { userId: string | null; who: string; at: number }>()
const RUN_ACTOR_TTL_MS = 60_000

async function runActor(db: AnySupabaseClient, tenantId: string, runId: string | null | undefined, isTest: boolean, testerId?: string | null): Promise<{ userId: string | null; who: string }> {
  if (isTest && testerId) return { userId: testerId, who: 'the person testing this workflow' }
  if (!runId) return { userId: testerId ?? null, who: isTest ? 'the person testing this workflow' : 'this run' }
  const key = `${tenantId}:${runId}:${isTest ? 't' : 'p'}`
  const hit = runActorCache.get(key)
  if (hit && Date.now() - hit.at < RUN_ACTOR_TTL_MS) return hit
  const { data: run } = await (db as any).from('workflow_runs').select('id, tenant_id, started_by, started_via, version_id').eq('id', runId).maybeSingle()
  let out: { userId: string | null; who: string }
  if (!run || String(run.tenant_id) !== tenantId) out = { userId: null, who: 'this run' }
  else if (isTest || run.started_via === 'test' || !run.version_id) out = { userId: testerId || run.started_by || null, who: 'the person testing this workflow' }
  else {
    const { data: version } = await (db as any).from('workflow_versions').select('published_by').eq('id', run.version_id).eq('tenant_id', tenantId).maybeSingle()
    out = { userId: version?.published_by ?? null, who: 'the person who published this workflow' }
  }
  if (runActorCache.size > 2000) runActorCache.clear()
  runActorCache.set(key, { ...out, at: Date.now() })
  return out
}

/**
 * Throws (the step fails; the workflow's error handling decides what next)
 * unless the run may use this object. A run acts as the WORKFLOW: the person
 * who published the running version must have access to a restricted
 * object; test runs and unpublished drafts check the person testing. Objects
 * without grants cost one query and always pass. Same "who vouches" rule as
 * the governance steps (lib/services/workflow-governance.ts).
 */
export async function assertRunMayUseObject(input: RunAccessCheck): Promise<void> {
  if (!input.objectId) return
  const grants = await loadGrants(input.db, input.tenantId, input.type, [String(input.objectId)])
  if (!grants.length) return
  const actor = await runActor(input.db, input.tenantId, input.runId, input.isTest, input.testerId)
  const result = await userMayAccess(input.db, input.tenantId, actor.userId, input.type, String(input.objectId), input.capability)
  if (result.ok) return
  const label = OBJECT_PERMISSION_META[input.type].label.toLowerCase()
  const why = result.reason === 'no_person' ? `nobody vouches for this run (${actor.who} is unknown)`
    : result.reason === 'not_member' ? `${actor.who} is no longer an active member of this workspace`
      : `${actor.who} has no grant to ${VERB[input.capability]} it`
  throw ServiceError.forbidden(`${input.step}: this ${label} is restricted and ${why}. Ask an owner or admin to grant access, then publish the workflow again.`)
}

/**
 * Reads a form authorises itself (open access, anonymous read, a task's
 * lookup) act as the form's AUTHOR when the person filling it in (if any)
 * has no grant: the author vouches for the binding they saved. Returns
 * whether the read may go ahead.
 */
export async function delegatedMayUse(ctx: ServiceContext, db: AnySupabaseClient, type: EnforcedObjectType, objectId: string | null | undefined, capability: ObjectCapability, authorIds: ReadonlyArray<string | null | undefined>): Promise<boolean> {
  if (!objectId) return true
  if (ctx.authKind !== 'anonymous' && (await canAccessObject(ctx, type, objectId, capability))) return true
  for (const author of authorIds) {
    if (!author) continue
    if ((await userMayAccess(db, ctx.tenantId, author, type, String(objectId), capability)).ok) return true
  }
  return false
}

/**
 * The ids of `type` a specific person may NOT use (no request context:
 * scheduled reports run for their owner, workflow steps listing objects).
 * Not an active member → every restricted object is denied.
 */
export async function deniedObjectIdsForUser(db: AnySupabaseClient, tenantId: string, userId: string | null | undefined, type: EnforcedObjectType, capability: ObjectCapability = 'view'): Promise<Set<string>> {
  const grants = await loadGrants(db, tenantId, type)
  if (!grants.length) return new Set()
  const none: GrantPrincipal = { userId: null, roleIds: new Set(), teamIds: new Set() }
  if (!userId) return deniedFromGrants(type, grants, none, capability)
  const perms = await memberPermissions(db, tenantId, userId)
  if (!perms) return deniedFromGrants(type, grants, none, capability)
  if (perms.has(GRANT_BYPASS_PERMISSION)) return new Set()
  return deniedFromGrants(type, grants, await loadPrincipal(db, tenantId, userId), capability)
}
