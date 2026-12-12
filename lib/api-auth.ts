import { NextRequest, NextResponse } from 'next/server'
import { capabilitiesOf } from '@/lib/permissions'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getServiceDb } from '@/lib/providers/db'
import bcrypt from 'bcryptjs'
import { PERMISSION_KEYS, expandPermissions, holdsPermission } from './permissions'
import { lookupOAuthToken } from './oauth/tokens'
import { expandScopes } from './oauth/scopes'
import { rateLimit } from './rate-limit'
import { writeAudit } from './audit-log'
import { clientIp } from './client-ip'
import { API_KEY_DISPLAY_PREFIX_LENGTH, hashApiKey, isMissingSha256Column, legacyKeyPrefix, plausibleApiKey } from './api-key-secret'
import { apiAuthBlockedFor, beginLegacyKeyCheck, recordApiAuthFailure } from './api-key-throttle'
import { apiRequestLimitMessage, takeApiRequest } from './api-request-limit'
import {
  credentialCacheGeneration,
  credentialCacheKey,
  getCachedCredential,
  setCachedCredential,
  shouldWriteLastUsed,
  syncCredentialCache,
} from './api-auth-cache'

export type ApiKeyScopes = {
  workflow_ids: string[]
  table_ids: string[]
}

export type ApiKeySuccessResult = {
  success: true
  tenantId: string
  keyId: string
  keyType: 'tenant' | 'user'
  createdBy: string | null
  actingUserId: string | null
  scopes: ApiKeyScopes
  /** Resolved permission keys this key may exercise (RBAC for API/MCP). */
  permissions: string[]
  supabase: SupabaseClient
  /** How the caller authenticated (surfaced by GET /api/v1/me). */
  authKind?: 'api_key' | 'oauth'
  /** Granted OAuth scopes (OAuth tokens only). */
  oauthScopes?: string[]
  /** Credential expiry (API key expires_at or access-token expiry), if any. */
  expiresAt?: string | null
  /** Credential capabilities (lib/permissions CREDENTIAL_CAPABILITIES), e.g. instance.admin. */
  capabilities?: string[]
}

export type AuthResult =
  | ApiKeySuccessResult
  | { success: false; response: NextResponse }

function uniqueIds(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  return Array.from(new Set(values.map((value) => String(value ?? '').trim()).filter(Boolean)))
}

function normalizeApiKeyScopes(raw: unknown): ApiKeyScopes {
  const next = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  return {
    workflow_ids: uniqueIds(next.workflow_ids),
    table_ids: uniqueIds(next.table_ids),
  }
}

// Sampled security audit of API-key auth failures: at most one audit row per
// (tenant, key prefix) per window per server instance, so a client hammering a
// bad key can't flood the audit log / event stream.
const AUTH_FAILURE_AUDIT_WINDOW_MS = 5 * 60_000
// Max revoked keys bcrypt-checked when attributing a failure to a revoked key.
const REVOKED_PROBE_LIMIT = 3

type AuthFailureReason = 'invalid_secret' | 'expired' | 'revoked'

/**
 * Record a sampled `security.api_key.auth_failed` audit row. Only failures
 * attributable to a tenant (the presented prefix matches a stored key) are
 * recorded; only the stored key prefix is logged, never the presented key.
 */
async function auditApiKeyAuthFailure(
  supabase: SupabaseClient,
  key: { id: string; tenant_id: string },
  prefix: string,
  reason: AuthFailureReason,
): Promise<void> {
  const sample = await rateLimit(`api-key-auth-failure:${key.tenant_id}:${prefix}`, {
    max: 1,
    windowMs: AUTH_FAILURE_AUDIT_WINDOW_MS,
  })
  if (!sample.ok) return
  const what = reason === 'expired' ? 'An expired' : reason === 'revoked' ? 'A revoked' : 'An invalid'
  await writeAudit({
    supabase,
    tenantId: key.tenant_id,
    actorId: null,
    objectType: 'api_key',
    objectId: key.id,
    action: 'auth_failed',
    summary: `${what} API key (${prefix}…) was rejected`,
    metadata: { event: 'auth_failed', key_prefix: prefix, reason },
  })
}

/**
 * No active key matches: check (sampled, per prefix) whether a revoked key
 * does, so use of a revoked key still reaches the tenant's security events.
 * Keys with key_sha256 are matched by hash (no bcrypt); legacy revoked keys
 * need a bcrypt compare, which goes through the same legacy-check gate as
 * validation (lib/api-key-throttle).
 */
async function auditUnmatchedKey(supabase: SupabaseClient, token: string, ip: string | null, sha256Column: boolean): Promise<void> {
  const prefix = legacyKeyPrefix(token)
  try {
    if (!(await rateLimit(`api-key-auth-probe:${prefix}`, { max: 1, windowMs: AUTH_FAILURE_AUDIT_WINDOW_MS })).ok) return
    if (sha256Column) {
      const { data: hashed } = await supabase
        .from('api_keys')
        .select('id, tenant_id, key_prefix')
        .eq('key_sha256', hashApiKey(token))
        .eq('is_revoked', true)
        .limit(1)
      const hit = (hashed ?? [])[0] as { id: string; tenant_id: string; key_prefix: string } | undefined
      if (hit) {
        await auditApiKeyAuthFailure(supabase, hit, hit.key_prefix, 'revoked')
        return
      }
      // A wrong secret on a current key (display prefix matches): no bcrypt needed to attribute it.
      const displayPrefix = token.slice(0, API_KEY_DISPLAY_PREFIX_LENGTH)
      const { data: sameDisplay } = await supabase
        .from('api_keys')
        .select('id, tenant_id')
        .eq('key_prefix', displayPrefix)
        .limit(REVOKED_PROBE_LIMIT)
      const seen = new Set<string>()
      for (const k of (sameDisplay ?? []) as Array<{ id: string; tenant_id: string }>) {
        if (seen.has(k.tenant_id)) continue
        seen.add(k.tenant_id)
        await auditApiKeyAuthFailure(supabase, k, displayPrefix, 'invalid_secret')
      }
      if (seen.size) return
    }
    let query = supabase
      .from('api_keys')
      .select('id, tenant_id, key_hash')
      .eq('key_prefix', prefix)
      .eq('is_revoked', true)
    if (sha256Column) query = query.is('key_sha256', null)
    const { data: revoked } = await query.limit(REVOKED_PROBE_LIMIT)
    const candidates = (revoked ?? []) as Array<{ id: string; tenant_id: string; key_hash: string }>
    if (!candidates.length) return
    const gate = await beginLegacyKeyCheck(ip, prefix)
    if (!gate.ok) return
    let matches: boolean[]
    try {
      matches = await Promise.all(candidates.map((k) => bcrypt.compare(token, k.key_hash)))
    } finally {
      gate.release()
    }
    const hit = candidates.find((_, i) => matches[i])
    if (hit) {
      await auditApiKeyAuthFailure(supabase, hit, prefix, 'revoked')
      return
    }
    // Prefix collision with a revoked key but wrong secret.
    const seen = new Set<string>()
    for (const k of candidates) {
      if (seen.has(k.tenant_id)) continue
      seen.add(k.tenant_id)
      await auditApiKeyAuthFailure(supabase, k, prefix, 'invalid_secret')
    }
  } catch (error) {
    console.warn('[api-auth] auth failure audit failed:', error)
  }
}

/**
 * Validate an API key from the Authorization: Bearer header.
 * Returns tenantId + a service-role Supabase client scoped for that tenant.
 */
export async function validateApiKey(request: NextRequest): Promise<AuthResult> {
  // Bearer header only, unless ?key= is explicitly opted into via env. Keys in
  // URLs leak into access logs, proxies, and browser history, so the query-param
  // fallback (for MCP connectors that can't set headers) is off by default.
  const authHeader = request.headers.get('Authorization')
  const allowQueryKey = process.env.ALLOW_QUERY_KEY_AUTH === 'true'
  const queryKey = allowQueryKey ? request.nextUrl.searchParams.get('key') : null
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : queryKey

  if (!token) {
    return {
      success: false,
      response: err(
        authHeader || allowQueryKey
          ? 'Missing Bearer token'
          : 'Missing Bearer token (?key= auth is disabled; send Authorization: Bearer <key>)',
        401,
      ),
    }
  }

  // OAuth access tokens (uoa_) take a separate validation path; legacy raw
  // API keys fall through to the bcrypt/prefix branch. Refresh tokens (uor_)
  // are only ever valid at /api/oauth/token — reject here.
  if (token.startsWith('uor_') || token.startsWith('uoc_')) {
    return { success: false, response: err('This token type cannot be used to access the API', 401) }
  }

  const supabase = serviceClient()

  // Successful validations are cached per instance (lib/api-auth-cache) and
  // invalidated on revoke / role / membership changes (on every instance
  // with a shared cache store).
  const cacheKey = credentialCacheKey(token)
  await syncCredentialCache()
  const cached = getCachedCredential<CachedCredential>(cacheKey)
  if (cached) {
    touchLastUsed(supabase, cached.authKind === 'oauth' ? 'oauth_tokens' : 'api_keys', cached.keyId)
    return withinRequestLimit(materialize(cached, supabase))
  }

  // Failed attempts are throttled per client IP before any lookup or hash
  // (lib/api-key-throttle, pen test SC-F1).
  const ip = clientIp(request)
  const blockedMs = await apiAuthBlockedFor(ip)
  if (blockedMs > 0) return throttled('Too many failed authentication attempts; try again later', blockedMs, 429)
  if (!plausibleApiKey(token)) {
    await recordApiAuthFailure(ip)
    return { success: false, response: err('Invalid API key', 401) }
  }

  const startedAt = credentialCacheGeneration()
  let result = token.startsWith('uoa_')
    ? await validateOAuthAccessToken(supabase, token)
    : await validateRawApiKey(supabase, token, ip)
  // A workspace scheduled for deletion (suspended) answers no API calls.
  if (result.success && await workspaceSuspended(supabase, result.tenantId)) {
    result = { success: false, response: err('This workspace is suspended', 403) }
  }
  if (result.success) {
    setCachedCredential<CachedCredential>(cacheKey, snapshot(result), {
      startedAt,
      credentialExpiresAt: result.expiresAt ?? null,
    })
    return withinRequestLimit(result)
  }
  if (result.response.status === 401) await recordApiAuthFailure(ip)
  return result
}

/**
 * Per-credential and per-workspace request limits (lib/api-request-limit,
 * pen test SC-F2): 429 with Retry-After once a bucket is empty.
 */
async function withinRequestLimit(result: ApiKeySuccessResult): Promise<AuthResult> {
  const decision = await takeApiRequest({ tenantId: result.tenantId, keyId: result.keyId, authKind: result.authKind })
  if (decision.ok) return result
  return throttled(apiRequestLimitMessage(decision), decision.retryAfterMs, 429)
}

/** A 429 / 503 with Retry-After (whole seconds, at least 1). */
function throttled(message: string, retryAfterMs: number, status: 429 | 503): AuthResult {
  const response = NextResponse.json({ success: false, error: message, code: 'rate_limited' }, { status })
  response.headers.set('Retry-After', String(Math.max(1, Math.ceil(retryAfterMs / 1000))))
  return { success: false, response }
}

type CachedCredential = Omit<ApiKeySuccessResult, 'supabase'>

/** tenants.deleted_at set: scheduled for deletion (see lib/services/instance-admin/deletion.ts). A failed read is not a suspension. */
async function workspaceSuspended(supabase: SupabaseClient, tenantId: string | null | undefined): Promise<boolean> {
  if (!tenantId) return false
  try {
    const { data, error } = await (supabase as any).from('tenants').select('deleted_at').eq('id', tenantId).maybeSingle()
    return !error && Boolean(data?.deleted_at)
  } catch {
    return false
  }
}

let sharedServiceClient: SupabaseClient | null = null

/** One service-role client per process: it carries no per-request state. */
function serviceClient(): SupabaseClient {
  sharedServiceClient ??= getServiceDb()
  return sharedServiceClient
}

/** Copy without the client, so callers can't mutate the cached entry. */
function snapshot(result: ApiKeySuccessResult): CachedCredential {
  const { supabase: _client, ...rest } = result
  void _client
  return {
    ...rest,
    scopes: { workflow_ids: [...rest.scopes.workflow_ids], table_ids: [...rest.scopes.table_ids] },
    permissions: [...rest.permissions],
    ...(rest.oauthScopes ? { oauthScopes: [...rest.oauthScopes] } : {}),
  }
}

function materialize(cached: CachedCredential, supabase: SupabaseClient): ApiKeySuccessResult {
  return { ...snapshot({ ...cached, supabase }), supabase }
}

/** Fire-and-forget last_used_at, at most once a minute per credential per instance. */
function touchLastUsed(supabase: SupabaseClient, table: 'api_keys' | 'oauth_tokens', id: string) {
  if (!shouldWriteLastUsed(`${table}:${id}`)) return
  ;(supabase as any).from(table).update({ last_used_at: new Date().toISOString() }).eq('id', id).then(() => {}, () => {})
}

const KEY_COLUMNS = 'id, tenant_id, key_prefix, key_hash, key_type, user_id, permissions, scopes, expires_at, created_by'
/** Legacy keys sharing one 8-character prefix that are bcrypt-checked at most. */
const LEGACY_CANDIDATE_LIMIT = 5
/** After the key_sha256 column was found missing, look again this much later. */
const SHA256_COLUMN_RECHECK_MS = 5 * 60_000
let sha256ColumnMissingAt = 0

function sha256ColumnAvailable(now = Date.now()): boolean {
  return now - sha256ColumnMissingAt >= SHA256_COLUMN_RECHECK_MS
}

/** Test hook. */
export function resetApiKeyLookupStateForTests(): void {
  sha256ColumnMissingAt = 0
}

type ApiKeyRow = {
  id: string
  tenant_id: string
  key_prefix: string
  key_hash: string
  key_type: string
  user_id: string | null
  permissions: unknown
  scopes: unknown
  expires_at: string | null
  created_by: string | null
}

/**
 * Raw API keys (pen test SC-F1):
 *  1. SHA-256 lookup (key_sha256, unique index): every key created since the
 *     fix, and every older key after its first successful use. No bcrypt.
 *  2. Otherwise a legacy key: candidates by the 8-character prefix that have
 *     no key_sha256 yet; bcrypt-compared only after the legacy-check gate
 *     (per prefix, per IP, per instance at once). A match is upgraded
 *     (key_sha256 written) so it never needs bcrypt again.
 * Until migration 20270218100000 is applied, only step 2 runs (no upgrade).
 */
async function validateRawApiKey(supabase: SupabaseClient, token: string, ip: string | null): Promise<AuthResult> {
  const sha256 = hashApiKey(token)
  let sha256Column = sha256ColumnAvailable()
  const bySha256 = () => supabase
    .from('api_keys')
    .select(KEY_COLUMNS)
    .eq('key_sha256', sha256)
    .eq('is_revoked', false)
    .limit(1)
  /**
   * A legacy key's concurrent first uses (pen test 2026-12-09 V-9): another
   * request may have upgraded it between our SHA-256 miss and the legacy
   * lookup (which only sees keys with no key_sha256), so look by SHA-256
   * once more before calling it a failure — and don't audit or count it.
   */
  const upgradedMeanwhile = async (): Promise<ApiKeyRow | null> => {
    if (!sha256Column) return null
    const { data, error } = await bySha256()
    return !error && data?.length ? (data[0] as unknown as ApiKeyRow) : null
  }

  if (sha256Column) {
    const { data, error } = await bySha256()
    if (error && isMissingSha256Column(error)) {
      sha256ColumnMissingAt = Date.now()
      sha256Column = false
    } else if (error) {
      return credentialStoreUnavailable(error)
    } else if (data?.length) {
      return acceptKey(supabase, data[0] as unknown as ApiKeyRow)
    }
  }

  const prefix = legacyKeyPrefix(token)
  let legacy = supabase
    .from('api_keys')
    .select(KEY_COLUMNS)
    .eq('key_prefix', prefix)
    .eq('is_revoked', false)
  if (sha256Column) legacy = legacy.is('key_sha256', null)
  const { data: keys, error: lookupError } = await legacy.limit(LEGACY_CANDIDATE_LIMIT)

  // Database unreachable: say so (503) instead of "Invalid API key", which
  // makes clients treat a working key as revoked during an outage.
  if (lookupError) return credentialStoreUnavailable(lookupError)

  const candidates = (keys ?? []) as unknown as ApiKeyRow[]
  if (!candidates.length) {
    const upgraded = await upgradedMeanwhile()
    if (upgraded) return acceptKey(supabase, upgraded)
    await auditUnmatchedKey(supabase, token, ip, sha256Column)
    return { success: false, response: err('Invalid API key', 401) }
  }

  // The gate is asked BEFORE any bcrypt runs.
  const gate = await beginLegacyKeyCheck(ip, prefix)
  if (!gate.ok) return throttled('Too many API key checks; try again later', gate.retryAfterMs, 429)
  let validKey: ApiKeyRow | null = null
  try {
    for (const key of candidates) {
      if (await bcrypt.compare(token, key.key_hash)) {
        validKey = key
        break
      }
    }
  } finally {
    gate.release()
  }

  if (!validKey) {
    const upgraded = await upgradedMeanwhile()
    if (upgraded) return acceptKey(supabase, upgraded)
    // One sampled audit row per tenant whose key shares this prefix.
    const seen = new Set<string>()
    for (const key of candidates) {
      if (seen.has(key.tenant_id)) continue
      seen.add(key.tenant_id)
      await auditApiKeyAuthFailure(supabase, key, prefix, 'invalid_secret')
    }
    return { success: false, response: err('Invalid API key', 401) }
  }

  // Lazy upgrade: later requests find the key by SHA-256 (no bcrypt).
  if (sha256Column) {
    const { error: upgradeError } = await supabase
      .from('api_keys')
      .update({ key_sha256: sha256 } as never)
      .eq('id', validKey.id)
      .is('key_sha256', null)
    if (upgradeError) {
      if (isMissingSha256Column(upgradeError)) sha256ColumnMissingAt = Date.now()
      else console.warn(`[api-auth] API key SHA-256 upgrade failed: ${upgradeError.message}`)
    }
  }

  return acceptKey(supabase, validKey)
}

/** A key whose secret matched: expiry, live permissions, the success result. */
async function acceptKey(supabase: SupabaseClient, validKey: ApiKeyRow): Promise<AuthResult> {
  const prefix = validKey.key_prefix
  if (validKey.expires_at && new Date(validKey.expires_at) < new Date()) {
    await auditApiKeyAuthFailure(supabase, validKey, prefix, 'expired')
    return { success: false, response: err('API key expired', 401) }
  }

  touchLastUsed(supabase, 'api_keys', validKey.id)

  const permissions = await resolveKeyPermissions(supabase, validKey)
  // A user key whose user is gone, left the workspace or holds no role there
  // is dead (not a key with an empty ceiling that still reaches ungated routes).
  if (validKey.key_type === 'user' && permissions.length === 0) {
    return { success: false, response: err('API key no longer authorized for this workspace', 401) }
  }

  return {
    success: true,
    tenantId: validKey.tenant_id,
    keyId: validKey.id,
    keyType: validKey.key_type === 'user' ? 'user' : 'tenant',
    createdBy: validKey.created_by ?? null,
    actingUserId: validKey.user_id ?? null,
    scopes: normalizeApiKeyScopes(validKey.scopes),
    permissions,
    supabase,
    authKind: 'api_key',
    expiresAt: validKey.expires_at ?? null,
    capabilities: capabilitiesOf(validKey.permissions),
  }
}

/**
 * The user's LIVE role permissions in a workspace, and whether they are still
 * an active member there (user_is_active_member: an active user_memberships
 * row, or the home workspace with no inactive row — single-workspace users may
 * lack membership rows — and never a suspended workspace).
 * Shared by user-context API keys and user-delegated OAuth tokens.
 */
async function liveUserAccess(supabase: SupabaseClient, tenantId: string, userId: string): Promise<{ member: boolean; permissions: Set<string> }> {
  const [{ data: roleRows }, { data: activeMember }] = await Promise.all([
    (supabase as any)
      .from('user_roles')
      .select('role:roles(permissions)')
      .eq('tenant_id', tenantId)
      .eq('user_id', userId),
    // Active membership of a workspace that isn't suspended (the home
    // workspace counts unless its membership row is inactive) — the same
    // rule as RLS (user_is_active_member, lib/acting-tenant.ts).
    (supabase as any).rpc('user_is_active_member', { p_user_id: userId, p_tenant_id: tenantId }),
  ])
  const permissions = new Set<string>()
  for (const ur of (roleRows ?? []) as any[]) {
    // PostgREST may return the embed as an object or a one-element array
    // depending on how the FK relationship is detected — accept both.
    const roles = Array.isArray(ur?.role) ? ur.role : ur?.role ? [ur.role] : []
    for (const role of roles) for (const p of (role?.permissions ?? [])) permissions.add(String(p))
  }
  const member = activeMember === true
  return { member, permissions: new Set(expandPermissions(permissions)) }
}

/**
 * Resolve the permission set for an API key.
 *  - User-context key → the bound user's LIVE role permissions in the key's
 *    workspace, intersected with the key's explicit `permissions` list when it
 *    has one. A key whose user is gone (user_id nulled by ON DELETE SET NULL)
 *    or is no longer an active member resolves to NO permissions — it never
 *    falls through to the legacy full-admin branch, and a demoted user's key
 *    shrinks with them (governance audit 2026-11).
 *  - Tenant key with an explicit `permissions` list → that list is the ceiling.
 *  - Legacy tenant key with no explicit permissions → full admin (backward compatible).
 * Implied permissions (lib/permissions IMPLIED_PERMISSIONS) are added.
 */
export async function resolveKeyPermissions(supabase: SupabaseClient, key: any): Promise<string[]> {
  const explicit: string[] | null = Array.isArray(key.permissions)
    ? Array.from(new Set(key.permissions.map((p: unknown) => String(p ?? '').trim()).filter(Boolean))) as string[]
    : null

  if (key.key_type === 'user') {
    if (!key.user_id) return []
    const access = await liveUserAccess(supabase, key.tenant_id, key.user_id)
    if (!access.member) return []
    const ceiling = explicit ? expandPermissions(explicit) : [...access.permissions]
    return ceiling.filter((p) => access.permissions.has(p))
  }

  if (explicit) return expandPermissions(explicit)

  // Legacy tenant-wide key: full admin for backward compatibility (extension permissions they imply included).
  return expandPermissions(PERMISSION_KEYS)
}

/**
 * Validate an OAuth access token (uoa_): direct SHA-256 hash lookup (no
 * bcrypt on the hot path — 256-bit random tokens don't need slow hashing).
 * Returns the SAME ApiKeySuccessResult shape as the API-key path so every
 * v1 route and the MCP endpoint accept OAuth tokens without changes.
 *
 * Security invariants:
 *  - the token's tenant is FROZEN at issuance (token.tenant_id) — never
 *    re-resolved from the user's current workspace;
 *  - user-delegated tokens re-resolve the user's live role permissions per
 *    request AND hard-fail when the user no longer has an active membership
 *    or any role in the token's tenant (directory-sync deactivation therefore
 *    kills the token immediately, even on permission-ungated surfaces);
 *  - revoked clients invalidate all their tokens at validation time.
 */
async function validateOAuthAccessToken(supabase: SupabaseClient, token: string): Promise<AuthResult> {
  const row = await lookupOAuthToken(supabase, token, 'access')
  if (!row || row.revoked_at) {
    return { success: false, response: err('Invalid or revoked access token', 401) }
  }
  if (new Date(row.expires_at) < new Date()) {
    return { success: false, response: err('Access token expired', 401) }
  }

  const { data: client } = await (supabase as any)
    .from('oauth_clients')
    .select('id, revoked_at, created_by')
    .eq('client_id', row.client_id)
    .maybeSingle()
  if (!client || client.revoked_at) {
    return { success: false, response: err('Invalid or revoked access token', 401) }
  }

  let permissions = expandPermissions(expandScopes(row.scopes ?? []))

  if (row.user_id) {
    // User-delegated token: intersect scope permissions with the user's LIVE
    // role permissions in the token's frozen tenant, and require an active
    // membership. Empty intersection or lost membership = hard 401.
    const access = await liveUserAccess(supabase, row.tenant_id, row.user_id)
    const userPermissions = access.permissions
    if (!access.member || userPermissions.size === 0) {
      return { success: false, response: err('Access token no longer authorized for this workspace', 401) }
    }
    permissions = permissions.filter((p) => userPermissions.has(p))
    if (permissions.length === 0) {
      return { success: false, response: err('Access token no longer authorized for this workspace', 401) }
    }
  }

  touchLastUsed(supabase, 'oauth_tokens', row.id)

  return {
    success: true,
    tenantId: row.tenant_id,
    keyId: row.id,
    keyType: row.user_id ? 'user' : 'tenant',
    createdBy: client.created_by ?? null,
    actingUserId: row.user_id ?? null,
    // OAuth tokens don't carry per-resource allowlists — empty means
    // unrestricted resources, bounded only by the permission set above.
    scopes: { workflow_ids: [], table_ids: [] },
    permissions,
    supabase,
    authKind: 'oauth',
    oauthScopes: [...(row.scopes ?? [])],
    expiresAt: row.expires_at,
    capabilities: (row.scopes ?? []).includes('instance:admin') ? ['instance.admin'] : [],
  }
}

/** Success response */
export function ok(data: any, status = 200) {
  return NextResponse.json({ success: true, data }, { status })
}

/** The credential lookup itself failed (database down): 503 with Retry-After, never a 401. */
function credentialStoreUnavailable(error: { message?: string }): AuthResult {
  console.error(`[api-auth] credential lookup failed: ${error.message ?? 'unknown error'}`)
  const response = err('Service temporarily unavailable', 503)
  response.headers.set('Retry-After', '5')
  return { success: false, response }
}

/** Error response */
export function err(message: string, status = 400) {
  return NextResponse.json({ success: false, error: message }, { status })
}

/**
 * Enforce that an authenticated API key holds a permission. Returns a 403
 * NextResponse to short-circuit with, or null to proceed. Mirrors the MCP
 * TOOL_PERMISSIONS gating for the REST v1 surface. Legacy tenant keys resolve to
 * the full permission set (see resolveKeyPermissions), so this is backward
 * compatible for them.
 */
export function requireApiPermission(auth: ApiKeySuccessResult, permission: string): NextResponse | null {
  if (holdsPermission(new Set(auth.permissions), permission)) return null
  return err(`Forbidden: this API key lacks the '${permission}' permission`, 403)
}

/** Parse pagination params from URL search params */
export function parsePagination(params: URLSearchParams): { limit: number | null; offset: number } {
  const rawLimit = Number(params.get('limit') ?? 50)
  const limit = rawLimit === 0 ? null : Math.min(Math.max(rawLimit, 1), 100)
  const offset = Math.max(Number(params.get('offset') ?? 0), 0)
  return { limit, offset }
}
