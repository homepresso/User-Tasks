/**
 * Directory consent: may a workspace's directory (SCIM, directory sync) make
 * an EXISTING account a member of this workspace by its email address?
 *
 * Straight away ("grant", as before) when:
 *  - the account's home workspace is this one, or it already has a
 *    membership here (active or not: it was let in before);
 *  - the account belongs to no other (live) workspace: its home workspace
 *    and every active membership are here or deleted — nobody else's person.
 *    On a self-hosted install with a single workspace every account's home
 *    is that workspace, so there is no extra friction there;
 *  - this workspace has VERIFIED the email's domain (lib/workspace-domains,
 *    DNS TXT): the organisation owns those addresses.
 *
 * Otherwise ("invite"): the account belongs to someone else's workspace and
 * the address alone proves nothing (any workspace owner can create a SCIM
 * token and push any email). The person gets an invitation
 * (invitations.source = 'scim' / 'directory:<provider>') and the workspace
 * gets nothing until they accept it: no membership, no role, no link, so no
 * notifications, no task assignment, no display name in its member list.
 * Once accepted, the next directory push / sync finds a membership and links
 * the account as before.
 *
 * Accounts the directory CREATES (no account had the address) are unchanged.
 * Both outcomes are audited in the workspace (member grant / invitation).
 * No dynamic imports.
 */
import { ensureTenantInvitation } from '@/lib/invitations'
import { isEmailDomainVerifiedBy } from '@/lib/workspace-domains'
import { writeAudit } from '@/lib/audit-log'

/* eslint-disable @typescript-eslint/no-explicit-any -- service-role rows are untyped */

export type DirectoryJoinReason = 'home_workspace' | 'already_member' | 'no_other_workspace' | 'verified_domain'
export type DirectoryJoinDecision = { kind: 'grant'; reason: DirectoryJoinReason } | { kind: 'invite' }

/** Directory label for audit rows and the invitation source: 'scim' or 'directory:<provider>'. */
export type DirectorySource = string

export async function decideDirectoryJoin(db: any, tenantId: string, user: { id: string; email: string }): Promise<DirectoryJoinDecision> {
  const [{ data: profile }, { data: memberships }] = await Promise.all([
    db.from('users').select('id, tenant_id').eq('id', user.id).maybeSingle(),
    db.from('user_memberships').select('tenant_id, is_active').eq('user_id', user.id),
  ])
  const rows = (Array.isArray(memberships) ? memberships : []) as Array<{ tenant_id: string; is_active: boolean | null }>
  const home = profile?.tenant_id ? String(profile.tenant_id) : null
  if (home === tenantId) return { kind: 'grant', reason: 'home_workspace' }
  if (rows.some((m) => String(m.tenant_id) === tenantId)) return { kind: 'grant', reason: 'already_member' }
  const others = [...new Set([...(home && home !== tenantId ? [home] : []), ...rows.filter((m) => String(m.tenant_id) !== tenantId && m.is_active !== false).map((m) => String(m.tenant_id))])]
  // Deleted workspaces don't count (an account whose only other workspace is gone is nobody else's).
  const { data: live } = others.length ? await db.from('tenants').select('id').in('id', others).is('deleted_at', null) : { data: [] }
  const elsewhere = Array.isArray(live) ? live.length > 0 : others.length > 0
  if (!elsewhere) return { kind: 'grant', reason: 'no_other_workspace' }
  if (await isEmailDomainVerifiedBy(db, tenantId, user.email).catch(() => false)) return { kind: 'grant', reason: 'verified_domain' }
  return { kind: 'invite' }
}

/** Who the invitation names as its inviter: the workspace's first owner (invitations.invited_by is required). */
async function workspaceInviter(db: any, tenantId: string): Promise<string | null> {
  const { data: roles } = await db.from('roles').select('id').eq('tenant_id', tenantId).eq('slug', 'owner').eq('is_system', true).limit(1)
  const ownerRole = Array.isArray(roles) ? roles[0]?.id : null
  if (!ownerRole) return null
  const { data: owners } = await db.from('user_roles').select('user_id').eq('tenant_id', tenantId).eq('role_id', ownerRole).limit(1)
  return Array.isArray(owners) && owners[0]?.user_id ? String(owners[0].user_id) : null
}

/** The grant path's audit row (who, why, which directory). */
export async function auditDirectoryGrant(db: any, tenantId: string, userId: string, source: DirectorySource, reason: DirectoryJoinReason): Promise<void> {
  // An account already of this workspace is routine: audited only when the directory brings someone in from outside.
  if (reason === 'home_workspace' || reason === 'already_member') return
  await writeAudit({
    supabase: db, tenantId, actorId: null, objectType: 'member', objectId: userId, action: 'grant',
    summary: `Directory (${source}) added an existing account (${reason === 'verified_domain' ? 'verified domain' : 'not a member of any other workspace'})`,
    metadata: { source, reason, via: 'directory' },
  })
}

/**
 * The invite path: an invitation the person must accept (sent once — a pending
 * one is not re-sent), audited. Never links, never grants. Returns whether an
 * invitation is pending for the address.
 */
export async function inviteDirectoryUser(db: any, tenantId: string, email: string, source: DirectorySource): Promise<boolean> {
  const inviter = await workspaceInviter(db, tenantId)
  if (!inviter) {
    console.warn(`[directory] ${source}: no workspace owner to send an invitation as; the account was not added`)
    return false
  }
  try {
    const result = await ensureTenantInvitation({
      supabase: db, tenantId, email, invitedBy: inviter, role: 'member', source,
      inviterLabel: source === 'scim' ? 'Your organisation\'s directory (SCIM)' : 'Your organisation\'s directory',
    })
    if (result.created) {
      await writeAudit({
        supabase: db, tenantId, actorId: null, objectType: 'member', objectId: String(result.invitationId ?? email), action: 'create',
        summary: `Directory (${source}) invited ${email}: the address belongs to an account of another workspace — they join when they accept`,
        metadata: { source, email, invitation_id: result.invitationId, via: 'directory', email_sent: result.emailSent },
      })
    }
    return true
  } catch (error) {
    console.warn(`[directory] ${source}: invitation failed: ${(error as Error)?.message ?? error}`)
    return false
  }
}
