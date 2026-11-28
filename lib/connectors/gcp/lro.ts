import { httpStatusForRpc, parseGoogleError, rpcName, type GcpErrorInfo } from './errors'
/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */

/**
 * Google long-running operations, in their three shapes:
 *
 *  - Compute Engine and Cloud SQL: { kind: 'compute#operation' | 'sql#operation', status: PENDING|RUNNING|DONE, selfLink, error.errors[] }
 *  - GKE (container v1): { name, operationType, status, selfLink, error? }
 *  - google.longrunning.Operation (Cloud Run v2, Functions v2, Resource Manager v3,
 *    Service Usage …): { name: '…operations/…', done?, metadata, response | error }
 *
 * normalizeOperation gives every caller one shape; operationPollUrl says where
 * to read its current state.
 */

export interface NormalizedOperation {
  done: boolean
  /** PENDING | RUNNING | DONE (longrunning operations: RUNNING or DONE). */
  status: string
  /** URL that returns the operation's current state (pass to Get operation). */
  operation_url: string
  operation_name: string
  /** The resource the operation acts on, when the API says (Compute targetLink, SQL targetLink). */
  target: string | null
  /** google.longrunning response (the created / updated resource), when done. */
  response: unknown
  /** Provider error when the operation failed (code kept). */
  error: { code: string; message: string; details?: unknown } | null
  /** The operation as the API returned it. */
  operation: unknown
}

const OP_STATUSES = new Set(['PENDING', 'RUNNING', 'DONE', 'ABORTING', 'STATUS_UNSPECIFIED'])

type Kind = 'selflink' | 'longrunning'

export function operationKind(data: unknown): Kind | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const d = data as Record<string, any>
  if (d.kind === 'compute#operation' || d.kind === 'sql#operation') return typeof d.selfLink === 'string' ? 'selflink' : null
  if (typeof d.operationType === 'string' && typeof d.selfLink === 'string' && typeof d.status === 'string' && OP_STATUSES.has(d.status)) return 'selflink'
  if (typeof d.name === 'string' && /(^|\/)operations\/[^/]+$/.test(d.name)) {
    const extra = Object.keys(d).filter((k) => !['name', 'metadata', 'done', 'response', 'error'].includes(k))
    if (extra.length === 0) return 'longrunning'
  }
  return null
}

export function isOperation(data: unknown): boolean {
  return operationKind(data) !== null
}

/** Where to GET this operation's state. requestUrl is the URL that returned it. */
export function operationPollUrl(data: Record<string, any>, requestUrl: string): string | null {
  const kind = operationKind(data)
  if (kind === 'selflink') return String(data.selfLink)
  if (kind === 'longrunning') {
    try {
      const u = new URL(requestUrl)
      // The API version is the first path segment of the call (/v1, /v2, /v3, /v1beta1 …).
      const version = /^\/(v\d+[a-z0-9]*)\//.exec(u.pathname)?.[1] ?? 'v1'
      return `${u.origin}/${version}/${String(data.name).replace(/^\/+/, '')}`
    } catch {
      return null
    }
  }
  return null
}

function operationError(data: Record<string, any>): GcpErrorInfo | null {
  const e = data.error
  if (!e || typeof e !== 'object') return null
  if (Array.isArray(e.errors) && e.errors.length) {
    // Compute / SQL: errors[] of { code, message }; Compute adds httpErrorStatusCode.
    const first = e.errors[0] ?? {}
    const http = Number(data.httpErrorStatusCode) || 400
    return { code: String(first.code ?? first.reason ?? 'OPERATION_FAILED'), httpStatus: http, message: String(first.message ?? data.httpErrorMessage ?? 'The operation failed').slice(0, 800) }
  }
  const name = typeof e.status === 'string' ? e.status : rpcName(e.code)
  const parsed = parseGoogleError(httpStatusForRpc(name), { error: { ...e, status: name ?? e.status } })
  return parsed
}

export function normalizeOperation(data: Record<string, any>, requestUrl: string): NormalizedOperation {
  const kind = operationKind(data)
  const pollUrl = operationPollUrl(data, requestUrl) ?? requestUrl
  const err = operationError(data)
  if (kind === 'selflink') {
    const done = data.status === 'DONE'
    return {
      done,
      status: String(data.status ?? 'RUNNING'),
      operation_url: pollUrl,
      operation_name: String(data.name ?? ''),
      target: typeof data.targetLink === 'string' ? data.targetLink : null,
      response: null,
      error: err ? { code: err.code, message: err.message, details: data.error } : null,
      operation: data,
    }
  }
  const done = data.done === true
  return {
    done,
    status: done ? 'DONE' : 'RUNNING',
    operation_url: pollUrl,
    operation_name: String(data.name ?? ''),
    target: typeof data.metadata?.target === 'string' ? data.metadata.target : null,
    response: done ? data.response ?? null : null,
    error: err ? { code: err.code, message: err.message, details: data.error } : null,
    operation: data,
  }
}

/** HTTP status for a finished-with-error operation (Compute's own code, else from the rpc code). */
export function operationErrorStatus(op: NormalizedOperation): number {
  const o = op.operation as Record<string, any>
  if (Number(o?.httpErrorStatusCode) >= 400) return Number(o.httpErrorStatusCode)
  return httpStatusForRpc(op.error?.code ?? null, 500)
}

export const DEFAULT_WAIT_SECONDS = 60
export const MAX_WAIT_SECONDS = 600

export function waitBudgetMs(value: unknown): number {
  const n = Number(value)
  const seconds = Number.isFinite(n) && n > 0 ? Math.min(n, MAX_WAIT_SECONDS) : DEFAULT_WAIT_SECONDS
  return Math.round(seconds * 1000)
}

/** Delay before poll attempt n (1-based): 1s, 1.5s, 2.25s … capped at 5s. */
export function pollDelayMs(attempt: number): number {
  return Math.min(5_000, Math.round(1_000 * 1.5 ** Math.max(0, attempt - 1)))
}
