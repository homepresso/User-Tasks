/**
 * AWS API client for the `aws` connector: SigV4-signed requests over the
 * Query, EC2, JSON 1.0/1.1, REST-JSON and REST-XML protocols, parsed to
 * JSON, with AWS error mapping and throttling-aware retries.
 *
 *  - Signing: lib/aws/sigv4 signRequest (the shared, SDK-checked signer).
 *    A fresh signature per attempt (x-amz-date moves on).
 *  - Transport: lib/integrations/http connectorFetch (egress guard on every
 *    hop, one timeout budget). Its own retries are off: AWS reports
 *    throttling as HTTP 400 with an error code, so this module decides.
 *  - Retries (up to 3 attempts, exponential backoff with jitter, inside the
 *    caller's time budget): throttling codes for every call (a throttled
 *    request was not processed); 5xx and network errors only for idempotent
 *    calls (reads).
 *  - Credentials: static keys, plus optional AssumeRole through STS. Assumed
 *    credentials are cached per (key, role, external id, session, endpoint)
 *    until five minutes before they expire; an ExpiredToken answer drops the
 *    cached set and the call is retried once with fresh credentials.
 *
 * REST paths must not contain percent-escapes: lib/aws/sigv4 canonicalises
 * a path as encode(decode(path)), which equals what non-S3 services compute
 * (encode(wire path)) only for unescaped paths. Callers validate path
 * values (function names, bucket names) to safe characters.
 *
 * Nothing here logs. Error messages carry the AWS error code and message,
 * never credentials, signatures or request bodies.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import { createHash } from 'node:crypto'
import { rfc3986, signRequest, type AwsCredentials } from '@/lib/aws/sigv4'
import { connectorFetch, readCappedText, parseRetryAfter, MAX_STRUCTURED_RESPONSE_BYTES } from '@/lib/integrations/http'
import { egressFetch } from '@/lib/egress-guard'
import { AWS_SERVICES, resolveEndpoint, isValidAwsRegion, partitionOfRegion, type AwsPartition, type AwsServiceSpec } from './services'
import { flattenQueryParams } from './query'
import { parseAwsXml } from './xml'
import { AwsError, awsError, awsNetworkError, isThrottleCode } from './errors'

export interface AwsConnection {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  region: string
  partition: AwsPartition
  /** Custom endpoint origin (LocalStack, VPC endpoint); null = AWS. */
  endpoint?: string | null
  roleArn?: string
  externalId?: string
  roleSessionName?: string
  roleDurationSeconds?: number
}

export interface AwsCallOptions {
  /** Whole-call budget (ms), retries included. */
  timeoutMs?: number
  maxAttempts?: number
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export interface AwsRequest {
  /** Key of AWS_SERVICES, or any id when `spec` is given. */
  service: string
  spec?: AwsServiceSpec
  /** Operation name (Query / JSON action; used in errors and permission hints). */
  action: string
  /** Query / EC2 / JSON parameters (AWS member names). */
  params?: Record<string, unknown>
  /** REST protocols. */
  method?: string
  path?: string
  query?: Record<string, string>
  body?: string
  headers?: Record<string, string>
  /** Safe to repeat (reads): retried on 5xx / network errors too. */
  idempotent?: boolean
  /** Region override for this call. */
  region?: string
  /** IAM action name for messages when it differs from service:Action. */
  iamAction?: string
}

export interface AwsResponse {
  status: number
  data: any
  headers: Record<string, string>
  requestId?: string
}

const RETURNED_HEADERS = [
  'content-type', 'x-amzn-requestid', 'x-amz-request-id', 'x-amz-id-2', 'x-amz-function-error', 'x-amz-log-result',
  'x-amz-executed-version', 'x-amz-bucket-region', 'x-amz-version-id', 'etag', 'location',
]

const REFRESH_MARGIN_MS = 5 * 60_000
const MAX_CACHED_ROLES = 256
const DEFAULT_TIMEOUT_MS = 30_000

// ─── Assumed-role credential cache ───

interface CachedCreds { creds: AwsCredentials; expiresAt: number }
const roleCache = new Map<string, CachedCreds>()
const roleInflight = new Map<string, Promise<AwsCredentials>>()

function roleCacheKey(conn: AwsConnection): string {
  return createHash('sha256').update(JSON.stringify([
    conn.accessKeyId, conn.secretAccessKey, conn.sessionToken ?? '', conn.roleArn, conn.externalId ?? '',
    conn.roleSessionName ?? '', conn.roleDurationSeconds ?? 0, conn.region, conn.partition, conn.endpoint ?? '',
  ])).digest('hex')
}

/** Tests only. */
export function clearAwsCredentialCache(): void {
  roleCache.clear()
  roleInflight.clear()
}

export const ROLE_ARN_RE = /^arn:aws(-us-gov|-cn)?:iam::\d{12}:role\/[\w+=,.@\/-]{1,512}$/
export const SESSION_NAME_RE = /^[\w+=,.@-]{2,64}$/

export function validateConnection(conn: AwsConnection): void {
  if (!conn.accessKeyId || !conn.secretAccessKey) throw new Error('AWS credentials missing: provide an access key ID and secret access key.')
  if (!isValidAwsRegion(conn.region)) throw new Error(`Invalid AWS region "${conn.region}"`)
  if (!conn.endpoint && partitionOfRegion(conn.region) !== conn.partition) {
    throw new Error(`Region ${conn.region} is not in the ${conn.partition} partition`)
  }
  if (conn.roleArn) {
    if (!ROLE_ARN_RE.test(conn.roleArn)) throw new Error('Role ARN must look like arn:aws:iam::123456789012:role/RoleName')
    if (!conn.endpoint) {
      const arnPartition = conn.roleArn.split(':')[1]
      if (arnPartition !== conn.partition) throw new Error(`Role ARN is in the ${arnPartition} partition but the connector uses ${conn.partition}`)
    }
    if (conn.roleSessionName && !SESSION_NAME_RE.test(conn.roleSessionName)) throw new Error('Role session name must be 2–64 characters: letters, digits and +=,.@_-')
    if (conn.roleDurationSeconds && (conn.roleDurationSeconds < 900 || conn.roleDurationSeconds > 43200)) throw new Error('Role session duration must be 900–43200 seconds')
  }
}

async function assumeRole(conn: AwsConnection, options: AwsCallOptions): Promise<CachedCreds> {
  const base: AwsConnection = { ...conn, roleArn: undefined }
  const res = await send(base, {
    service: 'sts',
    action: 'AssumeRole',
    params: {
      RoleArn: conn.roleArn,
      RoleSessionName: conn.roleSessionName || 'usertasks',
      DurationSeconds: conn.roleDurationSeconds || 3600,
      ...(conn.externalId ? { ExternalId: conn.externalId } : {}),
    },
    idempotent: true,
    iamAction: 'sts:AssumeRole',
  }, options, { accessKeyId: conn.accessKeyId, secretAccessKey: conn.secretAccessKey, ...(conn.sessionToken ? { sessionToken: conn.sessionToken } : {}) })
  const c = res.data?.Credentials
  if (!c?.AccessKeyId || !c?.SecretAccessKey) throw new Error('AWS STS AssumeRole returned no credentials')
  const now = (options.now ?? Date.now)()
  const expiration = Date.parse(String(c.Expiration ?? ''))
  return {
    creds: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, ...(Number.isFinite(expiration) ? { expiration: new Date(expiration) } : {}) },
    expiresAt: Number.isFinite(expiration) ? expiration : now + 15 * 60_000,
  }
}

/** The credentials a call signs with (assumed-role ones cached). */
export async function resolveCredentials(conn: AwsConnection, options: AwsCallOptions = {}): Promise<AwsCredentials> {
  if (!conn.roleArn) {
    return { accessKeyId: conn.accessKeyId, secretAccessKey: conn.secretAccessKey, ...(conn.sessionToken ? { sessionToken: conn.sessionToken } : {}) }
  }
  const key = roleCacheKey(conn)
  const now = (options.now ?? Date.now)()
  const hit = roleCache.get(key)
  if (hit && hit.expiresAt - REFRESH_MARGIN_MS > now) return hit.creds
  let inflight = roleInflight.get(key)
  if (!inflight) {
    inflight = assumeRole(conn, options).then((fresh) => {
      if (roleCache.size >= MAX_CACHED_ROLES) {
        const oldest = roleCache.keys().next().value
        if (oldest !== undefined) roleCache.delete(oldest)
      }
      roleCache.set(key, fresh)
      return fresh.creds
    }).finally(() => roleInflight.delete(key))
    roleInflight.set(key, inflight)
  }
  return inflight
}

// ─── Request building ───

/** application/x-www-form-urlencoded body with RFC 3986 escaping (what SigV4 and AWS expect). */
export function encodeFormBody(fields: Record<string, string>): string {
  return Object.keys(fields)
    .sort()
    .map((k) => `${rfc3986(k)}=${rfc3986(fields[k])}`)
    .join('&')
}

function serviceSpec(req: AwsRequest): AwsServiceSpec {
  const spec = req.spec ?? AWS_SERVICES[req.service]
  if (!spec) throw new Error(`Unknown AWS service "${req.service}"`)
  return spec
}

const SAFE_PATH_RE = /^\/[A-Za-z0-9._~:$@+=,!\/-]*$/

interface BuiltRequest { method: string; url: string; headers: Record<string, string>; body?: string; signingRegion: string }

export function buildAwsRequest(conn: AwsConnection, req: AwsRequest, regionOverride?: string): BuiltRequest {
  const spec = serviceSpec(req)
  const region = regionOverride ?? req.region ?? conn.region
  const { origin, signingRegion } = resolveEndpoint(spec, region, conn.partition, conn.endpoint)
  const headers: Record<string, string> = { ...(req.headers ?? {}) }
  switch (spec.protocol) {
    case 'query':
    case 'ec2': {
      if (!spec.apiVersion) throw new Error(`No API version for ${spec.id}`)
      const fields = { ...flattenQueryParams(req.params ?? {}, spec.protocol === 'ec2' ? 'ec2' : 'query'), Action: req.action, Version: spec.apiVersion }
      headers['content-type'] = 'application/x-www-form-urlencoded; charset=utf-8'
      return { method: 'POST', url: `${origin}/`, headers, body: encodeFormBody(fields), signingRegion }
    }
    case 'json': {
      if (!spec.targetPrefix) throw new Error(`No target prefix for ${spec.id}`)
      headers['content-type'] = `application/x-amz-json-${spec.jsonVersion ?? '1.1'}`
      headers['x-amz-target'] = `${spec.targetPrefix}.${req.action}`
      return { method: 'POST', url: `${origin}/`, headers, body: JSON.stringify(req.params ?? {}), signingRegion }
    }
    case 'rest-json':
    case 'rest-xml': {
      const path = req.path ?? '/'
      if (!SAFE_PATH_RE.test(path) || path.includes('/../') || path.endsWith('/..')) throw new Error(`Unsafe AWS request path "${path}"`)
      const qs = new URLSearchParams()
      for (const [k, v] of Object.entries(req.query ?? {})) qs.append(k, v)
      const query = qs.toString()
      const method = (req.method ?? 'GET').toUpperCase()
      const body = req.body
      if (spec.protocol === 'rest-json' && body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json'
      if (spec.id === 's3') {
        headers['x-amz-content-sha256'] = createHash('sha256').update(body ?? '').digest('hex')
        if (body !== undefined && method === 'PUT') headers['content-md5'] = createHash('md5').update(body).digest('base64')
      }
      return { method, url: `${origin}${path}${query ? `?${query}` : ''}`, headers, body, signingRegion }
    }
  }
}

// ─── Response parsing ───

function pickHeaders(res: Response): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of RETURNED_HEADERS) {
    const value = res.headers.get(name)
    if (value) out[name] = value
  }
  return out
}

function parseXmlSafe(text: string): Record<string, any> | null {
  try { return parseAwsXml(text) } catch { return null }
}

function parseSuccess(spec: AwsServiceSpec, action: string, text: string, contentType: string): { data: any; requestId?: string } {
  switch (spec.protocol) {
    case 'query': {
      const doc = parseXmlSafe(text)
      if (!doc) return { data: { _raw: text.slice(0, 5000) } }
      const root = Object.values(doc)[0] ?? {}
      const requestId = root?.ResponseMetadata?.RequestId
      const result = root?.[`${action}Result`]
      if (result !== undefined) return { data: result === '' ? {} : result, requestId }
      const { ResponseMetadata: _meta, ...rest } = (root && typeof root === 'object') ? root : {}
      return { data: rest, requestId }
    }
    case 'ec2': {
      const doc = parseXmlSafe(text)
      if (!doc) return { data: { _raw: text.slice(0, 5000) } }
      const root = Object.values(doc)[0] ?? {}
      if (!root || typeof root !== 'object') return { data: {} }
      const { requestId, ...rest } = root
      return { data: rest, requestId }
    }
    case 'json':
      if (!text.trim()) return { data: {} }
      try { return { data: JSON.parse(text) } } catch { return { data: { _raw: text.slice(0, 5000) } } }
    case 'rest-json':
      if (!text.trim()) return { data: {} }
      if (/json/i.test(contentType) || /^[\[{]/.test(text.trim())) {
        try { return { data: JSON.parse(text) } } catch { /* not JSON */ }
      }
      return { data: { _raw: text.slice(0, 100_000) } }
    case 'rest-xml': {
      const t = text.trim()
      if (!t) return { data: {} }
      if (t.startsWith('<')) return { data: parseXmlSafe(t) ?? { _raw: t.slice(0, 5000) } }
      // GetBucketPolicy answers with the JSON policy document.
      try { return { data: JSON.parse(t) } } catch { return { data: { _raw: t.slice(0, 100_000) } } }
    }
  }
}

function parseErrorBody(text: string, headers: Headers): { code: string; message: string; requestId?: string } {
  const trimmed = text.trim()
  const headerType = (headers.get('x-amzn-errortype') ?? '').split(':')[0]
  const headerRequestId = headers.get('x-amzn-requestid') ?? headers.get('x-amz-request-id') ?? undefined
  if (trimmed.startsWith('<')) {
    const doc = parseXmlSafe(trimmed)
    const root: any = doc ? Object.values(doc)[0] : null
    // Query: ErrorResponse > Error; EC2: Response > Errors > Error; S3: Error
    const err = root?.Error ?? root?.Errors?.Error ?? root?.Errors?.[0] ?? (doc && 'Error' in doc ? root : null)
    const first = Array.isArray(err) ? err[0] : err
    return {
      code: String(first?.Code ?? headerType ?? ''),
      message: String(first?.Message ?? first?.message ?? ''),
      requestId: root?.RequestId ?? root?.RequestID ?? first?.RequestId ?? headerRequestId,
    }
  }
  if (trimmed.startsWith('{')) {
    try {
      const body = JSON.parse(trimmed)
      const rawType = String(body.__type ?? body.code ?? body.Code ?? body.Type ?? headerType ?? '')
      const code = rawType.includes('#') ? rawType.split('#').pop()! : rawType.split(':')[0]
      return { code: code || headerType, message: String(body.message ?? body.Message ?? body.errorMessage ?? ''), requestId: headerRequestId }
    } catch { /* fall through */ }
  }
  return { code: headerType, message: trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300), requestId: headerRequestId }
}

function statusCode(status: number): string {
  if (status === 403) return 'AccessDenied'
  if (status === 404) return 'NotFound'
  if (status === 429) return 'TooManyRequestsException'
  if (status === 503) return 'ServiceUnavailable'
  return `HTTP${status}`
}

function backoffMs(attempt: number): number {
  return Math.min(8_000, 400 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 200)
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * AWS redirects are never followed: S3 answers a wrong-region bucket call
 * with 301 / 307 (re-signed here for x-amz-bucket-region), and nothing else
 * should move a signed request. Location is moved aside so connectorFetch
 * hands the 3xx back instead of following it.
 */
function withoutRedirects(base: typeof fetch): typeof fetch {
  return async (input, init) => {
    const res = await base(input as any, init)
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      const headers = new Headers(res.headers)
      headers.delete('location')
      headers.set('x-aws-redirect-location', location)
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
    }
    return res
  }
}

// ─── Send ───

async function send(conn: AwsConnection, req: AwsRequest, options: AwsCallOptions, creds: AwsCredentials): Promise<AwsResponse> {
  const spec = serviceSpec(req)
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? defaultSleep
  const deadline = now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3)
  const operation = req.iamAction ?? `${spec.signingName}:${req.action}`
  let regionOverride: string | undefined
  let redirected = false

  for (let attempt = 1; ; attempt++) {
    const built = buildAwsRequest(conn, req, regionOverride)
    const signed = signRequest({
      method: built.method, url: built.url, headers: built.headers, body: built.body ?? '',
      region: built.signingRegion, service: spec.signingName, credentials: creds, now: now(),
    })
    delete signed.host // fetch sets Host from the URL (signed with the same value)
    const host = new URL(built.url).host
    const remaining = deadline - now()
    if (remaining <= 0) throw new AwsError({ kind: 'network', code: 'Timeout', status: 504, message: `AWS ${operation} timed out` })

    let res: Response
    try {
      res = await connectorFetch(built.url, { method: built.method, headers: signed, body: built.body }, {
        // Pinned egress transport (connects only where the egress policy allows) unless a test supplies one.
        timeoutMs: remaining, retry: 'never', fetchImpl: withoutRedirects(options.fetchImpl ?? egressFetch),
      })
    } catch (error) {
      const mapped = awsNetworkError(error, operation, host, regionOverride ?? req.region ?? conn.region)
      if (req.idempotent && mapped.kind === 'network' && mapped.code !== 'EgressBlocked' && mapped.code !== 'Timeout' && attempt < maxAttempts) {
        const wait = backoffMs(attempt)
        if (now() + wait < deadline) { await sleep(wait); continue }
      }
      throw mapped
    }

    const text = await readCappedText(res, MAX_STRUCTURED_RESPONSE_BYTES)
    const headers = pickHeaders(res)
    if (res.ok) {
      const parsed = parseSuccess(spec, req.action, text, res.headers.get('content-type') ?? '')
      return { status: res.status, data: parsed.data, headers, requestId: parsed.requestId ?? headers['x-amzn-requestid'] ?? headers['x-amz-request-id'] }
    }

    const err = parseErrorBody(text, res.headers)
    const code = err.code || statusCode(res.status)

    // EC2 DryRun: "would have succeeded" arrives as an error.
    if (code === 'DryRunOperation') {
      return { status: 200, data: { dry_run: true, would_succeed: true, message: err.message || 'Request would have succeeded' }, headers, requestId: err.requestId }
    }

    // S3 bucket in another region: re-sign once for that region.
    const bucketRegion = res.headers.get('x-amz-bucket-region')
    if (spec.id === 's3' && !conn.endpoint && !redirected && bucketRegion && isValidAwsRegion(bucketRegion)
      && bucketRegion !== (regionOverride ?? req.region ?? conn.region) && (res.status === 301 || res.status === 307 || res.status === 400)) {
      redirected = true
      regionOverride = bucketRegion
      attempt--
      continue
    }

    const mapped = awsError({ code, status: res.status, providerMessage: err.message, requestId: err.requestId, operation, region: regionOverride ?? req.region ?? conn.region, partition: conn.partition })
    const retryable = mapped.kind === 'throttled' || isThrottleCode(code) || (res.status >= 500 && req.idempotent)
    if (retryable && attempt < maxAttempts) {
      const wait = parseRetryAfter(res.headers.get('retry-after'), now()) ?? backoffMs(attempt)
      if (now() + wait < deadline) { await sleep(wait); continue }
    }
    throw mapped
  }
}

/** One AWS API call with the connection's (possibly assumed) credentials. */
export async function callAws(conn: AwsConnection, req: AwsRequest, options: AwsCallOptions = {}): Promise<AwsResponse> {
  const creds = await resolveCredentials(conn, options)
  try {
    return await send(conn, req, options, creds)
  } catch (error) {
    // Cached assumed-role credentials revoked / expired early: renew once.
    if (conn.roleArn && error instanceof AwsError && error.kind === 'expired' && error.code !== 'RequestTimeTooSkewed') {
      roleCache.delete(roleCacheKey(conn))
      return send(conn, req, options, await resolveCredentials(conn, options))
    }
    throw error
  }
}
