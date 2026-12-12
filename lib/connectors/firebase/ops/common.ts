/* eslint-disable @typescript-eslint/no-explicit-any -- Google JSON and connector config are free-form */
import { errorResult, GcpRequestError, type GcpClient, type GcpResponse } from '../../gcp/client'
import type { FirebaseSettings } from '../auth'

/**
 * Shared pieces of the firebase connector's actions (templates whose path is
 * /_firebase/<op>): the context every op gets, input coercion and results.
 */

export interface OpResult {
  status: number
  data: any
  error_message?: string
  /** The result carries a secret (a custom token, a sign-in link): the call log keeps a masked copy. */
  redact?: boolean
  /** With redact: result keys whose values are credentials (link, custom_token, url) — masked in the log copy. */
  redactKeys?: string[]
}

/** Identity inputs: honoured only from callers who may choose who a call acts as. */
export const IDENTITY_INPUTS = ['as_uid', 'as_user', 'auth'] as const

/** A file a workflow passes in, read into memory. */
export interface LoadedFile { bytes: Uint8Array; contentType: string; name: string }

export interface FileDeps {
  /** Read a workflow file value (form attachment, stored file, URL) for an upload. */
  load: (value: unknown) => Promise<LoadedFile>
  /** Store downloaded bytes as a workflow file; returns the file object workflows pass around. */
  store: (bytes: Uint8Array, name: string, contentType: string) => Promise<Record<string, any>>
}

export interface FbCtx {
  client: GcpClient
  settings: FirebaseSettings
  authCfg: Record<string, any>
  tenantId: string | null
  fetchImpl?: typeof fetch
  files: FileDeps
  /** The connector integration (for the trigger setup action). */
  integrationId?: string | null
  appUrl?: string | null
  /** Clock for signing (tests). */
  now?: () => Date
  /**
   * The signed-in UserTasks person the call runs for (the app viewer, the
   * run's initiator / task completer), set by the server — never from
   * request bodies or reference inputs. null / missing: no person (webhooks,
   * schedules, triggers). Used by the "Act as: signed-in person" modes.
   */
  actor?: FbActor | null
  /**
   * Identity inputs (as_uid, as_user, auth) the caller supplied without being
   * allowed to choose an identity (app viewers, forms, agents): refused or
   * limited by the functions ops.
   */
  untrustedInputs?: ReadonlySet<string>
  /** Set by the functions ops: who the call acted as (written to the call log; never a token). */
  acting?: FbActing | null
}

export interface FbActor {
  userId: string
  email: string | null
  /** The UserTasks address is verified (auth provider). */
  emailVerified: boolean
}

export interface FbActing {
  usertasks_user_id: string | null
  firebase_uid: string | null
  as_user: 'signed_in' | 'fixed' | null
  mode: string | null
}

export type Op = (ctx: FbCtx, values: Record<string, any>) => Promise<OpResult>

export const txt = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v)).trim()
export const truthy = (v: unknown): boolean => v === true || /^(true|1|yes)$/i.test(txt(v))
export const isSet = (v: unknown): boolean => v !== undefined && v !== null && txt(v) !== ''

export function bad(message: string, code = 'INVALID_INPUT', status = 400): never {
  throw new GcpRequestError(message, status, code)
}

export function required(values: Record<string, any>, name: string): string {
  const v = txt(values[name])
  if (!v) bad(`Input "${name}" is required.`, 'MISSING_INPUT')
  return v
}

/** A JSON input: objects pass through, JSON text is parsed, empty is undefined. */
export function jsonIn(v: unknown, name: string): any {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v === 'object') return v
  const s = String(v).trim()
  if (!s) return undefined
  try { return JSON.parse(s) } catch { return bad(`Input "${name}" must be valid JSON.`) }
}

/** A list input: an array, JSON array text, or comma / newline separated text. */
export function listIn(v: unknown): string[] {
  if (v === undefined || v === null || v === '') return []
  if (Array.isArray(v)) return v.map((x) => txt(x)).filter(Boolean)
  const s = String(v).trim()
  if (s.startsWith('[')) {
    try { const parsed = JSON.parse(s); if (Array.isArray(parsed)) return parsed.map((x) => txt(x)).filter(Boolean) } catch { /* fall through */ }
  }
  return s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean)
}

export function intIn(v: unknown, name: string, opts: { min?: number; max?: number } = {}): number | undefined {
  if (!isSet(v)) return undefined
  const n = Math.floor(Number(v))
  if (!Number.isFinite(n)) bad(`Input "${name}" must be a whole number.`)
  if (opts.min !== undefined && n < opts.min) bad(`Input "${name}" must be at least ${opts.min}.`)
  if (opts.max !== undefined && n > opts.max) bad(`Input "${name}" must be at most ${opts.max}.`)
  return n
}

export function fail(res: GcpResponse, hint?: string): OpResult {
  const e = errorResult(res)
  return { status: e.status, data: res.data, error_message: hint ? `${e.error_message} ${hint}` : e.error_message }
}

export function project(ctx: FbCtx, values: Record<string, any>): string {
  const p = txt(values.project_id) || ctx.settings.projectId
  if (!p) bad('No project ID: set Project ID on the connector or pass project_id.', 'MISSING_PROJECT')
  if (!/^[a-z0-9][a-z0-9:.-]{2,100}$/i.test(p)) bad('project_id is not a valid Google Cloud project ID.')
  return p
}

/** A googleapis.com base for a service in the connection's universe / overrides. */
export const api = (ctx: FbCtx, service: string) => ctx.client.resolveBase(`https://${service}.googleapis.com`)
