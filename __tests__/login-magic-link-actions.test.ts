/**
 * The sign-in link server actions (app/actions/auth.ts):
 *  - requestMagicLinkAction answers the same for a known and an unknown
 *    address (no account enumeration), is rate limited per address and IP,
 *    sends only to the recipient magicLinkRecipient approves, and refuses
 *    when the option is off;
 *  - completeMagicLinkAction signs in, enters the organisation the link was
 *    for (an invitation joins without its token: the link proves the
 *    address), refuses SSO-only organisations (signing out again), and
 *    returns only a same-origin redirect.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthError, type AuthProvider } from '@/lib/providers/auth/types'
import { requestHeaders, resetRequest } from './helpers/next-headers-mock'

vi.mock('next/headers', () => import('./helpers/next-headers-mock'))

const state = vi.hoisted(() => ({
  provider: null as unknown as AuthProvider,
  recipient: { userId: 'u-1' } as { userId: string } | null,
  recipientCalls: [] as Array<{ email: string; org: string | null }>,
  ssoOnly: false,
  ssoCalls: [] as Array<Record<string, unknown>>,
  entered: [] as Array<{ slug: string; invite: string | null; options?: Record<string, unknown> }>,
  enterResult: { ok: true, tenantId: 't-1' } as { ok: true; tenantId: string } | { ok: false; error: string },
  soleSlug: 'acme' as string | null,
}))

vi.mock('@/lib/providers/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/auth')>()),
  getAuthProvider: async () => state.provider,
}))
vi.mock('@/lib/providers/auth/magic-link', () => ({
  magicLinkRecipient: async (email: string, org: string | null) => { state.recipientCalls.push({ email, org }); return state.recipient },
  ssoOnlyBlocks: async (input: Record<string, unknown>) => { state.ssoCalls.push(input); return state.ssoOnly },
}))
vi.mock('@/lib/providers/auth/provisioning', () => ({
  checkInvitation: async () => ({ ok: false }),
  inviteTokenMatches: async () => false,
  joinInvitedTenant: async () => ({ ok: true, status: 200 }),
  soleOrgSlug: async () => state.soleSlug,
  enterOrgOnPasswordSignIn: async (_user: unknown, slug: string, invite: string | null, options?: Record<string, unknown>) => {
    state.entered.push({ slug, invite, options })
    return state.enterResult
  },
}))
vi.mock('@/lib/supabase/server', () => ({ getCachedUser: async () => null }))
vi.mock('@/lib/last-seen', () => ({ touchUserLastSeen: async () => undefined }))

function stubProvider(overrides: Partial<AuthProvider> = {}): AuthProvider {
  return {
    id: 'supabase',
    onPrem: false,
    loginOptions: vi.fn(async () => ({ provider: 'supabase', password: true, sso: [], magicLink: true })),
    sendMagicLink: vi.fn(async () => undefined),
    verifyMagicLink: vi.fn(async () => ({ user: { id: 'u-1', email: 'riley@example.com' }, pending: { org: 'acme', invite: 'inv-123456789', redirect: '/reports' } })),
    signOut: vi.fn(async () => undefined),
    signUp: vi.fn(),
    ...overrides,
  } as unknown as AuthProvider
}

/** Run an action past its timing floor (fake setTimeout). */
async function settle<T>(promise: Promise<T>): Promise<T> {
  let done = false
  const tracked = promise.finally(() => { done = true })
  // Real I/O (module loads, the rate-limit store) runs between fake ticks.
  for (let i = 0; i < 5_000 && !done; i++) {
    await vi.advanceTimersByTimeAsync(100)
    await new Promise((resolve) => setImmediate(resolve))
  }
  return tracked
}

let n = 0
const fresh = () => `riley-${Date.now()}-${++n}@example.com`

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  resetRequest()
  requestHeaders.set('x-forwarded-for', `203.0.113.${(n % 200) + 1}`)
  state.provider = stubProvider()
  state.recipient = { userId: 'u-1' }
  state.recipientCalls = []
  state.ssoOnly = false
  state.ssoCalls = []
  state.entered = []
  state.enterResult = { ok: true, tenantId: 't-1' }
  state.soleSlug = 'acme'
})
afterEach(() => { vi.useRealTimers() })
vi.setConfig({ testTimeout: 30_000 })

describe('requestMagicLinkAction', () => {
  it('the same answer for a known and an unknown address; only the known one is sent a link', async () => {
    const { requestMagicLinkAction } = await import('@/app/actions/auth')
    const known = await settle(requestMagicLinkAction({ email: fresh(), org: ' Acme ', redirect: '/reports' }))
    expect(state.provider.sendMagicLink).toHaveBeenCalledTimes(1)
    expect(state.recipientCalls[0].org).toBe('acme')

    state.recipient = null
    const unknown = await settle(requestMagicLinkAction({ email: fresh(), org: 'acme', redirect: '/reports' }))
    expect(unknown).toEqual(known)
    expect(known).toEqual({ ok: true })
    expect(state.provider.sendMagicLink).toHaveBeenCalledTimes(1)

    // A provider failure is not surfaced either.
    state.recipient = { userId: 'u-1' }
    state.provider = stubProvider({ sendMagicLink: vi.fn(async () => { throw new Error('smtp down') }) })
    expect(await settle(requestMagicLinkAction({ email: fresh(), org: 'acme' }))).toEqual({ ok: true })
  })

  it('takes at least the timing floor whether or not anything is sent', async () => {
    const { requestMagicLinkAction } = await import('@/app/actions/auth')
    await settle(requestMagicLinkAction({ email: fresh() })) // warm every lazy import first
    for (const recipient of [{ userId: 'u-1' }, null]) {
      state.recipient = recipient
      let done = false
      const p = requestMagicLinkAction({ email: fresh() }).then((r) => { done = true; return r })
      await vi.advanceTimersByTimeAsync(1_400)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(400)
      expect(done).toBe(true)
      await p
    }
  })

  it('passes a sanitised redirect, the organisation and a well-formed invite token through', async () => {
    const { requestMagicLinkAction } = await import('@/app/actions/auth')
    await settle(requestMagicLinkAction({ email: fresh(), org: 'Acme', inviteToken: 'abcdef0123456789', redirect: 'https://evil.example/x' }))
    expect(state.provider.sendMagicLink).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ org: 'acme', invite: 'abcdef0123456789', redirect: '/home' }), expect.anything())
    await settle(requestMagicLinkAction({ email: fresh(), org: 'acme', inviteToken: '<script>' }))
    expect(vi.mocked(state.provider.sendMagicLink!).mock.calls[1][1]).toMatchObject({ invite: null })
  })

  it('rate limited per address (5 per 15 minutes) before anything is looked up', async () => {
    const { requestMagicLinkAction } = await import('@/app/actions/auth')
    const email = fresh()
    for (let i = 0; i < 5; i++) expect(await settle(requestMagicLinkAction({ email }))).toEqual({ ok: true })
    const calls = state.recipientCalls.length
    expect(await settle(requestMagicLinkAction({ email }))).toMatchObject({ ok: false, code: 'rate_limited' })
    // The address in another case is the same address.
    expect(await settle(requestMagicLinkAction({ email: email.toUpperCase() }))).toMatchObject({ ok: false, code: 'rate_limited' })
    expect(state.recipientCalls.length).toBe(calls)
  })

  it('rate limited per IP (20 per 15 minutes) across addresses', async () => {
    const { requestMagicLinkAction } = await import('@/app/actions/auth')
    requestHeaders.set('x-forwarded-for', '198.51.100.77')
    for (let i = 0; i < 20; i++) await settle(requestMagicLinkAction({ email: fresh() }))
    expect(await settle(requestMagicLinkAction({ email: fresh() }))).toMatchObject({ ok: false, code: 'rate_limited' })
  })

  it('refuses a user name or a malformed address (links need an email address)', async () => {
    const { requestMagicLinkAction } = await import('@/app/actions/auth')
    for (const email of ['jdoe', 'CONTOSO\\jdoe', '', 'a@b']) {
      expect(await requestMagicLinkAction({ email })).toMatchObject({ ok: false })
    }
    expect(state.provider.sendMagicLink).not.toHaveBeenCalled()
  })

  it('switched off (AUTH_MAGIC_LINK=0, or a provider without links): refused, nothing sent', async () => {
    const { requestMagicLinkAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ loginOptions: vi.fn(async () => ({ provider: 'supabase' as const, password: true, sso: [], magicLink: false })) })
    expect(await settle(requestMagicLinkAction({ email: fresh() }))).toMatchObject({ ok: false })
    expect(state.provider.sendMagicLink).not.toHaveBeenCalled()
    state.provider = stubProvider({ id: 'oidc', sendMagicLink: undefined, loginOptions: vi.fn(async () => ({ provider: 'oidc' as const, password: false, sso: [], magicLink: true })) })
    expect(await settle(requestMagicLinkAction({ email: fresh() }))).toMatchObject({ ok: false })
  })
})

describe('completeMagicLinkAction', () => {
  it('signs in, enters the organisation from the link (invitation joins: the link proves the address) and follows the redirect', async () => {
    const { completeMagicLinkAction } = await import('@/app/actions/auth')
    expect(await completeMagicLinkAction({ tokenHash: 'pkce_abc123def456' })).toEqual({ ok: true, redirect: '/reports' })
    expect(state.entered).toEqual([{ slug: 'acme', invite: 'inv-123456789', options: { requireInviteToken: false } }])
  })

  it('never redirects off-site', async () => {
    const { completeMagicLinkAction } = await import('@/app/actions/auth')
    for (const redirect of ['https://evil.example', '//evil.example', '/\\evil.example', 'javascript:alert(1)']) {
      state.provider = stubProvider({ verifyMagicLink: vi.fn(async () => ({ user: { id: 'u-1', email: 'r@example.com' }, pending: { org: 'acme', redirect } })) })
      expect(await completeMagicLinkAction({ token: 't'.repeat(43) })).toEqual({ ok: true, redirect: '/home' })
    }
  })

  it('an SSO-only organisation: refused and signed out again', async () => {
    const { completeMagicLinkAction } = await import('@/app/actions/auth')
    state.ssoOnly = true
    expect(await completeMagicLinkAction({ tokenHash: 'pkce_abc123def456' })).toMatchObject({ ok: false, code: 'sso_required' })
    expect(state.provider.signOut).toHaveBeenCalledTimes(1)
    expect(state.ssoCalls[0]).toEqual({ org: 'acme', userId: 'u-1' })
    expect(state.entered).toEqual([])
  })

  it('no organisation on the link: the one workspace the account belongs to is checked and entered', async () => {
    const { completeMagicLinkAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ verifyMagicLink: vi.fn(async () => ({ user: { id: 'u-1', email: 'r@example.com' }, pending: {} })) })
    state.soleSlug = 'solo'
    expect(await completeMagicLinkAction({ token: 't'.repeat(43) })).toEqual({ ok: true, redirect: '/home' })
    expect(state.ssoCalls[0]).toEqual({ org: 'solo', userId: 'u-1' })
    expect(state.entered.map((e) => e.slug)).toEqual(['solo'])
  })

  it('no access to the organisation on the link: refused and signed out', async () => {
    const { completeMagicLinkAction } = await import('@/app/actions/auth')
    state.enterResult = { ok: false, error: "Organisation not found, or you don't have access to it." }
    expect(await completeMagicLinkAction({ tokenHash: 'pkce_abc123def456' })).toMatchObject({ ok: false })
    expect(state.provider.signOut).toHaveBeenCalledTimes(1)
  })

  it('an expired or used link: one message, nothing entered', async () => {
    const { completeMagicLinkAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ verifyMagicLink: vi.fn(async () => { throw new AuthError('invalid_token', 'Token has expired') }) })
    expect(await completeMagicLinkAction({ tokenHash: 'pkce_abc123def456' })).toMatchObject({ ok: false, code: 'invalid_token' })
    expect(state.entered).toEqual([])
  })

  it('switched off after the link was sent: refused before verifying', async () => {
    const { completeMagicLinkAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ loginOptions: vi.fn(async () => ({ provider: 'supabase' as const, password: true, sso: [], magicLink: false })) })
    expect(await completeMagicLinkAction({ tokenHash: 'pkce_abc123def456' })).toMatchObject({ ok: false })
    expect(state.provider.verifyMagicLink).not.toHaveBeenCalled()
  })
})
