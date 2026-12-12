/* eslint-disable @typescript-eslint/no-explicit-any -- auth admin responses */
/**
 * A UserTasks person's email address and whether it is verified, per auth
 * provider (server only): Supabase Auth's email_confirmed_at, the built-in
 * provider's app_auth.credentials.email_confirmed_at, or, for SSO-only
 * built-in accounts, an identity linked for that address (identities are
 * linked only for IdP-verified addresses).
 *
 * Used where an external identity is matched by email (the Firebase
 * connector's "Act as: signed-in person"): an unverified address never
 * matches. Cached briefly per user (verification changes rarely; a revoked
 * address stops matching within a minute).
 */

export interface VerifiedEmail {
  email: string | null
  verified: boolean
}

const TTL_MS = 60_000
const MAX = 2000
const cache = new Map<string, { at: number; value: VerifiedEmail }>()

export const verifiedEmailDeps = {
  now: () => Date.now(),
  load: loadVerifiedEmail,
}

export function _resetVerifiedEmailCache() { cache.clear() }

export async function verifiedEmailOf(userId: string | null | undefined): Promise<VerifiedEmail | null> {
  const id = typeof userId === 'string' ? userId.trim() : ''
  if (!id) return null
  const now = verifiedEmailDeps.now()
  const hit = cache.get(id)
  if (hit && now - hit.at < TTL_MS) return hit.value
  let value: VerifiedEmail | null
  try { value = await verifiedEmailDeps.load(id) } catch { value = null }
  if (!value) return null
  if (cache.size >= MAX) cache.delete(cache.keys().next().value as string)
  cache.set(id, { at: now, value })
  return value
}

async function loadVerifiedEmail(userId: string): Promise<VerifiedEmail | null> {
  const { getConfig } = await import('@/lib/config')
  const config = await getConfig()
  if (config.providers.auth.id === 'supabase') {
    const { getServiceDb } = await import('@/lib/providers/db')
    const { data, error } = await (getServiceDb() as any).auth.admin.getUserById(userId)
    if (error || !data?.user) return null
    const email = typeof data.user.email === 'string' ? data.user.email : null
    return { email, verified: Boolean(email && data.user.email_confirmed_at) }
  }
  const { authDb } = await import('@/lib/providers/auth/builtin/db')
  const db = authDb()
  const { rows } = await db.query<{ email: string; email_confirmed_at: Date | null }>(
    'SELECT email, email_confirmed_at FROM app_auth.credentials WHERE user_id = $1',
    [userId],
  )
  if (rows[0]) return { email: rows[0].email ?? null, verified: Boolean(rows[0].email && rows[0].email_confirmed_at !== null) }
  // SSO-only accounts: the profile's address counts when an identity is linked for it.
  const { getServiceDb } = await import('@/lib/providers/db')
  const { data: profile } = await (getServiceDb() as any).from('users').select('email').eq('id', userId).maybeSingle()
  const email = typeof profile?.email === 'string' ? profile.email : null
  if (!email) return null
  const { rows: ids } = await db.query<{ n: number }>(
    'SELECT count(*)::int AS n FROM app_auth.identities WHERE user_id = $1 AND lower(email) = lower($2)',
    [userId, email.trim()],
  )
  return { email, verified: (ids[0]?.n ?? 0) > 0 }
}
