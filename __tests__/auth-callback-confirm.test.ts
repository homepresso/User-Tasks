/**
 * /auth/callback: email confirmation links (token_hash + type, verified with
 * verifyOtp) next to the unchanged OAuth / recovery code exchange. The target
 * is always a same-origin path; a link that can't be verified never signs in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  verifyOtp: null as null | ((args: { token_hash: string; type: string }) => Promise<unknown>),
  exchange: null as null | ((code: string) => Promise<unknown>),
  sessionUser: null as null | { id: string; email?: string },
  applied: [] as Array<{ userId: string; org: string }>,
  applyOutcome: 'joined' as string,
  soleSlug: 'harbor-lane' as string | null,
  touched: [] as string[],
}))

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseAuthClient: async () => ({
    auth: {
      verifyOtp: (args: { token_hash: string; type: string }) => state.verifyOtp!(args),
      exchangeCodeForSession: (code: string) => state.exchange!(code),
    },
  }),
  getCachedUser: async () => state.sessionUser,
}))
vi.mock('@/lib/providers/auth', async () => {
  const { supabaseAuthProvider } = await import('@/lib/providers/auth/supabase')
  return { getAuthProvider: async () => supabaseAuthProvider }
})
vi.mock('@/lib/providers/auth/provisioning', () => ({
  applyOrgOnSignIn: async (user: { id: string }, org: string) => { state.applied.push({ userId: user.id, org }); return state.applyOutcome },
  soleOrgSlug: async () => state.soleSlug,
}))
vi.mock('@/lib/last-seen', () => ({ touchUserLastSeen: async (id: string) => { state.touched.push(id) } }))

const ORIGIN = 'http://app.test'
const USER = { id: 'u-1', email: 'riley@example.com', user_metadata: {} }

async function get(query: string): Promise<{ status: number; location: string }> {
  const { GET } = await import('@/app/auth/callback/route')
  const res = await GET(new Request(`${ORIGIN}/auth/callback?${query}`))
  return { status: res.status, location: res.headers.get('location') ?? '' }
}

beforeEach(() => {
  state.verifyOtp = vi.fn(async () => ({ data: { user: USER, session: { access_token: 'a' } }, error: null }))
  state.exchange = vi.fn(async () => ({ data: { user: USER, session: { access_token: 'a' } }, error: null }))
  state.sessionUser = null
  state.applied = []
  state.applyOutcome = 'joined'
  state.soleSlug = 'harbor-lane'
  state.touched = []
})

describe('/auth/callback: confirmation link (token_hash)', () => {
  it('verifies the token and lands signed in on /home', async () => {
    const res = await get('token_hash=pkce_abcdef0123456789&type=email')
    expect(state.verifyOtp).toHaveBeenCalledWith({ token_hash: 'pkce_abcdef0123456789', type: 'email' })
    expect(state.exchange).not.toHaveBeenCalled()
    expect(res.location).toBe(`${ORIGIN}/home`)
    expect(state.touched).toEqual(['u-1'])
  })

  it('accepts type=signup and keeps a same-origin target from redirect_to (the template’s {{ .RedirectTo }})', async () => {
    const linked = encodeURIComponent(`${ORIGIN}/auth/callback?redirect=${encodeURIComponent('/api/oauth/authorize?client_id=cli')}&org=acme`)
    const res = await get(`token_hash=abcdef0123456789&type=signup&redirect_to=${linked}`)
    expect(state.verifyOtp).toHaveBeenCalledWith({ token_hash: 'abcdef0123456789', type: 'signup' })
    expect(state.applied).toEqual([{ userId: 'u-1', org: 'acme' }])
    expect(res.location).toBe(`${ORIGIN}/api/oauth/authorize?client_id=cli`)
  })

  it('redirect_to left unescaped by the template still yields its target and org', async () => {
    const res = await get(`token_hash=abcdef0123456789&type=email&redirect_to=${ORIGIN}/auth/callback?redirect=%2Freports&org=acme`)
    expect(state.applied).toEqual([{ userId: 'u-1', org: 'acme' }])
    expect(res.location).toBe(`${ORIGIN}/reports`)
  })

  it('bad or expired token: never signed in, the sign-in page explains', async () => {
    state.verifyOtp = vi.fn(async () => ({ data: { user: null, session: null }, error: { message: 'Email link is invalid or has expired', status: 403 } }))
    const res = await get('token_hash=abcdef0123456789&type=email')
    expect(res.location).toBe(`${ORIGIN}/login?error=confirm_link_invalid`)
    expect(state.touched).toEqual([])
  })

  it('a malformed token or an unsupported type is refused before calling Supabase', async () => {
    expect((await get('token_hash=%3Cscript%3E&type=email')).location).toBe(`${ORIGIN}/login?error=confirm_link_invalid`)
    expect((await get('token_hash=abcdef0123456789&type=recovery')).location).toBe(`${ORIGIN}/login?error=confirm_link_invalid`)
    expect((await get('token_hash=abcdef0123456789&type=magiclink')).location).toBe(`${ORIGIN}/login?error=confirm_link_invalid`)
    expect(state.verifyOtp).not.toHaveBeenCalled()
  })

  it('opened twice: the second click finds the session and carries on', async () => {
    state.verifyOtp = vi.fn(async () => ({ data: { user: null, session: null }, error: { message: 'expired' } }))
    state.sessionUser = { id: 'u-1', email: 'riley@example.com' }
    expect((await get('token_hash=abcdef0123456789&type=email&redirect=%2Freports')).location).toBe(`${ORIGIN}/reports`)
  })

  it('open-redirect attempts collapse to /home', async () => {
    for (const target of ['https://evil.example', '//evil.example', '/\\evil.example', '/%09/evil.example'.replace('%09', '\t'), 'javascript:alert(1)']) {
      const enc = encodeURIComponent(target)
      expect((await get(`token_hash=abcdef0123456789&type=email&redirect=${enc}`)).location, target).toBe(`${ORIGIN}/home`)
      expect((await get(`token_hash=abcdef0123456789&type=email&next=${enc}`)).location, target).toBe(`${ORIGIN}/home`)
      const linked = encodeURIComponent(`${ORIGIN}/auth/callback?redirect=${enc}`)
      expect((await get(`token_hash=abcdef0123456789&type=email&redirect_to=${linked}`)).location, target).toBe(`${ORIGIN}/home`)
    }
    // A redirect_to that isn't an /auth/callback URL is ignored entirely.
    const foreign = encodeURIComponent('https://evil.example/phish?redirect=/reports&org=acme')
    expect((await get(`token_hash=abcdef0123456789&type=email&redirect_to=${foreign}`)).location).toBe(`${ORIGIN}/home`)
    expect(state.applied).toEqual([])
  })

  it('verified without a session: the sign-in page with the email and the one organisation prefilled', async () => {
    state.verifyOtp = vi.fn(async () => ({ data: { user: USER, session: null }, error: null }))
    const res = await get('token_hash=abcdef0123456789&type=email')
    expect(res.location).toBe(`${ORIGIN}/login?confirmed=1&email=riley%40example.com&org=harbor-lane`)
    expect(state.touched).toEqual([])
  })
})

describe('/auth/callback: OAuth / recovery code (unchanged)', () => {
  it('exchanges the code and follows the sanitised redirect', async () => {
    const res = await get('code=abc&redirect=%2Freports')
    expect(state.exchange).toHaveBeenCalledWith('abc')
    expect(state.verifyOtp).not.toHaveBeenCalled()
    expect(res.location).toBe(`${ORIGIN}/reports`)
    expect((await get('code=abc&redirect=https%3A%2F%2Fevil.example')).location).toBe(`${ORIGIN}/home`)
  })

  it('applies org and refuses without an invitation as before', async () => {
    state.applyOutcome = 'no_invite'
    expect((await get('code=abc&org=acme')).location).toBe(`${ORIGIN}/login?error=no_invite&org=acme`)
  })

  it('a failed exchange (or no code) still reports auth_callback_error', async () => {
    state.exchange = vi.fn(async () => ({ data: { user: null }, error: { message: 'bad code' } }))
    expect((await get('code=abc')).location).toBe(`${ORIGIN}/login?error=auth_callback_error`)
    expect((await get('')).location).toBe(`${ORIGIN}/login?error=auth_callback_error`)
  })
})
