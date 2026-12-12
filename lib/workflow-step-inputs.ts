/**
 * What a step sent: the resolved inputs a run records on a step's node result
 * (`node_results[id].inputs`) so the run details can show them beside the
 * output — a Call Reference's input values, an HTTP request's URL / headers /
 * body, a Send Email's recipients and subject, a sub-workflow's mapped inputs,
 * a JSON object's built values.
 *
 * Recorded values are a bounded, redacted copy (the step itself sees the real
 * values):
 *  - credential-shaped keys (isSensitiveKey, auth headers, cookies, api keys)
 *    become "[redacted]"; the run's sensitive values are scrubbed again by
 *    the engine (scrubForRun) and declared sensitive variables stay markers;
 *  - long strings, big lists / objects and deep nesting are cut with a marker,
 *    and the whole copy is kept under STEP_INPUTS_MAX_BYTES (a preview when
 *    even the tightest cut doesn't fit), so run rows and the run page poll
 *    stay small.
 * A step marked sensitive (config.sensitive) records nothing.
 */
import { isSensitiveKey } from './secret-keys'

/** Max serialized size of one step's recorded inputs. */
export const STEP_INPUTS_MAX_BYTES = 8 * 1024
export const STEP_INPUT_REDACTED = '[redacted]'

/** Header / parameter names that carry credentials (beyond isSensitiveKey). */
const SENSITIVE_INPUT_KEY_RE = /^(authorization|proxy-authorization|cookie|set-cookie|x-csrf-token|api-key|x-api-key|apikey|x-goog-api-key|ocp-apim-subscription-key|.*api[-_]?key.*|.*-token|.*signature.*|bearer)$/i

/**
 * Request headers whose VALUES are recorded as they are; every other header's
 * value is "[redacted]" (pen test 2026-12-09 V-3: a secret in a header with an
 * unremarkable name — X-Auth, X-Shared, X-Session — was stored and shipped
 * to the log export).
 */
export const SAFE_RECORDED_HEADERS: ReadonlySet<string> = new Set([
  'accept', 'accept-charset', 'accept-encoding', 'accept-language', 'cache-control', 'content-encoding', 'content-language',
  'content-length', 'content-type', 'idempotency-key', 'if-match', 'if-modified-since', 'if-none-match', 'pragma', 'prefer',
  'user-agent', 'x-request-id', 'x-correlation-id',
])

/** Headers as recorded: names kept, values only for SAFE_RECORDED_HEADERS. */
export function headersForRecord(headers: Record<string, string> | null | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers ?? {})) out[k] = SAFE_RECORDED_HEADERS.has(k.toLowerCase()) || v === '' ? v : STEP_INPUT_REDACTED
  return out
}

/** Header values (and a scheme's token) to scrub from the whole run record: every header outside SAFE_RECORDED_HEADERS. */
export function secretHeaderValues(headers: Record<string, string> | null | undefined): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (SAFE_RECORDED_HEADERS.has(k.toLowerCase()) || !v) continue
    out.push(v)
    const scheme = /^(?:bearer|basic|token|apikey|sharedaccesssignature)\s+(.+)$/i.exec(v)
    if (scheme) out.push(scheme[1])
  }
  return out
}

/**
 * A URL for errors, logs and recorded inputs: origin and first path segment
 * only (webhook URLs carry their secret in the path: hooks.slack.com/services/
 * T…/B…/<secret>), userinfo dropped, query values masked.
 */
export function urlForRecord(raw: string): string {
  try {
    const url = new URL(raw)
    const segments = url.pathname.split('/').filter(Boolean)
    const path = segments.length ? `/${segments[0]}${segments.length > 1 ? '/***' : ''}` : ''
    const query = [...url.searchParams.keys()].map((k) => `${encodeURIComponent(k)}=***`).join('&')
    return `${url.origin}${path}${query ? `?${query}` : ''}`
  } catch {
    return String(raw).split(/[?#]/)[0].replace(/\/\/[^/@]*@/, '//').replace(/^((?:[a-z][a-z0-9+.-]*:\/\/)?[^/]*\/[^/]+)\/.*$/i, '$1/***')
  }
}

const SCHEME_SECRET_RE = /\b(bearer|basic|token|apikey)(\s+)[A-Za-z0-9._~+/=-]{6,}/gi
const ASSIGNED_SECRET_RE = /\b((?:access_|refresh_|id_)?token|api[_-]?key|apikey|secret|client_secret|password|passwd|pwd|signature|sig|code|key)(\s*[=:]\s*)("?)[^\s&"',;]+/gi

/** A text body as recorded: credential-shaped fragments ("Bearer …", "token=…") masked. */
export function redactSecretText(text: string): string {
  return text
    .replace(SCHEME_SECRET_RE, (_m, name: string, sep: string) => `${name}${sep}${STEP_INPUT_REDACTED}`)
    .replace(ASSIGNED_SECRET_RE, (_m, name: string, sep: string, quote: string) => `${name}${sep}${quote}${STEP_INPUT_REDACTED}`)
}

/** Is this input / header name credential-shaped? */
export function isSensitiveInputKey(key: string): boolean {
  return isSensitiveKey(key) || SENSITIVE_INPUT_KEY_RE.test(key)
}

interface Limits { str: number; items: number; keys: number; depth: number }
const PASSES: Limits[] = [
  { str: 1000, items: 25, keys: 60, depth: 8 },
  { str: 200, items: 10, keys: 30, depth: 5 },
  { str: 60, items: 3, keys: 15, depth: 3 },
]

function bounded(value: unknown, lim: Limits, depth: number, extraSecretKeys: ReadonlySet<string>, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) return value ?? null
  if (typeof value === 'string') {
    return value.length > lim.str ? `${value.slice(0, lim.str)}… [+${value.length - lim.str} chars]` : value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'bigint') return String(value)
  if (typeof value !== 'object') return String(value)
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array || (typeof ArrayBuffer !== 'undefined' && value instanceof ArrayBuffer)) {
    return `[binary, ${(value as Uint8Array | ArrayBuffer).byteLength} bytes]`
  }
  if (seen.has(value)) return '[circular]'
  if (depth >= lim.depth) return Array.isArray(value) ? `[list of ${value.length}]` : '[object]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const out = value.slice(0, lim.items).map((x) => bounded(x, lim, depth + 1, extraSecretKeys, seen))
      if (value.length > lim.items) out.push(`… ${value.length - lim.items} more`)
      return out
    }
    // A sensitive variable's marker ({ $sensitive: true }) is kept as it is.
    const entries = Object.entries(value as Record<string, unknown>)
    const out: Record<string, unknown> = {}
    for (const [k, v] of entries.slice(0, lim.keys)) {
      out[k] = isSensitiveInputKey(k) || extraSecretKeys.has(k)
        ? (v === null || v === undefined || v === '' ? v ?? null : STEP_INPUT_REDACTED)
        : bounded(v, lim, depth + 1, extraSecretKeys, seen)
    }
    if (entries.length > lim.keys) out['…'] = `${entries.length - lim.keys} more`
    return out
  } finally {
    seen.delete(value)
  }
}

/**
 * The bounded, redacted copy of a step's inputs to keep on its node result
 * (null when there is nothing to keep). `secretKeys`: more names to redact
 * (e.g. a reference's inputs marked secret).
 */
export function stepInputsForStorage(inputs: unknown, opts: { secretKeys?: Iterable<string>; maxBytes?: number } = {}): Record<string, unknown> | null {
  if (inputs === null || inputs === undefined) return null
  const max = opts.maxBytes ?? STEP_INPUTS_MAX_BYTES
  const extra = new Set(opts.secretKeys ?? [])
  const wrap = (v: unknown): Record<string, unknown> =>
    v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v }
  let last = ''
  for (const lim of PASSES) {
    const copy = wrap(bounded(inputs, lim, 0, extra, new WeakSet()))
    try {
      last = JSON.stringify(copy) ?? ''
    } catch {
      return { _truncated: true, _error: 'serialize failed' }
    }
    if (last.length <= max) return copy
  }
  return { _truncated: true, _original_size: last.length, preview: last.slice(0, max) }
}

/** Does this step's config ask to keep its values out of the run record? */
export function stepIsSensitive(config: Record<string, unknown> | null | undefined): boolean {
  return config?.sensitive === true
}
