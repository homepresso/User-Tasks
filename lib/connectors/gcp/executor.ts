import { renderBodyTemplate, renderPathTemplate } from '@/lib/integrations/request-template'
import { isSensitiveKey } from '@/lib/secret-fields'
import { GcpAuthError } from './auth'
import { errorResult, GcpClient, GcpRequestError, type GcpResponse } from './client'
import { finishGcpCall, GCP_OPS, type OpResult } from './ops'
/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */

/**
 * Runs gcp connector references (auth_config._executor = 'gcp'), dispatched
 * by lib/reference-executor:
 *
 *  - REST templates: {{placeholders}} rendered with the shared escaping
 *    rules; the project defaults to the connector's project; the base URL
 *    follows the connection's universe / endpoint overrides.
 *  - /_gcp/<op> templates: multi-step actions in ./ops.
 *  - Control inputs (never sent to Google): all_pages / max_pages (list
 *    actions follow nextPageToken up to a hard cap), wait_for_completion /
 *    wait_timeout_seconds (operations are polled until done, bounded).
 */

export const CONTROL_INPUTS = new Set(['all_pages', 'max_pages', 'wait_for_completion', 'wait_timeout_seconds'])

export interface GcpExecuteInput {
  integrationConfig: any
  reqConfig: any
  method: string
  rawPathTemplate: string
  rawBodyTemplate: string
  /** Template vars + resolved inputs. */
  values: Record<string, any>
  queryParams: Record<string, string>
  contentType?: string
  inputTypes?: Record<string, string>
  timeout: number
  tenantId: string
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

export interface GcpExecuteOutput {
  status: number
  data: any
  error_message?: string
  method: string
  url: string | null
  responseHeaders?: Record<string, string>
  /** Set when the result carries a secret: the call log stores this masked copy instead of data. */
  responseBodyForLog?: unknown
}

const truthy = (v: unknown) => v === true || /^(true|1|yes)$/i.test(String(v ?? '').trim())

/** Deep copy with values under credential-like keys (secret_value, private_key_json …) masked. */
export function maskSecretFields(value: unknown, depth = 0): unknown {
  if (depth > 20) return value
  if (Array.isArray(value)) return value.map((v) => maskSecretFields(v, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = isSensitiveKey(k) || k === 'privateKeyData' ? '***' : maskSecretFields(v, depth + 1)
    return out
  }
  return value
}

/** Reference timeout → overall budget; operation waits may use up to the wait timeout (bounded at 10 minutes). */
function budgetMs(timeout: number, values: Record<string, any>): number {
  const base = Math.max(5_000, timeout || 30_000)
  if (!truthy(values.wait_for_completion)) return base
  const wait = Math.min(Math.max(Number(values.wait_timeout_seconds) || 60, 1), 600) * 1000
  return Math.max(base, wait + 15_000)
}

export async function executeGcpReference(input: GcpExecuteInput): Promise<GcpExecuteOutput> {
  const authCfg = input.integrationConfig?.auth_config ?? {}
  const values: Record<string, any> = { ...input.values }
  let client: GcpClient | null = null
  const logUrl = () => client?.last?.url ?? null
  const logMethod = () => client?.last?.method ?? input.method

  try {
    client = new GcpClient({ authCfg, tenantId: input.tenantId, timeoutMs: budgetMs(input.timeout, values), fetchImpl: input.fetchImpl, sleep: input.sleep })
    if (values.project_id === undefined || values.project_id === null || String(values.project_id).trim() === '') {
      if (client.defaultProject) values.project_id = client.defaultProject
    }
    const op = /^\/_gcp\/([a-z_]+)$/.exec(input.rawPathTemplate)?.[1]
    if (op) {
      const handler = GCP_OPS[op]
      if (!handler) throw new GcpRequestError(`Unknown Google Cloud operation "${op}".`, 400, 'UNKNOWN_OPERATION')
      const result: OpResult = await handler(client, values)
      return {
        status: result.status,
        data: result.data,
        ...(result.error_message ? { error_message: result.error_message } : {}),
        method: logMethod(),
        url: logUrl() ?? `gcp://${op}`,
        ...(result.redact ? { responseBodyForLog: maskSecretFields(result.data) } : {}),
      }
    }

    if (/\{\{project_id\}\}/.test(input.rawPathTemplate) && !String(values.project_id ?? '').trim()) {
      throw new GcpRequestError('No project ID: set Project ID on the connector or pass project_id.', 400, 'MISSING_PROJECT')
    }
    // An empty path placeholder would address another resource (…/zones//instances): refuse it by name.
    for (const m of input.rawPathTemplate.split('?')[0].matchAll(/\{\{(\w+)\}\}/g)) {
      if (!String(values[m[1]] ?? '').trim()) {
        const hint = m[1] === 'zone' || m[1] === 'region' || m[1] === 'billing_account_id' ? ` (or set a default ${m[1].replace(/_/g, ' ')} on the connector)` : ''
        throw new GcpRequestError(`Input "${m[1]}" is required${hint}.`, 400, 'MISSING_INPUT')
      }
    }
    const templateBase = typeof input.reqConfig?.base_url === 'string' && input.reqConfig.base_url ? input.reqConfig.base_url : String(input.integrationConfig?.base_url ?? '')
    const base = client.resolveBase(templateBase)
    const query: Record<string, string> = {}
    for (const [k, v] of Object.entries(input.queryParams ?? {})) if (!CONTROL_INPUTS.has(k)) query[k] = v

    const render = (pageToken?: string) => {
      const vals = pageToken === undefined ? values : { ...values, page_token: pageToken }
      const path = renderPathTemplate(input.rawPathTemplate, vals)
      const url = new URL(`${base}${path}`)
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
      if (pageToken !== undefined && !/\{\{page_token\}\}/.test(input.rawPathTemplate) && !/\{\{page_token\}\}/.test(input.rawBodyTemplate)) url.searchParams.set('pageToken', pageToken)
      const body = input.rawBodyTemplate && !['GET', 'DELETE'].includes(input.method)
        ? renderBodyTemplate(input.rawBodyTemplate, vals, input.contentType ?? 'application/json', input.inputTypes)
        : undefined
      return { method: input.method, url: url.toString(), body }
    }

    const first = render()
    let res: GcpResponse = await client.request(first.method, first.url, first.body, { headers: { 'Content-Type': input.contentType ?? 'application/json' } })
    if (res.status < 400 && truthy(values.all_pages) && res.data?.nextPageToken) {
      res = await client.listAll(res, (token) => render(token), values.max_pages)
    }
    if (res.status >= 400) {
      const e = errorResult(res)
      return { status: e.status, data: res.data, error_message: e.error_message, method: logMethod(), url: logUrl(), responseHeaders: res.headers }
    }
    if (input.method !== 'GET') {
      const done = await finishGcpCall(client, res, values)
      return { status: done.status, data: done.data, ...(done.error_message ? { error_message: done.error_message } : {}), method: logMethod(), url: logUrl(), responseHeaders: res.headers }
    }
    return { status: res.status, data: res.data ?? {}, method: logMethod(), url: logUrl(), responseHeaders: res.headers }
  } catch (error: any) {
    if (error instanceof GcpAuthError || error instanceof GcpRequestError) {
      return { status: error.status, data: { error: { code: error.code, message: error.message } }, error_message: `${error.code}: ${error.message}`, method: logMethod(), url: logUrl() }
    }
    if (error?.name === 'TemplateInputError') {
      return { status: 400, data: { error: { code: 'INVALID_INPUT', message: error.message } }, error_message: `INVALID_INPUT: ${error.message}`, method: logMethod(), url: logUrl() }
    }
    if (error instanceof TypeError && /Invalid URL/i.test(String(error.message))) {
      return { status: 400, data: { error: { code: 'INVALID_URL', message: 'The URL is not valid.' } }, error_message: 'INVALID_URL: The URL is not valid.', method: logMethod(), url: logUrl() }
    }
    throw error
  }
}
