/* eslint-disable @typescript-eslint/no-explicit-any -- Google JSON and connector config are free-form */
import { createPublicKey, createSign, createVerify, X509Certificate } from 'node:crypto'
import { connectorFetch, readCappedText } from '@/lib/integrations/http'
import { cachedMint } from '@/lib/integrations/token-mint'
import { CLOUD_PLATFORM_SCOPE, GcpAuthError, parseServiceAccount } from '../gcp/auth'
import { GcpClient } from '../gcp/client'

/**
 * Credentials for the firebase connector, on top of the gcp connector's
 * service-account runtime (lib/connectors/gcp: token mint and cache,
 * impersonation, host allowlist, 401 retry):
 *
 *  - One access token with the scopes every Firebase service needs:
 *    cloud-platform (Firestore, Auth, Storage, Remote Config, FCM),
 *    firebase.database + userinfo.email (Realtime Database), and
 *    firebase.messaging (topic subscriptions on iid.googleapis.com).
 *  - The token goes only to googleapis.com hosts and the Realtime Database
 *    hosts (*.firebaseio.com, *.firebasedatabase.app).
 *  - Google-signed OIDC identity tokens for calling IAM-protected Cloud
 *    Functions / Cloud Run (audience = the function URL).
 *  - Firebase ID token verification (securetoken certificates) and custom
 *    token signing with the service-account key.
 */

export const FIREBASE_SCOPES = [
  CLOUD_PLATFORM_SCOPE,
  'https://www.googleapis.com/auth/firebase.database',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/firebase.messaging',
]

export const RTDB_HOST_SUFFIXES = ['firebaseio.com', 'firebasedatabase.app']

export interface FirebaseSettings {
  projectId: string
  databaseId: string
  /** Realtime Database URL (https://<db>.firebaseio.com or https://<db>.<region>.firebasedatabase.app). */
  databaseUrl: string
  /** True when databaseUrl is the default guessed from the project (not configured). */
  databaseUrlDefaulted: boolean
  storageBucket: string
  storageBucketDefaulted: boolean
  functionsRegion: string
}

const clean = (v: unknown) => String(v ?? '').trim()

export function firebaseSettings(authCfg: Record<string, any>): FirebaseSettings {
  let keyProject = ''
  try { keyProject = clean(parseServiceAccount(authCfg.service_account_json).project_id) } catch { /* reported when a token is minted */ }
  const projectId = clean(authCfg.project_id) || keyProject
  const dbUrl = clean(authCfg.database_url).replace(/\/+$/, '')
  const bucket = clean(authCfg.storage_bucket).replace(/^gs:\/\//, '').replace(/\/+$/, '')
  return {
    projectId,
    databaseId: clean(authCfg.database_id) || '(default)',
    databaseUrl: dbUrl || (projectId ? `https://${projectId}-default-rtdb.firebaseio.com` : ''),
    databaseUrlDefaulted: !dbUrl,
    storageBucket: bucket || (projectId ? `${projectId}.firebasestorage.app` : ''),
    storageBucketDefaulted: !bucket,
    functionsRegion: clean(authCfg.functions_region) || 'us-central1',
  }
}

/** A Google API client for Firebase: the gcp runtime with the Firebase scopes and the RTDB hosts allowed. */
export function firebaseClient(authCfg: Record<string, any>, tenantId: string | null, opts: { timeoutMs?: number; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): GcpClient {
  return new GcpClient({
    authCfg: { ...authCfg, scopes: FIREBASE_SCOPES },
    tenantId,
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
    sleep: opts.sleep,
    extraHostSuffixes: RTDB_HOST_SUFFIXES,
  })
}

/** A Realtime Database URL must be https on a Firebase database host. */
export function assertDatabaseUrl(url: string): string {
  let parsed: URL
  try { parsed = new URL(url) } catch { throw new GcpAuthError('Realtime Database URL is not a URL (https://<db>.firebaseio.com).', 'INVALID_DATABASE_URL', 400) }
  const host = parsed.hostname.toLowerCase()
  if (parsed.protocol !== 'https:' || !RTDB_HOST_SUFFIXES.some((s) => host.endsWith(`.${s}`))) {
    throw new GcpAuthError('Realtime Database URL must be https://<db>.firebaseio.com or https://<db>.<region>.firebasedatabase.app.', 'INVALID_DATABASE_URL', 400)
  }
  return `${parsed.origin}`
}

// ─── OIDC identity tokens (Cloud Functions / Cloud Run invoker) ────────────

/**
 * A Google-signed ID token for `audience` (the function's URL), minted from
 * the service-account key and cached until shortly before it expires.
 * The account needs roles/cloudfunctions.invoker (1st gen) or
 * roles/run.invoker (2nd gen) on the function.
 */
export async function mintIdentityToken(authCfg: Record<string, any>, audience: string, tenantId: string | null): Promise<string> {
  const sa = parseServiceAccount(authCfg.service_account_json)
  const minted = await cachedMint('gsa-id', tenantId, [sa.client_email, sa.private_key, audience], async () => {
    const { JWT } = await import('google-auth-library')
    const jwt: any = new JWT({ email: sa.client_email, key: sa.private_key })
    let token: string
    try {
      token = await jwt.fetchIdToken(audience)
    } catch (error: any) {
      const detail = error?.response?.data?.error_description ?? error?.response?.data?.error ?? error?.message ?? 'unknown error'
      throw new GcpAuthError(`Google refused an identity token for ${safeOrigin(audience)}: ${detail}`, 'ID_TOKEN_FAILED')
    }
    const exp = Number(decodeJwtPart(token, 1)?.exp)
    return { token, expiresInSec: Number.isFinite(exp) ? Math.max(0, exp - Math.floor(Date.now() / 1000)) : 3000 }
  })
  return minted.token
}

function safeOrigin(url: string): string {
  try { return new URL(url).origin } catch { return 'the function' }
}

// ─── JWT helpers ─────────────────────────────────────────────────────────

const b64url = (input: Buffer | string) => Buffer.from(input).toString('base64url')

export function decodeJwtPart(token: string, index: 0 | 1): Record<string, any> | null {
  const part = String(token ?? '').split('.')[index]
  if (!part) return null
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) } catch { return null }
}

/**
 * A Firebase custom token for signInWithCustomToken (RS256 with the service
 * account key; valid for one hour). Claims must not use reserved names.
 */
export function createCustomToken(serviceAccountJson: unknown, uid: string, claims?: Record<string, unknown>, nowSec = Math.floor(Date.now() / 1000)): string {
  const sa = parseServiceAccount(serviceAccountJson)
  const id = clean(uid)
  if (!id || id.length > 128) throw new GcpAuthError('uid must be 1–128 characters.', 'INVALID_INPUT', 400)
  const reserved = ['acr', 'amr', 'at_hash', 'aud', 'auth_time', 'azp', 'cnf', 'c_hash', 'exp', 'firebase', 'iat', 'iss', 'jti', 'nbf', 'nonce', 'sub']
  const bad = Object.keys(claims ?? {}).filter((k) => reserved.includes(k))
  if (bad.length) throw new GcpAuthError(`Custom claims use reserved names: ${bad.join(', ')}.`, 'INVALID_INPUT', 400)
  const header = { alg: 'RS256', typ: 'JWT' }
  const payload = {
    iss: sa.client_email,
    sub: sa.client_email,
    aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit',
    iat: nowSec,
    exp: nowSec + 3600,
    uid: id,
    ...(claims && Object.keys(claims).length ? { claims } : {}),
  }
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  const signer = createSign('RSA-SHA256')
  signer.update(input)
  return `${input}.${signer.sign(sa.private_key).toString('base64url')}`
}

// ─── Firebase ID token verification ───────────────────────────────────────

export const SECURETOKEN_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com'

let certCache: { certs: Record<string, string>; expiresAt: number } | null = null

/** Test hook. */
export function clearCertCache(): void {
  certCache = null
}

async function securetokenCerts(fetchImpl?: typeof fetch): Promise<Record<string, string>> {
  if (certCache && certCache.expiresAt > Date.now()) return certCache.certs
  const res = await connectorFetch(SECURETOKEN_CERTS_URL, { method: 'GET', headers: { Accept: 'application/json' } }, { timeoutMs: 10_000, fetchImpl })
  const text = await readCappedText(res, 256 * 1024)
  if (!res.ok) throw new GcpAuthError(`Could not load Firebase signing certificates (HTTP ${res.status}).`, 'CERTS_UNAVAILABLE', 503)
  const certs = JSON.parse(text) as Record<string, string>
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1])
  certCache = { certs, expiresAt: Date.now() + (Number.isFinite(maxAge) ? Math.min(maxAge, 86_400) : 3_600) * 1000 }
  return certs
}

export interface VerifiedIdToken {
  uid: string
  email?: string
  email_verified?: boolean
  auth_time: number
  iat: number
  exp: number
  sign_in_provider?: string
  claims: Record<string, any>
}

/**
 * Verify a Firebase Auth ID token as the Admin SDK does: RS256 signed by a
 * current securetoken key (kid), aud = project, iss =
 * https://securetoken.google.com/<project>, not expired, iat / auth_time in
 * the past, non-empty sub. Throws GcpAuthError (code INVALID_ID_TOKEN /
 * ID_TOKEN_EXPIRED) with the reason.
 */
export async function verifyFirebaseIdToken(idToken: string, projectId: string, opts: { fetchImpl?: typeof fetch; nowSec?: number; clockSkewSec?: number } = {}): Promise<VerifiedIdToken> {
  const fail = (why: string, code = 'INVALID_ID_TOKEN') => { throw new GcpAuthError(`The ID token is not valid: ${why}.`, code, 401) }
  if (!projectId) throw new GcpAuthError('No project ID: set Project ID on the connector.', 'MISSING_PROJECT', 400)
  const token = clean(idToken).replace(/^Bearer\s+/i, '')
  const parts = token.split('.')
  if (parts.length !== 3) fail('it is not a JWT')
  const header = decodeJwtPart(token, 0)
  const payload = decodeJwtPart(token, 1)
  if (!header || !payload) fail('it cannot be decoded')
  if (header!.alg !== 'RS256') fail(`algorithm ${String(header!.alg)} (expected RS256)`)
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000)
  const skew = opts.clockSkewSec ?? 300
  if (payload!.aud !== projectId) fail(`it was issued for project "${String(payload!.aud)}", not "${projectId}"`)
  if (payload!.iss !== `https://securetoken.google.com/${projectId}`) fail('wrong issuer')
  if (typeof payload!.sub !== 'string' || !payload!.sub || payload!.sub.length > 128) fail('missing subject (uid)')
  if (!(Number(payload!.exp) > now - skew)) fail('it has expired', 'ID_TOKEN_EXPIRED')
  if (!(Number(payload!.iat) <= now + skew)) fail('issued in the future')
  if (payload!.auth_time !== undefined && !(Number(payload!.auth_time) <= now + skew)) fail('auth_time is in the future')
  const certs = await securetokenCerts(opts.fetchImpl)
  const pem = certs[String(header!.kid ?? '')]
  if (!pem) fail('it is signed by an unknown key (kid)')
  let ok = false
  try {
    const key = /BEGIN PUBLIC KEY/.test(pem!) ? createPublicKey(pem!) : new X509Certificate(pem!).publicKey
    const verifier = createVerify('RSA-SHA256')
    verifier.update(`${parts[0]}.${parts[1]}`)
    ok = verifier.verify(key, Buffer.from(parts[2], 'base64url'))
  } catch { ok = false }
  if (!ok) fail('the signature does not verify')
  const p = payload!
  return {
    uid: p.sub,
    ...(p.email ? { email: p.email } : {}),
    ...(p.email_verified !== undefined ? { email_verified: Boolean(p.email_verified) } : {}),
    auth_time: Number(p.auth_time ?? p.iat),
    iat: Number(p.iat),
    exp: Number(p.exp),
    ...(p.firebase?.sign_in_provider ? { sign_in_provider: p.firebase.sign_in_provider } : {}),
    claims: p,
  }
}
