/**
 * The login page's server-side flow (app/actions/auth.ts signInAction) with a
 * stub AuthProvider: the same steps the page used to run in the browser —
 * sign in; else invitation check → create account → join the organisation —
 * now server side, with the provider setting the cookies. Also: redirects are
 * sanitised, provider errors surface, built-in confirmation goes to
 * /check-email, and only a matching invite token skips confirmation.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthError, type AuthProvider } from '@/lib/providers/auth/types'

vi.mock('next/headers', () => import('./helpers/next-headers-mock'))

const state = vi.hoisted(() => ({
  provider: null as unknown as AuthProvider,
  invitation: { ok: true, status: 200 } as Record<string, unknown>,
  tokenMatches: false,
  joined: [] as Array<{ user: { id: string }; slug: string; invite: string | null }>,
  joinOptions: [] as Array<Record<string, unknown> | undefined>,
  entered: [] as Array<{ user: { id: string; email?: string | null }; slug: string; options?: Record<string, unknown> }>,
  enterResult: { ok: true, tenantId: 't-1' } as { ok: true; tenantId: string } | { ok: false; error: string },
  soleSlug: 'acme' as string | null,
  soleCalls: [] as string[],
}))

vi.mock('@/lib/providers/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/auth')>()),
  getAuthProvider: async () => state.provider,
}))
vi.mock('@/lib/providers/auth/provisioning', () => ({
  checkInvitation: async () => state.invitation,
  soleOrgSlug: async (userId: string) => { state.soleCalls.push(userId); return state.soleSlug },
  inviteTokenMatches: async () => state.tokenMatches,
  enterOrgOnPasswordSignIn: async (user: { id: string; email?: string | null }, slug: string, _invite: string | null, options?: Record<string, unknown>) => {
    state.entered.push({ user, slug, options })
    return state.enterResult
  },
  joinInvitedTenant: async (user: { id: string }, slug: string, invite: string | null, _db?: unknown, options?: Record<string, unknown>) => {
    state.joined.push({ user, slug, invite })
    state.joinOptions.push(options)
    return { ok: true, status: 200, tenantId: 't-1' }
  },
}))
vi.mock('@/lib/supabase/server', () => ({ getCachedUser: async () => null }))
vi.mock('@/lib/last-seen', () => ({ touchUserLastSeen: async () => undefined }))

function stubProvider(overrides: Partial<AuthProvider>): AuthProvider {
  return {
    id: 'supabase',
    onPrem: false,
    signInWithPassword: vi.fn(async () => { throw new AuthError('invalid_credentials', 'Invalid login credentials') }),
    signUp: vi.fn(async () => ({ user: { id: 'new-user', email: 'new@x.test' }, signedIn: true })),
    ...overrides,
  } as unknown as AuthProvider
}

const input = { org: 'Acme', email: 'new@x.test', password: 'pw-123456', redirect: '/reports' }

describe('signInAction', () => {
  beforeEach(() => {
    state.invitation = { ok: true, status: 200, inviteToken: 'inv-1', existingUserId: null }
    state.tokenMatches = false
    state.joined = []
    state.joinOptions = []
    state.entered = []
    state.enterResult = { ok: true, tenantId: 't-1' }
    state.soleSlug = 'acme'
    state.soleCalls = []
  })

  it('existing account: signs in and returns the (sanitised) redirect', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ signInWithPassword: vi.fn(async () => ({ id: 'u-1', email: 'a@x.test' })) })
    expect(await signInAction(input)).toEqual({ ok: true, redirect: '/reports', step: 'signed_in' })
    expect(await signInAction({ ...input, redirect: 'https://evil.example' })).toMatchObject({ ok: true, redirect: '/home' })
    expect(await signInAction({ ...input, redirect: '//evil.example' })).toMatchObject({ redirect: '/home' })
  })

  it('existing account: opens the organisation named on the login page, not the last one used', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ signInWithPassword: vi.fn(async () => ({ id: 'u-1', email: 'a@x.test' })) })
    expect(await signInAction({ ...input, org: ' Northwind ' })).toMatchObject({ ok: true, step: 'signed_in' })
    expect(state.entered).toEqual([{ user: { id: 'u-1', email: 'a@x.test' }, slug: 'northwind', options: { requireInviteToken: true } }])
  })

  it('existing account without access to the named organisation: refused and signed out', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    const signOut = vi.fn(async () => undefined)
    state.provider = stubProvider({ signInWithPassword: vi.fn(async () => ({ id: 'u-1', email: 'a@x.test' })), signOut })
    state.enterResult = { ok: false, error: "Organisation not found, or you don't have access to it." }
    // One generic failure (pen test DYN-05): no code, no hint which part was wrong.
    expect(await signInAction(input)).toEqual({ ok: false, error: "Invalid email, password or organisation. If you're new, ask an admin to invite you first." })
    expect(signOut).toHaveBeenCalledTimes(1)
  })

  it('no invitation: the generic error, nothing created', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({})
    state.invitation = { ok: false, status: 403, error: 'No invitation found.' }
    expect(await signInAction(input)).toEqual({ ok: false, error: "Invalid email, password or organisation. If you're new, ask an admin to invite you first." })
    expect(state.provider.signUp).not.toHaveBeenCalled()
  })

  it('invited, account exists: wrong password', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({})
    state.invitation = { ok: true, status: 200, existingUserId: 'u-9' }
    // The same message as an unknown account (sign-in never reveals that an account exists).
    expect(await signInAction(input)).toEqual({ ok: false, error: "Invalid email, password or organisation. If you're new, ask an admin to invite you first." })
  })

  it('invited, no account: creates it (invitation token travels on) and joins the organisation', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({})
    expect(await signInAction({ ...input, inviteToken: 'from-link' })).toEqual({ ok: true, redirect: '/reports', step: 'created' })
    expect(state.provider.signUp).toHaveBeenCalledWith(expect.objectContaining({ email: 'new@x.test', invited: true, emailConfirmed: false, pending: { org: 'acme', invite: 'from-link', redirect: '/reports' } }), expect.anything())
    expect(state.joined).toEqual([{ user: { id: 'new-user', email: 'new@x.test' }, slug: 'acme', invite: 'from-link' }])
  })

  it('a matching invite token proves the address (no confirmation email)', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({})
    state.tokenMatches = true
    await signInAction({ ...input, inviteToken: 'from-link' })
    expect(state.provider.signUp).toHaveBeenCalledWith(expect.objectContaining({ emailConfirmed: true }), expect.anything())
  })

  it('Supabase sign-up without a matching invite token: joins only with the token from the link (requireInviteToken)', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({})
    await signInAction(input) // typed the invited address, no link
    expect(state.joined[0].invite).toBeNull() // never the invitation's own token from the database
    expect(state.joinOptions[0]).toEqual({ requireInviteToken: true })
  })

  it('a proven address (matching token) joins without the extra requirement', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({})
    state.tokenMatches = true
    await signInAction({ ...input, inviteToken: 'from-link' })
    expect(state.joinOptions[0]).toEqual({ requireInviteToken: false })
  })

  it('built-in with confirmation pending → /check-email, no workspace join yet', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ id: 'builtin', signUp: vi.fn(async () => ({ user: { id: 'n' }, signedIn: false })) })
    expect(await signInAction(input)).toEqual({ ok: true, redirect: '/check-email?email=new%40x.test', step: 'confirm_email' })
    expect(state.joined).toEqual([])
  })

  it('lockout / rate limits / unconfirmed email surface as-is (no invitation probing)', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    for (const code of ['locked', 'rate_limited', 'email_not_confirmed'] as const) {
      state.provider = stubProvider({ signInWithPassword: vi.fn(async () => { throw new AuthError(code, `msg ${code}`) }) })
      expect(await signInAction(input)).toEqual({ ok: false, error: `msg ${code}`, code })
      expect(state.provider.signUp).not.toHaveBeenCalled()
    }
  })

  it('app-side throttle per address (pen test DYN-06): after 20 tries in the window, refused before the provider is asked', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    const signIn = vi.fn(async () => { throw new AuthError('locked', 'locked') })
    state.provider = stubProvider({ signInWithPassword: signIn })
    const who = { ...input, email: `throttle-${Date.now()}@x.test` }
    for (let i = 0; i < 20; i++) await signInAction(who)
    const calls = signIn.mock.calls.length
    expect(await signInAction(who)).toMatchObject({ ok: false, code: 'rate_limited' })
    expect(signIn.mock.calls.length).toBe(calls)
  })

  it('no organisation entered: opens the one workspace the verified account belongs to', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ signInWithPassword: vi.fn(async () => ({ id: 'u-1', email: 'a@x.test' })) })
    expect(await signInAction({ ...input, org: ' ' })).toEqual({ ok: true, redirect: '/reports', step: 'signed_in' })
    expect(state.soleCalls).toEqual(['u-1'])
    expect(state.entered.map((e) => e.slug)).toEqual(['acme'])
  })

  it('no organisation entered and several (or no) workspaces: asks for it and signs out', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    const signOut = vi.fn(async () => undefined)
    state.provider = stubProvider({ signInWithPassword: vi.fn(async () => ({ id: 'u-1', email: 'a@x.test' })), signOut })
    state.soleSlug = null
    expect(await signInAction({ ...input, org: '' })).toEqual({ ok: false, error: 'Enter your organisation to sign in.' })
    expect(signOut).toHaveBeenCalledTimes(1)
    expect(state.entered).toEqual([])
  })

  it('no organisation entered and a wrong password: the generic failure, no lookup, no account created', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({})
    expect(await signInAction({ ...input, org: '' })).toEqual({ ok: false, error: "Invalid email, password or organisation. If you're new, ask an admin to invite you first." })
    expect(state.soleCalls).toEqual([])
    expect(state.provider.signUp).not.toHaveBeenCalled()
  })

  it('an organisation entered: no lookup', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    state.provider = stubProvider({ signInWithPassword: vi.fn(async () => ({ id: 'u-1', email: 'a@x.test' })) })
    await signInAction(input)
    expect(state.soleCalls).toEqual([])
  })

  it('validates input', async () => {
    const { signInAction } = await import('@/app/actions/auth')
    expect(await signInAction({ ...input, password: '' })).toEqual({ ok: false, error: 'Email and password are required.' })
  })
})
