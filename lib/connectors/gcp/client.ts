import { connectorFetch, MAX_STRUCTURED_RESPONSE_BYTES, readCappedText } from '@/lib/integrations/http'
import { DEFAULT_UNIVERSE, getGcpAccessToken, GcpAuthError, invalidateGcpToken, universeOf, type GcpToken } from './auth'
import { formatGoogleError, parseGoogleError } from './errors'
import { normalizeOperation, operationErrorStatus, operationKind, pollDelayMs, waitBudgetMs, type NormalizedOperation } from './lro'
import { countItems, HARD_MAX_ITEMS, maxPagesOf, mergePages } from './paging'
/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */

/**
 * Authenticated HTTP to Google Cloud APIs for the gcp connector: hosts
 * limited to the configured universe (googleapis.com by default) and the
 * admin's endpoint overrides, so a token never leaves Google; egress guard,
 * timeout budget and 429 / idempotent-5xx retries from connectorFetch; one
 * fresh-token retry after a 401.
 */

export interface GcpResponse {
  status: number
  data: any
  headers: Record<string, string>
  url: string
  method: string
}

export class GcpRequestError extends Error {
  readonly status: number
  readonly code: string
  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'GcpRequestError'
    this.status = status
    this.code = code
  }
}

const PER_REQUEST_TIMEOUT_MS = 30_000

function parseOverrides(raw: unknown): Record<string, URL> {
  let obj: any = raw
  if (typeof raw === 'string') {
    if (!raw.trim()) return {}
    try { obj = JSON.parse(raw) } catch { throw new GcpRequestError('Endpoint overrides must be a JSON object such as {"compute": "https://compute-myendpoint.p.googleapis.com"}.', 400, 'INVALID_ENDPOINT_OVERRIDES') }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
  const out: Record<string, URL> = {}
  for (const [service, value] of Object.entries(obj)) {
    let url: URL
    try { url = new URL(String(value)) } catch { throw new GcpRequestError(`Endpoint override for "${service}" is not a URL.`, 400, 'INVALID_ENDPOINT_OVERRIDES') }
    if (url.protocol !== 'https:') throw new GcpRequestError(`Endpoint override for "${service}" must use https.`, 400, 'INVALID_ENDPOINT_OVERRIDES')
    out[service.toLowerCase().replace(/\.googleapis\.com$/, '')] = url
  }
  return out
}

export class GcpClient {
  readonly authCfg: Record<string, any>
  readonly tenantId: string | null
  readonly universe: string
  readonly overrides: Record<string, URL>
  /** Extra Google-owned host suffixes a token may go to (firebase: firebaseio.com, firebasedatabase.app). */
  readonly extraHostSuffixes: string[]
  private token: GcpToken | null = null
  private readonly deadline: number
  private readonly fetchImpl?: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  /** Last request, for the call log. */
  last: { method: string; url: string } | null = null

  constructor(opts: { authCfg: Record<string, any>; tenantId: string | null; timeoutMs?: number; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; extraHostSuffixes?: string[] }) {
    this.authCfg = opts.authCfg ?? {}
    this.extraHostSuffixes = (opts.extraHostSuffixes ?? []).map((h) => h.toLowerCase().replace(/^\.+/, ''))
    this.tenantId = opts.tenantId
    this.universe = universeOf(this.authCfg)
    this.overrides = parseOverrides(this.authCfg.endpoint_overrides)
    this.deadline = Date.now() + Math.max(1_000, opts.timeoutMs ?? 30_000)
    this.fetchImpl = opts.fetchImpl
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  /** Default project: the connector's Project ID, else the key's project_id. */
  get defaultProject(): string {
    return String(this.authCfg.default_project ?? '').trim()
  }

  /**
   * A template's base URL (https://compute.googleapis.com) in this
   * connection's universe, or the admin's override for that service.
   */
  resolveBase(base: string): string {
    let url: URL
    try { url = new URL(base) } catch { return base }
    const m = /^([a-z0-9-]+)\.googleapis\.com$/i.exec(url.hostname)
    if (!m) return base
    const service = m[1].toLowerCase()
    const override = this.overrides[service]
    if (override) return `${override.origin}${override.pathname.replace(/\/+$/, '')}${url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')}`
    if (this.universe !== DEFAULT_UNIVERSE) return `${url.protocol}//${service}.${this.universe}${url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')}`
    return base.replace(/\/+$/, '')
  }

  /** Hosts a token may be sent to: the universe and its subdomains, plus override hosts. */
  isAllowedUrl(raw: string): boolean {
    let url: URL
    try { url = new URL(raw) } catch { return false }
    if (url.protocol !== 'https:' || url.username || url.password) return false
    const host = url.hostname.toLowerCase()
    if (host === this.universe || host.endsWith(`.${this.universe}`)) return true
    if (this.extraHostSuffixes.some((suffix) => host.endsWith(`.${suffix}`))) return true
    return Object.values(this.overrides).some((o) => o.hostname.toLowerCase() === host)
  }

  assertAllowedUrl(raw: string): void {
    if (!this.isAllowedUrl(raw)) {
      throw new GcpRequestError(`Refusing to send Google credentials to ${safeHost(raw)}: only https URLs on ${this.universe} (or a configured endpoint override) are allowed.`, 400, 'URL_NOT_ALLOWED')
    }
  }

  remainingMs(): number {
    return this.deadline - Date.now()
  }

  /** Mint (or reuse) the token now: connection tests name a key problem before any API call. */
  async ensureToken(): Promise<void> {
    await this.authHeader()
  }

  private async authHeader(): Promise<string> {
    if (!this.token) this.token = await getGcpAccessToken(this.authCfg, this.tenantId, this.fetchImpl)
    return `Bearer ${this.token.token}`
  }

  /**
   * One API call with the response unread (binary downloads). Same host
   * allowlist, timeout budget and fresh-token retry after a 401 as request().
   */
  async requestRaw(method: string, url: string, body?: unknown, opts: { headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<Response> {
    this.assertAllowedUrl(url)
    const verb = method.toUpperCase()
    const send = async () => {
      const headers: Record<string, string> = { Accept: 'application/json', ...(opts.headers ?? {}), Authorization: await this.authHeader() }
      let payload: string | Uint8Array | undefined
      if (body instanceof Uint8Array && !['GET', 'HEAD', 'DELETE'].includes(verb)) {
        payload = body
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/octet-stream'
      } else if (body !== undefined && body !== null && body !== '' && !['GET', 'HEAD', 'DELETE'].includes(verb)) {
        payload = typeof body === 'string' ? body : JSON.stringify(body)
        if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['Content-Type'] = 'application/json'
      } else if (verb === 'POST' && (body === undefined || body === null || body === '')) {
        // Google APIs answer 411 to a body-less POST without Content-Length.
        payload = ''
      }
      const budget = Math.max(1_000, Math.min(opts.timeoutMs ?? PER_REQUEST_TIMEOUT_MS, this.remainingMs()))
      this.last = { method: verb, url }
      return connectorFetch(url, { method: verb, headers, body: payload as BodyInit | undefined }, { timeoutMs: budget, fetchImpl: this.fetchImpl })
    }
    let res = await send()
    if (res.status === 401 && this.token) {
      await res.body?.cancel().catch(() => {})
      invalidateGcpToken(this.token)
      this.token = null
      res = await send()
    }
    return res
  }

  /** One API call. Returns any status; throws only on transport / auth / URL problems. */
  async request(method: string, url: string, body?: unknown, opts: { headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<GcpResponse> {
    const verb = method.toUpperCase()
    const res = await this.requestRaw(verb, url, body, opts)
    const text = await readCappedText(res, MAX_STRUCTURED_RESPONSE_BYTES)
    let data: any = null
    if (text) {
      try { data = JSON.parse(text) } catch { data = { _raw: text.slice(0, 4_000) } }
    }
    return { status: res.status, data, headers: Object.fromEntries(res.headers.entries()), url, method: verb }
  }

  /**
   * Follow nextPageToken until there is none, maxPages pages were read or
   * HARD_MAX_ITEMS items were collected. render(pageToken) builds each
   * request (the token goes in the query or, for Logging, the body).
   */
  async listAll(first: GcpResponse, render: (pageToken: string) => { method: string; url: string; body?: unknown }, maxPagesValue: unknown): Promise<GcpResponse> {
    const maxPages = maxPagesOf(maxPagesValue)
    let merged: Record<string, any> = first.data ?? {}
    let pages = 1
    let last = first
    while (merged.nextPageToken && pages < maxPages && countItems(merged) < HARD_MAX_ITEMS && this.remainingMs() > 1_500) {
      const next = render(String(merged.nextPageToken))
      const res = await this.request(next.method, next.url, next.body)
      if (res.status >= 400) return res
      merged = mergePages(merged, res.data ?? {})
      pages++
      last = res
    }
    const truncated = Boolean(merged.nextPageToken)
    return { ...last, data: { ...merged, pages, truncated } }
  }

  /** Poll an operation until done or the wait budget (bounded by the call's timeout) runs out. */
  async waitForOperation(op: NormalizedOperation, waitSeconds: unknown): Promise<{ op: NormalizedOperation; timedOut: boolean; response?: GcpResponse }> {
    const until = Math.min(Date.now() + waitBudgetMs(waitSeconds), this.deadline - 500)
    let current = op
    for (let attempt = 1; !current.done; attempt++) {
      const delay = pollDelayMs(attempt)
      if (Date.now() + delay >= until) return { op: current, timedOut: true }
      await this.sleep(delay)
      const res = await this.request('GET', current.operation_url, undefined, { timeoutMs: Math.max(1_000, until - Date.now()) })
      if (res.status >= 400) return { op: current, timedOut: false, response: res }
      if (!operationKind(res.data)) return { op: current, timedOut: false, response: res }
      current = normalizeOperation(res.data, current.operation_url)
    }
    return { op: current, timedOut: false }
  }
}

function safeHost(raw: string): string {
  try { return new URL(raw).host || 'that address' } catch { return 'that address' }
}

/** A provider error response → { status, error_message } (message keeps the Google code). */
export function errorResult(res: GcpResponse): { status: number; error_message: string; code: string } {
  const info = parseGoogleError(res.status, res.data)
  return { status: res.status, error_message: formatGoogleError(info), code: info.code }
}

/** Normalised operation result body and status (202 while still running, mapped error status on failure). */
export function operationResult(op: NormalizedOperation, timedOut: boolean): { status: number; data: Record<string, any>; error_message?: string } {
  const data = { ...op, timed_out: timedOut }
  if (op.done && op.error) {
    const status = operationErrorStatus(op)
    return { status, data, error_message: `Operation failed: ${op.error.code}: ${op.error.message}` }
  }
  return { status: op.done ? 200 : timedOut ? 202 : 200, data }
}

export { GcpAuthError }
