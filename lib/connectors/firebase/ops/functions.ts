/* eslint-disable @typescript-eslint/no-explicit-any -- function payloads are free-form */
import { connectorFetch, MAX_STRUCTURED_RESPONSE_BYTES, readCappedText } from '@/lib/integrations/http'
import { cachedMint } from '@/lib/integrations/token-mint'
import { parseServiceAccount } from '../../gcp/auth'
import { createCustomToken, mintIdentityToken } from '../auth'
import { actAsMode, resolveActingIdentity, type ActingIdentity, type AsUser } from '../acting'
import { api, bad, isSet, jsonIn, truthy, txt, type FbCtx, type Op, type OpResult } from './common'

/**
 * Cloud Functions for Firebase: call a callable function (onCall protocol:
 * POST {"data": …} → {"result": …} / {"error": {status, message}}) or an
 * HTTP function, with one of these identities:
 *
 *  - none: no Authorization header (public functions).
 *  - service_account: a Google-signed OIDC token for the function URL (for
 *    IAM-protected functions; the account needs Cloud Functions / Cloud Run
 *    Invoker). Callables see no Firebase user (context.auth is empty).
 *  - user: as a Firebase Auth user (uid): a custom token for that uid is
 *    exchanged for an ID token with the project's Web API key, so the
 *    function sees context.auth.uid and its claims — for callables that
 *    check an admin user. Needs Web API key on the connector.
 *  - id_token: an ID token the caller passes (e.g. from a signed-in app).
 *
 * Tokens are only sent to Cloud Functions / Cloud Run / Firebase Hosting
 * hosts (*.cloudfunctions.net, *.run.app, *.web.app, *.firebaseapp.com)
 * or hosts the connector lists in Function hosts.
 */

const FUNCTION_HOSTS = ['cloudfunctions.net', 'run.app', 'web.app', 'firebaseapp.com']
const AUTH_MODES = ['none', 'service_account', 'user', 'id_token'] as const
type AuthMode = (typeof AUTH_MODES)[number]

export function functionUrl(ctx: FbCtx, values: Record<string, any>): string {
  let url = txt(values.url)
  if (!url) {
    const name = txt(values.function_name)
    if (!name) bad('Give function_name (or the function\'s full url).', 'MISSING_INPUT')
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,62}$/.test(name)) bad('function_name must be a function name such as adminListPromoCodes (letters, digits, - and _).')
    const region = txt(values.region) || ctx.settings.functionsRegion
    if (!/^[a-z]+-[a-z]+\d$/.test(region)) bad('region must be a Cloud Functions region such as us-central1.')
    const projectId = txt(values.project_id) || ctx.settings.projectId
    if (!projectId) bad('No project ID: set Project ID on the connector.', 'MISSING_PROJECT')
    url = `https://${region}-${projectId}.cloudfunctions.net/${name}`
  }
  let parsed: URL
  try { parsed = new URL(url) } catch { return bad('url is not a valid URL.') }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) bad('Function URLs must be https without credentials.')
  return parsed.toString().replace(/\/$/, parsed.pathname === '/' ? '/' : '')
}

function allowedHost(ctx: FbCtx, url: string): boolean {
  const host = new URL(url).hostname.toLowerCase()
  const extra = String(ctx.authCfg.function_hosts ?? '').split(/[\s,]+/).map((h) => h.trim().toLowerCase().replace(/^\*\./, '')).filter(Boolean)
  return [...FUNCTION_HOSTS, ...extra].some((h) => host === h || host.endsWith(`.${h}`))
}

/** A Firebase ID token for uid: custom token → signInWithCustomToken (Web API key), cached ~55 minutes. */
export async function userIdToken(ctx: FbCtx, uid: string): Promise<string> {
  const apiKey = txt(ctx.authCfg.web_api_key)
  if (!apiKey) bad('Calling as a user needs the project\'s Web API key on the connector (Firebase console → Project settings → General).', 'MISSING_WEB_API_KEY')
  const sa = parseServiceAccount(ctx.authCfg.service_account_json)
  const minted = await cachedMint('fb-user', ctx.tenantId, [sa.client_email, sa.private_key, uid, apiKey, ctx.settings.projectId], async () => {
    const custom = createCustomToken(ctx.authCfg.service_account_json, uid)
    const res = await connectorFetch(`${api(ctx, 'identitytoolkit')}/v1/accounts:signInWithCustomToken?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token: custom, returnSecureToken: true }),
    }, { timeoutMs: 15_000, fetchImpl: ctx.fetchImpl, maxAttempts: 2 })
    const text = await readCappedText(res, 256 * 1024)
    let data: any = null
    try { data = JSON.parse(text) } catch { /* not JSON */ }
    if (!res.ok || !data?.idToken) {
      const reason = String(data?.error?.message ?? `HTTP ${res.status}`)
      const hint = /API key not valid|API_KEY_INVALID/i.test(reason) ? ' Check the Web API key.'
        : /USER_DISABLED/.test(reason) ? ' The user is disabled.'
          : /CONFIGURATION_NOT_FOUND|OPERATION_NOT_ALLOWED/.test(reason) ? ' Enable Firebase Authentication for the project.' : ''
      bad(`Signing in as ${uid} failed: ${reason}.${hint}`, 'USER_SIGN_IN_FAILED', 401)
    }
    const seconds = Number(data.expiresIn)
    return { token: String(data.idToken), expiresInSec: Number.isFinite(seconds) ? seconds : 3600 }
  })
  return minted.token
}

/**
 * Identity inputs the caller may not choose (app viewers, forms, agents:
 * ctx.untrustedInputs): as_uid is refused, as_user may only ask for the
 * signed-in person, auth may only be none / id_token / user (the uid then
 * comes from the connector's Act as setting, never from the caller).
 */
function assertIdentityInputsAllowed(ctx: FbCtx, values: Record<string, any>): void {
  const untrusted = ctx.untrustedInputs
  if (!untrusted?.size) return
  if (untrusted.has('as_uid') && isSet(values.as_uid)) {
    bad('as_uid can only be set by people who can edit the reference or the connector: here it came from a value the person running it supplies. Fix it in the reference (or use as_user "signed_in").', 'AS_UID_NOT_ALLOWED', 403)
  }
  if (untrusted.has('as_user') && isSet(values.as_user) && txt(values.as_user).toLowerCase() !== 'signed_in') {
    bad('as_user "fixed" can only be set by people who can edit the reference or the connector: here it came from a value the person running it supplies.', 'AS_USER_NOT_ALLOWED', 403)
  }
  if (untrusted.has('auth') && txt(values.auth) === 'service_account') {
    bad('auth "service_account" can only be set by people who can edit the reference or the connector: here it came from a value the person running it supplies.', 'AUTH_NOT_ALLOWED', 403)
  }
}

/** The uid to act as (see ../acting): as_uid → as_user → the connector's Act as mode. */
export async function resolveActingUid(ctx: FbCtx, values: Record<string, any>): Promise<ActingIdentity> {
  return resolveActingIdentity(ctx, values)
}

interface Authorization { header?: string; mode: AuthMode; uid?: string; asUser?: AsUser; defaulted?: boolean }

async function authorization(ctx: FbCtx, values: Record<string, any>, url: string): Promise<Authorization> {
  assertIdentityInputsAllowed(ctx, values)
  const actsAsPerson = actAsMode(ctx.authCfg) !== 'fixed' || isSet(values.as_user)
  const mode = (txt(values.auth) || (isSet(values.as_uid) ? 'user' : isSet(values.id_token) ? 'id_token' : actsAsPerson || txt(ctx.authCfg.default_function_uid) ? 'user' : 'none')) as AuthMode
  if (!AUTH_MODES.includes(mode)) bad(`auth must be one of ${AUTH_MODES.join(', ')}.`)
  // No identity asked for and none configured: sent without one (public functions work); a
  // function that wants a user then gets a precise "no Act as uid" error, not a bare UNAUTHENTICATED.
  if (mode === 'none') return { mode, defaulted: !txt(values.auth) }
  if (!allowedHost(ctx, url)) bad(`Refusing to send credentials to ${new URL(url).host}: only Cloud Functions, Cloud Run and Firebase Hosting hosts (or the connector's Function hosts) get a token.`, 'URL_NOT_ALLOWED')
  if (mode === 'service_account') {
    const u = new URL(url)
    return { mode, header: `Bearer ${await mintIdentityToken(ctx.authCfg, `${u.origin}${u.pathname}`, ctx.tenantId)}` }
  }
  if (mode === 'user') {
    const identity = await resolveActingUid(ctx, values)
    if (!identity.uid) bad('auth "user" needs the Firebase uid to act as: set it on the connector (Act as uid) or pass as_uid.', 'MISSING_INPUT')
    return { mode, uid: identity.uid, asUser: identity.asUser, header: `Bearer ${await userIdToken(ctx, identity.uid)}` }
  }
  const token = txt(values.id_token).replace(/^Bearer\s+/i, '')
  if (!token) bad('auth "id_token" needs id_token.', 'MISSING_INPUT')
  return { mode, header: `Bearer ${token}` }
}

/** The identity fields a result carries (as_uid, as_user) when the call acted as a Firebase user. */
const identityOut = (auth: Authorization) => (auth.uid ? { as_uid: auth.uid, as_user: auth.asUser ?? 'fixed' } : {})

/** Callable protocol value decoding: {"@type": "…Int64Value", "value": "12"} → 12. */
export function decodeCallable(value: any): any {
  if (Array.isArray(value)) return value.map(decodeCallable)
  if (value && typeof value === 'object') {
    const type = value['@type']
    if (typeof type === 'string' && /google\.protobuf\.(U?Int64Value)$/.test(type)) {
      const n = Number(value.value)
      return Number.isSafeInteger(n) ? n : String(value.value)
    }
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(value)) out[k] = decodeCallable(v)
    return out
  }
  return value
}

const CALLABLE_STATUS_HTTP: Record<string, number> = {
  OK: 200, CANCELLED: 499, UNKNOWN: 500, INVALID_ARGUMENT: 400, DEADLINE_EXCEEDED: 504, NOT_FOUND: 404, ALREADY_EXISTS: 409,
  PERMISSION_DENIED: 403, UNAUTHENTICATED: 401, RESOURCE_EXHAUSTED: 429, FAILED_PRECONDITION: 400, ABORTED: 409,
  OUT_OF_RANGE: 400, UNIMPLEMENTED: 501, INTERNAL: 500, UNAVAILABLE: 503, DATA_LOSS: 500,
}

function timeoutOf(values: Record<string, any>): number {
  const s = Number(values.timeout_seconds)
  return Number.isFinite(s) && s > 0 ? Math.min(s, 540) * 1000 : 70_000
}

const callCallable: Op = async (ctx, values) => {
  const url = functionUrl(ctx, values)
  const auth = await authorization(ctx, values, url)
  const data = values.data === undefined || values.data === '' ? null : jsonIn(values.data, 'data') ?? null
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' }
  if (auth.header) headers.Authorization = auth.header
  if (isSet(values.app_check_token)) headers['X-Firebase-AppCheck'] = txt(values.app_check_token)
  const res = await connectorFetch(url, { method: 'POST', headers, body: JSON.stringify({ data }) }, { timeoutMs: timeoutOf(values), fetchImpl: ctx.fetchImpl, retry: 'never' })
  const text = await readCappedText(res, MAX_STRUCTURED_RESPONSE_BYTES)
  let body: any = null
  try { body = text ? JSON.parse(text) : null } catch { body = null }
  if (res.ok && body && ('result' in body || 'data' in body)) {
    return { status: 200, data: { ok: true, result: decodeCallable('result' in body ? body.result : body.data), auth: auth.mode, ...identityOut(auth) } }
  }
  const err = body?.error
  if (err && typeof err === 'object') {
    const status = String(err.status ?? 'INTERNAL').toUpperCase()
    const http = CALLABLE_STATUS_HTTP[status] ?? (res.status >= 400 ? res.status : 500)
    const hint = status === 'UNAUTHENTICATED' && auth.defaulted
      ? ` The function wants a signed-in user and this call had no identity: no Act as uid is configured on the connector and no as_uid was passed. Set the connector's Act as uid (default_function_uid)${txt(ctx.authCfg.web_api_key) ? '' : ' and Web API key (web_api_key)'}, or pass as_uid.`
      : status === 'UNAUTHENTICATED' && auth.mode !== 'user' ? ' The function wants a signed-in user: call it with auth "user" and as_uid.'
      : status === 'PERMISSION_DENIED' ? ' The user (or account) is not allowed to call this function.' : ''
    const details = decodeCallable(err.details ?? null)
    // Flat fields so app rules and workflow branches can test them (e.g. error_code over_capacity).
    const errorData = { ok: false, error_status: status, error_text: err.message ?? null, error_code: details && typeof details === 'object' && !Array.isArray(details) && typeof details.code === 'string' ? details.code : null, error_details: details, error: { status, message: err.message ?? null, details } }
    if (truthy(values.errors_as_result)) return { status: 200, data: { ...errorData, result: null, auth: auth.mode, ...identityOut(auth) } }
    return { status: http, data: { ok: false, error_status: status, error_text: err.message ?? null, error_code: details && typeof details === 'object' && !Array.isArray(details) && typeof details.code === 'string' ? details.code : null, error_details: details, error: { status, message: err.message ?? null, details } }, error_message: `${status} (HTTP ${http}): ${String(err.message ?? 'The function failed').slice(0, 500)}.${hint}` }
  }
  return functionHttpError(res.status, text, auth.mode, url)
}

function functionHttpError(status: number, text: string, mode: AuthMode, url: string): OpResult {
  const code = status === 404 ? 'NOT_FOUND' : status === 401 ? 'UNAUTHENTICATED' : status === 403 ? 'PERMISSION_DENIED' : `HTTP_${status}`
  const hint = status === 404 ? ` Check the function name and region (${new URL(url).host}).`
    : status === 403 && mode === 'service_account' ? ' Grant the service account roles/cloudfunctions.invoker (1st gen) or roles/run.invoker (2nd gen) on the function.'
      : (status === 401 || status === 403) && mode === 'none' ? ' The function is not public: call it with auth "service_account" or "user".' : ''
  return { status: status >= 400 ? status : 502, data: { error: { status: code, body: text.slice(0, 2000) } }, error_message: `${code} (HTTP ${status}): The function did not answer with a callable result.${hint}` }
}

const callHttp: Op = async (ctx, values) => {
  const base = functionUrl(ctx, values)
  const extraPath = txt(values.path).replace(/^\/+/, '')
  if (extraPath.split('/').some((s) => s === '..' || s === '.')) bad('path cannot contain . or .. segments.')
  const url = new URL(extraPath ? `${base.replace(/\/+$/, '')}/${extraPath.split('/').map(encodeURIComponent).join('/')}` : base)
  const query = jsonIn(values.query_json, 'query_json') ?? {}
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v))
  const method = (txt(values.method) || 'POST').toUpperCase()
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) bad('method must be GET, POST, PUT, PATCH or DELETE.')
  const auth = await authorization(ctx, values, base)
  const headers: Record<string, string> = { Accept: 'application/json, text/plain;q=0.9, */*;q=0.5' }
  const extra = jsonIn(values.headers_json, 'headers_json') ?? {}
  for (const [k, v] of Object.entries(extra)) {
    if (/^(authorization|host|cookie|content-length)$/i.test(k)) bad(`Header "${k}" cannot be set here.`)
    headers[k] = String(v).replace(/[\r\n]+/g, ' ')
  }
  if (auth.header) headers.Authorization = auth.header
  let body: string | undefined
  if (!['GET', 'DELETE'].includes(method)) {
    if (isSet(values.body_json)) { body = JSON.stringify(jsonIn(values.body_json, 'body_json')); headers['Content-Type'] = headers['Content-Type'] ?? 'application/json' }
    else if (isSet(values.body_text)) { body = String(values.body_text); headers['Content-Type'] = headers['Content-Type'] ?? 'text/plain; charset=utf-8' }
  }
  const res = await connectorFetch(url.toString(), { method, headers, body }, { timeoutMs: timeoutOf(values), fetchImpl: ctx.fetchImpl, retry: method === 'GET' ? undefined : 'never' })
  const text = await readCappedText(res, MAX_STRUCTURED_RESPONSE_BYTES)
  let parsed: any = undefined
  if (/json/i.test(res.headers.get('content-type') ?? '') || /^\s*[[{]/.test(text)) { try { parsed = JSON.parse(text) } catch { parsed = undefined } }
  if (res.status >= 400) {
    const e = functionHttpError(res.status, text, auth.mode, base)
    return { ...e, data: { status_code: res.status, body: parsed ?? text.slice(0, 4000) }, error_message: e.error_message?.replace('did not answer with a callable result', 'answered with an error') }
  }
  return { status: 200, data: { status_code: res.status, body: parsed ?? text, content_type: res.headers.get('content-type'), auth: auth.mode, ...identityOut(auth) } }
}

export const FUNCTION_OPS: Record<string, Op> = {
  fn_call: callCallable,
  fn_call_read: callCallable,
  fn_http: callHttp,
}
