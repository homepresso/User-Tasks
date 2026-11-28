/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */
/**
 * Google API errors → a clear message that keeps the provider's code.
 *
 * Shapes handled:
 *  - google.rpc.Status (most APIs): { error: { code, message, status, details: [{ '@type': …ErrorInfo, reason, metadata }] } }
 *  - Compute / Storage / SQL (legacy JSON): { error: { code, message, errors: [{ reason, message, domain }] } }
 *  - Operation errors: { error: { errors: [{ code, message }] } } (Compute, SQL) or a google.rpc.Status (longrunning)
 */

export interface GcpErrorInfo {
  /** Provider code: the rpc status (PERMISSION_DENIED …) or the legacy reason (notFound, SERVICE_DISABLED …). */
  code: string
  httpStatus: number
  message: string
  reason?: string
  /** For SERVICE_DISABLED: the API to enable (compute.googleapis.com). */
  service?: string
}

const RPC_TO_HTTP: Record<string, number> = {
  OK: 200, CANCELLED: 499, UNKNOWN: 500, INVALID_ARGUMENT: 400, DEADLINE_EXCEEDED: 504, NOT_FOUND: 404,
  ALREADY_EXISTS: 409, PERMISSION_DENIED: 403, RESOURCE_EXHAUSTED: 429, FAILED_PRECONDITION: 400, ABORTED: 409,
  OUT_OF_RANGE: 400, UNIMPLEMENTED: 501, INTERNAL: 500, UNAVAILABLE: 503, DATA_LOSS: 500, UNAUTHENTICATED: 401,
}
const RPC_BY_NUMBER = ['OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND', 'ALREADY_EXISTS',
  'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED', 'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL',
  'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED']
const HTTP_TO_RPC: Record<number, string> = {
  400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 409: 'ABORTED',
  412: 'FAILED_PRECONDITION', 429: 'RESOURCE_EXHAUSTED', 500: 'INTERNAL', 501: 'UNIMPLEMENTED', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED',
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** rpc status name for a numeric rpc code (operation errors), or null. */
export function rpcName(code: unknown): string | null {
  return typeof code === 'number' && RPC_BY_NUMBER[code] ? RPC_BY_NUMBER[code] : null
}

export function httpStatusForRpc(name: string | null | undefined, fallback = 500): number {
  return (name && RPC_TO_HTTP[name]) || fallback
}

/** Parse a Google error body (or an operation's error object) into GcpErrorInfo. */
export function parseGoogleError(httpStatus: number, body: unknown): GcpErrorInfo {
  const root: any = body && typeof body === 'object' ? body : {}
  const e: any = root.error && typeof root.error === 'object' ? root.error : root
  const legacy = Array.isArray(e.errors) ? e.errors[0] : undefined
  const info = Array.isArray(e.details) ? e.details.find((d: any) => /ErrorInfo$/.test(str(d?.['@type']))) : undefined
  const status = str(e.status) || rpcName(e.code) || ''
  const reason = str(info?.reason) || str(legacy?.reason) || str(legacy?.code) || undefined
  const message = (str(e.message) || str(legacy?.message) || (typeof body === 'string' ? body : '') || `HTTP ${httpStatus}`).replace(/\s+/g, ' ').trim().slice(0, 800)
  const service = str(info?.metadata?.service) || (/(\w[\w-]*\.googleapis\.com)/.exec(message)?.[1] ?? undefined)
  const code = (reason === 'SERVICE_DISABLED' || reason === 'accessNotConfigured') ? 'SERVICE_DISABLED' : status || reason || HTTP_TO_RPC[httpStatus] || `HTTP_${httpStatus}`
  return { code, httpStatus, message, ...(reason ? { reason } : {}), ...(service ? { service } : {}) }
}

/** What to do about it, by code. Empty when the provider message says enough. */
export function errorHint(err: GcpErrorInfo): string {
  if (err.code === 'SERVICE_DISABLED') {
    return ` Enable the ${err.service ?? 'required'} API in the project (APIs & Services → Library), wait a minute, then retry.`
  }
  switch (err.code) {
    case 'UNAUTHENTICATED':
      return ' The service account credentials were rejected: check that the key is still active, or create a new key.'
    case 'PERMISSION_DENIED':
      return /billing/i.test(err.message)
        ? ' Billing may be disabled on the project.'
        : ' The service account lacks the IAM permission named above on this resource, or the project ID is wrong. Grant a role that includes it (see the connector\'s recommended roles).'
    case 'NOT_FOUND':
      return ' Check the project ID, region or zone and the resource name.'
    case 'ALREADY_EXISTS':
      return ' A resource with this name already exists.'
    case 'ABORTED':
      return /etag|concurrent|fingerprint/i.test(err.message) ? ' The resource changed since it was read (etag or fingerprint mismatch): read it again and retry.' : ''
    case 'FAILED_PRECONDITION':
      return ' The resource is not in a state that allows this (for example an instance must be stopped to change its machine type).'
    case 'RESOURCE_EXHAUSTED':
      return ' Quota or rate limit exceeded: retry later or request more quota.'
    default:
      return ''
  }
}

/** One-line message: "PERMISSION_DENIED (HTTP 403): <provider message>. <hint>" */
export function formatGoogleError(err: GcpErrorInfo): string {
  const msg = err.message.replace(/\.$/, '')
  return `${err.code} (HTTP ${err.httpStatus}): ${msg}.${errorHint(err)}`.slice(0, 1200)
}
