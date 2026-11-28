import { randomUUID } from 'node:crypto'
import { connectorFetch, readCappedText } from '@/lib/integrations/http'
import { invalidateMintedToken, mintMicrosoftToken } from '@/lib/integrations/token-mint'
import { AZURE_API_VERSIONS } from './catalog'
import { azureEndpoints, azureScope, type AzureCloudEndpoints, type AzurePlane } from './clouds'
import { azureErrorInfo, azureErrorMessage, azureTokenErrorInfo, type AzureErrorInfo } from './errors'

/**
 * Azure connector runtime (auth_config._executor = 'azure_arm'), called by
 * lib/reference-executor with the rendered path / body of a reference.
 *
 *  - Auth: Entra client credentials (secret or certificate) per plane —
 *    Resource Manager, Key Vault, Graph, Log Analytics — through
 *    lib/integrations/token-mint (cached until shortly before expiry; a 401
 *    drops the cached token and retries once).
 *  - Transport: lib/integrations/http connectorFetch (egress guard, retries
 *    with backoff on 429 for every method and on 5xx for idempotent ones,
 *    Retry-After honoured, size caps).
 *  - Long-running operations: Azure-AsyncOperation / Location headers (and
 *    provisioningState) followed until done or the bounded wait runs out;
 *    get_operation_status checks one later.
 *  - Paging: nextLink / @odata.nextLink / $skipToken, one page or all pages
 *    (hard caps: 50 pages, 10,000 items). Continuation links must stay on the
 *    host they came from.
 *  - Errors: provider code kept, message plus a hint (lib/connectors/azure/errors).
 *  - Secrets: Key Vault values are returned as secret_value (a key every run
 *    log masks) and masked in the integration call log, as are app settings.
 */

export interface AzureRequest {
  integrationConfig: any
  method: string
  /** Rendered path template (with its query part). */
  path: string
  /** Rendered body template ('' when none). */
  body: string
  /** Inputs the template does not place (location query). */
  queryParams?: Record<string, string>
  /** Resolved input values (control inputs included). */
  values: Record<string, any>
  /** The reference's input names (wait_for_completion marks a long-running action). */
  inputNames?: string[]
  timeout?: number
  tenantId?: string | null
}

export interface AzureResult {
  status: number
  data: any
  error_message?: string
  method: string
  /** For the call log (no credentials: tokens travel in headers only). */
  url: string
  /** Set when the call log must store a masked copy instead of data. */
  logData?: unknown
}

// ─── Test hooks ───

let sleepImpl: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** Tests: replace the poll delay (no real waiting). */
export function setAzureSleepForTests(fn: ((ms: number) => Promise<void>) | null): void {
  sleepImpl = fn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
}

const apiVersionCache = new Map<string, { version: string; expiresAt: number }>()
export function clearAzureApiVersionCache(): void { apiVersionCache.clear() }

// ─── Limits ───

const MAX_PAGES = 50
const DEFAULT_PAGES = 10
const MAX_ITEMS = 10_000
const DEFAULT_WAIT_S = 120
const MAX_WAIT_S = 600
const MIN_POLL_MS = 1_000
const MAX_POLL_MS = 30_000
const DEFAULT_POLL_MS = 3_000
const TERMINAL = new Set(['succeeded', 'failed', 'canceled', 'cancelled'])

class AzureInputError extends Error {
  constructor(message: string, public code = 'InvalidInput') { super(message); this.name = 'AzureInputError' }
}

// ─── Small helpers ───

function truthy(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  return /^(true|1|yes|on)$/i.test(String(value).trim())
}

function intIn(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (!Number.isFinite(n) || value === '' || value === null || value === undefined) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function text(value: unknown): string {
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value.trim() : typeof value === 'object' ? JSON.stringify(value) : String(value)
}

function parseJsonInput(value: unknown, name: string): any {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'object') return value
  try { return JSON.parse(String(value)) } catch { throw new AzureInputError(`${name} must be JSON`) }
}

const seg = (value: unknown, name: string): string => {
  const v = text(value)
  if (!v) throw new AzureInputError(`${name} is required`)
  if (v === '.' || v === '..' || /[/?#\\]/.test(v)) throw new AzureInputError(`${name} is not a valid name`)
  return encodeURIComponent(v)
}

/** Drop null / undefined / '' members (optional template placeholders left empty). Arrays keep their items. */
export function pruneEmpty(value: any): any {
  if (Array.isArray(value)) return value.map(pruneEmpty)
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === null || v === undefined || v === '') continue
      out[k] = pruneEmpty(v)
    }
    return out
  }
  return value
}

function retryAfterMs(headers: Headers | null | undefined, fallback: number): number {
  const raw = headers?.get('retry-after')
  const n = raw ? Number(raw) : NaN
  const ms = Number.isFinite(n) && n >= 0 ? n * 1000 : fallback
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, ms))
}

// ─── Context, auth and one HTTP call ───

interface Ctx {
  auth: Record<string, any>
  endpoints: AzureCloudEndpoints
  tenantId: string | null
  timeout: number
}

interface Sent { status: number; headers: Headers; data: any; url: string }

async function token(ctx: Ctx, plane: AzurePlane) {
  const a = ctx.auth
  const useCert = a.auth_method === 'certificate' || (!a.client_secret && a.certificate_private_key)
  return mintMicrosoftToken({
    tenant_id: a.tenant_id,
    client_id: a.client_id,
    client_secret: useCert ? '' : a.client_secret,
    certificate_private_key: useCert ? a.certificate_private_key : '',
    certificate_passphrase: a.certificate_passphrase,
    authority_host: ctx.endpoints.authorityHost,
    scope: azureScope(ctx.endpoints, plane),
  }, ctx.tenantId)
}

class AzureTokenError extends Error {
  constructor(public info: AzureErrorInfo) { super(info.message); this.name = 'AzureTokenError' }
}

async function send(ctx: Ctx, plane: AzurePlane, method: string, url: string, body?: unknown): Promise<Sent> {
  const mint = async () => {
    try { return await token(ctx, plane) } catch (error) { throw new AzureTokenError(azureTokenErrorInfo(error)) }
  }
  let minted = await mint()
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const doFetch = async () => {
    const headers: Record<string, string> = { Authorization: `Bearer ${minted.token}`, Accept: 'application/json' }
    if (payload !== undefined) headers['Content-Type'] = 'application/json'
    // Bodyless POST actions (start, restart …): an empty body, so Content-Length: 0 is sent.
    const sendBody = payload ?? (method === 'POST' || method === 'PUT' || method === 'PATCH' ? '' : undefined)
    try {
      return await connectorFetch(url, { method, headers, body: sendBody }, { timeoutMs: ctx.timeout })
    } catch (error: any) {
      if (error?.name === 'EgressBlockedError') throw error
      const u = new URL(url)
      throw new Error(`Azure request to ${u.host}${u.pathname} failed: ${error?.message ?? error}`)
    }
  }
  let res = await doFetch()
  if (res.status === 401) {
    // A cached token Azure no longer accepts (rotated secret, revoked app): mint once more.
    await res.body?.cancel().catch(() => {})
    invalidateMintedToken(minted.cacheKey)
    minted = await mint()
    res = await doFetch()
  }
  const raw = await readCappedText(res)
  let data: any = null
  if (raw) {
    try { data = JSON.parse(raw) } catch { data = { message: raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 2000) } }
  }
  return { status: res.status, headers: res.headers, data, url }
}

// ─── Targets ───

interface Target { plane: AzurePlane; url: URL }

const ARM_SEGMENT_NAMES: Record<string, string> = {
  subscriptions: 'subscription_id (or the connector\'s default subscription)',
  resourcegroups: 'resource_group',
}

/** Rendered template path → plane + absolute URL. */
export function resolveAzureTarget(endpoints: AzureCloudEndpoints, renderedPath: string, extraQuery: Record<string, string> = {}): Target {
  let path = String(renderedPath ?? '').trim()
  // A full ARM URL pasted as a resource id: keep its path.
  const full = /^\/*(https:\/\/[^/]+)(\/.*)?$/i.exec(path)
  if (full) {
    if (full[1].toLowerCase() !== endpoints.arm.toLowerCase()) throw new AzureInputError(`Only ${endpoints.arm} URLs can be used here`)
    path = full[2] ?? '/'
  }
  if (!path.startsWith('/')) path = `/${path}`
  const q = path.indexOf('?')
  let pathPart = q < 0 ? path : path.slice(0, q)
  const query = q < 0 ? '' : path.slice(q + 1)

  let plane: AzurePlane = 'arm'
  let origin = endpoints.arm
  const kv = /^\/_kv\/([^/]*)(\/.*)?$/.exec(pathPart)
  if (kv) {
    const vault = decodeURIComponent(kv[1] ?? '')
    if (!/^[A-Za-z][A-Za-z0-9-]{1,22}[A-Za-z0-9]$/.test(vault)) throw new AzureInputError('vault_name is not a valid Key Vault name (3-24 letters, digits and dashes)')
    plane = 'keyvault'
    origin = `https://${vault.toLowerCase()}.${endpoints.keyVaultSuffix}`
    pathPart = kv[2] ?? '/'
  } else if (pathPart.startsWith('/_graph/')) {
    plane = 'graph'
    origin = endpoints.graph
    pathPart = pathPart.slice('/_graph'.length)
  } else if (pathPart.startsWith('/_la/')) {
    plane = 'loganalytics'
    origin = endpoints.logAnalytics
    pathPart = pathPart.slice('/_la'.length)
  } else if (pathPart.startsWith('/_internal/')) {
    throw new AzureInputError('Internal operation paths are not URLs')
  }

  // Empty segments mean an input was left empty (/subscriptions//…).
  const segments = pathPart.split('/')
  const lastIndex = segments.length - 1
  for (let i = 1; i < segments.length; i++) {
    if (segments[i] !== '') continue
    if (i === lastIndex && plane === 'keyvault') continue // Key Vault: empty version = latest
    const prev = (segments[i - 1] ?? '').toLowerCase()
    const name = ARM_SEGMENT_NAMES[prev]
    throw new AzureInputError(name ? `${name} is required` : `A required value in the path after "${segments[i - 1] || '/'}" is empty`)
  }
  if (plane === 'arm' && pathPart.length > 1 && pathPart.endsWith('/')) pathPart = pathPart.slice(0, -1)

  const url = new URL(origin)
  url.pathname = pathPart
  url.search = query ? `?${query}` : ''
  for (const [k, v] of Object.entries(extraQuery)) if (v !== '' && !url.searchParams.has(k)) url.searchParams.set(k, v)
  if (url.origin.toLowerCase() !== origin.toLowerCase()) throw new AzureInputError('The path must stay on the Azure endpoint')
  return { plane, url }
}

/** A link Azure handed back (nextLink, operation URL) must stay on the host it belongs to. */
function sameOrigin(link: string, expected: string, what: string): URL {
  let url: URL
  try { url = new URL(link) } catch { throw new AzureInputError(`${what} is not a valid URL`) }
  if (url.protocol !== 'https:' || url.origin.toLowerCase() !== new URL(expected).origin.toLowerCase()) {
    throw new AzureInputError(`${what} must be on ${new URL(expected).origin}`)
  }
  return url
}

// ─── api-version resolution ───

/** Resource type of an ARM path: { namespace, type } (type "virtualMachines/extensions"). */
export function armResourceType(pathname: string): { subscription?: string; namespace?: string; type?: string } {
  const parts = pathname.split('/').filter(Boolean)
  const subIdx = parts.findIndex((p) => p.toLowerCase() === 'subscriptions')
  const subscription = subIdx >= 0 ? parts[subIdx + 1] : undefined
  let provIdx = -1
  for (let i = 0; i < parts.length; i++) if (parts[i].toLowerCase() === 'providers') provIdx = i
  if (provIdx < 0 || !parts[provIdx + 1]) return { subscription }
  const namespace = parts[provIdx + 1]
  const rest = parts.slice(provIdx + 2)
  const types = rest.filter((_, i) => i % 2 === 0)
  return { subscription, namespace, type: types.join('/') || undefined }
}

async function resolveApiVersion(ctx: Ctx, url: URL): Promise<string> {
  const { subscription, namespace, type } = armResourceType(url.pathname)
  if (!namespace) {
    const p = url.pathname.toLowerCase()
    if (/^\/subscriptions\/[^/]+\/resourcegroups\/[^/]+$/.test(p) || /^\/subscriptions\/[^/]+\/resourcegroups$/.test(p)) return AZURE_API_VERSIONS.resources
    if (/^\/subscriptions(\/[^/]+)?$/.test(p)) return AZURE_API_VERSIONS.subscriptions
    throw new AzureInputError('api_version is required for this path')
  }
  if (!type) throw new AzureInputError('api_version is required for this path')
  const sub = subscription || text(ctx.auth.subscription_id)
  if (!sub) throw new AzureInputError('api_version is required (no subscription to look the resource type up in)')
  const key = `${ctx.tenantId ?? '-'}|${ctx.endpoints.arm}|${sub}|${namespace}|${type}`.toLowerCase()
  const hit = apiVersionCache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.version
  const lookup = new URL(ctx.endpoints.arm)
  lookup.pathname = `/subscriptions/${encodeURIComponent(sub)}/providers/${encodeURIComponent(namespace)}`
  lookup.search = `?api-version=${AZURE_API_VERSIONS.resources}`
  const r = await send(ctx, 'arm', 'GET', lookup.toString())
  if (r.status >= 400) throw new AzureInputError(`Could not look up API versions for ${namespace}/${type}: ${azureErrorMessage(azureErrorInfo(r.status, r.data, 'arm'))}. Give api_version.`, 'ApiVersionLookupFailed')
  const entry = (Array.isArray(r.data?.resourceTypes) ? r.data.resourceTypes : []).find((rt: any) => String(rt?.resourceType ?? '').toLowerCase() === type.toLowerCase())
  const versions: string[] = Array.isArray(entry?.apiVersions) ? entry.apiVersions.map(String) : []
  if (!versions.length) throw new AzureInputError(`Resource type ${namespace}/${type} not found: give api_version`, 'InvalidResourceType')
  const sorted = [...versions].sort().reverse()
  const version = sorted.find((v) => !/preview/i.test(v)) ?? sorted[0]
  apiVersionCache.set(key, { version, expiresAt: Date.now() + 6 * 3600_000 })
  return version
}

// ─── Body preparation ───

function toUnixSeconds(value: unknown): number | unknown {
  if (typeof value === 'number') return value
  const s = String(value ?? '').trim()
  if (/^\d+$/.test(s)) return Number(s)
  const ms = Date.parse(s)
  if (Number.isNaN(ms)) throw new AzureInputError('expires must be an ISO 8601 date-time or Unix seconds')
  return Math.floor(ms / 1000)
}

/** Wrap plain deployment parameter values as {"value": …}. */
export function wrapDeploymentParameters(parameters: any): any {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) return parameters
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(parameters)) {
    const wrapped = v && typeof v === 'object' && !Array.isArray(v) && ('value' in (v as any) || 'reference' in (v as any))
    out[k] = wrapped ? v : { value: v }
  }
  return out
}

function prepareTemplateBody(ctx: Ctx, target: Target, method: string, bodyText: string): unknown {
  if (!bodyText || !bodyText.trim()) return undefined
  let body: any
  try { body = JSON.parse(bodyText) } catch { throw new AzureInputError('The request body is not valid JSON') }
  body = pruneEmpty(body)
  const p = target.url.pathname
  if (target.plane === 'arm' && /\/providers\/Microsoft\.Resources\/deployments\/[^/]+(\/whatIf|\/validate)?$/i.test(p) && body?.properties) {
    if (!body.properties.template && !body.properties.templateLink) throw new AzureInputError('Give template or template_link')
    if (body.properties.parameters) body.properties.parameters = wrapDeploymentParameters(body.properties.parameters)
  }
  if (target.plane === 'arm' && /\/runCommand$/i.test(p) && typeof body?.script === 'string') {
    body.script = body.script.split(/\r?\n/)
  }
  if (target.plane === 'keyvault' && body?.attributes && body.attributes.exp !== undefined) {
    body.attributes.exp = toUnixSeconds(body.attributes.exp)
  }
  if (target.plane === 'graph' && method === 'POST' && /\/members\/\$ref$/.test(p) && body?.member_id) {
    body = { '@odata.id': `${ctx.endpoints.graph}/v1.0/directoryObjects/${encodeURIComponent(String(body.member_id))}` }
  }
  return body
}

// ─── Response shaping ───

function nextLinkOf(data: any): string | null {
  const link = data?.nextLink ?? data?.['@odata.nextLink'] ?? data?.properties?.nextLink
  return typeof link === 'string' && link ? link : null
}

function powerState(statuses: any[]): { power_state?: string; provisioning_state?: string } {
  const code = (prefix: string) => statuses.map((s) => String(s?.code ?? '')).find((c) => c.startsWith(prefix))?.slice(prefix.length)
  const power = code('PowerState/')
  const prov = code('ProvisioningState/')
  return { ...(power ? { power_state: power } : {}), ...(prov ? { provisioning_state: prov } : {}) }
}

/** Rows of a { columns: [{name}], rows: [[…]] } table as objects. */
function rowsAsObjects(columns: any[], rows: any[]): Record<string, any>[] {
  const names = columns.map((c) => String(c?.name ?? c?.columnName ?? ''))
  return rows.map((row) => Object.fromEntries(names.map((n, i) => [n, Array.isArray(row) ? row[i] : undefined])))
}

function shapeResponse(target: Target, data: any): any {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data
  const p = target.url.pathname
  if (target.plane === 'keyvault' && typeof data.value === 'string') {
    const { value, ...rest } = data
    const m = /\/secrets\/([^/]+)(?:\/([^/?]+))?/.exec(typeof data.id === 'string' ? new URL(data.id).pathname : '')
    return { ...rest, secret_value: value, ...(m ? { name: decodeURIComponent(m[1]), ...(m[2] ? { version: m[2] } : {}) } : {}) }
  }
  if (target.plane === 'keyvault' && typeof data.id === 'string' && /\/secrets\//.test(data.id) && !Array.isArray(data.value)) {
    const m = /\/secrets\/([^/]+)(?:\/([^/?]+))?/.exec(new URL(data.id).pathname)
    return { ...data, ...(m ? { name: decodeURIComponent(m[1]), ...(m[2] ? { version: m[2] } : {}) } : {}) }
  }
  if (target.plane === 'loganalytics' && Array.isArray(data.tables)) {
    const first = data.tables[0] ?? { columns: [], rows: [] }
    const rows = rowsAsObjects(first.columns ?? [], first.rows ?? [])
    return { rows, columns: first.columns ?? [], count: rows.length, tables: data.tables }
  }
  if (/\/providers\/Microsoft\.CostManagement\/query$/i.test(p) && data.properties && Array.isArray(data.properties.rows)) {
    const rows = rowsAsObjects(data.properties.columns ?? [], data.properties.rows)
    return { rows, columns: data.properties.columns ?? [], count: rows.length, next_link: data.properties.nextLink ?? null }
  }
  if (/\/providers\/Microsoft\.ResourceGraph\/resources$/i.test(p) && Array.isArray(data.data)) {
    return { data: data.data, count: data.count ?? data.data.length, total_records: data.totalRecords ?? null, skip_token: data.$skipToken ?? null, truncated: data.resultTruncated === 'true' || data.resultTruncated === true }
  }
  if (Array.isArray(data.value)) {
    return { value: data.value, count: data.value.length, next_link: nextLinkOf(data), truncated: false }
  }
  if (Array.isArray(data.statuses)) return { ...data, ...powerState(data.statuses) }
  if (Array.isArray(data.properties?.instanceView?.statuses)) return { ...data, ...powerState(data.properties.instanceView.statuses) }
  return data
}

/** Masked copy for the integration call log (Key Vault values, app settings). */
function maskForLog(target: Target, data: any): unknown | undefined {
  if (!data || typeof data !== 'object') return undefined
  if (typeof data.secret_value === 'string') return { ...data, secret_value: '***' }
  if (/\/config\/appsettings(\/list)?$/i.test(target.url.pathname) && data.properties && typeof data.properties === 'object') {
    return { ...data, properties: Object.fromEntries(Object.keys(data.properties).map((k) => [k, '***'])) }
  }
  return undefined
}

// ─── Results ───

function okResult(method: string, url: string, status: number, data: any, logData?: unknown): AzureResult {
  return { status, data: data ?? { success: true }, method, url, ...(logData !== undefined ? { logData } : {}) }
}

function errorResult(method: string, url: string, status: number, info: AzureErrorInfo, extra: Record<string, any> = {}): AzureResult {
  return { status, data: { error: { code: info.code, message: info.message, ...(info.innerCode ? { inner_code: info.innerCode } : {}) }, ...(info.hint ? { hint: info.hint } : {}), ...extra }, error_message: azureErrorMessage(info), method, url }
}

function fromSent(method: string, target: Target, r: Sent): AzureResult {
  if (r.status >= 400) return errorResult(method, r.url, r.status, azureErrorInfo(r.status, r.data, target.plane))
  const shaped = r.data === null || r.data === undefined ? { success: true } : shapeResponse(target, r.data)
  return okResult(method, r.url, r.status, shaped, maskForLog(target, shaped))
}

// ─── Long-running operations ───

interface LroOutcome {
  httpStatus: number
  status: string
  done: boolean
  operation_url: string | null
  result: any
  error: { code: string; message: string } | null
  output?: string
}

function lroOf(r: Sent, endpoints: AzureCloudEndpoints, plane: AzurePlane): { asyncUrl: string | null; locationUrl: string | null } {
  if (plane !== 'arm') return { asyncUrl: null, locationUrl: null }
  const pick = (name: string) => {
    const v = r.headers.get(name)
    if (!v) return null
    try { return sameOrigin(v, endpoints.arm, name).toString() } catch { return null }
  }
  return { asyncUrl: pick('azure-asyncoperation'), locationUrl: r.status === 202 || r.status === 201 ? pick('location') : null }
}

function runCommandOutput(result: any): string | undefined {
  const items = Array.isArray(result?.value) ? result.value : Array.isArray(result?.output?.value) ? result.output.value : null
  if (!items) return undefined
  const text = items.map((x: any) => String(x?.message ?? '')).filter(Boolean).join('\n')
  return text || undefined
}

function lroResult(method: string, url: string, outcome: LroOutcome, target: Target): AzureResult {
  const result = outcome.result && typeof outcome.result === 'object' ? shapeResponse(target, outcome.result) : outcome.result ?? null
  const output = runCommandOutput(outcome.result)
  const data = { status: outcome.status, done: outcome.done, operation_url: outcome.operation_url, result, error: outcome.error, ...(output !== undefined ? { output } : {}) }
  if (outcome.error && outcome.done) {
    const info: AzureErrorInfo = { ...azureErrorInfo(outcome.httpStatus, { error: outcome.error }, target.plane) }
    return { status: outcome.httpStatus, data, error_message: `Operation ${outcome.status}: ${azureErrorMessage(info)}`, method, url }
  }
  return { status: outcome.httpStatus, data, method, url }
}

async function sleepWithin(ms: number, deadline: number): Promise<boolean> {
  if (Date.now() + ms > deadline) return false
  await sleepImpl(ms)
  return true
}

/** Poll until the operation ends or the wait budget is spent. */
async function waitForOperation(
  ctx: Ctx,
  op: { method: string; originalUrl: string; asyncUrl: string | null; locationUrl: string | null; firstDelay: number },
  waitMs: number,
): Promise<LroOutcome> {
  const deadline = Date.now() + waitMs
  const operationUrl = op.asyncUrl ?? op.locationUrl
  const inProgress = (): LroOutcome => ({ httpStatus: 202, status: 'InProgress', done: false, operation_url: operationUrl, result: null, error: null })
  let delay = op.firstDelay
  for (;;) {
    if (!(await sleepWithin(delay, deadline))) return inProgress()
    if (op.asyncUrl) {
      const r = await send(ctx, 'arm', 'GET', op.asyncUrl)
      if (r.status >= 400) {
        const info = azureErrorInfo(r.status, r.data, 'arm')
        return { httpStatus: r.status, status: 'Failed', done: true, operation_url: operationUrl, result: null, error: { code: info.code, message: info.message } }
      }
      const status = String(r.data?.status ?? '')
      if (TERMINAL.has(status.toLowerCase())) {
        if (status.toLowerCase() !== 'succeeded') {
          const e = r.data?.error ?? { code: status, message: `The operation ended with status ${status}` }
          return { httpStatus: status.toLowerCase() === 'failed' ? 500 : 409, status, done: true, operation_url: operationUrl, result: null, error: { code: String(e.code ?? status), message: String(e.message ?? status) } }
        }
        return { httpStatus: 200, status: 'Succeeded', done: true, operation_url: operationUrl, result: await finalResult(ctx, op, r.data), error: null }
      }
      delay = retryAfterMs(r.headers, delay)
      continue
    }
    if (op.locationUrl) {
      const r = await send(ctx, 'arm', 'GET', op.locationUrl)
      if (r.status === 202) { delay = retryAfterMs(r.headers, delay); continue }
      if (r.status >= 400) {
        const info = azureErrorInfo(r.status, r.data, 'arm')
        return { httpStatus: r.status, status: 'Failed', done: true, operation_url: operationUrl, result: null, error: { code: info.code, message: info.message } }
      }
      return { httpStatus: 200, status: 'Succeeded', done: true, operation_url: operationUrl, result: r.data ?? null, error: null }
    }
    // No operation URL: the resource's own provisioningState.
    const r = await send(ctx, 'arm', 'GET', op.originalUrl)
    if (r.status >= 400) {
      const info = azureErrorInfo(r.status, r.data, 'arm')
      return { httpStatus: r.status, status: 'Failed', done: true, operation_url: null, result: null, error: { code: info.code, message: info.message } }
    }
    const state = String(r.data?.properties?.provisioningState ?? 'Succeeded')
    if (TERMINAL.has(state.toLowerCase())) {
      const ok = state.toLowerCase() === 'succeeded'
      return { httpStatus: ok ? 200 : 500, status: ok ? 'Succeeded' : state, done: true, operation_url: null, result: r.data, error: ok ? null : { code: state, message: `Provisioning ended with state ${state}` } }
    }
    delay = retryAfterMs(r.headers, delay)
  }
}

/** The operation's result once the async operation succeeded. */
async function finalResult(ctx: Ctx, op: { method: string; originalUrl: string; locationUrl: string | null }, asyncBody: any): Promise<any> {
  if (op.method === 'PUT' || op.method === 'PATCH') {
    const r = await send(ctx, 'arm', 'GET', op.originalUrl)
    return r.status < 400 ? r.data : asyncBody?.properties ?? null
  }
  if (op.method === 'POST' && op.locationUrl) {
    const r = await send(ctx, 'arm', 'GET', op.locationUrl)
    if (r.status === 200 && r.data) return r.data
  }
  return asyncBody?.properties ?? null
}

/** Handle a first response as a long-running operation (wrapper output). */
async function asLongRunning(ctx: Ctx, method: string, target: Target, r: Sent, values: Record<string, any>): Promise<AzureResult> {
  if (r.status >= 400) return fromSent(method, target, r)
  const { asyncUrl, locationUrl } = lroOf(r, ctx.endpoints, target.plane)
  const state = String(r.data?.properties?.provisioningState ?? '')
  const pendingState = (method === 'PUT' || method === 'PATCH') && state && !TERMINAL.has(state.toLowerCase())
  const hasOperation = Boolean(asyncUrl || locationUrl)
  const running = hasOperation
    ? r.status === 201 || r.status === 202 || Boolean(asyncUrl && pendingState)
    : Boolean(pendingState)
  if (!running) {
    return lroResult(method, r.url, { httpStatus: r.status === 204 ? 200 : r.status, status: 'Succeeded', done: true, operation_url: null, result: r.data, error: null }, target)
  }
  const operationUrl = asyncUrl ?? locationUrl
  if (!truthy(values.wait_for_completion, true)) {
    return lroResult(method, r.url, { httpStatus: 202, status: 'InProgress', done: false, operation_url: operationUrl, result: r.data, error: null }, target)
  }
  const waitMs = intIn(values.wait_timeout_seconds, DEFAULT_WAIT_S, 1, MAX_WAIT_S) * 1000
  const outcome = await waitForOperation(ctx, { method, originalUrl: r.url, asyncUrl, locationUrl, firstDelay: retryAfterMs(r.headers, DEFAULT_POLL_MS) }, waitMs)
  if (!outcome.done) outcome.result = r.data ?? null
  return lroResult(method, r.url, outcome, target)
}

// ─── Paging ───

async function allPages(ctx: Ctx, target: Target, method: string, first: Sent, maxPages: number, body: unknown): Promise<{ items: any[]; next: string | null; truncated: boolean }> {
  const items: any[] = [...(first.data?.value ?? [])]
  let next = nextLinkOf(first.data)
  let pages = 1
  while (next && pages < maxPages && items.length < MAX_ITEMS) {
    const url = sameOrigin(next, first.url, 'nextLink').toString()
    const r = await send(ctx, target.plane, method, url, method === 'GET' ? undefined : body)
    if (r.status >= 400) throw Object.assign(new Error('page'), { sent: r })
    items.push(...(Array.isArray(r.data?.value) ? r.data.value : []))
    next = nextLinkOf(r.data)
    pages += 1
  }
  const truncated = Boolean(next) || items.length > MAX_ITEMS
  return { items: items.slice(0, MAX_ITEMS), next, truncated }
}

// ─── Main entry ───

export async function executeAzureReference(req: AzureRequest): Promise<AzureResult> {
  const auth = req.integrationConfig?.auth_config ?? {}
  const method = String(req.method || 'GET').toUpperCase()
  let ctx: Ctx
  try {
    ctx = { auth, endpoints: azureEndpoints(auth), tenantId: req.tenantId ?? null, timeout: req.timeout ?? 30_000 }
  } catch (error: any) {
    return errorResult(method, '', 400, { code: 'InvalidConfiguration', message: String(error?.message ?? error) })
  }
  const values = req.values ?? {}
  try {
    const internal = /^\/?_internal\/azure\/([a-z_]+)/.exec(String(req.path ?? '').trim())
    if (internal) return await runInternal(ctx, internal[1], values)
    return await runTemplate(ctx, req, method, values)
  } catch (error: any) {
    if (error instanceof AzureTokenError) return errorResult(method, ctx.endpoints.arm, 401, error.info)
    if (error instanceof AzureInputError) return errorResult(method, '', 400, { code: error.code, message: error.message })
    if (error?.sent) {
      const r: Sent = error.sent
      return errorResult(method, r.url, r.status, azureErrorInfo(r.status, r.data))
    }
    throw error
  }
}

async function runTemplate(ctx: Ctx, req: AzureRequest, method: string, values: Record<string, any>): Promise<AzureResult> {
  const target = resolveAzureTarget(ctx.endpoints, req.path, req.queryParams ?? {})
  if (target.plane === 'arm' && !target.url.searchParams.get('api-version')) {
    target.url.searchParams.set('api-version', await resolveApiVersion(ctx, target.url))
  }
  if (/\/providers\/Microsoft\.ResourceGraph\/resources$/i.test(target.url.pathname)) return resourceGraph(ctx, target, req.body, values)
  const body = prepareTemplateBody(ctx, target, method, req.body)

  // Continuation of an earlier listing.
  const nextLink = text(values.next_link)
  const url = nextLink ? sameOrigin(nextLink, target.url.origin, 'next_link').toString() : target.url.toString()
  const first = await send(ctx, target.plane, method, url, body)
  if ((req.inputNames ?? []).includes('wait_for_completion')) return asLongRunning(ctx, method, target, first, values)
  if (first.status < 400 && Array.isArray(first.data?.value) && truthy(values.all_pages)) {
    const { items, next, truncated } = await allPages(ctx, target, method, first, intIn(values.max_pages, DEFAULT_PAGES, 1, MAX_PAGES), body)
    return okResult(method, first.url, first.status, { value: items, count: items.length, next_link: next, truncated })
  }
  return fromSent(method, target, first)
}

async function resourceGraph(ctx: Ctx, target: Target, bodyText: string, values: Record<string, any>): Promise<AzureResult> {
  let body: any
  try { body = pruneEmpty(JSON.parse(bodyText || '{}')) } catch { throw new AzureInputError('The request body is not valid JSON') }
  const hasScope = (Array.isArray(body.subscriptions) && body.subscriptions.length) || (Array.isArray(body.managementGroups) && body.managementGroups.length)
  if (!hasScope) {
    const sub = text(ctx.auth.subscription_id)
    if (!sub) throw new AzureInputError('Give subscriptions or management_groups (the connector has no default subscription)')
    body.subscriptions = [sub]
  }
  if (!text(body.query)) throw new AzureInputError('query is required')
  const url = target.url.toString()
  const first = await send(ctx, 'arm', 'POST', url, body)
  if (first.status >= 400 || !truthy(values.all_pages)) return fromSent('POST', target, first)
  const maxPages = intIn(values.max_pages, DEFAULT_PAGES, 1, MAX_PAGES)
  const rows: any[] = [...(first.data?.data ?? [])]
  let token: string | null = first.data?.$skipToken ?? null
  let pages = 1
  while (token && pages < maxPages && rows.length < MAX_ITEMS) {
    const r = await send(ctx, 'arm', 'POST', url, { ...body, options: { ...(body.options ?? {}), $skipToken: token } })
    if (r.status >= 400) return fromSent('POST', target, r)
    rows.push(...(Array.isArray(r.data?.data) ? r.data.data : []))
    token = r.data?.$skipToken ?? null
    pages += 1
  }
  return okResult('POST', url, 200, { data: rows.slice(0, MAX_ITEMS), count: Math.min(rows.length, MAX_ITEMS), total_records: first.data?.totalRecords ?? null, skip_token: token, truncated: Boolean(token) || rows.length > MAX_ITEMS })
}

// ─── Multi-step operations ───

function armUrl(ctx: Ctx, path: string, apiVersion: string, query: Record<string, string> = {}): string {
  const url = new URL(ctx.endpoints.arm)
  url.pathname = path
  url.searchParams.set('api-version', apiVersion)
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
  return url.toString()
}

function subscriptionOf(ctx: Ctx, values: Record<string, any>): string {
  const sub = text(values.subscription_id) || text(ctx.auth.subscription_id)
  if (!sub) throw new AzureInputError('subscription_id (or the connector\'s default subscription) is required')
  return sub
}

function scopeOf(value: unknown): string {
  let scope = text(value)
  if (!scope) throw new AzureInputError('scope is required')
  if (!scope.startsWith('/')) scope = `/${scope}`
  scope = scope.replace(/\/+$/, '')
  if (scope.split('/').some((s, i) => i > 0 && (s === '' || s === '.' || s === '..')) || /[?#]/.test(scope)) throw new AzureInputError('scope is not a valid Azure scope')
  return scope
}

const encodePath = (path: string) => path.split('/').map((s) => {
  let decoded = s
  try { decoded = decodeURIComponent(s) } catch { /* keep as given */ }
  return encodeURIComponent(decoded)
}).join('/')

async function runInternal(ctx: Ctx, op: string, values: Record<string, any>): Promise<AzureResult> {
  switch (op) {
    case 'arm_request': return armRequest(ctx, values)
    case 'operation_status': return operationStatus(ctx, values)
    case 'update_app_settings': return updateAppSettings(ctx, values)
    case 'scale_aks_node_pool': return scaleNodePool(ctx, values)
    case 'create_role_assignment': return createRoleAssignment(ctx, values)
    default: throw new AzureInputError(`Unknown Azure operation "${op}"`)
  }
}

async function armRequest(ctx: Ctx, values: Record<string, any>): Promise<AzureResult> {
  const method = text(values.method || 'GET').toUpperCase()
  if (!['GET', 'PUT', 'PATCH', 'POST', 'DELETE', 'HEAD'].includes(method)) throw new AzureInputError('method must be GET, PUT, PATCH, POST, DELETE or HEAD')
  let raw = text(values.path)
  if (!raw) throw new AzureInputError('path is required')
  if (/^https:\/\//i.test(raw)) {
    const u = sameOrigin(raw, ctx.endpoints.arm, 'path')
    raw = u.pathname + u.search
  }
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('#') || /(^|\/)\.\.?(\/|$|\?)/.test(raw)) throw new AzureInputError('path must be an ARM path starting with /subscriptions/ or /providers/')
  const url = new URL(raw, ctx.endpoints.arm)
  if (url.origin !== new URL(ctx.endpoints.arm).origin) throw new AzureInputError('path must stay on the Resource Manager endpoint')
  const apiVersion = text(values.api_version)
  if (apiVersion) url.searchParams.set('api-version', apiVersion)
  const query = parseJsonInput(values.query, 'query')
  if (query && typeof query === 'object') for (const [k, v] of Object.entries(query)) if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, String(v))
  const target: Target = { plane: 'arm', url }
  if (!url.searchParams.get('api-version')) url.searchParams.set('api-version', await resolveApiVersion(ctx, url))
  const body = parseJsonInput(values.body, 'body')
  const first = await send(ctx, 'arm', method, url.toString(), method === 'GET' || method === 'DELETE' || method === 'HEAD' ? undefined : body)
  if (first.status < 400 && Array.isArray(first.data?.value)) {
    if (truthy(values.all_pages)) {
      const { items, next, truncated } = await allPages(ctx, target, method, first, intIn(values.max_pages, DEFAULT_PAGES, 1, MAX_PAGES), body)
      return okResult(method, first.url, first.status, { status: 'Succeeded', value: items, count: items.length, next_link: next, truncated })
    }
    return okResult(method, first.url, first.status, { status: 'Succeeded', value: first.data.value, count: first.data.value.length, next_link: nextLinkOf(first.data), truncated: false })
  }
  return asLongRunning(ctx, method, target, first, values)
}

async function operationStatus(ctx: Ctx, values: Record<string, any>): Promise<AzureResult> {
  const url = sameOrigin(text(values.operation_url), ctx.endpoints.arm, 'operation_url').toString()
  const r = await send(ctx, 'arm', 'GET', url)
  const target: Target = { plane: 'arm', url: new URL(url) }
  if (r.status >= 400) return fromSent('GET', target, r)
  if (r.status === 202) return lroResult('GET', url, { httpStatus: 202, status: 'InProgress', done: false, operation_url: url, result: null, error: null }, target)
  const status = typeof r.data?.status === 'string' ? r.data.status : null
  if (status && !TERMINAL.has(status.toLowerCase())) return lroResult('GET', url, { httpStatus: 202, status, done: false, operation_url: url, result: null, error: null }, target)
  if (status && status.toLowerCase() !== 'succeeded') {
    const e = r.data?.error ?? { code: status, message: `The operation ended with status ${status}` }
    return lroResult('GET', url, { httpStatus: status.toLowerCase() === 'failed' ? 500 : 409, status, done: true, operation_url: url, result: null, error: { code: String(e.code ?? status), message: String(e.message ?? status) } }, target)
  }
  return lroResult('GET', url, { httpStatus: 200, status: 'Succeeded', done: true, operation_url: url, result: status ? r.data?.properties ?? null : r.data, error: null }, target)
}

async function updateAppSettings(ctx: Ctx, values: Record<string, any>): Promise<AzureResult> {
  const settings = parseJsonInput(values.settings, 'settings') ?? {}
  if (typeof settings !== 'object' || Array.isArray(settings)) throw new AzureInputError('settings must be a JSON object of name → value')
  const remove: string[] = (parseJsonInput(values.remove, 'remove') ?? []).map(String)
  if (!Array.isArray(remove)) throw new AzureInputError('remove must be a JSON array of setting names')
  if (!Object.keys(settings).length && !remove.length) throw new AzureInputError('Give settings to change or names to remove')
  const base = `/subscriptions/${seg(subscriptionOf(ctx, values), 'subscription_id')}/resourceGroups/${seg(values.resource_group, 'resource_group')}/providers/Microsoft.Web/sites/${seg(values.app_name, 'app_name')}/config/appsettings`
  const target: Target = { plane: 'arm', url: new URL(armUrl(ctx, base, AZURE_API_VERSIONS.web)) }
  const current = await send(ctx, 'arm', 'POST', armUrl(ctx, `${base}/list`, AZURE_API_VERSIONS.web))
  if (current.status >= 400) return fromSent('POST', target, current)
  const properties: Record<string, string> = { ...(current.data?.properties ?? {}) }
  for (const [k, v] of Object.entries(settings)) properties[k] = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
  const removed = remove.filter((k) => k in properties)
  for (const k of remove) delete properties[k]
  const put = await send(ctx, 'arm', 'PUT', armUrl(ctx, base, AZURE_API_VERSIONS.web), { properties })
  if (put.status >= 400) return fromSent('PUT', target, put)
  const data = { changed: Object.keys(settings), removed, setting_names: Object.keys(put.data?.properties ?? properties) }
  return okResult('PUT', put.url, put.status, data)
}

async function scaleNodePool(ctx: Ctx, values: Record<string, any>): Promise<AzureResult> {
  const count = Number(values.count)
  if (!Number.isInteger(count) || count < 0 || count > 1000) throw new AzureInputError('count must be a whole number from 0 to 1000')
  const path = `/subscriptions/${seg(subscriptionOf(ctx, values), 'subscription_id')}/resourceGroups/${seg(values.resource_group, 'resource_group')}/providers/Microsoft.ContainerService/managedClusters/${seg(values.cluster_name, 'cluster_name')}/agentPools/${seg(values.node_pool, 'node_pool')}`
  const url = armUrl(ctx, path, AZURE_API_VERSIONS.aks)
  const target: Target = { plane: 'arm', url: new URL(url) }
  const current = await send(ctx, 'arm', 'GET', url)
  if (current.status >= 400) return fromSent('GET', target, current)
  const props = { ...(current.data?.properties ?? {}) }
  if (props.enableAutoScaling) {
    return errorResult('PUT', url, 409, { code: 'AutoscalingEnabled', message: `Node pool ${text(values.node_pool)} autoscales (min ${props.minCount ?? '?'}, max ${props.maxCount ?? '?'}): change its min and max count instead of the node count` })
  }
  for (const readOnly of ['provisioningState', 'currentOrchestratorVersion', 'nodeImageVersion']) delete props[readOnly]
  props.count = count
  const put = await send(ctx, 'arm', 'PUT', url, { properties: props })
  return asLongRunning(ctx, 'PUT', target, put, values)
}

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function createRoleAssignment(ctx: Ctx, values: Record<string, any>): Promise<AzureResult> {
  const scope = scopeOf(values.scope)
  const principalId = text(values.principal_id)
  if (!GUID_RE.test(principalId)) throw new AzureInputError('principal_id must be an object ID (GUID)')
  const role = text(values.role)
  if (!role) throw new AzureInputError('role is required')
  const listUrl = armUrl(ctx, encodePath(`${scope}/providers/Microsoft.Authorization/roleDefinitions`), AZURE_API_VERSIONS.authorization)
  let roleDefinitionId: string
  if (/\/providers\/Microsoft\.Authorization\/roleDefinitions\/[0-9a-f-]{36}$/i.test(role)) {
    roleDefinitionId = role.startsWith('/') ? role : `/${role}`
  } else if (GUID_RE.test(role)) {
    const sub = /^\/subscriptions\/[^/]+/i.exec(scope)?.[0] ?? scope
    roleDefinitionId = `${sub}/providers/Microsoft.Authorization/roleDefinitions/${role}`
  } else {
    const u = new URL(listUrl)
    u.searchParams.set('$filter', `roleName eq '${role.replace(/'/g, "''")}'`)
    const r = await send(ctx, 'arm', 'GET', u.toString())
    if (r.status >= 400) return fromSent('GET', { plane: 'arm', url: u }, r)
    const found = (r.data?.value ?? [])[0]
    if (!found?.id) return errorResult('GET', u.toString(), 404, { code: 'RoleDefinitionNotFound', message: `No role named "${role}" at ${scope}`, hint: 'Use the exact role name (List Role Definitions) or its ID.' })
    roleDefinitionId = String(found.id)
  }
  const properties: Record<string, string> = { roleDefinitionId, principalId }
  const principalType = text(values.principal_type)
  if (principalType) {
    if (!['User', 'Group', 'ServicePrincipal', 'ForeignGroup', 'Device'].includes(principalType)) throw new AzureInputError('principal_type must be User, Group or ServicePrincipal')
    properties.principalType = principalType
  }
  if (text(values.description)) properties.description = text(values.description)
  const url = armUrl(ctx, encodePath(`${scope}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`), AZURE_API_VERSIONS.authorization)
  const target: Target = { plane: 'arm', url: new URL(url) }
  const put = await send(ctx, 'arm', 'PUT', url, { properties })
  if (put.status === 409 && String(put.data?.error?.code ?? '') === 'RoleAssignmentExists') {
    const u = new URL(armUrl(ctx, encodePath(`${scope}/providers/Microsoft.Authorization/roleAssignments`), AZURE_API_VERSIONS.authorization))
    u.searchParams.set('$filter', `principalId eq '${principalId}'`)
    const r = await send(ctx, 'arm', 'GET', u.toString())
    const existing = (r.data?.value ?? []).find((a: any) => String(a?.properties?.roleDefinitionId ?? '').toLowerCase().endsWith(roleDefinitionId.split('/').pop()!.toLowerCase()) && String(a?.properties?.scope ?? '').toLowerCase() === scope.toLowerCase())
    return okResult('PUT', url, 200, { ...(existing ?? { properties }), already_existed: true })
  }
  if (put.status >= 400) return fromSent('PUT', target, put)
  return okResult('PUT', url, put.status, { ...(put.data ?? {}), already_existed: false })
}
