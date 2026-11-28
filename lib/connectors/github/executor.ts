/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub JSON payloads and test doubles */
/**
 * GitHub connector executor (server only): runs a rendered GitHub reference
 * (method, path, JSON body and query from lib/reference-executor) against
 * the REST API with:
 *
 *  - auth: personal access token or GitHub App installation token
 *    (lib/connectors/github/auth), refreshed once after a 401;
 *  - egress: every call through lib/integrations/http (egress guard, timeout
 *    budget, 429 / 5xx retries for idempotent calls) plus GitHub's own
 *    limits — a 403 / 429 for the primary or secondary rate limit is retried
 *    after Retry-After / X-RateLimit-Reset when the wait fits the budget
 *    (at most 60 s), otherwise returned with the reset time;
 *  - pagination: list references (a `per_page` input) return
 *    { items, next_page, has_more, total_count } from the Link header;
 *    `all_pages` follows it up to `max_items` (hard cap 5000 items, 50 pages);
 *  - conveniences GitHub needs extra calls for: secrets are sealed with the
 *    repository / organization / environment public key (lib/connectors/
 *    github/sealed-box); file writes base64-encode text and look up the
 *    current blob sha; new branches / tags resolve their start commit;
 *    "set variable" creates when the update finds nothing; log and archive
 *    downloads return the short-lived download URL instead of the bytes;
 *  - errors: the provider's status, message and validation errors, a stable
 *    error_code and a hint (bad credentials / missing permission / not found
 *    or not visible / rate limited).
 *
 * Never logs or returns credentials; secret values only leave as sealed boxes.
 */

import { assertSafeEgressUrl, egressFetch, EgressBlockedError } from '@/lib/egress-guard'
import { connectorFetch, MAX_STRUCTURED_RESPONSE_BYTES, readCappedText } from '@/lib/integrations/http'
import {
  githubAuthorization,
  githubBaseHeaders,
  githubGraphqlUrl,
  invalidateGitHubToken,
  normalizeGitHubApiBase,
  type GitHubAuthConfig,
} from './auth'
import { encryptGitHubSecret } from './sealed-box'

export const GITHUB_DEFAULT_MAX_ITEMS = 1000
export const GITHUB_HARD_MAX_ITEMS = 5000
export const GITHUB_MAX_PAGES = 50
const MAX_RATE_LIMIT_WAIT_MS = 60_000
const RATE_LIMIT_RETRIES = 2

/** Inputs that steer the executor and are never sent to GitHub. */
export const GITHUB_CONTROL_INPUTS = new Set(['all_pages', 'max_items', 'from_ref'])

/** Inputs that name one path segment (an owner, repository, org, team or user): no "/" allowed. */
const SEGMENT_INPUTS = ['owner', 'repo', 'org', 'team_slug', 'username', 'template_owner', 'template_repo', 'secret_name', 'variable_name']

/** Body fields GitHub takes as string arrays (a comma-separated text value is split). */
const ARRAY_FIELDS = new Set(['labels', 'assignees', 'reviewers', 'team_reviewers', 'names', 'events', 'topics', 'repo_names', 'maintainers', 'environment_ids', 'selected_repository_ids', 'team_ids', 'required_contexts'])

/** Object keys of paginated list responses that are not bare arrays. */
const COLLECTION_KEYS = ['items', 'workflow_runs', 'workflows', 'jobs', 'artifacts', 'secrets', 'variables', 'environments', 'repositories', 'check_runs', 'check_suites', 'installations', 'runners', 'branch_policies']

export interface GitHubRequestInput {
  integrationConfig: any
  method: string
  /** Rendered path below the API base (may carry a query string). */
  path: string
  /** Rendered body (JSON text) or ''. */
  body: string
  /** Query parameters from inputs (control inputs are dropped here). */
  query: Record<string, string>
  /** Headers from inputs / the template (Accept for diff media types …). */
  headers: Record<string, string>
  /** Resolved input values (all_pages, max_items, from_ref, per_page …). */
  values: Record<string, any>
  timeout: number
  tenantId: string | null
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

export interface GitHubResult {
  status: number
  data: any
  error_message?: string
  url: string
  method: string
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
}

interface Sent {
  res: Response
  text: string
  url: string
  method: string
  requestHeaders: Record<string, string>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function truthy(value: unknown): boolean {
  return value === true || String(value ?? '').trim().toLowerCase() === 'true'
}

function parseJson(text: string): any {
  if (!text.trim()) return null
  try { return JSON.parse(text) } catch { return text }
}

/** `<url>; rel="next", <url>; rel="last"` → { next: url, … }. */
export function parseLinkHeader(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of String(header ?? '').split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="?([^";]+)"?/.exec(part.trim())
    if (m) for (const rel of m[2].split(/\s+/)) out[rel] = m[1]
  }
  return out
}

function headerMap(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries())
}

/** Is this 403 / 429 GitHub's primary or secondary rate limit? */
export function isRateLimited(res: { status: number; headers: Headers }, text: string): boolean {
  if (res.status !== 403 && res.status !== 429) return false
  if (res.status === 429) return true
  if (res.headers.get('x-ratelimit-remaining') === '0') return true
  if (res.headers.get('retry-after')) return true
  return /rate limit/i.test(text)
}

/** How long GitHub asks us to wait (ms), from Retry-After, X-RateLimit-Reset, or 60 s for a secondary limit. */
export function rateLimitWaitMs(res: { headers: Headers }, now = Date.now()): number {
  const retryAfter = res.headers.get('retry-after')
  if (retryAfter && /^\d+$/.test(retryAfter.trim())) return Number(retryAfter.trim()) * 1000
  const reset = res.headers.get('x-ratelimit-reset')
  if (res.headers.get('x-ratelimit-remaining') === '0' && reset && /^\d+$/.test(reset.trim())) return Math.max(0, Number(reset.trim()) * 1000 - now) + 1000
  return 60_000
}

export type GitHubErrorCode =
  | 'bad_request' | 'bad_credentials' | 'missing_permission' | 'forbidden' | 'not_found' | 'conflict'
  | 'gone' | 'validation_failed' | 'rate_limited' | 'server_error' | 'error'

/** GitHub error → a stable code and a message that says what to fix. Keeps GitHub's own message. */
export function mapGitHubError(status: number, payload: any, headers: Headers, rawText = ''): { code: GitHubErrorCode; message: string } {
  const providerMessage = typeof payload?.message === 'string' ? payload.message : typeof payload === 'string' ? payload.slice(0, 300) : ''
  const details = Array.isArray(payload?.errors)
    ? payload.errors.map((e: any) => (typeof e === 'string' ? e : [e?.resource, e?.field, e?.code, e?.message].filter(Boolean).join(' '))).filter(Boolean).slice(0, 5).join('; ')
    : ''
  const base = [providerMessage, details].filter(Boolean).join(': ') || `HTTP ${status}`
  const accepted = headers.get('x-accepted-github-permissions')
  const requestId = headers.get('x-github-request-id')
  const suffix = requestId ? ` (request id ${requestId})` : ''
  let code: GitHubErrorCode
  let hint = ''
  if (isRateLimited({ status, headers }, rawText || providerMessage)) {
    code = 'rate_limited'
    const reset = headers.get('x-ratelimit-reset')
    hint = reset && /^\d+$/.test(reset) ? ` — the limit resets at ${new Date(Number(reset) * 1000).toISOString()}` : ' — retry later (secondary rate limit: slow down concurrent or repeated writes)'
  } else if (status === 401) {
    code = 'bad_credentials'
    hint = ' — the token or GitHub App key is invalid, expired or revoked'
  } else if (status === 403) {
    code = accepted ? 'missing_permission' : 'forbidden'
    hint = accepted ? ` — the token needs these permissions: ${accepted}` : ' — the token is not allowed to do this (check its permissions, the organization\'s token policy and SSO authorization)'
  } else if (status === 404) {
    code = 'not_found'
    hint = ' — it does not exist, or the token cannot see it (GitHub answers 404 for private resources the token has no access to)'
    if (accepted) hint += `; the endpoint needs: ${accepted}`
  } else if (status === 409) { code = 'conflict' } else if (status === 410) { code = 'gone' } else if (status === 422) {
    code = 'validation_failed'
  } else if (status === 400) { code = 'bad_request' } else if (status >= 500) {
    code = 'server_error'
    hint = ' — GitHub had a problem; try again'
  } else code = 'error'
  return { code, message: `GitHub ${status} ${code}: ${base}${hint}${suffix}` }
}

function joinUrl(base: string, path: string, query: Record<string, string>): string {
  const p = path.startsWith('/') ? path : `/${path}`
  let url = base.replace(/\/+$/, '') + p
  const qs = Object.entries(query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')
  if (qs) url += (url.includes('?') ? '&' : '?') + qs
  return url
}

function decodeBase64Text(content: string): string | null {
  const bytes = Buffer.from(content.replace(/\s+/g, ''), 'base64')
  if (bytes.includes(0)) return null
  const text = bytes.toString('utf8')
  return text.includes('�') ? null : text
}

function normalizeBody(body: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...body }
  for (const [k, v] of Object.entries(out)) {
    if (ARRAY_FIELDS.has(k) && typeof v === 'string') {
      out[k] = v.split(',').map((s) => s.trim()).filter(Boolean).map((s) => (/^\d+$/.test(s) && (k.endsWith('_ids')) ? Number(s) : s))
    } else if (ARRAY_FIELDS.has(k) && typeof v === 'number') {
      out[k] = [v]
    }
  }
  return out
}

export async function executeGitHubRequest(input: GitHubRequestInput): Promise<GitHubResult> {
  const auth = (input.integrationConfig?.auth_config ?? {}) as GitHubAuthConfig & Record<string, any>
  const apiBase = normalizeGitHubApiBase(auth.api_base_url ?? input.integrationConfig?.base_url)
  const sleep = input.sleep ?? defaultSleep
  const deadline = Date.now() + Math.max(1_000, input.timeout)
  const values = input.values ?? {}

  for (const name of SEGMENT_INPUTS) {
    const v = values[name]
    if (typeof v === 'string' && /[/\\]/.test(v)) throw new Error(`Input "${name}" must be a single name (no "/"); got "${v.slice(0, 80)}"`)
  }

  let authResult = await githubAuthorization(auth, apiBase, input.tenantId, { fetchImpl: input.fetchImpl, timeoutMs: Math.min(15_000, input.timeout) })
  const templateHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (/^(authorization|host|content-length)$/i.test(k)) continue
    templateHeaders[k] = v
  }

  /** One HTTP exchange with auth refresh and rate-limit waits. */
  const send = async (method: string, url: string, body?: unknown, extraHeaders: Record<string, string> = {}): Promise<Sent> => {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = {
        ...githubBaseHeaders(),
        ...templateHeaders,
        ...extraHeaders,
        Authorization: authResult.authorization,
      }
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error(`The GitHub request timed out after ${Math.round(input.timeout / 1000)}s`)
      const res = await connectorFetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { timeoutMs: remaining, fetchImpl: input.fetchImpl, sleep: input.sleep })
      const text = await readCappedText(res, MAX_STRUCTURED_RESPONSE_BYTES)
      if (res.status === 401 && authResult.cacheKey && attempt === 0) {
        invalidateGitHubToken(authResult.cacheKey)
        authResult = await githubAuthorization(auth, apiBase, input.tenantId, { fetchImpl: input.fetchImpl, timeoutMs: Math.min(15_000, input.timeout) })
        continue
      }
      if (isRateLimited(res, text) && attempt < RATE_LIMIT_RETRIES) {
        const wait = rateLimitWaitMs(res)
        if (wait <= MAX_RATE_LIMIT_WAIT_MS && Date.now() + wait < deadline - 2_000) {
          await sleep(wait)
          continue
        }
      }
      return { res, text, url, method, requestHeaders: headers }
    }
  }

  const result = (sent: Sent, data: any, status = sent.res.status): GitHubResult => ({
    status,
    data,
    url: sent.url,
    method: sent.method,
    requestHeaders: sent.requestHeaders,
    responseHeaders: headerMap(sent.res.headers),
  })

  const failure = (sent: Sent): GitHubResult => {
    const payload = parseJson(sent.text)
    const { code, message } = mapGitHubError(sent.res.status, payload, sent.res.headers, sent.text)
    const data = {
      ...(payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : payload ? { message: String(payload).slice(0, 2_000) } : {}),
      status: sent.res.status,
      error_code: code,
      request_id: sent.res.headers.get('x-github-request-id') ?? null,
    }
    return { ...result(sent, data), error_message: message }
  }

  const method = input.method.toUpperCase()
  const query: Record<string, string> = {}
  for (const [k, v] of Object.entries(input.query ?? {})) if (!GITHUB_CONTROL_INPUTS.has(k)) query[k] = v
  // "Call any API": a `query` input is a whole query string (per_page=100&state=all).
  if (typeof query.query === 'string') {
    const raw = query.query
    delete query.query
    for (const [k, v] of new URLSearchParams(raw.replace(/^\?/, ''))) query[k] = v
  }
  let path = input.path || '/'
  if (!path.startsWith('/')) path = `/${path}`
  if (/(^|\/)\.\.?(\/|$)/.test(path.split('?')[0])) throw new Error('The GitHub path may not contain "." or ".." segments')

  const url = path === '/graphql' ? githubGraphqlUrl(apiBase) : joinUrl(apiBase, path, query)
  const repoMatch = /^\/repos\/([^/]+)\/([^/?]+)/.exec(path)

  let body: any = undefined
  if (input.body && input.body.trim()) {
    const parsed = parseJson(input.body)
    body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? normalizeBody(parsed) : parsed
  }
  const pathOnly = path.split('?')[0]

  // ── Secrets: seal the value with the scope's public key ──
  if (method === 'PUT' && /\/secrets\/[^/]+$/.test(pathOnly) && body && typeof body === 'object' && ('secret_value' in body || 'value' in body)) {
    const plain = body.secret_value ?? body.value
    if (typeof plain !== 'string' || plain === '') throw new Error('The secret value is empty')
    const keyUrl = joinUrl(apiBase, pathOnly.replace(/\/secrets\/[^/]+$/, '/secrets/public-key'), {})
    const keySent = await send('GET', keyUrl)
    if (!keySent.res.ok) return failure(keySent)
    const key = parseJson(keySent.text)
    if (!key?.key || !key?.key_id) throw new Error('GitHub did not return a public key for this secret scope')
    const rest = { ...body }
    delete rest.secret_value
    delete rest.value
    body = { ...rest, encrypted_value: encryptGitHubSecret(plain, String(key.key)), key_id: String(key.key_id) }
  }

  // ── File contents: base64-encode text, find the current blob sha ──
  if (repoMatch && /^\/repos\/[^/]+\/[^/]+\/contents\//.test(pathOnly) && (method === 'PUT' || method === 'DELETE') && body && typeof body === 'object') {
    if (method === 'PUT' && typeof body.content === 'string') {
      if (String(body.content_encoding ?? '').toLowerCase() !== 'base64') body.content = Buffer.from(body.content, 'utf8').toString('base64')
    }
    delete body.content_encoding
    if (!body.sha) {
      const lookup = await send('GET', joinUrl(apiBase, pathOnly, body.branch ? { ref: String(body.branch) } : {}))
      if (lookup.res.ok) {
        const existing = parseJson(lookup.text)
        if (existing && !Array.isArray(existing) && typeof existing.sha === 'string') body.sha = existing.sha
      } else if (method === 'DELETE' || lookup.res.status !== 404) {
        return failure(lookup)
      }
    }
  }

  // ── New branch / tag: resolve the start commit ──
  if (repoMatch && method === 'POST' && pathOnly === `/repos/${repoMatch[1]}/${repoMatch[2]}/git/refs` && body && typeof body === 'object' && !body.sha) {
    let from = String(values.from_ref ?? '').trim()
    if (!from) {
      const repoSent = await send('GET', joinUrl(apiBase, `/repos/${repoMatch[1]}/${repoMatch[2]}`, {}))
      if (!repoSent.res.ok) return failure(repoSent)
      from = String(parseJson(repoSent.text)?.default_branch ?? '')
    }
    const commitSent = await send('GET', joinUrl(apiBase, `/repos/${repoMatch[1]}/${repoMatch[2]}/commits/${from.split('/').map(encodeURIComponent).join('/')}`, {}))
    if (!commitSent.res.ok) return failure(commitSent)
    body.sha = parseJson(commitSent.text)?.sha
  }

  // ── Downloads (logs, archives, artifacts): the short-lived URL, not the bytes ──
  if (method === 'GET' && !/\/contents(\/|$)/.test(pathOnly) && /\/(logs|zip)$|\/(zipball|tarball)(\/.*)?$/.test(pathOnly)) {
    const headers = { ...githubBaseHeaders(), ...templateHeaders, Authorization: authResult.authorization }
    await assertSafeEgressUrl(url)
    const fetchImpl = input.fetchImpl ?? egressFetch
    let res: Response
    try {
      res = await fetchImpl(url, { method: 'GET', headers, redirect: 'manual', signal: AbortSignal.timeout(Math.max(1_000, deadline - Date.now())) })
    } catch (error) {
      if (error instanceof EgressBlockedError) throw error
      throw new Error(`GitHub download request failed: ${(error as Error)?.message ?? error}`)
    }
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel().catch(() => {})
      const sent: Sent = { res, text: '', url, method, requestHeaders: headers }
      return result(sent, { download_url: location, expires_in_seconds: 60, note: 'Download it right away: GitHub expires the link after about a minute.' }, 200)
    }
    const text = await readCappedText(res, MAX_STRUCTURED_RESPONSE_BYTES)
    const sent: Sent = { res, text, url, method, requestHeaders: headers }
    if (!res.ok) return failure(sent)
    return result(sent, { download_url: null, note: 'GitHub answered without a download link', response: parseJson(text) })
  }

  let sent = await send(method, url, body)

  // ── Set variable: update, or create when it does not exist yet ──
  if (method === 'PATCH' && sent.res.status === 404 && /\/actions\/variables\/[^/]+$/.test(pathOnly) && body && typeof body === 'object') {
    const name = decodeURIComponent(pathOnly.split('/').pop() ?? '')
    sent = await send('POST', joinUrl(apiBase, pathOnly.replace(/\/[^/]+$/, ''), {}), { name, ...body })
    if (sent.res.ok) return result(sent, { success: true, created: true, name }, sent.res.status)
  }

  if (!sent.res.ok) return failure(sent)
  if (sent.res.status === 204 || !sent.text.trim()) {
    if (method === 'PATCH' && /\/actions\/variables\/[^/]+$/.test(pathOnly)) return result(sent, { success: true, created: false })
    return result(sent, { success: true, status: sent.res.status })
  }
  const parsed = parseJson(sent.text)
  // Text media types (diffs, patches): { text }.
  const data = typeof parsed === 'string' ? { text: parsed } : parsed

  // GraphQL answers 200 with errors.
  if (path === '/graphql' && data && Array.isArray(data.errors) && data.errors.length) {
    const message = data.errors.map((e: any) => e?.message).filter(Boolean).slice(0, 3).join('; ')
    return { ...result(sent, data), error_message: `GitHub GraphQL error: ${message}` }
  }

  // File contents: add the decoded text.
  if (repoMatch && method === 'GET' && /\/contents(\/|$)/.test(pathOnly) && data && !Array.isArray(data) && data.encoding === 'base64' && typeof data.content === 'string') {
    const decoded = decodeBase64Text(data.content)
    return result(sent, decoded === null ? { ...data, is_binary: true } : { ...data, decoded_content: decoded, is_binary: false })
  }

  // Lists: items + pagination.
  if (method === 'GET' && Object.prototype.hasOwnProperty.call(values, 'per_page')) {
    return paginate(sent, data)
  }
  return result(sent, data)

  async function paginate(first: Sent, firstData: any): Promise<GitHubResult> {
    const all = truthy(values.all_pages)
    const requested = Number(values.max_items)
    const cap = Math.min(GITHUB_HARD_MAX_ITEMS, Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : GITHUB_DEFAULT_MAX_ITEMS)
    const { items, extra } = collectionOf(firstData)
    let next = parseLinkHeader(first.res.headers.get('link')).next ?? null
    let pages = 1
    let lastSent = first
    const origin = new URL(apiBase).origin
    while (all && next && items.length < cap && pages < GITHUB_MAX_PAGES) {
      if (new URL(next).origin !== origin) break
      const page = await send('GET', next)
      if (!page.res.ok) return failure(page)
      items.push(...collectionOf(parseJson(page.text)).items)
      next = parseLinkHeader(page.res.headers.get('link')).next ?? null
      pages++
      lastSent = page
    }
    const truncated = items.length > cap
    const list = truncated ? items.slice(0, cap) : items
    let nextPage: number | null = null
    let nextCursor: string | null = null
    if (next) {
      const u = new URL(next)
      const p = u.searchParams.get('page')
      nextPage = p && /^\d+$/.test(p) ? Number(p) : null
      nextCursor = u.searchParams.get('after') ?? u.searchParams.get('cursor')
    }
    return result(lastSent, {
      ...extra,
      items: list,
      count: list.length,
      next_page: nextPage,
      ...(nextCursor ? { next_cursor: nextCursor } : {}),
      has_more: Boolean(next) || truncated,
      pages,
    }, first.res.status)
  }
}

/** The items of a list response and its other top-level scalars (total_count …). */
export function collectionOf(data: any): { items: any[]; extra: Record<string, any> } {
  if (Array.isArray(data)) return { items: [...data], extra: {} }
  if (!data || typeof data !== 'object') return { items: [], extra: {} }
  let key = COLLECTION_KEYS.find((k) => Array.isArray(data[k])) ?? null
  if (!key) {
    const arrays = Object.keys(data).filter((k) => Array.isArray(data[k]))
    if (arrays.length === 1) key = arrays[0]
  }
  const extra: Record<string, any> = {}
  for (const [k, v] of Object.entries(data)) if (k !== key && (v === null || typeof v !== 'object')) extra[k] = v
  return { items: key ? [...data[key]] : [], extra }
}
