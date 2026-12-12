/**
 * Teams and team membership. Shared by /api/v1/teams, the MCP teams_* tools
 * and the team server actions.
 *
 * Permissions match the team UI: viewing needs team.view_members, creating /
 * renaming a team and adding members needs team.invite, deleting a team and
 * removing members needs team.remove. `user_teams` has no tenant column, so
 * both the team and the user are checked against the tenant before any
 * membership change.
 *
 * Teams kept by a directory source of an extension (teams.source, e.g. a
 * SharePoint group) are read-only here: their name, description and members
 * come from the source (lib/directory-sync/sources.ts); renaming, deleting
 * and member changes answer 409 `source_managed`. Lead, colour, kind, org
 * unit and parent stay editable (UserTasks-only attributes).
 *
 * Every team says where it comes from (`origin`, `origin_label`,
 * `external_id`; lib/teams/origin.ts): Internal, or the directory that keeps
 * it (Active Directory, Entra ID, Okta, Google, SCIM, SharePoint …). The list
 * filters on it (`origin`) and on the name (`search`).
 */

import { hasPerm, requirePerm, ServiceError, type ServiceContext } from './context'
import { audit, dbError } from './_shared'
import { escapeLikePattern } from '@/lib/utils'
import { deriveTeamOrigin, isTeamOrigin, TEAM_ORIGIN_LABELS, TEAM_ORIGINS, type TeamOrigin } from '@/lib/teams/origin'

/* eslint-disable @typescript-eslint/no-explicit-any -- teams/user_teams rows */

const TEAM_COLUMNS = 'id, name, description, parent_id, lead_user_id, org_unit_id, colour, kind, created_at, updated_at'
/** Directory-source columns (migration 20270113100000) and the team's origin (20270116050000); read only when present. */
const SOURCE_COLUMNS = ', source, source_label'
const ORIGIN_COLUMNS = ', origin, external_id'

function missingColumns(error: { code?: string; message?: string } | null | undefined): boolean {
  return Boolean(error && (error.code === '42703' || error.code === 'PGRST204' || /(source(_label)?|origin|external_id).*(does not exist|could not find)|column .*(source|origin|external_id)/i.test(error.message ?? '')))
}

/**
 * Run a teams select with the source and origin columns, or without the ones
 * the database does not have yet (before 20270116050000, then before
 * 20270113100000). `withOrigin` says whether teams.origin was read (filters
 * on it are only possible then).
 */
async function selectTeams(run: (columns: string, withOrigin: boolean) => PromiseLike<{ data: any; error: any }>, columns: string): Promise<{ data: any; error: any; withOrigin: boolean }> {
  const full = await run(`${columns}${SOURCE_COLUMNS}${ORIGIN_COLUMNS}`, true)
  if (!missingColumns(full.error)) return { ...full, withOrigin: true }
  const sourced = await run(`${columns}${SOURCE_COLUMNS}`, false)
  if (!missingColumns(sourced.error)) return { ...sourced, withOrigin: false }
  return { ...(await run(columns, false)), withOrigin: false }
}

/** origin + origin_label on a team row (derived from teams.source before 20270116050000). */
export function withOrigin<T extends Record<string, any>>(team: T): T & { origin: TeamOrigin; origin_label: string; external_id: string | null } {
  const origin = deriveTeamOrigin(team)
  return { ...team, origin, origin_label: TEAM_ORIGIN_LABELS[origin], external_id: team.external_id ?? null }
}

/** Escape LIKE wildcards; `%…%` contains-pattern of a search term (null when empty). */
export function containsPattern(search: string | null | undefined): string | null {
  const term = String(search ?? '').trim().slice(0, 200)
  return term ? `%${escapeLikePattern(term)}%` : null
}

function assertNotSourceManaged(team: Record<string, any>, what: string) {
  if (!team.source) return
  throw new ServiceError('conflict', `"${team.name}" comes from ${team.source_label ?? 'a directory source'} and is read-only in UserTasks: ${what} it there`, { details: { code: 'source_managed', source: team.source } })
}

export interface TeamInput {
  name: string
  description?: string | null
  parent_id?: string | null
  /** Team lead (an active member of the workspace). */
  lead_user_id?: string | null
  /** Org unit the team belongs to. */
  org_unit_id?: string | null
  /** Hex colour like #3366FF. */
  colour?: string | null
  /** 'team' (default), 'squad', 'guild' or any custom kind. */
  kind?: string | null
}

export type TeamUpdateInput = Partial<TeamInput>

function cleanName(raw: unknown): string {
  const name = String(raw ?? '').trim()
  if (!name) throw ServiceError.validation('Team name is required')
  if (name.length > 200) throw ServiceError.validation('Team name too long (max 200 characters)')
  return name
}

async function loadTeam(ctx: ServiceContext, teamId: string, select = TEAM_COLUMNS) {
  const { data, error } = await selectTeams((columns) => (ctx.supabase as any).from('teams')
    .select(columns).eq('id', teamId).eq('tenant_id', ctx.tenantId).maybeSingle(), select)
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Team not found')
  return data as Record<string, any>
}

async function checkLead(ctx: ServiceContext, userId: string | null | undefined) {
  if (!userId) return null
  const { data, error } = await (ctx.supabase as any).from('user_memberships')
    .select('user_id, is_active').eq('tenant_id', ctx.tenantId).eq('user_id', userId).maybeSingle()
  if (error) throw dbError(error)
  if (!data || data.is_active === false) throw ServiceError.validation('The team lead must be an active member of this workspace')
  return userId
}

async function checkOrgUnit(ctx: ServiceContext, unitId: string | null | undefined) {
  if (!unitId) return null
  const { data, error } = await (ctx.supabase as any).from('org_units')
    .select('id').eq('id', unitId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.validation('Org unit not found')
  return unitId
}

function cleanColour(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null
  const value = String(raw).trim()
  if (!/^#[0-9A-Fa-f]{6}$/.test(value)) throw ServiceError.validation('Colour must be a hex colour like #3366FF')
  return value.toUpperCase()
}

function cleanKind(raw: unknown): string {
  const kind = String(raw ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  if (!kind) return 'team'
  if (kind.length > 50) throw ServiceError.validation('Team kind too long (max 50 characters)')
  return kind
}

function teamDbError(error: { message?: string } | null, fallback: string): Error {
  const message = error?.message ?? ''
  if (/team_cycle|team_parent_tenant|team_org_unit_tenant/.test(message)) return ServiceError.validation(message.replace(/^.*?: /, ''))
  return dbError(error, fallback)
}

async function checkParent(ctx: ServiceContext, parentId: string | null | undefined, selfId?: string) {
  if (!parentId) return null
  if (parentId === selfId) throw ServiceError.validation('A team cannot be its own parent')
  await loadTeam(ctx, parentId, 'id').catch(() => { throw ServiceError.validation('Parent team not found') })
  return parentId
}

export interface ListTeamsOptions {
  /** Name contains (case-insensitive). */
  search?: string | null
  /** Only teams from this origin (internal, active_directory, entra, sharepoint …). */
  origin?: string | null
  /** At most this many teams (default: all). */
  limit?: number | null
}

export function checkOrigin(origin: string | null | undefined): TeamOrigin | null {
  if (origin === undefined || origin === null || origin === '') return null
  if (!isTeamOrigin(origin)) throw ServiceError.validation(`Unknown team origin "${origin}" (one of ${TEAM_ORIGINS.join(', ')})`)
  return origin
}

export async function listTeams(ctx: ServiceContext, options: ListTeamsOptions = {}) {
  requirePerm(ctx, 'team.view_members')
  const origin = checkOrigin(options.origin)
  const pattern = containsPattern(options.search)
  const limit = options.limit ? Math.max(1, Math.min(5000, Math.floor(options.limit))) : null
  const { data, error, withOrigin: originRead } = await selectTeams((columns, filterOrigin) => {
    let query = (ctx.supabase as any).from('teams').select(columns).eq('tenant_id', ctx.tenantId)
    if (pattern) query = query.ilike('name', pattern)
    if (origin && filterOrigin) query = query.eq('origin', origin)
    query = query.order('name')
    return limit && (filterOrigin || !origin) ? query.limit(limit) : query
  }, TEAM_COLUMNS)
  if (error) throw dbError(error)
  let teams = ((data ?? []) as Array<Record<string, any>>).map(withOrigin)
  // Before 20270116050000 the origin is derived, so the filter runs here.
  if (origin && !originRead) teams = teams.filter((t) => t.origin === origin).slice(0, limit ?? undefined)
  const counts = new Map<string, number>()
  if (teams.length) {
    const { data: memberships, error: memberError } = await (ctx.supabase as any).from('user_teams')
      .select('team_id').in('team_id', teams.map((t) => t.id))
    if (memberError) throw dbError(memberError)
    for (const m of memberships ?? []) counts.set(m.team_id, (counts.get(m.team_id) ?? 0) + 1)
  }
  return { teams: teams.map((t) => ({ ...t, member_count: counts.get(t.id) ?? 0 })), total: teams.length }
}

/** A team with its members (id, display name, email, member role). */
export async function getTeam(ctx: ServiceContext, teamId: string) {
  requirePerm(ctx, 'team.view_members')
  const team = await loadTeam(ctx, teamId)
  const { data: memberships, error } = await (ctx.supabase as any).from('user_teams')
    .select('user_id, role, created_at').eq('team_id', teamId)
  if (error) throw dbError(error)
  const ids = (memberships ?? []).map((m: any) => m.user_id)
  const users = new Map<string, any>()
  if (ids.length) {
    const { data, error: userError } = await (ctx.supabase as any).from('users')
      .select('id, display_name, email').in('id', ids).eq('tenant_id', ctx.tenantId)
    if (userError) throw dbError(userError)
    for (const u of data ?? []) users.set(u.id, u)
  }
  const members = (memberships ?? [])
    .filter((m: any) => users.has(m.user_id))
    .map((m: any) => ({ ...users.get(m.user_id), member_role: m.role ?? 'member', added_at: m.created_at ?? null }))
  return { ...withOrigin(team), members, member_count: members.length }
}

export async function createTeam(ctx: ServiceContext, input: TeamInput) {
  requirePerm(ctx, 'team.invite')
  const name = cleanName(input.name)
  const parentId = await checkParent(ctx, input.parent_id)
  const { data, error } = await (ctx.supabase as any).from('teams').insert({
    tenant_id: ctx.tenantId,
    name,
    description: String(input.description ?? '').trim() || null,
    parent_id: parentId,
    lead_user_id: await checkLead(ctx, input.lead_user_id),
    org_unit_id: await checkOrgUnit(ctx, input.org_unit_id),
    colour: cleanColour(input.colour),
    kind: cleanKind(input.kind),
  }).select(TEAM_COLUMNS).single()
  if (error || !data) throw teamDbError(error, 'Failed to create team')
  await audit(ctx, { objectType: 'team', objectId: data.id, action: 'create', summary: `Created team "${name}"` })
  return withOrigin(data as Record<string, any>)
}

export async function updateTeam(ctx: ServiceContext, teamId: string, input: TeamUpdateInput) {
  requirePerm(ctx, 'team.invite')
  const current = await loadTeam(ctx, teamId, 'id, name, description')
  const updates: Record<string, unknown> = {}
  if (input.name !== undefined) updates.name = cleanName(input.name)
  if (input.description !== undefined) updates.description = String(input.description ?? '').trim() || null
  if (current.source) {
    // Source teams: name and description come from the directory (sending them back unchanged is fine).
    if (updates.name !== undefined && updates.name !== current.name) assertNotSourceManaged(current, 'rename')
    if (updates.description !== undefined && (updates.description ?? null) !== (current.description ?? null)) assertNotSourceManaged(current, 'change the description')
    delete updates.name
    delete updates.description
  }
  if (input.parent_id !== undefined) updates.parent_id = await checkParent(ctx, input.parent_id, teamId)
  if (input.lead_user_id !== undefined) updates.lead_user_id = await checkLead(ctx, input.lead_user_id)
  if (input.org_unit_id !== undefined) updates.org_unit_id = await checkOrgUnit(ctx, input.org_unit_id)
  if (input.colour !== undefined) updates.colour = cleanColour(input.colour)
  if (input.kind !== undefined) updates.kind = cleanKind(input.kind)
  if (Object.keys(updates).length === 0) throw ServiceError.validation('No fields to update')
  updates.updated_at = new Date().toISOString()
  const { data, error } = await selectTeams((columns) => (ctx.supabase as any).from('teams')
    .update(updates).eq('id', teamId).eq('tenant_id', ctx.tenantId).select(columns).single(), TEAM_COLUMNS)
  if (error || !data) throw teamDbError(error, 'Failed to update team')
  await audit(ctx, {
    objectType: 'team', objectId: teamId, action: 'update', summary: `Updated team "${data.name}"`,
    metadata: { fields: Object.keys(updates).filter((key) => key !== 'updated_at') },
  })
  return withOrigin(data as Record<string, any>)
}

export async function deleteTeam(ctx: ServiceContext, teamId: string) {
  requirePerm(ctx, 'team.remove')
  const team = await loadTeam(ctx, teamId, 'id, name')
  assertNotSourceManaged(team, 'delete')
  const members = await (ctx.supabase as any).from('user_teams').delete().eq('team_id', teamId)
  if (members.error) throw dbError(members.error)
  const { error } = await (ctx.supabase as any).from('teams').delete().eq('id', teamId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error, 'Failed to delete team')
  await audit(ctx, { objectType: 'team', objectId: teamId, action: 'delete', summary: `Deleted team "${team.name}"` })
  return { deleted: true as const, id: teamId }
}

/**
 * Pen test F-10: may this caller put `userId` in a team? Not themselves —
 * a team carries object grants, task routing and app access, so adding
 * yourself is giving yourself access — unless they may change roles
 * (team.change_roles, admins and owners). The same rule as RLS
 * user_teams_insert (migration 20270217120000). Internal callers (no
 * permission set) are trusted.
 */
export function mayAddToTeam(ctx: ServiceContext, userId: string): boolean {
  if (ctx.permissions === null) return true
  const person = ctx.actorId ?? ctx.credentialOwnerId ?? null
  if (!person || person !== userId) return true
  return hasPerm(ctx, 'team.change_roles')
}

export const SELF_ADD_MESSAGE = 'You can\'t add yourself to a team: ask someone who can change roles'

/** Is `userId` an active member of the caller's workspace (any home workspace)? */
async function isActiveMember(ctx: ServiceContext, userId: string): Promise<boolean> {
  const { data, error } = await (ctx.supabase as any).from('user_memberships')
    .select('user_id').eq('tenant_id', ctx.tenantId).eq('user_id', userId).eq('is_active', true).maybeSingle()
  if (error) throw dbError(error)
  return Boolean(data)
}

/** Add a tenant user to a team. Idempotent (`already_member`). */
export async function addTeamMember(ctx: ServiceContext, teamId: string, userId: string, role = 'member') {
  requirePerm(ctx, 'team.invite')
  const team = await loadTeam(ctx, teamId, 'id, name')
  assertNotSourceManaged(team, 'add members to')
  // Membership, not the home workspace (users.tenant_id): a person who belongs to several workspaces
  // can join this one's teams, and a deactivated member can't (pen test F-10).
  if (!(await isActiveMember(ctx, userId))) throw ServiceError.notFound('User not found')
  if (!mayAddToTeam(ctx, userId)) throw ServiceError.forbidden(SELF_ADD_MESSAGE)
  const memberRole = String(role || 'member').trim().slice(0, 50) || 'member'

  const { data: existing } = await (ctx.supabase as any).from('user_teams')
    .select('id').eq('team_id', teamId).eq('user_id', userId).maybeSingle()
  if (existing) return { added: true, already_member: true, team_id: teamId, user_id: userId }
  const { error } = await (ctx.supabase as any).from('user_teams').insert({ team_id: teamId, user_id: userId, role: memberRole })
  if (error && /unique|duplicate/i.test(error.message ?? '')) return { added: true, already_member: true, team_id: teamId, user_id: userId }
  if (error) throw dbError(error, 'Failed to add team member')
  await audit(ctx, { objectType: 'team', objectId: teamId, action: 'grant', summary: `Added a member to team "${team.name}"`, metadata: { user_id: userId, role: memberRole } })
  return { added: true, already_member: false, team_id: teamId, user_id: userId }
}

export async function removeTeamMember(ctx: ServiceContext, teamId: string, userId: string) {
  requirePerm(ctx, 'team.remove')
  const team = await loadTeam(ctx, teamId, 'id, name')
  assertNotSourceManaged(team, 'remove members from')
  const { data, error } = await (ctx.supabase as any).from('user_teams')
    .delete().eq('team_id', teamId).eq('user_id', userId).select('id')
  if (error) throw dbError(error, 'Failed to remove team member')
  const removed = (data ?? []).length > 0
  if (removed) await audit(ctx, { objectType: 'team', objectId: teamId, action: 'revoke', summary: `Removed a member from team "${team.name}"`, metadata: { user_id: userId } })
  return { removed, team_id: teamId, user_id: userId }
}
