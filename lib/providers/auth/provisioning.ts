import { getServiceDb, type ServiceDb } from '@/lib/providers/db'
import type { AuthDb } from './builtin/db'
import { writeAudit } from '@/lib/audit-log'

/**
 * Account provisioning shared by every auth provider.
 *
 *  - onUserCreated: what the Supabase trigger on_auth_user_created does
 *    (personal workspace + public.users row + home membership), through the
 *    same idempotent database function public.provision_auth_user (migration
 *    20261106000000). Supabase Auth keeps its trigger; built-in / OIDC / SAML
 *    accounts call this. A user that already has a profile is left alone, so
 *    the two paths can't double-create.
 *  - checkInvitation / joinInvitedTenant / applyOrgOnSignIn: the invitation
 *    and organisation checks the login flow and the SSO callbacks ran in
 *    /api/auth/verify-tenant and /auth/callback,
 *    unchanged, now callable server-side with a verified user.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- service-role rows, as at the original call sites */

export async function onUserCreated(
  db: AuthDb,
  user: { id: string; email: string; displayName?: string | null; provider?: 'email' | 'google' | 'azure_ad' | 'saml' },
  options: { homeTenantId?: string | null } = {},
): Promise<boolean> {
  // Brought in by an organisation (SSO defaultOrg, a pending directory entry): the account is created in that
  // workspace, without a personal one (provision_auth_user_in, migration 20270114400000; older databases
  // without it keep the personal workspace and the caller moves the account's home).
  if (options.homeTenantId) {
    const { rows: has } = await db.query<{ ok: boolean }>(
      "SELECT to_regprocedure('public.provision_auth_user_in(uuid,text,text,text,uuid)') IS NOT NULL AS ok",
    )
    if (has[0]?.ok) {
      const { rows } = await db.query<{ created: boolean }>(
        'SELECT public.provision_auth_user_in($1, $2, $3, $4, $5) AS created',
        [user.id, user.email.toLowerCase(), user.displayName ?? null, user.provider ?? 'email', options.homeTenantId],
      )
      return Boolean(rows[0]?.created)
    }
  }
  const { rows } = await db.query<{ created: boolean }>(
    'SELECT public.provision_auth_user($1, $2, $3, $4) AS created',
    [user.id, user.email.toLowerCase(), user.displayName ?? null, user.provider ?? 'email'],
  )
  return Boolean(rows[0]?.created)
}

export interface InvitationCheck {
  ok: boolean
  status: number
  error?: string
  tenantId?: string
  tenantName?: string
  inviteToken?: string | null
  role?: string
  hasExistingAccess?: boolean
  existingUserId?: string | null
}

/** An organisation by slug, ignoring suspended (soft-deleted) workspaces. */
async function activeTenantBySlug(service: ServiceDb, slug: string): Promise<{ id: string; name: string | null } | null> {
  const { data } = await (service as any).from('tenants').select('id, name')
    .eq('slug', slug.toLowerCase()).is('deleted_at', null).maybeSingle()
  return data ? { id: String(data.id), name: data.name ?? null } : null
}

export interface PendingInvitation { id: string; token: string | null; role: string; expires_at: string | null }

/**
 * The invitation that lets `email` into `tenantId` now: unaccepted and
 * unexpired (with `token`, that exact invitation; otherwise the newest).
 * Accepted or expired invitations never let anyone in.
 */
export async function pendingInvitationOf(service: ServiceDb, email: string, tenantId: string, token?: string | null): Promise<PendingInvitation | null> {
  let query = (service as any).from('invitations').select('id, token, role, expires_at, created_at')
    .eq('email', email.toLowerCase()).eq('tenant_id', tenantId).is('accepted_at', null)
  if (token) query = query.eq('token', token)
  const { data } = await query
  const now = Date.now()
  const live = ((data ?? []) as Array<PendingInvitation & { created_at?: string | null }>)
    .filter((inv) => !inv.expires_at || new Date(inv.expires_at).getTime() > now)
    .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
  const inv = live[0]
  return inv ? { id: String(inv.id), token: inv.token ?? null, role: String(inv.role ?? 'viewer'), expires_at: inv.expires_at ?? null } : null
}

/** Does `email` have an invitation to (or existing access in) organisation `slug`? */
export async function checkInvitation(slug: string, email: string, service: ServiceDb = getServiceDb()): Promise<InvitationCheck> {
  const supabase = service as any
  const address = email.toLowerCase()
  const tenant = await activeTenantBySlug(service, slug)
  if (!tenant) return { ok: false, status: 404, error: 'Organisation not found or access denied.' }

  const invitation = await pendingInvitationOf(service, address, tenant.id)
  const { data: existingUser } = await supabase.from('users').select('id').eq('email', address).maybeSingle()
  const hasExistingAccess = existingUser ? (await tenantAccessOf(service, String(existingUser.id), address, tenant.id)).hasAccess : false

  if (!invitation && !hasExistingAccess) {
    const { data: latest } = await supabase.from('invitations').select('accepted_at, expires_at')
      .eq('email', address).eq('tenant_id', tenant.id).order('created_at', { ascending: false }).limit(1).maybeSingle()
    if (latest && !latest.accepted_at && latest.expires_at && new Date(latest.expires_at) < new Date()) {
      return { ok: false, status: 403, error: 'Your invitation has expired. Ask an admin to resend it.' }
    }
    return { ok: false, status: 403, error: 'No invitation found. Ask an admin to invite you.' }
  }
  return {
    ok: true,
    status: 200,
    tenantId: tenant.id,
    tenantName: tenant.name ?? undefined,
    inviteToken: invitation?.token ?? null,
    role: invitation?.role ?? 'viewer',
    hasExistingAccess,
    existingUserId: existingUser?.id ?? null,
  }
}

/** True when an unused invitation `token` was issued to `email` (proves the address). */
export async function inviteTokenMatches(token: string | null | undefined, email: string, service: ServiceDb = getServiceDb()): Promise<boolean> {
  if (!token) return false
  const { data } = await (service as any)
    .from('invitations')
    .select('id, expires_at, accepted_at')
    .eq('token', token)
    .eq('email', email.toLowerCase())
    .maybeSingle()
  return Boolean(data && !data.accepted_at && (!data.expires_at || new Date(data.expires_at) >= new Date()))
}

/** Shown when a directory-created account tries to join another workspace on an invitation without its link. */
export const INVITE_LINK_REQUIRED_MESSAGE =
  'Your account was set up by another organisation\'s directory. Open the invitation link from your email to join this workspace.'

/**
 * True when another workspace's directory created or vouches for the account
 * (a directory_links user row, or a reconciled SCIM user, in a workspace other
 * than `tenantId`). Such accounts are email-confirmed by the directory, which
 * only speaks for its own workspace: they join a DIFFERENT workspace on an
 * invitation only with the invitation's token (the link from the email), not
 * by the address alone. End users cannot write either table (migration
 * 20270202100000 for directory_links; scim_resources is service-role only).
 * A failed lookup counts as true (the token path still works).
 */
export async function isDirectoryAccountElsewhere(userId: string, tenantId: string, service: ServiceDb = getServiceDb()): Promise<boolean> {
  const db = service as any
  try {
    const [links, scim] = await Promise.all([
      db.from('directory_links').select('id').eq('object_type', 'user').eq('local_id', userId).neq('tenant_id', tenantId).limit(1),
      db.from('scim_resources').select('id').eq('resource_type', 'User').eq('local_id', userId).neq('tenant_id', tenantId).limit(1),
    ])
    if (links.error || scim.error) return true
    return Boolean((links.data ?? []).length || (scim.data ?? []).length)
  } catch {
    return true
  }
}

/** Audit a refused invitation join in the workspace that was to be joined (as LDAP refusals are). */
async function auditInviteLinkRefusal(service: ServiceDb, tenantId: string, userId: string, email: string | null, via: string): Promise<void> {
  await writeAudit({
    supabase: service as any, tenantId, actorId: null,
    objectType: 'member', objectId: userId, action: 'grant',
    summary: `Invitation join refused for ${email ?? userId}: the account belongs to another organisation's directory and the invitation link was not used`,
    metadata: { refused: true, reason: 'directory_account_without_invite_token', via },
  }).catch(() => undefined)
}

/**
 * Whether a user may enter a workspace: an active membership (or, without a
 * deactivated membership, a home / current / role link), or an unaccepted,
 * unexpired invitation. See mayJoinOnInvitation, which every join path uses.
 */
export async function tenantAccessOf(service: ServiceDb, userId: string, email: string | null, tenantId: string): Promise<{ hasAccess: boolean; hasPendingInvite: boolean; isMember: boolean }> {
  const db = service as any
  const [directMember, currentTenant, hasRole, membership, pendingInvite] = await Promise.all([
    db.from('users').select('id').eq('id', userId).eq('tenant_id', tenantId).maybeSingle(),
    db.from('users').select('id').eq('id', userId).eq('current_tenant_id', tenantId).maybeSingle(),
    db.from('user_roles').select('id').eq('user_id', userId).eq('tenant_id', tenantId).limit(1).maybeSingle(),
    db.from('user_memberships').select('id, is_active').eq('user_id', userId).eq('tenant_id', tenantId).limit(1).maybeSingle(),
    email ? pendingInvitationOf(service, email, tenantId) : Promise.resolve(null),
  ])
  // Only an unaccepted, unexpired invitation lets someone in: an accepted one
  // (or a stale users.tenant_id / current_tenant_id) must not undo a
  // deactivation — a deactivated member would otherwise restore their own
  // access and invited role by calling /api/auth/verify-tenant.
  const hasPendingInvite = Boolean(pendingInvite)
  const deactivated = membership.data?.is_active === false
  const hasAccess = membership.data?.is_active === true
    || (!deactivated && !!(directMember.data || currentTenant.data || hasRole.data))
  const isMember = hasAccess || hasPendingInvite
  return { hasAccess, hasPendingInvite, isMember }
}

export type JoinDecision =
  | { allowed: true; hasAccess: true; invitation: null }
  | { allowed: true; hasAccess: false; invitation: PendingInvitation }
  | { allowed: false; hasAccess: false; invitation: null }

/**
 * THE predicate for entering a workspace by any sign-in path (password
 * sign-in with an organisation, /api/auth/verify-tenant, /auth/callback?org=,
 * the OIDC / SAML flow, built-in email confirmation): an existing active
 * membership (tenantAccessOf), or else an unaccepted, unexpired invitation
 * for the verified address (with `inviteToken`, that one is preferred). A
 * deactivated member, or someone holding only an accepted or expired
 * invitation, is refused. Every path goes through joinInvitedTenant, which
 * asks this.
 */
export async function mayJoinOnInvitation(
  service: ServiceDb,
  user: { id: string; email?: string | null },
  tenantId: string,
  inviteToken?: string | null,
): Promise<JoinDecision & { tokenMatched: boolean }> {
  const email = user.email?.toLowerCase() ?? null
  const access = await tenantAccessOf(service, user.id, email, tenantId)
  if (access.hasAccess) return { allowed: true, hasAccess: true, invitation: null, tokenMatched: false }
  if (!email || !access.hasPendingInvite) return { allowed: false, hasAccess: false, invitation: null, tokenMatched: false }
  const byToken = inviteToken ? await pendingInvitationOf(service, email, tenantId, inviteToken) : null
  const invitation = byToken ?? await pendingInvitationOf(service, email, tenantId)
  if (!invitation) return { allowed: false, hasAccess: false, invitation: null, tokenMatched: false }
  return { allowed: true, hasAccess: false, invitation, tokenMatched: Boolean(byToken) }
}

/**
 * The organisation slug of a VERIFIED user who is an active member of exactly
 * one live workspace, else null. Lets sign-in work without the organisation
 * field, and the confirmation landing name the workspace. Never call it with
 * an id taken from request input: it would tell a stranger the slug.
 */
export async function soleOrgSlug(userId: string, service: ServiceDb = getServiceDb()): Promise<string | null> {
  const db = service as any // eslint-disable-line @typescript-eslint/no-explicit-any
  const { data: memberships, error } = await db.from('user_memberships').select('tenant_id').eq('user_id', userId).eq('is_active', true).limit(3)
  if (error || !Array.isArray(memberships) || memberships.length === 0) return null
  const ids = [...new Set(memberships.map((m: { tenant_id: string }) => m.tenant_id))]
  const { data: tenants } = await db.from('tenants').select('slug').in('id', ids).is('deleted_at', null).limit(3)
  return Array.isArray(tenants) && tenants.length === 1 && typeof tenants[0]?.slug === 'string' ? tenants[0].slug : null
}

const NO_ACCESS_MESSAGE = 'Organisation not found, or you don\'t have access to it.'

/**
 * After a password sign-in that named an organisation: enter it. A member is
 * switched into it (their home workspace is left as it is); someone with a
 * pending invitation joins it. Anyone else is refused, so signing in on one
 * organisation's login never lands in another workspace.
 */
export async function enterOrgOnPasswordSignIn(
  user: { id: string; email?: string | null },
  slug: string,
  inviteToken: string | null | undefined,
  options: { requireInviteToken?: boolean } = {},
  service: ServiceDb = getServiceDb(),
): Promise<{ ok: true; tenantId: string } | { ok: false; error: string }> {
  const joined = await joinInvitedTenant(user, slug, inviteToken, service, options)
  if (joined.ok && joined.tenantId) return { ok: true, tenantId: joined.tenantId }
  if (joined.code === 'not_found' || joined.code === 'no_access') return { ok: false, error: NO_ACCESS_MESSAGE }
  return { ok: false, error: joined.error ?? 'Open the invitation link from your email to join this organisation.' }
}

export type JoinRefusal = 'not_found' | 'no_access' | 'invite_token_required' | 'invite_link_required' | 'error'

/** True when the user's home workspace is live and they are an active member there (then an invitation join doesn't move it). */
async function hasLiveHome(service: ServiceDb, userId: string, homeTenantId: string | null | undefined, joiningTenantId: string): Promise<boolean> {
  if (!homeTenantId || homeTenantId === joiningTenantId) return false
  const db = service as any
  const [{ data: home }, { data: membership }] = await Promise.all([
    db.from('tenants').select('id').eq('id', homeTenantId).is('deleted_at', null).maybeSingle(),
    db.from('user_memberships').select('is_active').eq('user_id', userId).eq('tenant_id', homeTenantId).maybeSingle(),
  ])
  return Boolean(home) && membership?.is_active === true
}

/**
 * Join the verified user to organisation `slug` when they are a member or
 * invited. Identity comes from the verified session / provider — never from
 * request input. Access is decided by mayJoinOnInvitation only:
 *  - an existing member is only switched into the workspace (current_tenant_id):
 *    their role, membership role label and home workspace are left alone;
 *  - someone with a pending invitation joins with the invited role; the
 *    invitation is marked accepted (single use), and their home workspace
 *    moves only when they have no live one;
 *  - anyone else (deactivated member, expired / accepted invitation only) is refused.
 */
export async function joinInvitedTenant(
  user: { id: string; email?: string | null },
  slug: string,
  inviteToken: string | null | undefined,
  service: ServiceDb = getServiceDb(),
  options: {
    /**
     * The session does not prove the user owns their email (Supabase with
     * email confirmations off hands out a session at sign-up): joining on an
     * invitation alone then needs the invitation's own token — otherwise
     * anyone who knew an invited address (and the org slug) could sign up
     * with it first and take the invited seat and role.
     */
    requireInviteToken?: boolean
    /** Where the join came from, for the refusal audit ('join' or 'sso'). */
    via?: string
    /** Display name for a profile created here (SSO: the provider's full name). */
    displayName?: string | null
  } = {},
): Promise<{ ok: boolean; status: number; error?: string; tenantId?: string; code?: JoinRefusal }> {
  const supabase = service as any
  const userId = user.id
  const email = user.email?.toLowerCase() ?? null

  const tenant = await activeTenantBySlug(service, slug)
  if (!tenant) return { ok: false, status: 404, code: 'not_found', error: 'Organisation not found or access denied.' }

  const decision = await mayJoinOnInvitation(service, user, tenant.id, inviteToken)
  if (!decision.allowed) return { ok: false, status: 403, code: 'no_access', error: 'Access denied. Ask an admin to invite you.' }

  if (decision.hasAccess) {
    // Already a member: switch into the workspace only (pen test F-11) —
    // never a new role, a relabelled membership or a moved home.
    const { error } = await supabase.from('users').update({ current_tenant_id: tenant.id }).eq('id', userId)
    if (error) return { ok: false, status: 500, code: 'error', error: 'Could not open that organisation. Please try again.' }
    return { ok: true, status: 200, tenantId: tenant.id }
  }

  const invitation = decision.invitation
  if (options.requireInviteToken && !decision.tokenMatched) {
    return { ok: false, status: 403, code: 'invite_token_required', error: 'Open the invitation link from your email to join this workspace.' }
  }
  // Another workspace's directory account: the invitation token, not the address alone.
  if (!decision.tokenMatched && await isDirectoryAccountElsewhere(userId, tenant.id, service)) {
    await auditInviteLinkRefusal(service, tenant.id, userId, email, options.via ?? 'join')
    return { ok: false, status: 403, code: 'invite_link_required', error: INVITE_LINK_REQUIRED_MESSAGE }
  }

  // The invitation is used now: accepted, so it can't be replayed (and the
  // others to this address here are superseded).
  const acceptedAt = new Date().toISOString()
  await supabase.from('invitations').update({ accepted_at: acceptedAt }).eq('id', invitation.id).is('accepted_at', null)
  await supabase.from('invitations').update({ accepted_at: acceptedAt })
    .eq('email', email).eq('tenant_id', tenant.id).is('accepted_at', null)

  const { data: existingProfile } = await supabase.from('users').select('id, tenant_id').eq('id', userId).maybeSingle()
  if (!existingProfile) {
    await supabase.from('users').insert({
      id: userId,
      email: email ?? '',
      display_name: options.displayName || email?.split('@')[0] || 'New User',
      tenant_id: tenant.id,
      current_tenant_id: tenant.id,
      role: 'viewer',
    })
  } else if (await hasLiveHome(service, userId, existingProfile.tenant_id, tenant.id)) {
    await supabase.from('users').update({ current_tenant_id: tenant.id }).eq('id', userId)
  } else {
    await supabase.from('users').update({ tenant_id: tenant.id, current_tenant_id: tenant.id }).eq('id', userId)
  }

  const invitedRoleSlug = invitation.role || 'viewer'
  const { data: assignedRole } = await supabase.from('roles').select('id')
    .eq('tenant_id', tenant.id).eq('slug', invitedRoleSlug).eq('is_system', true).maybeSingle()
  if (assignedRole) {
    const { data: existingAssignment } = await supabase.from('user_roles').select('id')
      .eq('tenant_id', tenant.id).eq('user_id', userId).limit(1).maybeSingle()
    if (!existingAssignment) {
      await supabase.from('user_roles').insert({ tenant_id: tenant.id, user_id: userId, role_id: assignedRole.id })
    }
  }
  // The membership row: what access checks, the people list and the org chart read.
  const membershipError = await ensureActiveMembership(supabase, userId, tenant.id, invitedRoleSlug)
  if (membershipError) return { ok: false, status: 500, code: 'error', tenantId: tenant.id, error: 'Joined, but the workspace membership could not be saved. Try signing in again.' }
  return { ok: true, status: 200, tenantId: tenant.id }
}

/**
 * After an OAuth / SSO sign-in that named an organisation (`?org=`): a thin
 * wrapper over joinInvitedTenant (same access rule as every other path —
 * mayJoinOnInvitation). 'no_invite' when they have neither access nor a
 * pending invitation (the caller sends them back to the login page). SSO
 * carries no invitation token. An unknown organisation, or a lookup failure,
 * doesn't block the sign-in (the user just isn't switched anywhere).
 */
export async function applyOrgOnSignIn(
  user: { id: string; email?: string | null; user_metadata?: Record<string, unknown> },
  orgSlug: string,
  service: ServiceDb = getServiceDb(),
): Promise<'ok' | 'no_invite' | 'invite_link_required'> {
  try {
    const joined = await joinInvitedTenant(user, orgSlug, null, service, {
      via: 'sso',
      displayName: (user.user_metadata?.full_name as string | undefined) ?? null,
    })
    if (joined.ok) return 'ok'
    if (joined.code === 'no_access') return 'no_invite'
    if (joined.code === 'invite_link_required') return 'invite_link_required'
    return 'ok'
  } catch {
    // Best effort — don't block login (nothing was granted).
    return 'ok'
  }
}
/**
 * Give `userId` a role in the tenant `slug` (SSO JIT provisioning and
 * group → role mapping): active membership and exactly one system role
 * assignment (`replace` swaps an existing one); `setHome` also makes it the
 * user's home and current workspace.
 */
const MEMBERSHIP_ROLES = new Set(['owner', 'admin', 'manager', 'member', 'viewer'])

/**
 * An active membership of `userId` in the workspace (inserted, or a
 * deactivated one reactivated). Returns the error message, or null.
 */
export async function ensureActiveMembership(db: any, userId: string, tenantId: string, roleSlug: string): Promise<string | null> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const role = MEMBERSHIP_ROLES.has(roleSlug) ? roleSlug : 'member'
  const { error } = await db.from('user_memberships')
    .upsert({ user_id: userId, tenant_id: tenantId, role, is_active: true }, { onConflict: 'user_id,tenant_id' })
  if (!error) return null
  const { error: insertError } = await db.from('user_memberships').insert({ user_id: userId, tenant_id: tenantId, role, is_active: true })
  if (!insertError) return null
  const { error: updateError } = await db.from('user_memberships').update({ is_active: true }).eq('user_id', userId).eq('tenant_id', tenantId)
  if (updateError) console.error('[auth] membership write failed:', updateError.message)
  return updateError ? updateError.message : null
}

export async function grantTenantRole(
  userId: string,
  slug: string,
  roleSlug: string,
  { replace = false, setHome = false, service = getServiceDb() }: { replace?: boolean; setHome?: boolean; service?: ServiceDb } = {},
): Promise<boolean> {
  const db = service as any
  const { data: tenant } = await db.from('tenants').select('id').eq('slug', slug.toLowerCase()).is('deleted_at', null).maybeSingle()
  if (!tenant) return false
  const { data: role } = await db.from('roles').select('id')
    .eq('tenant_id', tenant.id).eq('slug', roleSlug).eq('is_system', true).maybeSingle()
  if (!role) return false

  const { error: upsertErr } = await db.from('user_memberships')
    .upsert({ user_id: userId, tenant_id: tenant.id, is_active: true }, { onConflict: 'user_id,tenant_id' })
  if (upsertErr) {
    await db.from('user_memberships').insert({ user_id: userId, tenant_id: tenant.id, is_active: true }).then(() => {}, () => {})
  }

  const { data: existing } = await db.from('user_roles').select('id, role_id').eq('tenant_id', tenant.id).eq('user_id', userId)
  const rows = (existing ?? []) as Array<{ id: string; role_id: string }>
  if (rows.length === 0) {
    await db.from('user_roles').insert({ tenant_id: tenant.id, user_id: userId, role_id: role.id })
  } else if (replace && !rows.some((r) => r.role_id === role.id)) {
    await db.from('user_roles').delete().eq('tenant_id', tenant.id).eq('user_id', userId)
    await db.from('user_roles').insert({ tenant_id: tenant.id, user_id: userId, role_id: role.id })
  }
  // A freshly provisioned account lands in this workspace instead of its personal one.
  if (setHome) await db.from('users').update({ tenant_id: tenant.id, current_tenant_id: tenant.id }).eq('id', userId).then(() => {}, () => {})
  return true
}
