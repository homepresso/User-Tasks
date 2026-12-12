import type { ProviderId } from '@/lib/config/schema'
import type { SsoStartOptions } from './sso/auto'

export type { SsoStartOptions }

/**
 * AuthProvider contract (server only). Every login, logout, password reset,
 * SSO round trip and session lookup goes through the configured provider;
 * the browser never talks to an auth service directly (it posts to server
 * actions and routes, which set httpOnly cookies).
 *
 *  - supabase (default)  Supabase Auth via @supabase/ssr, server side.
 *  - builtin             users, bcrypt hashes and sessions in Postgres
 *                        (schema app_auth), plus any OIDC / SAML IdPs from
 *                        AUTH_SSO_PROVIDERS.
 *  - oidc / saml         built-in sessions with SSO-only sign-in (password
 *                        login and sign-up disabled), IdPs of that type.
 */

/** The signed-in user as call sites see it (a subset of Supabase's User). */
export interface SessionUser {
  id: string
  /** Absent when the provider has no email for the user. */
  email?: string
  user_metadata?: Record<string, unknown>
}

/** Identity for the database (RLS): role + JWT claims, as PostgREST derives them. */
export interface DbIdentity {
  role: 'authenticated'
  claims: Record<string, unknown> & { sub: string; role: 'authenticated' }
}

export type AuthErrorCode =
  | 'invalid_credentials'
  | 'email_not_confirmed'
  | 'locked'
  | 'rate_limited'
  | 'user_exists'
  | 'weak_password'
  | 'invalid_token'
  | 'not_supported'
  | 'signup_disabled'
  | 'sso_failed'
  | 'not_authenticated'
  /** Changing the password needs the current one (no recent recovery link). */
  | 'reauthentication_required'
  | 'provider_error'

export class AuthError extends Error {
  constructor(readonly code: AuthErrorCode, message: string) {
    super(message)
    this.name = 'AuthError'
  }
}

export function isAuthError(error: unknown): error is AuthError {
  return error instanceof AuthError || (error instanceof Error && error.name === 'AuthError' && 'code' in error)
}

/** Request facts the provider records / rate-limits on. */
export interface AuthRequestContext {
  ip?: string | null
  userAgent?: string | null
}

export interface SignUpInput {
  email: string
  password: string
  displayName?: string
  /** Skip the confirmation email (the caller already proved the address, e.g. a matching invite token). */
  emailConfirmed?: boolean
  /** Where the confirmation link lands (Supabase: emailRedirectTo). */
  redirectTo?: string
  /** Request origin (built-in links use APP_URL when it is set). */
  origin?: string
  /** The address has an invitation (built-in sign-up is invitation-only unless allow_signup). */
  invited?: boolean
  /** Built-in: org / invite carried through the confirmation link. */
  pending?: { org?: string; invite?: string; redirect?: string }
  /** Workspace an invitation (with a proven address) creates the account in, without a personal workspace. */
  provisionTenantId?: string
}

export interface SignUpResult {
  user: SessionUser
  /** True when the user is signed in now (no confirmation pending). */
  signedIn: boolean
}

export interface CreateUserInput {
  email: string
  password?: string
  emailConfirmed?: boolean
  metadata?: Record<string, unknown>
  /** Built-in: keep this id (migration, directory sync linking). */
  id?: string
}

export interface LinkedIdentity {
  provider: string
  subject: string
  email: string | null
  lastSignInAt: string | null
}

/** Account administration (service context, no session). */
export interface AuthAdmin {
  createUser(input: CreateUserInput): Promise<{ id: string }>
  deleteUser(userId: string): Promise<void>
  setPassword(userId: string, password: string): Promise<void>
  updateEmail(userId: string, email: string): Promise<void>
  listIdentities(userId: string): Promise<LinkedIdentity[]>
}

/** A sign-in button on the login page. Names only — never client ids or secrets. */
export interface SsoOption {
  id: string
  name: string
  kind: 'google' | 'microsoft' | 'oidc' | 'saml'
}

export interface LoginOptions {
  provider: ProviderId<'auth'>
  password: boolean
  sso: SsoOption[]
  /** A workspace signs in with directory (LDAP / Active Directory) passwords: the form also takes user names. */
  directoryLogin?: boolean
  /** "Email me a sign-in link" is offered (AUTH_MAGIC_LINK, and the instance can deliver email). */
  magicLink?: boolean
}

/** Where a sign-in link goes once it is opened: carried by the link (built-in: stored server side). */
export interface MagicLinkPending {
  org?: string | null
  invite?: string | null
  redirect?: string | null
}

/** The link from a sign-in email, as /sign-in-link received it. */
export interface MagicLinkProof {
  /** Built-in: the one-time token. */
  token?: string | null
  /** Supabase: the template's {{ .TokenHash }}. */
  tokenHash?: string | null
  /** Supabase: the template's {{ .RedirectTo }} (this app's /auth/callback URL with redirect / org / invite). */
  redirectTo?: string | null
  /**
   * Supabase: redirect / org / invite as top-level query parameters (an
   * unencoded {{ .RedirectTo }} splits at its own `&`). Used when
   * redirectTo lacks them; every one is checked again downstream.
   */
  loose?: MagicLinkPending
}

export interface CallbackResult {
  user: SessionUser
  redirect: string
  org: string | null
  /** How the callback signed the person in: an OAuth / recovery `code`, or a confirmation link's `token_hash`. */
  via?: 'code' | 'token_hash'
  /** False when the link was verified but no session came back (then the person signs in themselves). */
  signedIn?: boolean
}

export interface AuthProvider {
  readonly id: ProviderId<'auth'>
  /** Runs fully on-premises / air-gapped (plan: provider catalogue). */
  readonly onPrem: boolean

  /** The signed-in user for this request (cookies), verified, or null. */
  getSessionUser(): Promise<SessionUser | null>
  /** Sign in with email + password; sets the session cookie. */
  signInWithPassword(email: string, password: string, ctx?: AuthRequestContext): Promise<SessionUser>
  /** Create an account with a password. Signs in unless confirmation is pending. */
  signUp(input: SignUpInput, ctx?: AuthRequestContext): Promise<SignUpResult>
  /** End this session (or every session of the user); clears the cookie. */
  signOut(options?: { everywhere?: boolean }): Promise<void>
  /**
   * URL to send the browser to for an SSO sign-in. `passive` asks the IdP to
   * sign the person in without interaction (OIDC prompt=none, SAML
   * IsPassive); see lib/providers/auth/sso/auto.ts for the fallbacks.
   */
  startSso(idpId: string, options: { redirect: string; org: string | null; origin: string } & SsoStartOptions): Promise<string>
  /** Finish a redirect-based sign-in (Supabase OAuth / recovery code). */
  handleCallback(request: Request): Promise<CallbackResult>
  /** Send a password-reset email. Never reveals whether the account exists. */
  requestPasswordReset(email: string, options: { origin: string }, ctx?: AuthRequestContext): Promise<void>
  /**
   * Set a new password: with a reset token (built-in), for a RECENT recovery
   * session (Supabase: the reset link's session, amr `recovery` within
   * RECOVERY_WINDOW_SECONDS; a sign-in link's `magiclink` / `otp` session
   * does NOT count), or for the signed-in user with their verified
   * `currentPassword` (a password change). Anything else is refused with
   * 'reauthentication_required' (pen test DYN-04). Signs in.
   */
  resetPassword(input: { token?: string; password: string; currentPassword?: string }, ctx?: AuthRequestContext): Promise<SessionUser>
  /**
   * Send the confirmation link again to an account that hasn't confirmed its
   * address. Never reveals whether the account exists (no error for an
   * unknown or confirmed address). The link lands on `redirectTo`
   * (Supabase: APP_URL/auth/callback).
   */
  resendConfirmation(email: string, options: { origin: string; redirectTo?: string }, ctx?: AuthRequestContext): Promise<void>
  /** Confirm an email address from the confirmation link; signs in. */
  verifyEmail(token: string, ctx?: AuthRequestContext): Promise<{ user: SessionUser; pending: SignUpInput['pending'] }>
  /**
   * Email a one-time sign-in link to an EXISTING account (never creates
   * one). Silent for an unknown address and for mailer errors: the caller
   * always answers the same (no account enumeration). Absent when the
   * provider has no passwordless email sign-in (oidc / saml).
   */
  sendMagicLink?(email: string, options: { origin: string } & MagicLinkPending, ctx?: AuthRequestContext): Promise<void>
  /** Finish a sign-in link (the /sign-in-link page's POST): verify it once and sign in. */
  verifyMagicLink?(proof: MagicLinkProof, ctx?: AuthRequestContext): Promise<{ user: SessionUser; pending: MagicLinkPending }>
  /** Sign-in methods for the login page. */
  loginOptions(): Promise<LoginOptions>
  /** Short-lived token for a browser Supabase Realtime connection (RLS), or null. */
  realtimeToken(): Promise<{ token: string; expiresAt: number } | null>
  /** Claims the database sees for this user (auth.uid() = sub). */
  getDbIdentity(user: SessionUser): DbIdentity
  readonly admin: AuthAdmin
}
