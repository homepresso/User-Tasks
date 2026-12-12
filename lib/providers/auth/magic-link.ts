import { getBootstrapConfig } from '@/lib/config/bootstrap'
import { getServiceDb, hasServiceDb } from '@/lib/providers/db'

/**
 * "Email me a sign-in link" (passwordless email sign-in), the parts every
 * auth provider shares:
 *
 *  - magicLinkEnabled   the instance switch: AUTH_MAGIC_LINK (bootstrap
 *                       `authMagicLink`). Unset means on when the instance
 *                       can deliver the email: Supabase Auth sends its own
 *                       (always assumed), built-in auth needs a real
 *                       EmailProvider (not `console`, and the provider's
 *                       required settings present).
 *  - ssoOnlyBlocks      a sign-in link never gets round single sign-on: an
 *                       instance or workspace with sso_only (the "SSO only"
 *                       setting, lib/providers/auth/sso/auto.ts) gets no
 *                       link, and a link opened for one is refused.
 *  - magicLinkRecipient whether a link goes out at all: an existing account
 *                       (never created here) that may enter the named
 *                       organisation, outside SSO-only workspaces. The
 *                       caller answers the same whatever this decides.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- tenants.settings / users are read untyped */

/** How long a built-in sign-in link works. */
export const MAGIC_LINK_TTL_MS = 15 * 60_000

/** Can the configured EmailProvider actually deliver mail? (Configuration only.) */
export async function emailDeliveryReady(): Promise<boolean> {
  try {
    const { getProviderConfig } = await import('@/lib/config')
    const { emailOption } = await import('@/lib/providers/email/types')
    const config = await getProviderConfig('email')
    const options = (config.options ?? {}) as Record<string, unknown>
    if (config.id === 'console') return false
    if (config.id === 'resend') return Boolean(emailOption(options, 'resend_api_key'))
    if (config.id === 'smtp' && !emailOption(options, 'smtp_host')) return false
    return Boolean(emailOption(options, 'from'))
  } catch {
    return false
  }
}

/** Is "Email me a sign-in link" switched on for this auth provider? */
export async function magicLinkEnabled(provider: 'supabase' | 'builtin'): Promise<boolean> {
  const flag = getBootstrapConfig().authMagicLink
  if (flag === false) return false
  if (flag === true) return true
  // Supabase Auth sends the email itself (its SMTP settings): nothing here to check.
  return provider === 'supabase' ? true : emailDeliveryReady()
}

async function instanceSsoOnly(): Promise<boolean> {
  try {
    const { getProviderConfig } = await import('@/lib/config')
    const { authSettings } = await import('./options')
    return authSettings((await getProviderConfig('auth')).options ?? {}).ssoOnly
  } catch {
    return false
  }
}

function settingsSsoOnly(settings: unknown): boolean {
  const sso = settings && typeof settings === 'object' && !Array.isArray(settings) ? (settings as Record<string, unknown>).sso : null
  return Boolean(sso && typeof sso === 'object' && (sso as Record<string, unknown>).sso_only === true)
}

/**
 * True when single sign-on is required for this sign-in: the instance's
 * sso_only, the named organisation's, or (for a known user) that of the
 * workspace they would act in (actingTenantIdForUser). Lookup failures don't block (sso_only skips the
 * sign-in page; it was never the only guard on passwords either).
 */
export async function ssoOnlyBlocks(input: { org?: string | null; userId?: string | null }): Promise<boolean> {
  if (await instanceSsoOnly()) return true
  if (!hasServiceDb()) return false
  try {
    const db = getServiceDb() as any
    const slug = String(input.org ?? '').trim().toLowerCase()
    if (slug) {
      const { data } = await db.from('tenants').select('settings').eq('slug', slug).is('deleted_at', null).maybeSingle()
      if (data && settingsSsoOnly(data.settings)) return true
    }
    if (input.userId) {
      // The workspace the account would land in: decided by the database (lib/acting-tenant.ts).
      const { actingTenantIdForUser } = await import('@/lib/acting-tenant')
      const landing = await actingTenantIdForUser(db, input.userId)
      if (landing) {
        const { data: tenant } = await db.from('tenants').select('settings').eq('id', landing).is('deleted_at', null).maybeSingle()
        if (tenant && settingsSsoOnly(tenant.settings)) return true
      }
    }
    return false
  } catch (error) {
    console.warn('[auth] sign-in link SSO check failed:', (error as Error)?.message ?? error)
    return false
  }
}

/**
 * Who a sign-in link may go to: the existing account with this address
 * (its profile), when it may enter `org` (member, or a pending invitation)
 * and no SSO-only rule applies. Null means "send nothing" (the caller still
 * answers as if it had sent).
 */
export async function magicLinkRecipient(email: string, org: string | null): Promise<{ userId: string } | null> {
  if (!hasServiceDb()) return null
  const address = email.trim()
  const lower = address.toLowerCase()
  try {
    const db = getServiceDb() as any
    const { data: rows } = await db.from('users').select('id').in('email', [...new Set([lower, address])]).limit(2)
    // No account, or an ambiguous address: nothing is sent (and nothing is created).
    if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0]?.id !== 'string') return null
    const userId = rows[0].id as string
    const slug = String(org ?? '').trim().toLowerCase()
    if (slug) {
      const { data: tenant } = await db.from('tenants').select('id').eq('slug', slug).is('deleted_at', null).maybeSingle()
      if (!tenant?.id) return null
      const { tenantAccessOf } = await import('./provisioning')
      const access = await tenantAccessOf(db, userId, lower, String(tenant.id))
      if (!access.isMember) return null
    }
    if (await ssoOnlyBlocks({ org: slug || null, userId })) return null
    return { userId }
  } catch (error) {
    console.warn('[auth] sign-in link recipient lookup failed:', (error as Error)?.message ?? error)
    return null
  }
}
