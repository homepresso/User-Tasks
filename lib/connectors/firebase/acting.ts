/* eslint-disable @typescript-eslint/no-explicit-any -- Identity Toolkit JSON is free-form */
import { parseServiceAccount } from '../gcp/auth'
import { api, bad, project, txt, type FbActor, type FbCtx } from './ops/common'

/**
 * Who a Cloud Functions call acts as (auth "user"): the connector's "Act as"
 * setting (auth_config.function_act_as), a reference's as_user override and
 * an explicit as_uid.
 *
 *  - fixed (default; connectors saved before the setting): the connector's
 *    Act as uid (default_function_uid).
 *  - email_match: the signed-in UserTasks person (FbCtx.actor, set by the
 *    server from the app viewer / the run's initiator, never from inputs),
 *    found in Firebase Authentication by email with accounts:lookup.
 *  - email_match_or_fixed: as email_match; when the person has NO Firebase
 *    user (or there is no person: webhooks, schedules) the fixed uid.
 *
 * Matching rules (all must hold, else fail closed with a distinct code):
 *  - the UserTasks address is verified (USERTASKS_EMAIL_UNVERIFIED);
 *  - exactly one Firebase user has that address, compared trimmed and
 *    case-insensitively (none: FIREBASE_USER_NOT_FOUND; several:
 *    FIREBASE_USER_AMBIGUOUS);
 *  - that user is not disabled (FIREBASE_USER_DISABLED) and its emailVerified
 *    is true (FIREBASE_EMAIL_UNVERIFIED).
 * Only "not found" falls back to the fixed uid, and only in
 * email_match_or_fixed: an unverified, disabled or ambiguous match is always
 * an error. No person: NO_SIGNED_IN_USER (email_match) or the fixed uid.
 *
 * email → uid is cached per workspace and connector: matches ~5 minutes,
 * everything else ~1 minute. The ID token is cached per uid (userIdToken).
 */

export const ACT_AS_MODES = ['fixed', 'email_match', 'email_match_or_fixed'] as const
export type ActAsMode = (typeof ACT_AS_MODES)[number]
export type AsUser = 'signed_in' | 'fixed'

/** The connector's Act as mode (anything unknown or missing: fixed). */
export function actAsMode(authCfg: Record<string, any> | null | undefined): ActAsMode {
  const v = txt(authCfg?.function_act_as)
  return (ACT_AS_MODES as readonly string[]).includes(v) ? (v as ActAsMode) : 'fixed'
}

/** A reference's as_user input: "fixed", "signed_in" or empty (follow the connector). */
export function asUserInput(values: Record<string, any>): AsUser | null {
  const v = txt(values.as_user).toLowerCase()
  if (!v) return null
  if (v === 'fixed' || v === 'signed_in') return v
  return bad('as_user must be "fixed" or "signed_in".')
}

/**
 * The mode for this call: as_user "fixed" → fixed; "signed_in" → the
 * signed-in person (keeping the connector's fallback when it has one);
 * empty → the connector's mode.
 */
export function effectiveActAsMode(authCfg: Record<string, any>, values: Record<string, any>): ActAsMode {
  const connector = actAsMode(authCfg)
  const override = asUserInput(values)
  if (override === 'fixed') return 'fixed'
  if (override === 'signed_in') return connector === 'email_match_or_fixed' ? 'email_match_or_fixed' : 'email_match'
  return connector
}

export const normaliseEmail = (email: unknown): string => (typeof email === 'string' ? email.trim().toLowerCase() : '')

/* ── email → uid lookup (cached) ─────────────────────────────────────── */

export type EmailLookup =
  | { kind: 'match'; uid: string }
  | { kind: 'none' }
  | { kind: 'ambiguous'; count: number }
  | { kind: 'disabled'; uid: string }
  | { kind: 'unverified'; uid: string }

export const MATCH_TTL_MS = 5 * 60_000
export const MISS_TTL_MS = 60_000
const CACHE_MAX = 2000
const lookupCache = new Map<string, { expires: number; value: EmailLookup }>()

export const actingDeps = { now: () => Date.now() }
export function _resetActingCache() { lookupCache.clear() }

/** Identity Toolkit users → the one match for email (rules above). */
export function classifyLookup(users: any[], email: string): EmailLookup {
  const want = normaliseEmail(email)
  const matches = (Array.isArray(users) ? users : []).filter((u) => want && normaliseEmail(u?.email) === want && txt(u?.localId))
  if (matches.length === 0) return { kind: 'none' }
  if (matches.length > 1) return { kind: 'ambiguous', count: matches.length }
  const u = matches[0]
  const uid = txt(u.localId)
  if (u.disabled === true) return { kind: 'disabled', uid }
  if (u.emailVerified !== true) return { kind: 'unverified', uid }
  return { kind: 'match', uid }
}

function cacheKey(ctx: FbCtx, projectId: string, email: string): string {
  let account = ''
  try { account = parseServiceAccount(ctx.authCfg.service_account_json).client_email } catch { account = '' }
  return JSON.stringify([ctx.tenantId ?? '', ctx.integrationId ?? '', projectId, account, email])
}

/** accounts:lookup by email with the service account (admin), cached. */
export async function lookupFirebaseUserByEmail(ctx: FbCtx, email: string, values: Record<string, any> = {}): Promise<EmailLookup> {
  const want = normaliseEmail(email)
  const projectId = project(ctx, values)
  const key = cacheKey(ctx, projectId, want)
  const now = actingDeps.now()
  const hit = lookupCache.get(key)
  if (hit && hit.expires > now) return hit.value
  if (hit) lookupCache.delete(key)
  const res = await ctx.client.request('POST', `${api(ctx, 'identitytoolkit')}/v1/projects/${encodeURIComponent(projectId)}/accounts:lookup`, { email: [want] })
  if (res.status >= 400) {
    const reason = String(res.data?.error?.message ?? `HTTP ${res.status}`).slice(0, 300)
    // Identity Toolkit answers an unknown email with an empty list; some versions with EMAIL_NOT_FOUND / USER_NOT_FOUND.
    if (/EMAIL_NOT_FOUND|USER_NOT_FOUND/.test(reason)) return remember(key, { kind: 'none' }, now)
    const hint = res.status === 401 || res.status === 403 ? ' Grant the service account roles/firebaseauth.viewer (or roles/firebaseauth.admin) to find users by email.' : ''
    bad(`Finding the signed-in person's Firebase user failed: ${reason}.${hint}`, 'FIREBASE_LOOKUP_FAILED', 502)
  }
  return remember(key, classifyLookup(res.data?.users ?? [], want), now)
}

function remember(key: string, value: EmailLookup, now: number): EmailLookup {
  if (lookupCache.size >= CACHE_MAX) lookupCache.delete(lookupCache.keys().next().value as string)
  lookupCache.set(key, { expires: now + (value.kind === 'match' ? MATCH_TTL_MS : MISS_TTL_MS), value })
  return value
}

/* ── Resolving the identity ──────────────────────────────────────────── */

export interface ActingIdentity {
  /** The Firebase uid; empty when none could be chosen (the caller reports MISSING_INPUT). */
  uid: string
  asUser: AsUser
  mode: ActAsMode
}

/** Records the call's identity on ctx (the executor writes it to the call log). */
function note(ctx: FbCtx, identity: Partial<ActingIdentity>, actor: FbActor | null | undefined) {
  ctx.acting = {
    usertasks_user_id: actor?.userId ?? null,
    firebase_uid: identity.uid || null,
    as_user: identity.asUser ?? null,
    mode: identity.mode ?? null,
  }
}

/**
 * The uid a call acts as. Precedence: an explicit as_uid (only from people
 * who may set it: the executor refuses an as_uid an app viewer, a form or an
 * agent supplied) → as_user → the connector's Act as mode.
 */
export async function resolveActingIdentity(ctx: FbCtx, values: Record<string, any>): Promise<ActingIdentity> {
  const actor = ctx.actor ?? null
  const fixedUid = txt(ctx.authCfg.default_function_uid)
  const explicit = txt(values.as_uid)
  if (explicit) {
    const out: ActingIdentity = { uid: explicit, asUser: 'fixed', mode: 'fixed' }
    note(ctx, out, actor)
    return out
  }
  const mode = effectiveActAsMode(ctx.authCfg, values)
  const fixed = (): ActingIdentity => { const out: ActingIdentity = { uid: fixedUid, asUser: 'fixed', mode }; note(ctx, out, actor); return out }
  if (mode === 'fixed') return fixed()
  const fail = (message: string, code: string, status = 403): never => { note(ctx, { asUser: 'signed_in', mode }, actor); return bad(message, code, status) }

  if (!actor?.userId) {
    if (mode === 'email_match_or_fixed') return fixed()
    return fail('This call acts as the signed-in person, and it has none (a webhook, schedule or trigger started it). Set the reference\'s as_user to "fixed", or the connector\'s Act as to "Signed-in person, else the fixed uid".', 'NO_SIGNED_IN_USER', 401)
  }
  const email = normaliseEmail(actor.email)
  if (!email || actor.emailVerified !== true) {
    return fail('The signed-in person\'s UserTasks email address is not verified, so it is not matched to a Firebase user. Verify the address and try again.', 'USERTASKS_EMAIL_UNVERIFIED')
  }
  const found = await lookupFirebaseUserByEmail(ctx, email, values)
  switch (found.kind) {
    case 'match': {
      const out: ActingIdentity = { uid: found.uid, asUser: 'signed_in', mode }
      note(ctx, out, actor)
      return out
    }
    case 'none':
      if (mode === 'email_match_or_fixed') return fixed()
      return fail('No Firebase Authentication user has the signed-in person\'s email address.', 'FIREBASE_USER_NOT_FOUND')
    case 'ambiguous':
      return fail(`${found.count} Firebase Authentication users have the signed-in person's email address, so none is used.`, 'FIREBASE_USER_AMBIGUOUS')
    case 'disabled':
      return fail('The Firebase user with the signed-in person\'s email address is disabled.', 'FIREBASE_USER_DISABLED')
    case 'unverified':
      return fail('The Firebase user with the signed-in person\'s email address has not verified it (emailVerified is false), so it is not used.', 'FIREBASE_EMAIL_UNVERIFIED')
  }
}
