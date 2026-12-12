import { createHash } from 'node:crypto'
import { connectorFetch, providerErrorMessage, readCappedText } from '@/lib/integrations/http'
import { invalidateMintedToken, mintGoogleServiceAccountToken } from '@/lib/integrations/token-mint'
/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */

/**
 * Google Cloud access tokens for the gcp connector.
 *
 *  1. The service-account key mints a cloud-platform token through the
 *     shared Google service-account mint (lib/integrations/token-mint:
 *     cached per tenant + key hash until shortly before expiry).
 *  2. Optional impersonation: that token calls IAM Credentials
 *     generateAccessToken for another service account (the key's account
 *     needs roles/iam.serviceAccountTokenCreator on it). Impersonated tokens
 *     are cached here the same way (tenant + hash of key, target, delegates).
 *
 * Tokens never appear in results, logs or error messages.
 */

export const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'
export const DEFAULT_UNIVERSE = 'googleapis.com'

const SKEW_MS = 60_000
const MAX_ENTRIES = 1_000
const TOKEN_TIMEOUT_MS = 15_000

interface Cached { token: string; expiresAt: number }
const impersonated = new Map<string, Cached>()
const inflight = new Map<string, Promise<string>>()

export interface GcpToken {
  token: string
  /** Pass to invalidateGcpToken after a 401 so the next call mints afresh. */
  keys: string[]
}

export class GcpAuthError extends Error {
  readonly code: string
  readonly status: number
  constructor(message: string, code: string, status = 401) {
    super(message)
    this.name = 'GcpAuthError'
    this.code = code
    this.status = status
  }
}

/** The parsed service-account key (validated shape, never logged). */
export function parseServiceAccount(raw: unknown): { client_email: string; private_key: string; project_id?: string } {
  let parsed: any = raw
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch { throw new GcpAuthError('Service account JSON is not valid JSON. Paste the whole key file downloaded from IAM → Service accounts → Keys.', 'INVALID_KEY_JSON', 400) }
  }
  if (!parsed || typeof parsed !== 'object') throw new GcpAuthError('Service account JSON is missing.', 'INVALID_KEY_JSON', 400)
  if (parsed.type && parsed.type !== 'service_account') {
    throw new GcpAuthError(`The key is a "${String(parsed.type).slice(0, 40)}" credential; the connector needs a service account key (type "service_account").`, 'INVALID_KEY_TYPE', 400)
  }
  if (!parsed.client_email || !parsed.private_key) {
    throw new GcpAuthError('Service account JSON is missing client_email or private_key.', 'INVALID_KEY_JSON', 400)
  }
  return parsed
}

function digest(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function universeOf(authCfg: Record<string, any>): string {
  const u = String(authCfg?.universe_domain ?? '').trim().toLowerCase()
  return u && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(u) ? u : DEFAULT_UNIVERSE
}

/** A Google service host in the configured universe (compute → compute.googleapis.com). */
export function serviceHost(service: string, authCfg: Record<string, any>): string {
  return `${service}.${universeOf(authCfg)}`
}

/**
 * OAuth scopes to mint: cloud-platform, unless the caller's auth config names
 * its own (the firebase connector adds the Realtime Database and FCM scopes).
 */
export function scopesOf(authCfg: Record<string, any>): string[] {
  const own = Array.isArray(authCfg?.scopes) ? authCfg.scopes.map(String).filter((s: string) => /^https:\/\/www\.googleapis\.com\/auth\/[\w.-]+$/.test(s)) : []
  return own.length ? own : [CLOUD_PLATFORM_SCOPE]
}

async function mintBase(authCfg: Record<string, any>, tenantId: string | null): Promise<{ token: string; key: string }> {
  parseServiceAccount(authCfg.service_account_json)
  try {
    // impersonate_email is the shared mint's domain-wide-delegation subject:
    // never set for Cloud APIs.
    const minted = await mintGoogleServiceAccountToken({ service_account_json: authCfg.service_account_json, scopes: scopesOf(authCfg) }, tenantId)
    return { token: minted.token, key: minted.cacheKey }
  } catch (error: any) {
    const detail = String(error?.message ?? error)
    if (/invalid_grant|account not found|invalid jwt signature/i.test(detail)) {
      throw new GcpAuthError(`Google rejected the service account key (${detail.replace(/^Google service account token request failed:\s*/, '')}). The key may be deleted or disabled, or the service account removed — create a new key.`, 'INVALID_CREDENTIALS')
    }
    throw new GcpAuthError(detail, 'TOKEN_REQUEST_FAILED')
  }
}

export async function getGcpAccessToken(
  authCfg: Record<string, any>,
  tenantId: string | null,
  fetchImpl?: typeof fetch,
): Promise<GcpToken> {
  const base = await mintBase(authCfg, tenantId)
  const target = String(authCfg.impersonate_account ?? '').trim()
  if (!target) return { token: base.token, keys: [base.key] }
  if (!/^[^\s@/]+@[^\s@/]+$/.test(target)) throw new GcpAuthError('Impersonated service account must be an email address (name@project.iam.gserviceaccount.com).', 'INVALID_IMPERSONATION', 400)
  const delegates = String(authCfg.impersonation_delegates ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const key = `gcp-imp:${tenantId ?? '-'}:${digest([base.key, target, delegates, universeOf(authCfg), scopesOf(authCfg)])}`
  const hit = impersonated.get(key)
  if (hit && hit.expiresAt - SKEW_MS > Date.now()) return { token: hit.token, keys: [base.key, key] }
  let pending = inflight.get(key)
  if (!pending) {
    pending = (async () => {
      try {
        const url = `https://${serviceHost('iamcredentials', authCfg)}/v1/projects/-/serviceAccounts/${encodeURIComponent(target)}:generateAccessToken`
        const res = await connectorFetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${base.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ scope: scopesOf(authCfg), lifetime: '3600s', ...(delegates.length ? { delegates: delegates.map((d) => `projects/-/serviceAccounts/${d}`) } : {}) }),
        }, { timeoutMs: TOKEN_TIMEOUT_MS, maxAttempts: 2, fetchImpl })
        const raw = await readCappedText(res, 1024 * 1024)
        let payload: any = null
        try { payload = JSON.parse(raw) } catch { /* non-JSON */ }
        if (!res.ok || !payload?.accessToken) {
          if (res.status === 401) invalidateMintedToken(base.key)
          const detail = providerErrorMessage(payload) ?? `HTTP ${res.status}`
          const hint = res.status === 403
            ? ` Grant the key's service account roles/iam.serviceAccountTokenCreator on ${target} and enable the IAM Service Account Credentials API.`
            : res.status === 404 ? ` Check that ${target} exists.` : ''
          throw new GcpAuthError(`Impersonating ${target} failed: ${detail}.${hint}`, res.status === 403 ? 'IMPERSONATION_DENIED' : 'IMPERSONATION_FAILED', res.status === 403 ? 403 : 401)
        }
        const expires = Date.parse(String(payload.expireTime ?? ''))
        if (impersonated.size >= MAX_ENTRIES) {
          const now = Date.now()
          for (const [k, v] of impersonated) if (v.expiresAt <= now) impersonated.delete(k)
          if (impersonated.size >= MAX_ENTRIES) impersonated.delete(impersonated.keys().next().value as string)
        }
        impersonated.set(key, { token: String(payload.accessToken), expiresAt: Number.isFinite(expires) ? expires : Date.now() + 3_600_000 })
        return String(payload.accessToken)
      } finally {
        inflight.delete(key)
      }
    })()
    inflight.set(key, pending)
  }
  return { token: await pending, keys: [base.key, key] }
}

export function invalidateGcpToken(token: GcpToken | null | undefined): void {
  for (const key of token?.keys ?? []) {
    impersonated.delete(key)
    invalidateMintedToken(key)
  }
}

/** Test hook. */
export function clearGcpTokenCache(): void {
  impersonated.clear()
  inflight.clear()
}
