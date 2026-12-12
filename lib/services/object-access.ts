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
import { isScopedAssetType, SCOPED_ASSET_TABLES, scopeAllowedIds, type ScopedAssetType } from '@/lib/asset-scope'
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

/**
 * Every type the access check answers for: the enforced types, plus
 * workflows and forms, which only the asset scope (Personal builder,
 * lib/asset-scope.ts) trims — for people without a scoped role they are
 * never denied here (their own grant semantics apply elsewhere).
 */
export type AccessObjectType = EnforcedObjectType | 'workflow' | 'form'

export function isEnforcedObjectType(type: unknown): type is EnforcedObjectType {
  return typeof type === 'string' && (ENFORCED_OBJECT_TYPES as readonly string[]).includes(type)
}

/** Every type the access helpers take: the enforced ones plus workflows and forms (Personal builder scope). */
export function isAccessObjectType(type: unknown): type is AccessObjectType {
  return type === 'workflow' || type === 'form' || isEnforcedObjectType(type)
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
  /** A grant the object's creator made by sharing (Personal builder): it gives access but never restricts. */
  scope_share?: boolean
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
    // A creator's share gives access; only an owner's / admin's grant restricts the object.
    if (g.scope_share) {
      if (grantNames(g, who) && cols.some((c) => g[c] === true)) allowed.add(id)
      continue
    }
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

const BASE_GRANT_COLUMNS = 'object_id, user_id, role_id, team_id, can_view, can_edit, can_delete, can_execute'
const GRANT_COLUMNS = `${BASE_GRANT_COLUMNS}, scope_share`

/** Every grant of one type in the workspace (optionally only on `objectIds`). */
export async function loadGrants(db: AnySupabaseClient, tenantId: string, type: ObjectPermissionType, objectIds?: readonly string[]): Promise<GrantRow[]> {
  const ids = objectIds ? objectIds.filter((id) => UUID.test(String(id))) : null
  if (ids && !ids.length) return []
  const run = (columns: string) => {
    const q = (db as any).from('object_permissions').select(columns).eq('tenant_id', tenantId).eq('object_type', type)
    return ids ? q.in('object_id', ids) : q
  }
  let { data, error } = await run(GRANT_COLUMNS)
  // Before migration 20270220100000 there is no scope_share column (every grant restricts).
  if (error && /scope_share/.test(String(error.message ?? ''))) ({ data, error } = await run(BASE_GRANT_COLUMNS))
  if (error) throw new ServiceError('internal', 'Failed to load the object grants')
  return ((data ?? []) as any[]).map((g) => ({
    object_id: String(g.object_id), user_id: g.user_id ?? null, role_id: g.role_id ?? null, team_id: g.team_id ?? null,
    can_view: g.can_view === true, can_edit: g.can_edit === true, can_delete: g.can_delete === true, can_execute: g.can_execute === true,
    scope_share: g.scope_share === true,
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

/* ── Asset scope (Personal builder) ──────────────────────────────────── */

/** A person's asset scope in one workspace (lib/asset-scope.ts). */
export interface AssetScopeInfo {
  /** Only their own and shared workflows, forms, agents, tables, reports and integrations. */
  scoped: boolean
  /** May share the assets they own (a scoped role with can_share). */
  canShare: boolean
}

const NOT_SCOPED: AssetScopeInfo = Object.freeze({ scoped: false, canShare: false })

/** Missing roles.asset_scope (migration 20270220100000 not applied yet): nobody is scoped. */
function isMissingScopeColumn(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false
  return error.code === '42703' || error.code === 'PGRST204' || /asset_scope|can_share/.test(String(error.message ?? ''))
}

/**
 * The asset scope of the person holding these roles (pure over the rows):
 * scoped when any role is own_and_shared, unless they hold Manage roles
 * (owners and admins are never scoped).
 */
export function scopeFromRoles(roles: ReadonlyArray<{ asset_scope?: unknown; can_share?: unknown }>, permissions: { has(p: string): boolean } | null): AssetScopeInfo {
  if (permissions?.has(GRANT_BYPASS_PERMISSION)) return NOT_SCOPED
  const scopedRoles = roles.filter((r) => r?.asset_scope === 'own_and_shared')
  if (!scopedRoles.length) return NOT_SCOPED
  return { scoped: true, canShare: scopedRoles.some((r) => r?.can_share === true) }
}

/**
 * Does the workspace have any Personal builder role at all? Nearly every
 * workspace has none, and then nobody needs their roles read: cached per
 * workspace for a short while (role writes in this process clear it; other
 * instances pick a new scoped role up within the TTL — the database's RLS
 * applies it at once).
 */
const tenantScopeCache = new Map<string, { any: boolean; at: number }>()
const TENANT_SCOPE_TTL_MS = 30_000

export async function tenantHasScopedRoles(db: AnySupabaseClient, tenantId: string): Promise<boolean> {
  const hit = tenantScopeCache.get(tenantId)
  if (hit && Date.now() - hit.at < TENANT_SCOPE_TTL_MS) return hit.any
  // (No limit: a workspace has a handful of roles, and every client double supports this shape.)
  const read = () => (db as any).from('roles').select('id').eq('tenant_id', tenantId).eq('asset_scope', 'own_and_shared')
  let { data, error } = await read()
  if (error && !isMissingScopeColumn(error)) ({ data, error } = await read()) // one retry: a transient failure
  if (error) {
    if (isMissingScopeColumn(error)) return false
    // Fail closed, but say it's temporary: without this answer no object check can be made.
    throw new ServiceError('internal', 'Access rules are temporarily unavailable (the role scope could not be read): try again', { status: 503 })
  }
  const any = ((data ?? []) as any[]).length > 0
  if (tenantScopeCache.size > 5000) tenantScopeCache.clear()
  tenantScopeCache.set(tenantId, { any, at: Date.now() })
  return any
}

/** The asset scope of roles (ids) in a workspace. */
export async function loadAssetScope(db: AnySupabaseClient, tenantId: string, roleIds: ReadonlySet<string> | readonly string[], permissions: { has(p: string): boolean } | null): Promise<AssetScopeInfo> {
  const ids = [...roleIds].filter((id) => UUID.test(String(id)))
  if (!ids.length || permissions?.has(GRANT_BYPASS_PERMISSION)) return NOT_SCOPED
  const { data, error } = await (db as any).from('roles').select('id, asset_scope, can_share').eq('tenant_id', tenantId).in('id', ids)
  if (error) {
    if (isMissingScopeColumn(error)) return NOT_SCOPED
    throw new ServiceError('internal', 'Failed to load the role scope')
  }
  return scopeFromRoles((data ?? []) as any[], permissions)
}

/** Ids of `type` the person created in the workspace (paged past PostgREST's row cap). */
export async function loadOwnedIds(db: AnySupabaseClient, tenantId: string, type: ScopedAssetType, userId: string): Promise<Set<string>> {
  const out = new Set<string>()
  if (!UUID.test(userId)) return out
  const { table, owner } = SCOPED_ASSET_TABLES[type]
  const PAGE = 1000
  for (let from = 0; from < 50 * PAGE; from += PAGE) {
    const { data, error } = await (db as any).from(table).select('id').eq('tenant_id', tenantId).eq(owner, userId).order('id').range(from, from + PAGE - 1)
    if (error) throw new ServiceError('internal', 'Failed to load the owned objects')
    const rows = (data ?? []) as any[]
    for (const r of rows) out.add(String(r.id))
    if (rows.length < PAGE) break
  }
  return out
}

/** Is the object created by this person (one row; for objects made in this request)? */
async function ownsObject(db: AnySupabaseClient, tenantId: string, type: ScopedAssetType, id: string, userId: string): Promise<boolean> {
  if (!UUID.test(id) || !UUID.test(userId)) return false
  const { table, owner } = SCOPED_ASSET_TABLES[type]
  const { data } = await (db as any).from(table).select(`id, ${owner}`).eq('id', id).eq('tenant_id', tenantId).maybeSingle()
  return Boolean(data && String(data[owner] ?? '') === userId)
}

/**
 * The denied set of a scoped person: everything EXCEPT the ids allowed. It
 * answers has() / size like a Set, but can't be listed (the denied ids are
 * "every other object of the workspace"): iterating it throws, so a caller
 * that would put it in a NOT IN filter fails closed instead of leaking. Use
 * applyIdFilter() / idFilterOf() to filter a query.
 */
export class ScopeDeniedSet extends Set<string> {
  readonly allowed: ReadonlySet<string>
  constructor(allowed: Iterable<string>) {
    super()
    this.allowed = new Set([...allowed].map(String))
  }
  override has(id: string): boolean { return !this.allowed.has(String(id)) }
  override get size(): number { return Number.MAX_SAFE_INTEGER }
  override add(): this { return this }
  override [Symbol.iterator](): SetIterator<string> { throw new Error('ScopeDeniedSet cannot be listed: filter with applyIdFilter() (Personal builder scope)') }
  override values(): SetIterator<string> { return this[Symbol.iterator]() }
  override keys(): SetIterator<string> { return this[Symbol.iterator]() }
  override entries(): SetIterator<[string, string]> { throw new Error('ScopeDeniedSet cannot be listed: filter with applyIdFilter() (Personal builder scope)') }
  override forEach(): void { throw new Error('ScopeDeniedSet cannot be listed: filter with applyIdFilter() (Personal builder scope)') }
}

export function isScopeDeniedSet(set: ReadonlySet<string> | null | undefined): set is ScopeDeniedSet {
  return set instanceof ScopeDeniedSet
}

/** How to filter a query by a denied set: only the allowed ids (scoped person), or exclude the denied ones. */
export function idFilterOf(denied: ReadonlySet<string>): { only: string[] } | { exclude: string[] } {
  if (isScopeDeniedSet(denied)) return { only: [...denied.allowed] }
  return { exclude: [...denied] }
}

const NO_ID = '00000000-0000-0000-0000-000000000000'

/** Apply a denied set to a PostgREST query on `column` (in / not in). */
export function applyIdFilter<Q>(query: Q, denied: ReadonlySet<string> | null | undefined, column = 'id'): Q {
  if (!denied || !denied.size) return query
  const filter = idFilterOf(denied)
  const q = query as any
  if ('only' in filter) return q.in(column, filter.only.length ? filter.only : [NO_ID])
  return filter.exclude.length ? q.not(column, 'in', `(${filter.exclude.join(',')})`) : query
}

/* ── Per-request cache ───────────────────────────────────────────────── */

interface CtxCache {
  grants: Map<string, Promise<GrantRow[]>>
  owned: Map<string, Promise<Set<string>>>
  principal?: Promise<GrantPrincipal>
  scope?: Promise<AssetScopeInfo>
}

const cache = new WeakMap<object, CtxCache>()

function cacheOf(ctx: ServiceContext): CtxCache {
  let c = cache.get(ctx)
  if (!c) { c = { grants: new Map(), owned: new Map() }; cache.set(ctx, c) }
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

function ownedFor(ctx: ServiceContext, type: ScopedAssetType): Promise<Set<string>> {
  const c = cacheOf(ctx)
  let p = c.owned.get(type)
  if (!p) {
    p = grantReadDb(ctx).then((db) => loadOwnedIds(db, ctx.tenantId, type, ctx.actorId as string))
    p.catch(() => c.owned.delete(type))
    c.owned.set(type, p)
  }
  return p
}

/**
 * The context's asset scope. Owners / admins (Manage roles), ungated
 * internal contexts and credentials without a person (tenant API keys —
 * they keep their own allowlists) are never scoped.
 */
export function assetScopeOf(ctx: ServiceContext): Promise<AssetScopeInfo> {
  if (bypassesGrants(ctx) || !ctx.actorId) return Promise.resolve(NOT_SCOPED)
  const c = cacheOf(ctx)
  if (!c.scope) {
    c.scope = grantReadDb(ctx).then(async (db) => {
      if (!(await tenantHasScopedRoles(db, ctx.tenantId))) return NOT_SCOPED
      return loadAssetScope(db, ctx.tenantId, (await principalFor(ctx)).roleIds, ctx.permissions)
    })
    c.scope.catch(() => { c.scope = undefined })
  }
  return c.scope
}

/** Is the context limited to its own and shared assets (Personal builder)? */
export async function isAssetScoped(ctx: ServiceContext): Promise<boolean> {
  return (await assetScopeOf(ctx)).scoped
}

/* ── The check ───────────────────────────────────────────────────────── */

/** Owners / admins (Manage roles) and ungated internal contexts are never restricted by grants. */
export function bypassesGrants(ctx: Pick<ServiceContext, 'permissions'>): boolean {
  return ctx.permissions === null || hasPerm(ctx as ServiceContext, GRANT_BYPASS_PERMISSION)
}

/**
 * The ids of `type` the context may NOT use for `capability`.
 *
 *  - Scoped person (Personal builder): every object except their own and the
 *    ones a grant naming them gives the capability — a ScopeDeniedSet
 *    (has() / size work; listing throws — filter queries with applyIdFilter).
 *  - Everyone else: only objects that carry grants can appear (workflows and
 *    forms never); empty when the context bypasses grants.
 */
export async function deniedObjectIds(ctx: ServiceContext, type: AccessObjectType, capability: ObjectCapability = 'view'): Promise<Set<string>> {
  if (bypassesGrants(ctx)) return new Set()
  if (isScopedAssetType(type) && (await assetScopeOf(ctx)).scoped) {
    const [grants, who, owned] = await Promise.all([grantsFor(ctx, type), principalFor(ctx), ownedFor(ctx, type)])
    return new ScopeDeniedSet(scopeAllowedIds({ owned, grants, names: (g) => grantNames(g, who), columns: capabilityColumns(type, capability) }))
  }
  if (!isEnforcedObjectType(type)) return new Set()
  const grants = await grantsFor(ctx, type)
  if (!grants.length) return new Set()
  const who = await principalFor(ctx)
  // A tenant key's explicit table allowlist names the table on purpose.
  const extra = !ctx.actorId && type === 'data_table' && ctx.resourceScopes?.table_ids?.length ? new Set(ctx.resourceScopes.table_ids) : undefined
  return deniedFromGrants(type, grants, who, capability, extra)
}

/**
 * A scoped person's (Personal builder) ids of `type` with a grant on one of
 * `columns` (plus their own); null when the context is not scoped. For rules
 * finer than a capability — e.g. reading a form's submissions needs View, not
 * Submit alone.
 */
export async function scopeAllowedIdsWith(ctx: ServiceContext, type: ScopedAssetType, columns: ReadonlyArray<'can_view' | 'can_edit' | 'can_delete' | 'can_execute'>): Promise<Set<string> | null> {
  if (bypassesGrants(ctx) || !(await assetScopeOf(ctx)).scoped) return null
  const [grants, who, owned] = await Promise.all([grantsFor(ctx, type), principalFor(ctx), ownedFor(ctx, type)])
  return scopeAllowedIds({ owned, grants, names: (g) => grantNames(g, who), columns })
}

/** May the context use this object for `capability` (grants and asset scope — the role permission is the caller's check)? */
export async function canAccessObject(ctx: ServiceContext, type: AccessObjectType, id: string | null | undefined, capability: ObjectCapability = 'view'): Promise<boolean> {
  if (!id) return true
  const denied = await deniedObjectIds(ctx, type, capability)
  if (!denied.has(String(id))) return true
  // Scoped: an object this request created isn't in the cached owned list yet.
  if (isScopeDeniedSet(denied) && isScopedAssetType(type) && ctx.actorId) {
    return ownsObject(await grantReadDb(ctx), ctx.tenantId, type, String(id), ctx.actorId)
  }
  return false
}

const VERB: Record<ObjectCapability, string> = { view: 'see', edit: 'change', delete: 'delete', execute: 'run' }

/**
 * Throw unless the context may use the object: not_found when it may not
 * even see it (restricted objects are trimmed, so their existence isn't
 * revealed), forbidden when it may see it but lacks the capability.
 */
export async function requireObjectAccess(ctx: ServiceContext, type: AccessObjectType, id: string | null | undefined, capability: ObjectCapability = 'view'): Promise<void> {
  if (!id || bypassesGrants(ctx)) return
  const label = OBJECT_PERMISSION_META[type].label
  if (!(await canAccessObject(ctx, type, id, 'view'))) throw ServiceError.notFound(`${label} not found`)
  if (capability !== 'view' && !(await canAccessObject(ctx, type, id, capability))) {
    throw ServiceError.forbidden(`Forbidden: this ${label.toLowerCase()} is restricted, and you don't have a grant to ${VERB[capability]} it. Ask its owner or an admin.`)
  }
}

/** The rows the context may use (security trimming of lists, counts and search results). */
export async function filterAccessibleObjects<T>(ctx: ServiceContext, type: AccessObjectType, rows: readonly T[], capability: ObjectCapability = 'view', idOf: (row: T) => unknown = (row) => (row as any)?.id): Promise<T[]> {
  if (!rows.length) return [...rows]
  const denied = await deniedObjectIds(ctx, type, capability)
  if (!denied.size) return [...rows]
  return rows.filter((row) => !denied.has(String(idOf(row) ?? '')))
}

/** Ids of the list the context may use (convenience over filterAccessibleObjects). */
export async function filterAccessibleIds(ctx: ServiceContext, type: AccessObjectType, ids: readonly string[], capability: ObjectCapability = 'view'): Promise<string[]> {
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

/** A person's asset scope in a workspace (no request context): their roles there. */
const userScopeCache = new Map<string, { scope: AssetScopeInfo; at: number }>()
const USER_SCOPE_TTL_MS = 30_000

export async function assetScopeForUser(db: AnySupabaseClient, tenantId: string, userId: string | null | undefined, permissions?: Set<string> | null): Promise<AssetScopeInfo> {
  if (!userId || !UUID.test(userId)) return NOT_SCOPED
  const key = `${tenantId}:${userId}`
  const hit = userScopeCache.get(key)
  if (hit && Date.now() - hit.at < USER_SCOPE_TTL_MS) return hit.scope
  if (!(await tenantHasScopedRoles(db, tenantId))) return NOT_SCOPED
  const perms = permissions !== undefined ? permissions : await memberPermissions(db, tenantId, userId)
  const { data, error } = await (db as any).from('user_roles').select('role_id').eq('tenant_id', tenantId).eq('user_id', userId)
  if (error) throw new ServiceError('internal', 'Failed to load the role scope')
  const scope = await loadAssetScope(db, tenantId, ((data ?? []) as any[]).map((r) => String(r.role_id)), perms)
  if (userScopeCache.size > 2000) userScopeCache.clear()
  userScopeCache.set(key, { scope, at: Date.now() })
  return scope
}

/** Forget cached scopes (role writes in this process, tests; otherwise the 30 s caches expire on their own). */
export function clearAssetScopeCache(): void {
  userScopeCache.clear()
  tenantScopeCache.clear()
}

/**
 * Check for a known person (db reads done here): their asset scope first
 * (Personal builder: own or granted only), then the object's grants
 * (bypass when they hold team.change_roles).
 */
export async function userMayAccess(db: AnySupabaseClient, tenantId: string, userId: string | null | undefined, type: AccessObjectType, objectId: string, capability: ObjectCapability = 'view', known?: { permissions?: Set<string> | null }): Promise<{ ok: boolean; reason?: 'no_person' | 'not_member' | 'no_grant' }> {
  if (!objectId) return { ok: true }
  if (isScopedAssetType(type) && userId && UUID.test(userId)) {
    const perms = known?.permissions !== undefined ? known.permissions : await memberPermissions(db, tenantId, userId)
    const scope = perms ? await assetScopeForUser(db, tenantId, userId, perms) : NOT_SCOPED
    if (scope.scoped) {
      if (await ownsObject(db, tenantId, type, objectId, userId)) return { ok: true }
      const [grants, who] = await Promise.all([loadGrants(db, tenantId, type, [objectId]), loadPrincipal(db, tenantId, userId)])
      const allowed = scopeAllowedIds({ owned: [], grants, names: (g) => grantNames(g, who), columns: capabilityColumns(type, capability) })
      return allowed.has(objectId) ? { ok: true } : { ok: false, reason: 'no_grant' }
    }
    known = { permissions: perms }
  }
  if (!isEnforcedObjectType(type)) return { ok: true }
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
  type: AccessObjectType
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
 * The person a workflow run acts as (the publisher of the running version;
 * the tester for test runs and drafts) — who vouches for what the run reads.
 * Agent parameters that reference data are read with this person's access.
 */
export function workflowRunActor(db: AnySupabaseClient, tenantId: string, runId: string | null | undefined, isTest: boolean, testerId?: string | null): Promise<{ userId: string | null; who: string }> {
  return runActor(db, tenantId, runId, isTest, testerId)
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
  const grants = isEnforcedObjectType(input.type) ? await loadGrants(input.db, input.tenantId, input.type, [String(input.objectId)]) : []
  const actor = await runActor(input.db, input.tenantId, input.runId, input.isTest, input.testerId)
  // No grants on the object: only a Personal builder's run can still be refused (their scope).
  if (!grants.length && !(isScopedAssetType(input.type) && (await assetScopeForUser(input.db, input.tenantId, actor.userId).catch(() => NOT_SCOPED)).scoped)) return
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
export async function delegatedMayUse(ctx: ServiceContext, db: AnySupabaseClient, type: AccessObjectType, objectId: string | null | undefined, capability: ObjectCapability, authorIds: ReadonlyArray<string | null | undefined>): Promise<boolean> {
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
export async function deniedObjectIdsForUser(db: AnySupabaseClient, tenantId: string, userId: string | null | undefined, type: AccessObjectType, capability: ObjectCapability = 'view'): Promise<Set<string>> {
  const none: GrantPrincipal = { userId: null, roleIds: new Set(), teamIds: new Set() }
  const perms = userId ? await memberPermissions(db, tenantId, userId) : null
  if (userId && perms && isScopedAssetType(type) && (await assetScopeForUser(db, tenantId, userId, perms)).scoped) {
    const [grants, who, owned] = await Promise.all([loadGrants(db, tenantId, type), loadPrincipal(db, tenantId, userId), loadOwnedIds(db, tenantId, type, userId)])
    return new ScopeDeniedSet(scopeAllowedIds({ owned, grants, names: (g) => grantNames(g, who), columns: capabilityColumns(type, capability) }))
  }
  if (!isEnforcedObjectType(type)) return new Set()
  const grants = await loadGrants(db, tenantId, type)
  if (!grants.length) return new Set()
  if (!userId || !perms) return deniedFromGrants(type, grants, none, capability)
  if (perms.has(GRANT_BYPASS_PERMISSION)) return new Set()
  return deniedFromGrants(type, grants, await loadPrincipal(db, tenantId, userId), capability)
}
