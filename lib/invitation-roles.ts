/** Roles an invitation may grant. Kept dependency-free so API schemas can import it. */
export const INVITABLE_ROLES = ['owner', 'admin', 'manager', 'member', 'viewer'] as const

export type InvitableRole = (typeof INVITABLE_ROLES)[number]

/** Accepting an invitation with one of these roles is being given that role (team.change_roles). */
export const ELEVATED_INVITE_ROLES: ReadonlySet<string> = new Set(['owner', 'admin'])

/**
 * The role of the organisation invitation a task redirect sends to an unknown
 * email ("Allow invite on redirect").
 *
 * The task carries a configured role (the User Task step's "invite role", or
 * `viewer`). Redirecting only needs tasks.complete, so the redirecting person
 * must not be able to pick the role, and neither they nor whoever configured
 * the task may hand out Admin / Owner through it:
 *  - a role the caller asks for that differs from the configured one needs
 *    team.invite (the permission of the Invite people screen);
 *  - Admin / Owner always need team.change_roles, like sendInvitation
 *    (lib/services/invitations.ts). A configured Admin / Owner falls back to
 *    `viewer` for a caller without it; an explicitly requested one is refused.
 */
export function resolveRedirectInviteRole(input: {
  requested?: string | null
  configured?: unknown
  has: (permission: string) => boolean
}): { ok: true; role: InvitableRole } | { ok: false; error: string } {
  const valid = (value: unknown): value is InvitableRole => typeof value === 'string' && (INVITABLE_ROLES as readonly string[]).includes(value)
  const configured: InvitableRole = valid(input.configured) ? input.configured : 'viewer'
  const requested = input.requested == null || input.requested === '' ? null : input.requested
  if (requested !== null && !valid(requested)) return { ok: false, error: `invite_role must be one of: ${INVITABLE_ROLES.join(', ')}` }
  if (requested !== null && requested !== configured) {
    if (!input.has('team.invite')) return { ok: false, error: "Forbidden: choosing the invitation role needs the 'team.invite' permission" }
  }
  const role = requested ?? configured
  if (ELEVATED_INVITE_ROLES.has(role) && !input.has('team.change_roles')) {
    if (requested !== null) return { ok: false, error: "Forbidden: inviting an Admin or Owner needs the 'team.change_roles' permission" }
    return { ok: true, role: 'viewer' }
  }
  return { ok: true, role }
}
