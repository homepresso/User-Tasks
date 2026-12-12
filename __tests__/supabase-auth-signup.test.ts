import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Supabase Auth sign-up (pen test DYN-03 / DYN-04): an invitation link proves
 * the address, so the account is created confirmed in the invited workspace
 * (adopt_invited_signup). Without proof the server creates it UNCONFIRMED
 * (admin createUser, never public GoTrue sign-up) and sends the confirmation
 * link to the configured public URL — unless auth.require_email_confirmation
 * is explicitly off. A correct password never confirms an account. Setting a
 * password needs a recent recovery session or the current password.
 */

const h = vi.hoisted(() => ({
  createUser: vi.fn(async (..._a: unknown[]) => ({ data: { user: { id: 'u1', email: 'a@x.example' } }, error: null })),
  updateUserById: vi.fn(async (..._a: unknown[]) => ({ data: null, error: null })),
  signUp: vi.fn(async (..._a: unknown[]) => ({ data: { user: { id: 'u1', email: 'a@x.example' }, session: null }, error: null })),
  resend: vi.fn(async (..._a: unknown[]) => ({ data: {}, error: null })),
  rpc: vi.fn(async (..._a: unknown[]) => ({ data: true, error: null })),
  signInWithPassword: vi.fn(async (..._a: unknown[]) => ({ data: { user: { id: 'u1', email: 'a@x.example' }, session: {} }, error: null })),
  getUser: vi.fn(async () => ({ data: { user: { id: 'u1', email: 'a@x.example' } }, error: null })),
  getSession: vi.fn(async () => ({ data: { session: { access_token: '' } } })),
  updateUser: vi.fn(async (..._a: unknown[]) => ({ data: { user: { id: 'u1', email: 'a@x.example' } }, error: null })),
  probeSignIn: vi.fn(async (..._a: unknown[]) => ({ data: { session: {} }, error: null })),
  options: {} as Record<string, unknown>,
}))
vi.mock('@/lib/supabase/server', () => ({ createSupabaseAuthClient: async () => ({ auth: { signUp: h.signUp, signInWithPassword: h.signInWithPassword, resend: h.resend, getUser: h.getUser, getSession: h.getSession, updateUser: h.updateUser } }) }))
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ auth: { signInWithPassword: h.probeSignIn, signOut: async () => ({}) } }) }))
vi.mock('@/lib/providers/db', () => ({ getEphemeralAuthClient: () => ({ auth: { signInWithPassword: h.probeSignIn, signOut: async () => ({}) } }), getServiceDb: () => ({ auth: { admin: { createUser: h.createUser, updateUserById: h.updateUserById } }, rpc: h.rpc }) }))
vi.mock('@/lib/config', () => ({ getProviderConfig: async () => ({ options: h.options }) }))
vi.mock('@/lib/config/bootstrap', () => ({ configuredAppUrl: () => 'https://app.example.com', getBootstrapConfig: () => ({}), supabaseUrl: () => 'http://sb', supabaseAnonKey: () => 'anon' }))

import { hasRecentRecovery, supabaseAuthProvider } from '@/lib/providers/auth/supabase'

const PW = 'Long-enough-pw-42'
const jwt = (amr: unknown) => `x.${Buffer.from(JSON.stringify({ amr })).toString('base64url')}.y`

beforeEach(() => { vi.clearAllMocks(); h.options = {} })

describe('Supabase sign-up', () => {
  it('an invitation link creates the account confirmed, in the invited workspace', async () => {
    const r = await supabaseAuthProvider.signUp({ email: 'a@x.example', password: PW, emailConfirmed: true, invited: true, provisionTenantId: 'T1', pending: { invite: 'tok' } })
    expect(h.createUser).toHaveBeenCalledWith(expect.objectContaining({ email_confirm: true, app_metadata: { provision_tenant_id: 'T1' } }))
    expect(h.rpc).toHaveBeenCalledWith('adopt_invited_signup', { p_user_id: 'u1', p_invite_token: 'tok' })
    expect(h.signUp).not.toHaveBeenCalled()
    expect(r.signedIn).toBe(true)
  })

  it('without proof: created unconfirmed by the server, link sent to APP_URL, never public sign-up', async () => {
    const r = await supabaseAuthProvider.signUp({ email: 'a@x.example', password: PW, provisionTenantId: 'T1', origin: 'http://localhost:3000' })
    expect(h.signUp).not.toHaveBeenCalled()
    const arg = h.createUser.mock.calls[0][0] as Record<string, unknown>
    expect(arg.email_confirm).toBe(false)
    expect(arg.app_metadata).toBeUndefined()
    expect(h.resend).toHaveBeenCalledWith({ type: 'signup', email: 'a@x.example', options: { emailRedirectTo: 'https://app.example.com/auth/callback?redirect=%2Fhome' } })
    expect(r.signedIn).toBe(false)
  })

  it('confirmation explicitly switched off: created confirmed, but no workspace without proof', async () => {
    h.options = { require_email_confirmation: 'false' }
    await supabaseAuthProvider.signUp({ email: 'a@x.example', password: PW, provisionTenantId: 'T1' })
    const arg = h.createUser.mock.calls[0][0] as Record<string, unknown>
    expect(arg.email_confirm).toBe(true)
    expect(arg.app_metadata).toBeUndefined()
  })

  it('a correct password never confirms an unconfirmed account', async () => {
    h.options = { require_email_confirmation: 'off' }
    h.signInWithPassword.mockResolvedValueOnce({ data: { user: null, session: null } as never, error: { message: 'Email not confirmed', code: 'email_not_confirmed' } as never })
    await expect(supabaseAuthProvider.signInWithPassword('a@x.example', PW)).rejects.toMatchObject({ code: 'email_not_confirmed' })
    expect(h.updateUserById).not.toHaveBeenCalled()
  })

  it('weak passwords are refused on every path', async () => {
    for (const bad of ['short1!', 'abcdefghijkl', 'Password123!', '1234567890']) {
      await expect(supabaseAuthProvider.signUp({ email: 'a@x.example', password: bad })).rejects.toMatchObject({ code: 'weak_password' })
      await expect(supabaseAuthProvider.resetPassword({ password: bad })).rejects.toMatchObject({ code: 'weak_password' })
      await expect(supabaseAuthProvider.admin.setPassword('u1', bad)).rejects.toMatchObject({ code: 'weak_password' })
      await expect(supabaseAuthProvider.admin.createUser({ email: 'a@x.example', password: bad })).rejects.toMatchObject({ code: 'weak_password' })
    }
    expect(h.createUser).not.toHaveBeenCalled()
  })
})

describe('setting a password (DYN-04)', () => {
  const now = Math.floor(Date.now() / 1000)
  it('hasRecentRecovery reads a recent recovery amr only (a sign-in link or email code is not a reset)', () => {
    expect(hasRecentRecovery(jwt([{ method: 'recovery', timestamp: now - 60 }]))).toBe(true)
    expect(hasRecentRecovery(jwt([{ method: 'otp', timestamp: now - 30 }]))).toBe(false)
    expect(hasRecentRecovery(jwt([{ method: 'magiclink', timestamp: now - 30 }]))).toBe(false)
    expect(hasRecentRecovery(jwt([{ method: 'email/signup', timestamp: now - 30 }]))).toBe(false)
    expect(hasRecentRecovery(jwt([{ method: 'recovery', timestamp: now - 3600 }]))).toBe(false)
    expect(hasRecentRecovery(jwt([{ method: 'password', timestamp: now }]))).toBe(false)
    expect(hasRecentRecovery('garbage')).toBe(false)
  })

  it('a fresh reset-link session sets the password', async () => {
    h.getSession.mockResolvedValueOnce({ data: { session: { access_token: jwt([{ method: 'recovery', timestamp: now - 10 }]) } } })
    await supabaseAuthProvider.resetPassword({ password: PW })
    expect(h.updateUser).toHaveBeenCalledWith({ password: PW })
  })

  it('a fresh sign-in-link session still needs the current password', async () => {
    h.getSession.mockResolvedValueOnce({ data: { session: { access_token: jwt([{ method: 'magiclink', timestamp: now - 5 }]) } } })
    await expect(supabaseAuthProvider.resetPassword({ password: PW })).rejects.toMatchObject({ code: 'reauthentication_required' })
    h.getSession.mockResolvedValueOnce({ data: { session: { access_token: jwt([{ method: 'otp', timestamp: now - 5 }]) } } })
    await expect(supabaseAuthProvider.resetPassword({ password: PW })).rejects.toMatchObject({ code: 'reauthentication_required' })
    expect(h.updateUser).not.toHaveBeenCalled()
  })

  it('an ordinary session needs the current password, and it must be right', async () => {
    h.getSession.mockResolvedValue({ data: { session: { access_token: jwt([{ method: 'password', timestamp: now }]) } } })
    await expect(supabaseAuthProvider.resetPassword({ password: PW })).rejects.toMatchObject({ code: 'reauthentication_required' })
    h.probeSignIn.mockResolvedValueOnce({ data: { session: null } as never, error: { message: 'Invalid login credentials' } as never })
    await expect(supabaseAuthProvider.resetPassword({ password: PW, currentPassword: 'wrong' })).rejects.toMatchObject({ code: 'invalid_credentials' })
    expect(h.updateUser).not.toHaveBeenCalled()
    await supabaseAuthProvider.resetPassword({ password: PW, currentPassword: 'Right-one-123' })
    expect(h.updateUser).toHaveBeenCalledWith({ password: PW })
  })

  // supabase/config.toml secure_password_change = true (pen test V-1): GoTrue wants its own
  // nonce on a session older than 24 hours. The app has just checked the current password.
  it('with secure_password_change on, a checked current password still changes it (admin API, that user only)', async () => {
    const reauth = { message: 'Password update requires reauthentication', code: 'reauthentication_needed', status: 400 }
    h.getSession.mockResolvedValue({ data: { session: { access_token: jwt([{ method: 'password', timestamp: now - 3 * 86400 }]) } } })
    h.updateUser.mockResolvedValueOnce({ data: { user: null } as never, error: reauth as never })
    h.updateUserById.mockResolvedValueOnce({ data: { user: { id: 'u1', email: 'a@x.example' } } as never, error: null })
    await expect(supabaseAuthProvider.resetPassword({ password: PW, currentPassword: 'Right-one-123' })).resolves.toMatchObject({ id: 'u1' })
    expect(h.updateUserById).toHaveBeenCalledWith('u1', { password: PW })

    // Never without the app's own check: a reset-link session gets Supabase's error, not the fallback.
    h.updateUserById.mockClear()
    h.getSession.mockResolvedValueOnce({ data: { session: { access_token: jwt([{ method: 'recovery', timestamp: now - 10 }]) } } })
    h.updateUser.mockResolvedValueOnce({ data: { user: null } as never, error: reauth as never })
    await expect(supabaseAuthProvider.resetPassword({ password: PW })).rejects.toBeTruthy()
    // …and other errors are not retried either.
    h.updateUser.mockResolvedValueOnce({ data: { user: null } as never, error: { message: 'Password should be at least 10 characters', code: 'weak_password' } as never })
    await expect(supabaseAuthProvider.resetPassword({ password: PW, currentPassword: 'Right-one-123' })).rejects.toMatchObject({ code: 'weak_password' })
    expect(h.updateUserById).not.toHaveBeenCalled()
  })
})

describe('Supabase Auth settings (supabase/config.toml, pen test V-1)', () => {
  it('match the app password policy and require reauthentication to change a password', async () => {
    const { readFileSync } = await import('node:fs')
    const { PASSWORD_MIN_LENGTH } = await import('@/lib/providers/auth/password-policy')
    const toml = readFileSync('supabase/config.toml', 'utf8')
    const email = toml.slice(toml.indexOf('[auth.email]'), toml.indexOf('\n[', toml.indexOf('[auth.email]') + 1))
    expect(toml).toMatch(new RegExp(`^minimum_password_length = ${PASSWORD_MIN_LENGTH}$`, 'm'))
    expect(toml).toMatch(/^password_requirements = "letters_digits"$/m)
    expect(email).toMatch(/^secure_password_change = true$/m)
  })
})
