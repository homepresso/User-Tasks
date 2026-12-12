import { configuredAppUrl, getBootstrapConfig } from '@/lib/config/bootstrap'
import { getServiceDb } from '@/lib/providers/db'
import { sanitizeRedirect } from '@/lib/safe-redirect'
import { dbIdentityFor } from './db-identity'
import { assertPasswordPolicy } from './password-policy'
import { AuthError, type AuthProvider, type SessionUser } from './types'

/**
 * Supabase Auth, server side. The same Supabase calls the browser used to make
 * (signInWithPassword, signUp, signInWithOAuth, resetPasswordForEmail,
 * updateUser, signOut) now run in server actions / routes through the
 * cookie-bound @supabase/ssr client, which writes the session as httpOnly
 * cookies (lib/supabase/server.ts). Sessions, refresh, email templates, rate
 * limits and SSO configuration all stay in Supabase, so behaviour is
 * unchanged apart from where the calls happen.
 */

async function authClient() {
  const { createSupabaseAuthClient } = await import('@/lib/supabase/server')
  return createSupabaseAuthClient()
}

/**
 * Is a confirmation email required before the first sign-in? Yes, unless the
 * instance option `auth.require_email_confirmation`
 * (AUTH_REQUIRE_EMAIL_CONFIRMATION) is explicitly off (pen test DYN-03).
 * The app creates every account itself (admin createUser), so Supabase's own
 * "Confirm email" setting and public sign-up are not relied on.
 */
async function confirmationSwitchedOff(): Promise<boolean> {
  const { emailConfirmationRequired } = await import('./options')
  return !(await emailConfirmationRequired())
}

/** Where a confirmation link lands: the configured public URL, never Supabase's Site URL. */
function confirmationRedirect(origin: string, redirectTo?: string): string {
  if (redirectTo) return redirectTo
  return callbackUrl((configuredAppUrl()?.trim() || origin).replace(/\/+$/, ''), { redirect: '/home' })
}

function serviceAuthAdmin() {
  return (getServiceDb() as unknown as { auth: { admin: any } }).auth.admin // eslint-disable-line @typescript-eslint/no-explicit-any
}

function toSessionUser(user: { id: string; email?: string; user_metadata?: Record<string, unknown> }): SessionUser {
  return { id: user.id, ...(user.email ? { email: user.email } : {}), user_metadata: user.user_metadata ?? {} }
}

function mapError(error: { message?: string; code?: string; status?: number }): AuthError {
  const message = error.message || 'Authentication failed'
  const code = error.code ?? ''
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(message)) return new AuthError('invalid_credentials', message)
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(message)) return new AuthError('email_not_confirmed', message)
  if (code === 'user_already_exists' || /already registered|already exists/i.test(message)) return new AuthError('user_exists', message)
  if (code === 'weak_password' || /password should/i.test(message)) return new AuthError('weak_password', message)
  if (code === 'over_request_rate_limit' || code === 'over_email_send_rate_limit' || error.status === 429) return new AuthError('rate_limited', message)
  if (code === 'signup_disabled') return new AuthError('signup_disabled', message)
  return new AuthError('provider_error', message)
}

/** The OAuth providers configured in Supabase that the login page offers. */
const SUPABASE_SSO: Record<string, { provider: 'google' | 'azure'; scopes?: string }> = {
  google: { provider: 'google' },
  microsoft: { provider: 'azure', scopes: 'email openid profile' },
  azure: { provider: 'azure', scopes: 'email openid profile' },
}

/**
 * `redirect` and `org` from a confirmation link's redirect_to (an /auth/callback
 * URL). Anything else, or anything unparsable, gives nothing.
 */
export function linkedCallbackParams(raw: string | null | undefined): { redirect: string | null; org: string | null } {
  if (!raw) return { redirect: null, org: null }
  try {
    const url = new URL(raw)
    if (!/^https?:$/.test(url.protocol) || url.pathname !== '/auth/callback') return { redirect: null, org: null }
    return { redirect: url.searchParams.get('redirect'), org: url.searchParams.get('org') }
  } catch {
    return { redirect: null, org: null }
  }
}

/** The invitation token a sign-in link's redirect_to carries (same rules as linkedCallbackParams). */
function linkedInvite(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (!/^https?:$/.test(url.protocol) || url.pathname !== '/auth/callback') return null
    const invite = url.searchParams.get('invite')
    return invite && /^[A-Za-z0-9_-]{8,200}$/.test(invite) ? invite : null
  } catch {
    return null
  }
}

/** Link types the callback verifies with a token_hash: email address confirmation only. */
const CONFIRMATION_LINK_TYPES: ReadonlySet<string> = new Set(['email', 'signup'])

function callbackUrl(origin: string, params: Record<string, string | null | undefined>): string {
  const query = Object.entries(params)
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`)
    .join('&')
  return `${origin}/auth/callback${query ? `?${query}` : ''}`
}

/**
 * A proven invited sign-up lands only in the invited workspace: the service-role
 * database function moves the account there and soft-deletes its empty
 * personal workspace. Best effort (an older database without the function
 * keeps the personal workspace, as before).
 */
export async function adoptInvitedSignup(userId: string, inviteToken: string | null = null): Promise<boolean> {
  try {
    const { data, error } = await (getServiceDb() as any).rpc('adopt_invited_signup', { p_user_id: userId, p_invite_token: inviteToken }) // eslint-disable-line @typescript-eslint/no-explicit-any
    if (error) console.warn('[auth] adopt_invited_signup failed:', error.message)
    return data === true
  } catch (error) {
    console.warn('[auth] adopt_invited_signup failed:', (error as Error)?.message ?? error)
    return false
  }
}

/** How long after a reset link's sign-in the password may be set without the current one. */
export const RECOVERY_WINDOW_SECONDS = 600

/**
 * The JWT's amr claim shows a password-RECOVERY sign-in within the window.
 * Only `recovery` counts: the reset email (resetPasswordForEmail, PKCE)
 * always lands with amr `recovery`. A sign-in link (`magiclink`) or an
 * email code (`otp`) is a sign-in, not a reset: it must not let someone
 * change the password without the current one.
 */
export function hasRecentRecovery(accessToken: string | null | undefined, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!accessToken) return false
  try {
    const payload = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { amr?: Array<{ method?: string; timestamp?: number }> }
    return (payload.amr ?? []).some((a) => a?.method === 'recovery' && typeof a.timestamp === 'number' && nowSeconds - a.timestamp <= RECOVERY_WINDOW_SECONDS && a.timestamp <= nowSeconds + 60)
  } catch {
    return false
  }
}

/** GoTrue's answer when secure_password_change wants a reauthentication nonce. */
function isReauthenticationNeeded(error: { code?: unknown; message?: unknown }): boolean {
  return error.code === 'reauthentication_needed' || /reauthentication/i.test(String(error.message ?? ''))
}

/** Check a password without touching the request's session cookies. */
async function passwordMatches(email: string, password: string): Promise<boolean> {
  const { getEphemeralAuthClient } = await import('@/lib/providers/db')
  const probe = getEphemeralAuthClient()
  const { data, error } = await probe.auth.signInWithPassword({ email, password })
  if (error || !data.session) return false
  await probe.auth.signOut({ scope: 'local' }).catch(() => undefined)
  return true
}

/**
 * Supabase sends the confirmation email (its template) for an unconfirmed
 * account; the cookie-bound client keeps the PKCE verifier, so the link's
 * code is exchanged at /auth/callback. Unknown / confirmed addresses and
 * mailer errors are not surfaced (no account enumeration).
 */
async function sendConfirmation(email: string, redirectTo: string): Promise<void> {
  try {
    const { error } = await (await authClient()).auth.resend({ type: 'signup', email, options: { emailRedirectTo: redirectTo } })
    if (error && mapError(error).code === 'rate_limited') throw mapError(error)
    if (error) console.warn('[auth] confirmation email not sent:', error.message)
  } catch (error) {
    if (error instanceof AuthError) throw error
    console.warn('[auth] confirmation email not sent:', (error as Error)?.message ?? error)
  }
}

export const supabaseAuthProvider: AuthProvider = {
  id: 'supabase',
  onPrem: false,

  async getSessionUser() {
    const { getCachedUser } = await import('@/lib/supabase/server')
    return getCachedUser()
  },

  async signInWithPassword(email, password) {
    const client = await authClient()
    // An unconfirmed account stays unconfirmed until its link is opened: a
    // correct password never confirms it (pen test DYN-03).
    const { data, error } = await client.auth.signInWithPassword({ email, password })
    if (error || !data.user || !data.session) throw mapError(error ?? { message: 'Sign-in failed' })
    return toSessionUser(data.user)
  },

  async signUp(input) {
    assertPasswordPolicy(input.password)
    // The address is already proven (an invitation link's token), or this
    // instance switched confirmation off: create the account confirmed (no
    // confirmation email) and sign in.
    if (input.emailConfirmed || await confirmationSwitchedOff()) {
      const { data: created, error: createError } = await serviceAuthAdmin().createUser({
        email: input.email, password: input.password, email_confirm: true,
        user_metadata: { full_name: input.displayName ?? input.email.split('@')[0] },
        // An invitation link (proven address): the account is created in that workspace, without a personal one
        // (handle_new_user, migration 20270214100000). app_metadata is service-role only.
        ...(input.emailConfirmed && input.provisionTenantId ? { app_metadata: { provision_tenant_id: input.provisionTenantId } } : {}),
      })
      if (createError) throw mapError(createError)
      // GoTrue writes app_metadata after the auth.users insert, so the trigger
      // above never sees it: move the account into the invited workspace now
      // and retire its just-created, empty personal workspace (migration
      // 20270217100000; reads app_metadata only, never user_metadata).
      if (input.emailConfirmed && input.provisionTenantId && created?.user?.id) await adoptInvitedSignup(created.user.id, input.pending?.invite ?? null)
      const { data, error } = await (await authClient()).auth.signInWithPassword({ email: input.email, password: input.password })
      if (error || !data.user) throw mapError(error ?? { message: 'Account created: sign in with your new password.' })
      return { user: toSessionUser(data.user), signedIn: Boolean(data.session) }
    }
    // Self-service (no proven invitation): created UNCONFIRMED by the server —
    // whatever the project's own "Confirm email" setting — and the
    // confirmation link is sent to the configured public URL. Public GoTrue
    // sign-up is not used, so the project can disable it (pen test DYN-03 / DYN-07).
    const { data: created, error: createError } = await serviceAuthAdmin().createUser({
      email: input.email, password: input.password, email_confirm: false,
      user_metadata: { full_name: input.displayName ?? input.email.split('@')[0] },
    })
    if (createError || !created?.user) throw mapError(createError ?? { message: 'Account creation failed. Please try again.' })
    await sendConfirmation(input.email, confirmationRedirect(input.origin ?? '', input.redirectTo))
    return { user: toSessionUser(created.user), signedIn: false }
  },

  async signOut() {
    await (await authClient()).auth.signOut()
  },

  async startSso(idpId, { redirect, org, origin, passive, fallback, loginHint }) {
    const sso = SUPABASE_SSO[idpId]
    if (!sso) throw new AuthError('not_supported', `Unknown sign-in provider "${idpId}"`)
    // Passive (automatic sign-in, lib/providers/auth/sso/auto.ts): prompt=none
    // at Microsoft / Google; /auth/callback follows `sso` (<idp>.<fallback>)
    // when the provider answers with an error instead of a code.
    const queryParams: Record<string, string> = {}
    if (passive) queryParams.prompt = 'none'
    if (loginHint) queryParams.login_hint = loginHint
    const { data, error } = await (await authClient()).auth.signInWithOAuth({
      provider: sso.provider,
      options: {
        ...(sso.scopes ? { scopes: sso.scopes } : {}),
        ...(Object.keys(queryParams).length ? { queryParams } : {}),
        redirectTo: callbackUrl(origin, { redirect: sanitizeRedirect(redirect), org, sso: passive ? `${idpId}.${fallback ?? 'interactive'}` : null }),
        skipBrowserRedirect: true,
      },
    })
    if (error || !data.url) throw mapError(error ?? { message: 'Could not start sign-in' })
    return data.url
  },

  async handleCallback(request) {
    const { searchParams } = new URL(request.url)
    // A confirmation email's link (template: …/auth/callback?…&token_hash=…&type=email):
    // verified server side, which signs the person in (no PKCE verifier needed,
    // so it works for confirmation emails the server sent).
    const tokenHash = searchParams.get('token_hash')
    if (tokenHash) {
      const type = searchParams.get('type') ?? 'email'
      if (!CONFIRMATION_LINK_TYPES.has(type) || !/^[A-Za-z0-9_-]{8,200}$/.test(tokenHash)) throw new AuthError('invalid_token', 'This link is not valid.')
      // The template passes the link's own target as redirect_to (Supabase's
      // {{ .RedirectTo }}: this app's /auth/callback?redirect=…&org=…): its
      // redirect and org apply; the redirect is still sanitised to a same-origin path.
      const linked = linkedCallbackParams(searchParams.get('redirect_to'))
      const { data, error } = await (await authClient()).auth.verifyOtp({ token_hash: tokenHash, type: type as 'email' | 'signup' })
      if (error || !data?.user) throw new AuthError('invalid_token', error?.message || 'This link has expired or was already used.')
      return {
        user: toSessionUser(data.user),
        redirect: sanitizeRedirect(searchParams.get('redirect') ?? searchParams.get('next') ?? linked.redirect),
        org: searchParams.get('org') ?? linked.org,
        via: 'token_hash',
        signedIn: Boolean(data.session),
      }
    }
    const code = searchParams.get('code')
    if (!code) throw new AuthError('invalid_token', 'Missing authorization code')
    const { data, error } = await (await authClient()).auth.exchangeCodeForSession(code)
    if (error || !data.user) throw mapError(error ?? { message: 'Sign-in failed' })
    return {
      user: toSessionUser(data.user),
      redirect: sanitizeRedirect(searchParams.get('redirect')),
      org: searchParams.get('org'),
    }
  },

  async requestPasswordReset(email, { origin }) {
    const { error } = await (await authClient()).auth.resetPasswordForEmail(email, {
      redirectTo: callbackUrl(origin, { redirect: '/reset-password' }),
    })
    if (error) throw mapError(error)
  },

  async resetPassword({ password, currentPassword }) {
    assertPasswordPolicy(password)
    const client = await authClient()
    // A verified session first (getUser asks Supabase), then its token's amr.
    const { data: who } = await client.auth.getUser()
    if (!who?.user) throw new AuthError('not_authenticated', 'Your reset link has expired: request a new one.')
    const { data: { session } } = await client.auth.getSession()
    let reauthenticated = false
    if (!hasRecentRecovery(session?.access_token)) {
      if (!currentPassword) throw new AuthError('reauthentication_required', 'Enter your current password to set a new one.')
      if (!who.user.email || !(await passwordMatches(who.user.email, currentPassword))) {
        throw new AuthError('invalid_credentials', 'Your current password is incorrect.')
      }
      reauthenticated = true
    }
    const { data, error } = await client.auth.updateUser({ password })
    // Supabase's secure_password_change (pen test V-1; supabase/config.toml) refuses a
    // password change on a session older than 24 hours without its own nonce. The
    // current password was just checked above (that is the reauthentication), so the
    // change goes through the admin API for that user instead.
    if (error && reauthenticated && isReauthenticationNeeded(error)) {
      const { data: admin, error: adminError } = await getServiceDb().auth.admin.updateUserById(who.user.id, { password })
      if (adminError || !admin?.user) throw mapError(adminError ?? { message: 'Password change failed' })
      return toSessionUser(admin.user)
    }
    if (error || !data.user) throw mapError(error ?? { message: 'Not signed in' })
    return toSessionUser(data.user)
  },

  async resendConfirmation(email, { origin, redirectTo }) {
    await sendConfirmation(email, confirmationRedirect(origin, redirectTo))
  },

  async verifyEmail() {
    // Supabase confirms addresses itself (its link lands on /auth/callback).
    throw new AuthError('not_supported', 'Email confirmation is handled by Supabase Auth')
  },

  async sendMagicLink(email, { origin, redirect, org, invite }) {
    // An existing account only (shouldCreateUser: false: Supabase never signs
    // anyone up here). The link's target is this app's /auth/callback: with
    // the repo's Magic Link template it opens /sign-in-link (token_hash, any
    // browser); with Supabase's default {{ .ConfirmationURL }} it comes back
    // with a PKCE code, exchanged at /auth/callback in the same browser.
    // Every error is swallowed (an unknown address, Supabase's per-address
    // rate limit, the mailer): the caller always answers the same.
    try {
      const { error } = await (await authClient()).auth.signInWithOtp({
        email,
        options: {
          shouldCreateUser: false,
          emailRedirectTo: callbackUrl((configuredAppUrl()?.trim() || origin).replace(/\/+$/, ''), { redirect: sanitizeRedirect(redirect), org, invite }),
        },
      })
      if (error) console.warn('[auth] sign-in link not sent:', error.code ?? error.status ?? 'error')
    } catch (error) {
      console.warn('[auth] sign-in link not sent:', (error as Error)?.message ?? error)
    }
  },

  async verifyMagicLink({ tokenHash, redirectTo, loose }) {
    if (!tokenHash || !/^[A-Za-z0-9_-]{8,200}$/.test(tokenHash)) throw new AuthError('invalid_token', 'This sign-in link is not valid.')
    // 'email' verifies the address's magic link (or, for an unconfirmed
    // account, the confirmation Supabase sends instead): either proves it.
    const { data, error } = await (await authClient()).auth.verifyOtp({ token_hash: tokenHash, type: 'email' })
    if (error || !data?.user || !data.session) throw new AuthError('invalid_token', 'This sign-in link has expired or was already used.')
    const linked = linkedCallbackParams(redirectTo)
    const looseInvite = loose?.invite && /^[A-Za-z0-9_-]{8,200}$/.test(loose.invite) ? loose.invite : null
    return {
      user: toSessionUser(data.user),
      pending: {
        redirect: sanitizeRedirect(linked.redirect ?? loose?.redirect ?? null),
        org: linked.org ?? loose?.org ?? null,
        invite: linkedInvite(redirectTo) ?? looseInvite,
      },
    }
  },

  async loginOptions() {
    const { ssoMicrosoft, ssoGoogle } = getBootstrapConfig()
    const { magicLinkEnabled } = await import('./magic-link')
    return {
      provider: 'supabase',
      password: true,
      magicLink: await magicLinkEnabled('supabase'),
      // Each button only when its Supabase provider is configured (SSO_GOOGLE=1 / SSO_MICROSOFT=1).
      sso: [
        ...(ssoGoogle ? [{ id: 'google', name: 'Google', kind: 'google' as const }] : []),
        ...(ssoMicrosoft ? [{ id: 'microsoft', name: 'Microsoft', kind: 'microsoft' as const }] : []),
      ],
    }
  },

  async realtimeToken() {
    const { getCachedUser } = await import('@/lib/supabase/server')
    if (!(await getCachedUser())) return null
    // getSession() refreshes an expired access token (and rewrites the cookies).
    const { data: { session } } = await (await authClient()).auth.getSession()
    if (!session?.access_token) return null
    return { token: session.access_token, expiresAt: (session.expires_at ?? Math.floor(Date.now() / 1000) + 300) * 1000 }
  },

  getDbIdentity(user) {
    return dbIdentityFor(user)
  },

  admin: {
    async createUser({ email, password, emailConfirmed, metadata }) {
      if (password) assertPasswordPolicy(password)
      const { data, error } = await getServiceDb().auth.admin.createUser({
        email,
        ...(password ? { password } : {}),
        email_confirm: emailConfirmed ?? false,
        user_metadata: metadata ?? {},
      })
      if (error || !data?.user) throw mapError(error ?? { message: 'Auth user creation failed' })
      return { id: data.user.id }
    },
    async deleteUser(userId) {
      const { error } = await getServiceDb().auth.admin.deleteUser(userId)
      if (error) throw mapError(error)
    },
    async setPassword(userId, password) {
      assertPasswordPolicy(password)
      const { error } = await getServiceDb().auth.admin.updateUserById(userId, { password })
      if (error) throw mapError(error)
    },
    async updateEmail(userId, email) {
      const { error } = await getServiceDb().auth.admin.updateUserById(userId, { email, email_confirm: true })
      if (error) throw mapError(error)
    },
    async listIdentities(userId) {
      const { data, error } = await getServiceDb().auth.admin.getUserById(userId)
      if (error) throw mapError(error)
      return (data.user?.identities ?? []).map((identity) => ({
        provider: identity.provider,
        subject: identity.id,
        email: (identity.identity_data?.email as string | undefined) ?? null,
        lastSignInAt: identity.last_sign_in_at ?? null,
      }))
    },
  },
}
