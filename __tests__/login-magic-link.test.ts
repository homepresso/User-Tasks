/**
 * "Email me a sign-in link" (lib/providers/auth/magic-link.ts and the
 * Supabase provider): the AUTH_MAGIC_LINK switch and email-delivery check
 * behind loginOptions().magicLink, the Supabase send (shouldCreateUser:
 * false, every error swallowed, target sanitised) and verification
 * (token_hash, same-origin redirect), and who a link may go to: an existing
 * account, allowed into the named organisation, never past SSO-only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

const h = vi.hoisted(() => ({
  signInWithOtp: vi.fn(async (..._a: unknown[]) => ({ data: {}, error: null as unknown })),
  verifyOtp: vi.fn(async (..._a: unknown[]) => ({ data: { user: { id: 'u-1', email: 'riley@example.com' }, session: { access_token: 'a' } }, error: null as unknown })),
  emailConfig: { id: 'smtp', options: { smtp_host: 'mail.example.com', from: 'UserTasks <noreply@example.com>' } } as { id: string; options: Record<string, unknown> },
  authOptions: {} as Record<string, unknown>,
  tables: {} as Record<string, Row[]>,
  access: { hasAccess: true, hasPendingInvite: false, isMember: true },
}))

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAuthClient: async () => ({ auth: { signInWithOtp: h.signInWithOtp, verifyOtp: h.verifyOtp } }),
  getCachedUser: async () => null,
}))
vi.mock('@/lib/config', () => ({
  getProviderConfig: async (area: string) => (area === 'email' ? h.emailConfig : { id: 'supabase', options: h.authOptions }),
}))
vi.mock('@/lib/providers/auth/provisioning', () => ({ tenantAccessOf: async () => h.access }))

/** A tiny PostgREST-shaped reader over h.tables: select / eq / in / is / limit / maybeSingle. */
function fakeDb() {
  return {
    // acting_tenant_id_for: COALESCE(current, home) (memberships are active in these fixtures).
    rpc: async (fn: string, args: { p_user_id: string }) => {
      const u = (h.tables.users ?? []).find((r) => r.id === args?.p_user_id)
      return { data: fn === 'acting_tenant_id_for' ? (u?.current_tenant_id ?? u?.tenant_id ?? null) : null, error: null }
    },
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = []
      let max = Infinity
      const rows = () => (h.tables[table] ?? []).filter((r) => filters.every((f) => f(r))).slice(0, max)
      const q = {
        select: () => q,
        eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return q },
        in: (col: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[col])); return q },
        is: (col: string, v: unknown) => { filters.push((r) => (r[col] ?? null) === v); return q },
        limit: (n: number) => { max = n; return q },
        maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
        then: (resolve: (v: { data: Row[]; error: null }) => unknown) => resolve({ data: rows(), error: null }),
      }
      return q
    },
  }
}
vi.mock('@/lib/providers/db', () => ({ getServiceDb: () => fakeDb(), hasServiceDb: () => true }))

const saved = { ...process.env }
beforeEach(() => {
  vi.clearAllMocks()
  delete process.env.AUTH_MAGIC_LINK
  process.env.APP_URL = 'https://app.example.com'
  h.emailConfig = { id: 'smtp', options: { smtp_host: 'mail.example.com', from: 'UserTasks <noreply@example.com>' } }
  h.authOptions = {}
  h.access = { hasAccess: true, hasPendingInvite: false, isMember: true }
  h.tables = {
    users: [{ id: 'u-1', email: 'riley@example.com', tenant_id: 't-acme', current_tenant_id: 't-acme' }],
    tenants: [
      { id: 't-acme', slug: 'acme', settings: {}, deleted_at: null },
      { id: 't-sso', slug: 'locked-down', settings: { sso: { sso_only: true } }, deleted_at: null },
    ],
  }
})
afterEach(() => { process.env = { ...saved } })

describe('loginOptions().magicLink (AUTH_MAGIC_LINK)', () => {
  it('Supabase: on by default (Supabase sends the email), off with AUTH_MAGIC_LINK=0', async () => {
    const { supabaseAuthProvider } = await import('@/lib/providers/auth/supabase')
    expect((await supabaseAuthProvider.loginOptions()).magicLink).toBe(true)
    process.env.AUTH_MAGIC_LINK = '0'
    expect((await supabaseAuthProvider.loginOptions()).magicLink).toBe(false)
    process.env.AUTH_MAGIC_LINK = 'off'
    expect((await supabaseAuthProvider.loginOptions()).magicLink).toBe(false)
    process.env.AUTH_MAGIC_LINK = '1'
    expect((await supabaseAuthProvider.loginOptions()).magicLink).toBe(true)
  })

  it('built-in: on only when email can be delivered, unless the switch says otherwise', async () => {
    const { magicLinkEnabled, emailDeliveryReady } = await import('@/lib/providers/auth/magic-link')
    expect(await magicLinkEnabled('builtin')).toBe(true)
    // console only logs: nobody would get the link.
    h.emailConfig = { id: 'console', options: {} }
    expect(await emailDeliveryReady()).toBe(false)
    expect(await magicLinkEnabled('builtin')).toBe(false)
    h.emailConfig = { id: 'smtp', options: { from: 'x@example.com' } }
    expect(await magicLinkEnabled('builtin')).toBe(false) // no SMTP_HOST
    h.emailConfig = { id: 'resend', options: {} }
    expect(await magicLinkEnabled('builtin')).toBe(false) // no API key
    h.emailConfig = { id: 'resend', options: { resend_api_key: 're_x' } }
    expect(await magicLinkEnabled('builtin')).toBe(true)
    process.env.AUTH_MAGIC_LINK = 'false'
    expect(await magicLinkEnabled('builtin')).toBe(false)
    h.emailConfig = { id: 'console', options: {} }
    process.env.AUTH_MAGIC_LINK = 'true'
    expect(await magicLinkEnabled('builtin')).toBe(true) // forced on (development with the console sink)
  })
})

describe('Supabase sendMagicLink', () => {
  it('never creates a user, and sends the link to APP_URL/auth/callback with a sanitised target', async () => {
    const { supabaseAuthProvider } = await import('@/lib/providers/auth/supabase')
    await supabaseAuthProvider.sendMagicLink!('riley@example.com', { origin: 'https://attacker.example', org: 'acme', invite: 'abcdef0123456789', redirect: '//evil.example' })
    expect(h.signInWithOtp).toHaveBeenCalledWith({
      email: 'riley@example.com',
      options: { shouldCreateUser: false, emailRedirectTo: 'https://app.example.com/auth/callback?redirect=%2Fhome&org=acme&invite=abcdef0123456789' },
    })
  })

  it('swallows every Supabase error (unknown address, per-address rate limit): the caller answers the same', async () => {
    const { supabaseAuthProvider } = await import('@/lib/providers/auth/supabase')
    h.signInWithOtp.mockResolvedValueOnce({ data: {}, error: { code: 'otp_disabled', status: 422, message: 'Signups not allowed for otp' } })
    await expect(supabaseAuthProvider.sendMagicLink!('ghost@example.com', { origin: 'https://app.example.com', redirect: '/home' })).resolves.toBeUndefined()
    h.signInWithOtp.mockResolvedValueOnce({ data: {}, error: { code: 'over_email_send_rate_limit', status: 429, message: 'rate' } })
    await expect(supabaseAuthProvider.sendMagicLink!('riley@example.com', { origin: 'https://app.example.com', redirect: '/home' })).resolves.toBeUndefined()
    h.signInWithOtp.mockRejectedValueOnce(new Error('network'))
    await expect(supabaseAuthProvider.sendMagicLink!('riley@example.com', { origin: 'https://app.example.com', redirect: '/home' })).resolves.toBeUndefined()
  })
})

describe('Supabase verifyMagicLink', () => {
  it('verifies the token_hash server side and keeps only a same-origin target', async () => {
    const { supabaseAuthProvider } = await import('@/lib/providers/auth/supabase')
    const redirectTo = 'https://app.example.com/auth/callback?redirect=%2Freports&org=acme&invite=abcdef0123456789'
    const r = await supabaseAuthProvider.verifyMagicLink!({ tokenHash: 'pkce_abc123def456', redirectTo })
    expect(h.verifyOtp).toHaveBeenCalledWith({ token_hash: 'pkce_abc123def456', type: 'email' })
    expect(r.pending).toEqual({ redirect: '/reports', org: 'acme', invite: 'abcdef0123456789' })

    for (const evil of ['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)']) {
      const bad = await supabaseAuthProvider.verifyMagicLink!({ tokenHash: 'pkce_abc123def456', redirectTo: `https://app.example.com/auth/callback?redirect=${encodeURIComponent(evil)}` })
      expect(bad.pending.redirect).toBe('/home')
    }
    // redirect_to must be this app's /auth/callback; anything else carries nothing.
    const other = await supabaseAuthProvider.verifyMagicLink!({ tokenHash: 'pkce_abc123def456', redirectTo: 'https://evil.example/next?redirect=/reports&org=acme' })
    expect(other.pending).toEqual({ redirect: '/home', org: null, invite: null })
    // An unencoded {{ .RedirectTo }} split at its "&": the loose parameters fill in, sanitised.
    const loose = await supabaseAuthProvider.verifyMagicLink!({ tokenHash: 'pkce_abc123def456', redirectTo: 'https://app.example.com/auth/callback?redirect=%2Freports', loose: { org: 'acme', invite: 'bad token!' } })
    expect(loose.pending).toEqual({ redirect: '/reports', org: 'acme', invite: null })
  })

  it('a malformed, expired or used link never signs in', async () => {
    const { supabaseAuthProvider } = await import('@/lib/providers/auth/supabase')
    await expect(supabaseAuthProvider.verifyMagicLink!({ tokenHash: 'x' })).rejects.toMatchObject({ code: 'invalid_token' })
    await expect(supabaseAuthProvider.verifyMagicLink!({ tokenHash: 'abc def ghi' })).rejects.toMatchObject({ code: 'invalid_token' })
    expect(h.verifyOtp).not.toHaveBeenCalled()
    h.verifyOtp.mockResolvedValueOnce({ data: { user: null, session: null } as never, error: { message: 'Token has expired or is invalid' } })
    await expect(supabaseAuthProvider.verifyMagicLink!({ tokenHash: 'pkce_abc123def456' })).rejects.toMatchObject({ code: 'invalid_token' })
  })
})

describe('magicLinkRecipient / ssoOnlyBlocks', () => {
  it('an existing account that may enter the organisation gets a link; an unknown address does not', async () => {
    const { magicLinkRecipient } = await import('@/lib/providers/auth/magic-link')
    expect(await magicLinkRecipient('Riley@Example.com', 'acme')).toEqual({ userId: 'u-1' })
    expect(await magicLinkRecipient('riley@example.com', null)).toEqual({ userId: 'u-1' })
    expect(await magicLinkRecipient('ghost@example.com', 'acme')).toBeNull()
  })

  it('no access to the named organisation (or no such organisation): no link', async () => {
    const { magicLinkRecipient } = await import('@/lib/providers/auth/magic-link')
    expect(await magicLinkRecipient('riley@example.com', 'nope')).toBeNull()
    h.access = { hasAccess: false, hasPendingInvite: false, isMember: false }
    expect(await magicLinkRecipient('riley@example.com', 'acme')).toBeNull()
    // A pending invitation is enough (the link proves the address).
    h.access = { hasAccess: false, hasPendingInvite: true, isMember: true }
    expect(await magicLinkRecipient('riley@example.com', 'acme')).toEqual({ userId: 'u-1' })
  })

  it('SSO-only workspace or instance: no link, whichever way the workspace is reached', async () => {
    const { magicLinkRecipient, ssoOnlyBlocks } = await import('@/lib/providers/auth/magic-link')
    expect(await magicLinkRecipient('riley@example.com', 'locked-down')).toBeNull()
    expect(await ssoOnlyBlocks({ org: 'locked-down' })).toBe(true)
    expect(await ssoOnlyBlocks({ org: 'acme' })).toBe(false)
    // No organisation typed: the account's own workspace decides.
    h.tables.users[0].current_tenant_id = 't-sso'
    expect(await magicLinkRecipient('riley@example.com', null)).toBeNull()
    expect(await ssoOnlyBlocks({ userId: 'u-1' })).toBe(true)
    // Instance-wide sso_only (AUTH_SSO_ONLY).
    h.tables.users[0].current_tenant_id = 't-acme'
    h.authOptions = { sso_only: 'true' }
    expect(await ssoOnlyBlocks({ org: 'acme' })).toBe(true)
    expect(await magicLinkRecipient('riley@example.com', 'acme')).toBeNull()
  })
})
