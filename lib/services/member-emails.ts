import { hasPerm, type ServiceContext } from './context'

/**
 * Whose email addresses a viewer may see next to people's names in the run
 * views (Process view, run header, Timeline and its copies / API payloads).
 *
 * The rule is the People pages' one: **View members** (`team.view_members`,
 * the /team route permission and the directory reads) shows every member's
 * address; without it only the viewer's own. It is applied on the server
 * while the payload is built, so an address a viewer may not see is never
 * sent (UI, REST, MCP, Copy as text).
 *
 * External / anonymous form submitters have no user row: the run views
 * never name them by address, so nothing is added for them here.
 */
export type EmailVisibility = (userId: string | null | undefined, email: string | null | undefined) => string | null

export function canSeeMemberEmails(ctx: Pick<ServiceContext, 'permissions'>): boolean {
  return hasPerm(ctx as ServiceContext, 'team.view_members')
}

export function memberEmailVisibility(ctx: Pick<ServiceContext, 'permissions' | 'actorId'>): EmailVisibility {
  const all = canSeeMemberEmails(ctx)
  const me = ctx.actorId ?? null
  return (userId, email) => {
    const value = typeof email === 'string' ? email.trim() : ''
    if (!value || !userId) return null
    return all || (me !== null && String(userId) === me) ? value : null
  }
}
