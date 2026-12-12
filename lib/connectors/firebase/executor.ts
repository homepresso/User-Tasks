/* eslint-disable @typescript-eslint/no-explicit-any -- Google JSON and connector config are free-form */
import { renderBodyTemplate, renderPathTemplate } from '@/lib/integrations/request-template'
import { GcpAuthError } from '../gcp/auth'
import { errorResult, GcpRequestError, type GcpResponse } from '../gcp/client'
import { maskSecretFields } from '../gcp/executor'
import { firebaseClient, firebaseSettings } from './auth'
import { FirestoreInputError } from './firestore'
import type { FbActing, FbActor, FbCtx, FileDeps, LoadedFile } from './ops/common'
import { FIREBASE_OPS } from './ops'
import { FIREBASE_REFERENCE_TEMPLATES } from './templates'

/** Ops every template using them declares 'read': the only ones a read-only connector runs. */
export const READ_ONLY_OPS: ReadonlySet<string> = (() => {
  const risks = new Map<string, Set<string>>()
  for (const t of FIREBASE_REFERENCE_TEMPLATES) {
    const m = /^\/_firebase\/([a-z_]+)$/.exec(t.pathTemplate)
    if (!m) continue
    if (!risks.has(m[1])) risks.set(m[1], new Set())
    risks.get(m[1])!.add(t.risk ?? 'write')
  }
  return new Set([...risks].filter(([, r]) => r.size === 1 && r.has('read')).map(([k]) => k))
})()

/** The connector's "Functions allowed in read-only mode" (names, comma / newline separated). */
export function readOnlyFunctionsOf(authCfg: Record<string, any>): Set<string> {
  return new Set(String(authCfg?.read_only_functions ?? '').split(/[\s,]+/).map((s) => s.trim()).filter(Boolean))
}

/** The function a call names: function_name, else the last path segment of url. */
export function readOnlyFunctionName(values: Record<string, any>): string {
  const name = String(values.function_name ?? '').trim()
  if (name) return name
  try { return new URL(String(values.url ?? '')).pathname.split('/').filter(Boolean).pop() ?? '' } catch { return '' }
}

/** A read-only connector's original REST templates: GETs and queries only. */
function restIsRead(method: string, path: string): boolean {
  return method === 'GET' || (method === 'POST' && /:runQuery$/.test(path.split('?')[0]))
}

/**
 * Runs firebase connector references (auth_config._executor = 'firebase'),
 * dispatched by lib/reference-executor:
 *
 *  - /_firebase/<op> templates: the plain-JSON actions in ./ops (Firestore,
 *    Authentication, Storage, Realtime Database, Cloud Messaging, Cloud
 *    Functions, Remote Config, trigger setup).
 *  - Any other path: the original Firestore REST templates, rendered
 *    against the Firestore documents URL exactly as before (typed values).
 */

export interface FirebaseExecuteInput {
  integrationConfig: any
  reqConfig: any
  method: string
  rawPathTemplate: string
  rawBodyTemplate: string
  values: Record<string, any>
  queryParams: Record<string, string>
  contentType?: string
  inputTypes?: Record<string, string>
  timeout: number
  tenantId: string
  integrationId?: string | null
  fetchImpl?: typeof fetch
  files?: Partial<FileDeps>
  now?: () => Date
  appUrl?: string | null
  /**
   * The signed-in UserTasks person (server-resolved by lib/reference-executor
   * from the caller's trusted context — never from inputs). A function so it
   * is only looked up for Cloud Functions calls.
   */
  actor?: FbActor | null | (() => Promise<FbActor | null>)
  /** Identity inputs (as_uid, as_user, auth) the caller supplied without being allowed to choose an identity. */
  untrustedInputs?: ReadonlySet<string>
}

export interface FirebaseExecuteOutput {
  status: number
  data: any
  error_message?: string
  method: string
  url: string | null
  responseHeaders?: Record<string, string>
  responseBodyForLog?: unknown
  /** Cloud Functions calls: the UserTasks person and the Firebase uid acted as (call log; never a token). */
  acting?: FbActing | null
}

function extOf(name: string, contentType: string): string {
  const fromName = /\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1]
  if (fromName) return fromName.toLowerCase()
  const sub = contentType.split('/')[1]?.split(/[;+]/)[0]
  return sub && /^[a-z0-9]{1,10}$/.test(sub) ? sub : 'bin'
}

/** Default file handling: workflow files through lib/storage (the run's workspace only). */
export function defaultFileDeps(tenantId: string): FileDeps {
  return {
    load: async (value: unknown): Promise<LoadedFile> => {
      const { fetchFile, fileSource } = await import('@/lib/storage/files')
      const source = fileSource(value)
      if (!source) throw new GcpRequestError('file is empty: pass a workflow file (form attachment, document or downloaded file).', 400, 'MISSING_INPUT')
      const res = await fetchFile(source, undefined, { tenantId })
      if (!res.ok) throw new GcpRequestError(`The file could not be read (HTTP ${res.status}).`, 400, 'FILE_NOT_FOUND')
      const bytes = new Uint8Array(await res.arrayBuffer())
      const name = (value && typeof value === 'object' && typeof (value as any).name === 'string' ? (value as any).name : source.split('?')[0].split('/').pop()) || 'upload'
      const contentType = (value && typeof value === 'object' && ((value as any).mime_type || (value as any).content_type)) || res.headers.get('content-type') || 'application/octet-stream'
      return { bytes, contentType: String(contentType).split(';')[0], name }
    },
    store: async (bytes, name, contentType) => {
      const { storeWorkflowFile } = await import('@/lib/storage/files')
      const { createServiceClient } = await import('@/lib/cron-auth')
      const stored = await storeWorkflowFile(createServiceClient() as any, tenantId, bytes, extOf(name, contentType), contentType)
      return { _file: true, name, url: stored.url, path: stored.path, size: bytes.byteLength, content_type: contentType, ...(stored.ref ? { ref: stored.ref } : {}) }
    },
  }
}

function maskKeys(value: unknown, keys: string[]): unknown {
  if (!keys.length || !value || typeof value !== 'object' || Array.isArray(value)) return value
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) }
  for (const k of keys) if (k in out) out[k] = '***'
  return out
}

export async function executeFirebaseReference(input: FirebaseExecuteInput): Promise<FirebaseExecuteOutput> {
  const authCfg = input.integrationConfig?.auth_config ?? {}
  const values: Record<string, any> = { ...input.values }
  const client = firebaseClient(authCfg, input.tenantId, { timeoutMs: Math.max(5_000, input.timeout || 30_000), fetchImpl: input.fetchImpl })
  const logUrl = () => client.last?.url ?? null
  const logMethod = () => client.last?.method ?? input.method

  const op = /^\/_firebase\/([a-z_]+)$/.exec(input.rawPathTemplate)?.[1]
  let ctx: FbCtx | null = null
  const acting = () => (ctx?.acting ? { acting: ctx.acting } : {})
  try {
    if (authCfg.access_mode === 'read_only' && op && op.startsWith('fn_')) {
      // Functions can do anything: in read-only mode only the ones listed on the connector run.
      const name = readOnlyFunctionName(values)
      if (!name || !readOnlyFunctionsOf(authCfg).has(name)) {
        throw new GcpRequestError(`This Firebase connector is set to Read only: function ${name ? `"${name}"` : 'calls are'} refused unless the function is listed in the connector's "Functions allowed in read-only mode" setting.`, 403, 'READ_ONLY_CONNECTOR')
      }
    } else if (authCfg.access_mode === 'read_only' && (op ? !READ_ONLY_OPS.has(op) : !restIsRead(input.method.toUpperCase(), input.rawPathTemplate))) {
      throw new GcpRequestError('This Firebase connector is set to Read only: only Read actions run. Change Access on the connector to allow changes.', 403, 'READ_ONLY_CONNECTOR')
    }
    if (op) {
      const handler = FIREBASE_OPS[op]
      if (!handler) throw new GcpRequestError(`Unknown Firebase operation "${op}".`, 400, 'UNKNOWN_OPERATION')
      let appUrl = input.appUrl
      if (appUrl === undefined) {
        try { appUrl = (await import('@/lib/config/bootstrap')).configuredAppUrl() ?? null } catch { appUrl = null }
      }
      // The person is looked up only for Cloud Functions calls (the only ops that act as a user).
      const actor = op.startsWith('fn_')
        ? (typeof input.actor === 'function' ? await input.actor() : input.actor ?? null)
        : null
      ctx = {
        client,
        settings: firebaseSettings(authCfg),
        authCfg,
        tenantId: input.tenantId,
        fetchImpl: input.fetchImpl,
        files: { ...defaultFileDeps(input.tenantId), ...(input.files ?? {}) },
        integrationId: input.integrationId ?? null,
        appUrl,
        now: input.now,
        actor,
        untrustedInputs: input.untrustedInputs,
      }
      const result = await handler(ctx, values)
      return {
        status: result.status,
        data: result.data,
        ...(result.error_message ? { error_message: result.error_message } : {}),
        method: logMethod(),
        url: logUrl() ?? `firebase://${op}`,
        ...(result.redact ? { responseBodyForLog: maskKeys(maskSecretFields(result.data), result.redactKeys ?? []) } : {}),
        ...acting(),
      }
    }

    // The original Firestore REST templates: relative to the documents URL.
    const base = String((typeof input.reqConfig?.base_url === 'string' && input.reqConfig.base_url) || input.integrationConfig?.base_url || '').replace(/\/+$/, '')
    const path = renderPathTemplate(input.rawPathTemplate, values)
    const url = new URL(`${base}${path}`)
    for (const [k, v] of Object.entries(input.queryParams ?? {})) url.searchParams.set(k, v)
    const body = input.rawBodyTemplate && !['GET', 'DELETE'].includes(input.method)
      ? renderBodyTemplate(input.rawBodyTemplate, values, input.contentType ?? 'application/json', input.inputTypes)
      : undefined
    const res: GcpResponse = await client.request(input.method, url.toString(), body, { headers: { 'Content-Type': input.contentType ?? 'application/json' } })
    if (res.status >= 400) {
      const e = errorResult(res)
      return { status: e.status, data: res.data, error_message: e.error_message, method: logMethod(), url: logUrl(), responseHeaders: res.headers }
    }
    return { status: res.status, data: res.data ?? {}, method: logMethod(), url: logUrl(), responseHeaders: res.headers }
  } catch (error: any) {
    if (error instanceof GcpAuthError || error instanceof GcpRequestError || error instanceof FirestoreInputError) {
      return { status: error.status, data: { error: { code: error.code, message: error.message } }, error_message: `${error.code}: ${error.message}`, method: logMethod(), url: logUrl(), ...acting() }
    }
    if (error?.name === 'TemplateInputError' && op) {
      return { status: 400, data: { error: { code: 'INVALID_INPUT', message: error.message } }, error_message: `INVALID_INPUT: ${error.message}`, method: logMethod(), url: logUrl() }
    }
    // Value conversion errors ($timestamp, $reference …) from the plain-JSON transform.
    if (op && error instanceof Error && /^\$|must be|needs/.test(error.message) && !/fetch|network/i.test(error.message)) {
      return { status: 400, data: { error: { code: 'INVALID_INPUT', message: error.message } }, error_message: `INVALID_INPUT: ${error.message}`, method: logMethod(), url: logUrl() }
    }
    throw error
  }
}
