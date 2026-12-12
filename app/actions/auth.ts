'use server'

import { headers } from 'next/headers'
import { configuredAppUrl } from '@/lib/config/bootstrap'
import { touchUserLastSeen } from '@/lib/last-seen'
import { getAuthProvider, isAuthError, type AuthRequestContext, type LoginOptions } from '@/lib/providers/auth'
import { checkInvitation, enterOrgOnPasswordSignIn, inviteTokenMatches, joinInvitedTenant, soleOrgSlug } from '@/lib/providers/auth/provisioning'
import { sanitizeRedirect } from '@/lib/safe-redirect'
import { getCachedUser } from '@/lib/supabase/server'
import { isCloud } from '@/lib/deployment'
import { clientIpFrom } from '@/lib/client-ip'
import { rateLimit } from '@/lib/rate-limit'

/*
 * Sign-in, sign-up, sign-out, password reset and SSO start — all server side.
 * The browser posts here (Next.js server actions: POST-only with an Origin
 * check, so cross-site form posts are refused) and the configured
 * AuthProvider sets or clears the httpOnly session cookies on the response.
 * No tokens ever reach browser JavaScript.
 */

export type AuthActionResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code?: string }

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

async function requestContext(): Promise<AuthRequestContext & { origin: string }> {
  const h = await headers()
  const ip = clientIpFrom(h)
  const host = h.get('x-forwarded-host') ?? h.get('host')
  const proto = h.get('x-forwarded-proto') ?? (host?.startsWith('localhost') || host?.startsWith('127.') ? 'http' : 'https')
  const requestOrigin = h.get('origin') ?? (host ? `${proto}://${host}` : '')
  return { ip, userAgent: h.get('user-agent'), origin: (configuredAppUrl()?.trim() || requestOrigin).replace(/\/+$/, '') }
}

/*
 * App-side throttles on the shared store (pen test DYN-06): Supabase only
 * sees our server's address, so per-IP and per-address limits live here,
 * mirroring the built-in provider's (15-minute window).
 */
const AUTH_WINDOW_MS = 15 * 60_000
const THROTTLES = {
  sign_in: { ip: 50, email: 20 },
  sign_up: { ip: 20, email: 5 },
  reset: { ip: 20, email: 5 },
  resend: { ip: 20, email: 3 },
  // "Email me a sign-in link": per address it matches the reset link; the
  // landing (a 256-bit one-time token) is limited per IP only.
  magic_link: { ip: 20, email: 5 },
} as const
/** Opening sign-in links, per IP (the token itself is 256-bit and single use). */
const MAGIC_LINK_OPEN_PER_IP = 30

/** null when allowed, else the refusal (never says whether the account exists). */
async function throttled(kind: keyof typeof THROTTLES, ip: string | null | undefined, email: string): Promise<{ ok: false; error: string; code: string } | null> {
  const limits = THROTTLES[kind]
  const checks = [
    ...(ip ? [rateLimit(`auth:${kind}:ip:${ip}`, { max: limits.ip, windowMs: AUTH_WINDOW_MS })] : []),
    rateLimit(`auth:${kind}:email:${email.trim().toLowerCase()}`, { max: limits.email, windowMs: AUTH_WINDOW_MS }),
  ]
  const results = await Promise.all(checks.map((c) => c.catch(() => ({ ok: true, retryAfterMs: 0 }))))
  const hit = results.find((r) => !r.ok)
  if (!hit) return null
  return { ok: false, error: `Too many attempts. Try again in ${Math.max(1, Math.ceil(hit.retryAfterMs / 60_000))} minute(s).`, code: 'rate_limited' }
}

/** One message for every failed sign-in (pen test DYN-05): no code, no hint whether the account, invitation or organisation exists. */
function signInFailure(): { ok: false; error: string } {
  return {
    ok: false,
    error: isCloud()
      ? 'Invalid email, password or organisation. New here? Use "Create a free sandbox workspace" below to set up your own account.'
      : "Invalid email, password or organisation. If you're new, ask an admin to invite you first.",
  }
}

/** Failed sign-ins all take about as long (pen test DYN-05): pad to a floor, with jitter. */
const SIGN_IN_FLOOR_MS = 900
async function padFrom(startedAt: number, floorMs = SIGN_IN_FLOOR_MS): Promise<void> {
  const wait = floorMs + Math.floor(Math.random() * 150) - (Date.now() - startedAt)
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
}

function fail(error: unknown, fallback: string): { ok: false; error: string; code?: string } {
  if (isAuthError(error)) return { ok: false, error: error.message, code: error.code }
  console.error('[auth]', error)
  return { ok: false, error: fallback }
}

/** Sign-in methods for the login page (names and buttons only). */
export async function getLoginOptions(): Promise<LoginOptions> {
  return (await getAuthProvider()).loginOptions()
}

export interface SignInInput {
  org: string
  email: string
  password: string
  inviteToken?: string | null
  redirect?: string | null
}

/**
 * The login page's flow, unchanged from when it ran in the browser:
 *  0. (built-in auth) the organisation's LDAP bind login, when enabled;
 *  1. sign in an existing account;
 *  2. otherwise, if the email is invited to (or already has access to) the
 *     organisation, create the account and join it with the invited role;
 *  3. otherwise explain what's wrong.
 */
export async function signInAction(input: SignInInput): Promise<AuthActionResult<{ redirect: string; step?: 'signed_in' | 'created' | 'confirm_email' }>> {
  const slug = String(input.org ?? '').trim().toLowerCase()
  const email = String(input.email ?? '').trim()
  const password = String(input.password ?? '')
  const redirect = sanitizeRedirect(input.redirect)
  if (!email || !password) return { ok: false, error: 'Email and password are required.' }

  const startedAt = Date.now()
  const ctx = await requestContext()
  const limited = await throttled('sign_in', ctx.ip, email)
  if (limited) return limited
  const provider = await getAuthProvider()

  // 0. LDAP bind login, when the organisation turned it on (built-in auth only).
  if (provider.id === 'builtin' && slug) {
    const { tryLdapLogin } = await import('@/lib/directory-sync/ldap-login')
    const ldap = await tryLdapLogin(slug, email, password, ctx).catch((error) => {
      console.error('[auth] LDAP sign-in failed:', error)
      return { status: 'not_applicable' as const }
    })
    if (ldap.status === 'signed_in') {
      await touchUserLastSeen(ldap.userId).catch(() => undefined)
      return { ok: true, redirect, step: 'signed_in' }
    }
    if (ldap.status === 'failed') return { ok: false, error: ldap.message, code: ldap.code }
  }
  // Only the directory knows user names (jdoe, DOMAIN\jdoe); local accounts sign in with an email.
  if (!EMAIL_RE.test(email)) { await padFrom(startedAt); return signInFailure() }

  // 1. Existing account.
  try {
    const user = await provider.signInWithPassword(email, password, ctx)
    // Open the organisation named on the login page, not whichever one the
    // account was last in (one person can belong to several). Joining on a
    // pending invitation needs its token when the session doesn't prove the
    // address (Supabase with email confirmations off), as at sign-up.
    const requireInviteToken = provider.id === 'supabase' && !(await inviteTokenMatches(input.inviteToken, email).catch(() => false))
    // No organisation entered: the one workspace this (verified) account
    // belongs to. Several, or none: ask for it (the password was right, so
    // saying so reveals nothing to someone who doesn't hold the account).
    const orgSlug = slug || await soleOrgSlug(user.id).catch(() => null)
    if (!orgSlug) {
      await provider.signOut().catch(() => undefined)
      return { ok: false, error: 'Enter your organisation to sign in.' }
    }
    const entered = await enterOrgOnPasswordSignIn({ id: user.id, email: user.email ?? email }, orgSlug, input.inviteToken || null, { requireInviteToken })
    if (!entered.ok) {
      await provider.signOut().catch(() => undefined)
      // An invitation that needs its link (the email's token) says so; everything else is the one generic failure.
      if (/invitation link/i.test(entered.error)) return { ok: false, error: entered.error }
      await padFrom(startedAt)
      return signInFailure()
    }
    await touchUserLastSeen(user.id).catch(() => undefined)
    return { ok: true, redirect, step: 'signed_in' }
  } catch (error) {
    if (isAuthError(error) && ['locked', 'rate_limited', 'email_not_confirmed', 'not_supported'].includes(error.code)) {
      return fail(error, 'Sign-in failed.')
    }
    if (!isAuthError(error)) return fail(error, 'Sign-in failed. Please try again.')
  }

  // 2. A pending invitation (or existing access)? Same message and timing for every refusal.
  // Joining on an invitation needs the organisation it is for.
  if (!slug) { await padFrom(startedAt); return signInFailure() }
  const check = await checkInvitation(slug, email.toLowerCase()).catch(() => null)
  if (!check?.ok || check.existingUserId) {
    await padFrom(startedAt)
    return signInFailure()
  }
  const signUpLimited = await throttled('sign_up', ctx.ip, email)
  if (signUpLimited) return signUpLimited

  // 3. No account yet — create one. A matching invite token proves the address.
  const inviteToken = input.inviteToken || check.inviteToken || null
  const proven = await inviteTokenMatches(input.inviteToken, email).catch(() => false)
  let created
  try {
    created = await provider.signUp({
      email,
      password,
      displayName: email.split('@')[0],
      emailConfirmed: proven,
      invited: true,
      ...(proven && check.tenantId ? { provisionTenantId: check.tenantId } : {}),
      origin: ctx.origin,
      redirectTo: `${ctx.origin}/auth/callback?redirect=${encodeURIComponent(redirect)}&org=${encodeURIComponent(slug)}`,
      pending: { org: slug, invite: inviteToken ?? undefined, redirect },
    }, ctx)
  } catch (error) {
    return fail(error, 'Account creation failed. Please try again.')
  }

  if (!created.signedIn) {
    // A confirmation link was sent (pen test DYN-03): the account is usable
    // once the address is confirmed; the invitation is joined then (callback ?org=).
    return { ok: true, redirect: `/check-email?email=${encodeURIComponent(email)}`, step: 'confirm_email' }
  }

  // 4. Workspace setup with the now-verified session user.
  const user = await getCachedUser().catch(() => null) ?? created.user
  // A Supabase session from sign-up does not prove the address (email
  // confirmations may be off): join on the invitation only with its token.
  const unproven = provider.id === 'supabase' && !proven
  const joined = await joinInvitedTenant(user, slug, unproven ? input.inviteToken ?? null : inviteToken, undefined, { requireInviteToken: unproven }).catch(() => null)
  if (!joined?.ok) {
    if (unproven && joined?.status === 403) return { ok: false, error: joined.error ?? 'Open the invitation link from your email to join this workspace.' }
    return { ok: false, error: 'Account created but workspace setup failed. Please try signing in.' }
  }
  await touchUserLastSeen(user.id).catch(() => undefined)
  return { ok: true, redirect, step: 'created' }
}

/** Sign in with email + password only (after the beta signup provisioned the account). */
export async function passwordSignInAction(email: string, password: string): Promise<AuthActionResult> {
  if (!EMAIL_RE.test(String(email ?? '').trim()) || !password) return { ok: false, error: 'Email and password are required.' }
  try {
    const ctx = await requestContext()
    const limited = await throttled('sign_in', ctx.ip, String(email))
    if (limited) return limited
    const user = await (await getAuthProvider()).signInWithPassword(String(email).trim(), String(password), ctx)
    await touchUserLastSeen(user.id).catch(() => undefined)
    return { ok: true }
  } catch (error) {
    return fail(error, 'Sign-in failed.')
  }
}

/** Where to send the browser for an SSO sign-in (Google / Microsoft / configured IdPs). */
export async function startSsoAction(input: { provider: string; org?: string | null; redirect?: string | null }): Promise<AuthActionResult<{ url: string }>> {
  try {
    const ctx = await requestContext()
    const org = String(input.org ?? '').trim().toLowerCase() || null
    const url = await (await getAuthProvider()).startSso(String(input.provider), { redirect: sanitizeRedirect(input.redirect), org, origin: ctx.origin })
    return { ok: true, url }
  } catch (error) {
    return fail(error, 'Could not start single sign-on.')
  }
}

/** The one answer to every accepted sign-in link request, whether or not anything was sent. */
const MAGIC_LINK_FLOOR_MS = 1500
const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{8,200}$/

/**
 * "Email me a sign-in link". Always answers `{ ok: true }` for a well-formed
 * address (pen test DYN-05 rules: no hint whether the account, organisation
 * or invitation exists), after about the same time. A link is sent only to
 * an existing account (nothing is ever created) that may enter the named
 * organisation, and never for an SSO-only instance or workspace. Rate
 * limited per IP and per address. Signup and invitations are unchanged: an
 * invited person without an account still signs in with a password first.
 */
export async function requestMagicLinkAction(input: { email: string; org?: string | null; inviteToken?: string | null; redirect?: string | null }): Promise<AuthActionResult> {
  const email = String(input?.email ?? '').trim()
  if (!EMAIL_RE.test(email) || email.length > 254) return { ok: false, error: 'Enter a valid email address. Sign-in links need an email address, not a user name.' }
  const startedAt = Date.now()
  const ctx = await requestContext()
  const limited = await throttled('magic_link', ctx.ip, email)
  if (limited) return limited
  try {
    const provider = await getAuthProvider()
    const options = await provider.loginOptions()
    if (!options.magicLink || !provider.sendMagicLink) return { ok: false, error: 'Sign-in links are not available here. Sign in with your password.' }
    const org = String(input?.org ?? '').trim().toLowerCase() || null
    const invite = typeof input?.inviteToken === 'string' && INVITE_TOKEN_RE.test(input.inviteToken) ? input.inviteToken : null
    const { magicLinkRecipient } = await import('@/lib/providers/auth/magic-link')
    const recipient = await magicLinkRecipient(email, org)
    if (recipient) await provider.sendMagicLink(email, { origin: ctx.origin, org, invite, redirect: sanitizeRedirect(input?.redirect) }, ctx)
  } catch (error) {
    // Never surfaced: the answer must not differ for an account that exists.
    console.warn('[auth] sign-in link request failed:', (error as Error)?.message ?? error)
  }
  await padFrom(startedAt, MAGIC_LINK_FLOOR_MS)
  return { ok: true }
}

/**
 * Open a sign-in link (the /sign-in-link page's button, a POST, so link
 * scanners that prefetch email links can't use it up). Verifies it once,
 * signs in, enters the organisation the link was for (an invitation is
 * joined; the link proves the address), and returns the safe redirect.
 * SSO-only organisations are refused here too.
 */
export async function completeMagicLinkAction(input: { token?: string | null; tokenHash?: string | null; redirectTo?: string | null; redirect?: string | null; org?: string | null; invite?: string | null }): Promise<AuthActionResult<{ redirect: string }>> {
  const invalid = { ok: false as const, error: 'This sign-in link has expired or was already used. Ask for a new one on the sign-in page.', code: 'invalid_token' }
  try {
    const ctx = await requestContext()
    if (ctx.ip) {
      const hit = await rateLimit(`auth:magic_link_open:ip:${ctx.ip}`, { max: MAGIC_LINK_OPEN_PER_IP, windowMs: AUTH_WINDOW_MS }).catch(() => ({ ok: true, retryAfterMs: 0 }))
      if (!hit.ok) return { ok: false, error: `Too many attempts. Try again in ${Math.max(1, Math.ceil(hit.retryAfterMs / 60_000))} minute(s).`, code: 'rate_limited' }
    }
    const provider = await getAuthProvider()
    if (!provider.verifyMagicLink || !(await provider.loginOptions()).magicLink) {
      return { ok: false, error: 'Sign-in links are switched off. Sign in with your password.' }
    }
    let result
    try {
      result = await provider.verifyMagicLink({
        token: typeof input?.token === 'string' ? input.token.slice(0, 300) : null,
        tokenHash: typeof input?.tokenHash === 'string' ? input.tokenHash.slice(0, 300) : null,
        redirectTo: typeof input?.redirectTo === 'string' ? input.redirectTo.slice(0, 2000) : null,
        loose: {
          redirect: typeof input?.redirect === 'string' ? input.redirect.slice(0, 2000) : null,
          org: typeof input?.org === 'string' ? input.org.slice(0, 100) : null,
          invite: typeof input?.invite === 'string' ? input.invite.slice(0, 200) : null,
        },
      }, ctx)
    } catch (error) {
      if (isAuthError(error) && error.code === 'rate_limited') return fail(error, 'Too many attempts.')
      return invalid
    }
    const { user, pending } = result
    const redirect = sanitizeRedirect(pending.redirect)
    const named = String(pending.org ?? '').trim().toLowerCase() || null
    const orgSlug = named || await soleOrgSlug(user.id).catch(() => null)
    const { ssoOnlyBlocks } = await import('@/lib/providers/auth/magic-link')
    if (await ssoOnlyBlocks({ org: orgSlug, userId: user.id })) {
      await provider.signOut().catch(() => undefined)
      return { ok: false, error: 'Your organisation signs in with single sign-on. Use it to sign in.', code: 'sso_required' }
    }
    if (orgSlug) {
      // The link proves the address, so a pending invitation joins without its token (as SSO does).
      const entered = await enterOrgOnPasswordSignIn({ id: user.id, email: user.email ?? null }, orgSlug, pending.invite ?? null, { requireInviteToken: false })
      if (!entered.ok) {
        await provider.signOut().catch(() => undefined)
        if (/invitation link/i.test(entered.error)) return { ok: false, error: entered.error }
        return { ok: false, error: "You don't have access to that organisation. Ask an admin to invite you." }
      }
    }
    await touchUserLastSeen(user.id).catch(() => undefined)
    return { ok: true, redirect }
  } catch (error) {
    return fail(error, 'Sign-in could not be completed. Please try again.')
  }
}

/** Password-reset email. Never reveals whether the account exists. */
export async function requestPasswordResetAction(email: string): Promise<AuthActionResult> {
  const address = String(email ?? '').trim()
  if (!EMAIL_RE.test(address)) return { ok: false, error: 'Please enter a valid email address.' }
  try {
    const ctx = await requestContext()
    // Over the limit: the same answer as success (never reveals the account), nothing sent.
    if (await throttled('reset', ctx.ip, address)) return { ok: true }
    await (await getAuthProvider()).requestPasswordReset(address, { origin: ctx.origin }, ctx)
    return { ok: true }
  } catch (error) {
    return fail(error, 'Could not send the reset email. Please try again.')
  }
}

/**
 * Send the confirmation link again (the "check your email" screen).
 * Rate-limited per address and IP; always answers ok (never reveals whether
 * the account exists or is already confirmed).
 */
export async function resendConfirmationAction(email: string): Promise<AuthActionResult> {
  const address = String(email ?? '').trim()
  if (!EMAIL_RE.test(address)) return { ok: false, error: 'Please enter a valid email address.' }
  try {
    const ctx = await requestContext()
    const limited = await throttled('resend', ctx.ip, address)
    if (limited) return limited
    await (await getAuthProvider()).resendConfirmation(address, { origin: ctx.origin }, ctx)
    return { ok: true }
  } catch (error) {
    if (isAuthError(error) && error.code === 'rate_limited') return fail(error, 'Too many attempts.')
    return { ok: true }
  }
}

/**
 * Set a new password: with the emailed token (built-in), for a recent
 * recovery session (Supabase reset link), or — a password change — with the
 * current password (pen test DYN-04). Without either the result has code
 * 'reauthentication_required' and the form asks for the current password.
 */
export async function resetPasswordAction(input: { password: string; token?: string | null; currentPassword?: string | null }): Promise<AuthActionResult> {
  try {
    const ctx = await requestContext()
    const user = await (await getAuthProvider()).resetPassword({
      password: String(input.password ?? ''),
      token: input.token || undefined,
      ...(input.currentPassword ? { currentPassword: String(input.currentPassword) } : {}),
    }, ctx)
    await touchUserLastSeen(user.id).catch(() => undefined)
    return { ok: true }
  } catch (error) {
    return fail(error, 'Could not update your password.')
  }
}

/** Short-lived access token for the Supabase Realtime browser client (RLS on postgres_changes). */
export async function getRealtimeTokenAction(): Promise<{ token: string; expiresAt: number } | null> {
  try {
    return await (await getAuthProvider()).realtimeToken()
  } catch (error) {
    console.warn('[auth] realtime token unavailable:', (error as Error).message)
    return null
  }
}

/** Built-in auth: confirm the address from the emailed link, sign in, finish the invited workspace setup. */
export async function verifyEmailAction(token: string): Promise<AuthActionResult<{ redirect: string }>> {
  try {
    const ctx = await requestContext()
    const { user, pending } = await (await getAuthProvider()).verifyEmail(String(token ?? ''), ctx)
    if (pending?.org) await joinInvitedTenant(user, pending.org, pending.invite ?? null).catch(() => null)
    await touchUserLastSeen(user.id).catch(() => undefined)
    return { ok: true, redirect: sanitizeRedirect(pending?.redirect) }
  } catch (error) {
    return fail(error, 'Could not confirm your email.')
  }
}
