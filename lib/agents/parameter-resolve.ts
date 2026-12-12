/**
 * Server side of agent parameters (lib/agents/parameters.ts): validate what
 * a caller passed against the agent's declarations, then resolve it WITH
 * THE CALLER'S ACCESS — never the agent's — so a parameter can't read data
 * the caller couldn't:
 *
 *  - record / collection references to data-table rows are read through the
 *    data-tables service (lib/services/data-tables getRow / queryRows) with
 *    the caller's ServiceContext: `data.view`, the credential's table
 *    allowlist (API keys / OAuth), object grants on the table and the
 *    Personal builder scope all apply; a view (`view_id`) limits each row to
 *    the view's columns. Reading rows needs a person: a caller without one
 *    (a tenant API key, a schedule) passes rows inline instead;
 *  - files from outside callers (REST, MCP, CLI, the test console, apps,
 *    evals) must be files the caller may open: an uploaded file id is
 *    checked like a download (lib/services/form-files authorizeFileDownload),
 *    other storage references are refused, URLs go through the egress guard
 *    when read, inline bytes (`content_base64`) are accepted up to the
 *    limits — stored (by reference) for a queued run, so a job never holds
 *    bytes. A workflow's values are the run's own data (as the step's Files).
 *
 * Called once at the entry point (where the caller is known); the resolved
 * values travel with the run (and on queued jobs), so the queue never has to
 * re-derive who the caller was.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ServiceContext } from '@/lib/services/context'
import { isServiceError } from '@/lib/services/context'
import { isPlainObject } from '@/lib/utils/guards'
import {
  AGENT_PARAMETER_LIMITS, AgentParameterError, agentParameterSpecs, coerceAgentParameters, isInlineFile, isReference, normalizeAgentParameters,
  type AgentParameterSpec, type InlineFileValue, type ParameterError, type ParameterValues, type TableReference,
} from './parameters'

export interface ParameterCaller {
  /**
   * Whose access counts: the session / API / MCP context of the caller, or
   * a job context for a known person (workflow runs: the person the run acts
   * as; evals: who started the suite). null: nobody (references refused).
   */
  ctx: ServiceContext | null
  /** Built on first need instead of `ctx` (workflow runs: only when a parameter references data). */
  resolveCtx?: () => Promise<ServiceContext | null>
  /** The workspace (storing inline files when there is no ctx). */
  tenantId?: string
  /** 'external': values from outside (files are authorised); 'workflow': the run's own data. */
  source: 'external' | 'workflow'
  /** Store inline files and pass them by reference (queued runs). */
  storeInlineFiles?: boolean
}

export interface PreparedAgentParameters {
  specs: AgentParameterSpec[]
  values: ParameterValues
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ATTACHMENT_RE = /^\/attachments\/([0-9a-f-]{36})$/i

/** A service context for a known person with no request (workflow run actors, eval suites). */
export async function personContext(db: SupabaseClient, tenantId: string, userId: string | null | undefined, ceiling?: { permissions: string[]; tableIds: string[] } | null): Promise<ServiceContext | null> {
  if (!userId || !UUID_RE.test(userId)) return null
  const { memberPermissions } = await import('@/lib/services/object-access')
  const held = await memberPermissions(db as any, tenantId, userId)
  if (!held) return null
  const permissions = ceiling ? new Set([...held].filter((p) => ceiling.permissions.includes(p))) : held
  return {
    db: db as any, supabase: db as any, tenantId, actorId: userId, permissions, authKind: 'job', source: 'job',
    ...(ceiling?.tableIds.length ? { resourceScopes: { table_ids: ceiling.tableIds } as any } : {}),
  }
}

/** The caller's context — `ctx`, or `resolveCtx()` once. */
async function callerContext(caller: ParameterCaller): Promise<ServiceContext | null> {
  if (caller.ctx || !caller.resolveCtx) return caller.ctx
  caller.ctx = await caller.resolveCtx()
  caller.resolveCtx = undefined
  return caller.ctx
}

function fail(parameter: string, message: string, status = 400): never {
  throw new AgentParameterError([{ parameter, message }], status)
}

/** Rows of a table reference, read as the caller (capped). */
async function readRows(ctx: ServiceContext, spec: AgentParameterSpec, ref: TableReference): Promise<Array<Record<string, unknown>>> {
  const { queryRows } = await import('@/lib/services/data-tables')
  const cap = Math.min(spec.max_items ?? AGENT_PARAMETER_LIMITS.referenceRows, AGENT_PARAMETER_LIMITS.referenceRows)
  const limit = Math.min(ref.limit ?? cap, cap)
  let columns: string[] | null = null
  if (ref.view_id) {
    const { getTableViews } = await import('@/lib/services/data-table-views')
    const { views } = await getTableViews(ctx, ref.table_id)
    const view = (views as Array<{ id: string; columns: Array<{ key: string }> }>).find((v) => v.id === ref.view_id)
    if (!view) fail(spec.name, `${spec.label || spec.name}: the data table has no view "${ref.view_id}"`)
    columns = view.columns.map((c) => c.key)
  }
  const rows: Array<Record<string, unknown>> = []
  let offset = 0
  while (rows.length < limit) {
    const page = await queryRows(ctx, ref.table_id, {
      ...(ref.search ? { search: ref.search } : {}),
      ...(ref.filters?.length ? { filters: ref.filters as any } : {}),
    }, { limit: Math.min(500, limit - rows.length), offset })
    const batch = (page.rows ?? []) as Array<{ id: string; data?: Record<string, unknown> }>
    for (const row of batch) {
      const data = isPlainObject(row.data) ? row.data : {}
      rows.push({ id: row.id, ...(columns ? Object.fromEntries(columns.filter((k) => k in data).map((k) => [k, data[k]])) : data) })
    }
    if (batch.length === 0 || offset + batch.length >= page.total) break
    offset += batch.length
  }
  return rows.slice(0, limit)
}

async function readRow(ctx: ServiceContext, ref: TableReference): Promise<Record<string, unknown>> {
  const { getRow } = await import('@/lib/services/data-tables')
  const row = await getRow(ctx, ref.table_id, String(ref.row_id)) as { id: string; data?: Record<string, unknown> }
  return { id: row.id, ...(isPlainObject(row.data) ? row.data : {}) }
}

async function resolveReference(caller: ParameterCaller, spec: AgentParameterSpec, ref: TableReference): Promise<unknown> {
  const label = spec.label || spec.name
  const ctx = await callerContext(caller)
  if (!ctx?.actorId) fail(spec.name, `${label} reads data table rows, which needs a person to read them as — this caller has none (a tenant API key, schedule or webhook). Pass the rows themselves instead.`, 403)
  try {
    return ref.$ref === 'table_row' ? await readRow(ctx, ref) : await readRows(ctx, spec, ref)
  } catch (error) {
    if (error instanceof AgentParameterError) throw error
    if (isServiceError(error)) {
      // Not found and forbidden read the same to the caller (restricted tables are not revealed).
      const message = error.code === 'not_found' || error.code === 'forbidden'
        ? `${label}: that ${ref.$ref === 'table_row' ? 'row' : 'data table'} was not found, or you can't read it`
        : `${label}: ${error.message}`
      fail(spec.name, message, error.code === 'validation_error' ? 400 : 403)
    }
    throw error
  }
}

function decodeInline(file: InlineFileValue): Uint8Array {
  return new Uint8Array(Buffer.from(file.content_base64.replace(/-/g, '+').replace(/_/g, '/'), 'base64'))
}

/** An uploaded file the caller may open → its file object; anything else they may not pass is refused. */
async function authorizeFile(db: SupabaseClient, caller: ParameterCaller, spec: AgentParameterSpec, value: unknown): Promise<unknown> {
  const label = spec.label || spec.name
  if (isInlineFile(value)) {
    if (!caller.storeInlineFiles) return value
    const bytes = decodeInline(value)
    const { storeWorkflowFile } = await import('@/lib/storage/files')
    const ext = (value.name.split('.').pop() ?? 'bin').replace(/[^A-Za-z0-9]/g, '').slice(0, 10) || 'bin'
    const tenantId = caller.tenantId ?? caller.ctx?.tenantId
    if (!tenantId) fail(spec.name, `${label}: no workspace to store the file in`)
    const stored = await storeWorkflowFile(db as any, tenantId, bytes, ext, value.mime_type)
    return { name: value.name, mime_type: value.mime_type, size: bytes.byteLength, url: stored.url, path: stored.path, ...(stored.ref ? { ref: stored.ref } : {}) }
  }
  if (caller.source === 'workflow') return value
  let id: string | null = null
  if (isPlainObject(value) && typeof value.id === 'string' && UUID_RE.test(value.id)) id = value.id.toLowerCase()
  const text = typeof value === 'string' ? value.trim() : isPlainObject(value) ? String(value.storage_ref ?? value.url ?? value.file_url ?? value.ref ?? value.path ?? '') : ''
  if (!id && ATTACHMENT_RE.test(text)) id = ATTACHMENT_RE.exec(text)![1].toLowerCase()
  if (id) {
    const ctx = await callerContext(caller)
    const { loadFormFile, authorizeFileDownload } = await import('@/lib/services/form-files')
    const row = ctx ? await loadFormFile(db as any, id) : null
    if (!ctx || !row || !(await authorizeFileDownload(ctx, row))) fail(spec.name, `${label}: file ${id} was not found, or you can't open it`, 404)
    return { id: row.id, name: row.name, mime_type: row.mime_type, size: row.size }
  }
  if (/^https?:\/\//i.test(text)) return value
  fail(spec.name, `${label}: pass an uploaded file id (POST /api/v1/files/uploads), a https URL or { name, mime_type, content_base64 } — other storage references are not accepted from outside a workflow`)
}

/**
 * Validate the parameters a caller passed and resolve their references and
 * files as the caller. Returns null for an agent without parameters that
 * was passed none (its runs are unchanged). Throws AgentParameterError.
 */
export async function prepareAgentParameters(
  db: SupabaseClient,
  agent: { output_config?: unknown },
  submitted: unknown,
  caller: ParameterCaller,
): Promise<PreparedAgentParameters | null> {
  const specs = agentParameterSpecs(agent.output_config)
  const passed = isPlainObject(submitted) && Object.keys(submitted).length > 0
  if (!specs.length && !passed && (submitted === undefined || submitted === null || isPlainObject(submitted))) return null
  const coerced = coerceAgentParameters(specs, submitted)
  if (!coerced.ok) throw new AgentParameterError(coerced.errors)
  const values: ParameterValues = {}
  const errors: ParameterError[] = []
  // A refused reference / file keeps its status (403 / 404) unless a plain validation problem is also listed.
  let status = 0
  for (const spec of specs) {
    if (!Object.prototype.hasOwnProperty.call(coerced.values, spec.name)) continue
    const value = coerced.values[spec.name]
    try {
      if (isReference(value)) values[spec.name] = await resolveReference(caller, spec, value)
      else if (spec.type === 'file') values[spec.name] = await authorizeFile(db, caller, spec, value)
      else if (spec.type === 'files') values[spec.name] = await Promise.all((value as unknown[]).map((v) => authorizeFile(db, caller, spec, v)))
      else values[spec.name] = value
    } catch (error) {
      if (error instanceof AgentParameterError) { errors.push(...error.errors); status = status === 0 ? error.status : status === error.status ? status : 400 }
      else throw error
    }
  }
  if (errors.length) throw new AgentParameterError(errors, status || 400)
  return { specs, values }
}

/** Prepared parameters read back from a queued job's options (written by the server: the declarations of the version it was queued for, and the values). */
export function preparedFromJson(raw: unknown, agent: { output_config?: unknown }): PreparedAgentParameters | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.values)) return null
  const stored = Array.isArray(raw.specs) ? normalizeAgentParameters(raw.specs).parameters : []
  return { specs: stored.length ? stored : agentParameterSpecs(agent.output_config), values: raw.values as ParameterValues }
}

/** For a job's options: the declarations and the resolved values (files by reference). */
export function preparedForJob(prepared: PreparedAgentParameters | null | undefined): { specs: AgentParameterSpec[]; values: ParameterValues } | undefined {
  return prepared ? { specs: prepared.specs, values: prepared.values } : undefined
}

/**
 * The entry points' form: the agent (by id, this workspace's) and what the
 * caller passed → prepared parameters, or null (no agent row: the run's own
 * load reports it; no parameters on either side).
 */
export async function prepareParametersForAgent(db: SupabaseClient, tenantId: string, agentId: string, submitted: unknown, caller: ParameterCaller): Promise<PreparedAgentParameters | null> {
  if (!UUID_RE.test(agentId)) return null
  const { data } = await (db as any).from('agents').select('id, output_config').eq('id', agentId).eq('tenant_id', tenantId).maybeSingle()
  if (!data) return null
  return prepareAgentParameters(db, data, submitted, caller)
}

/** Inline file values → step files (bytes), for the attachment pipeline. */
export function inlineStepFiles(values: unknown[]): Array<{ name: string; mime_type: string; size: number; bytes: Uint8Array }> {
  return values.filter(isInlineFile).map((f) => {
    const bytes = decodeInline(f)
    return { name: f.name, mime_type: f.mime_type, size: bytes.byteLength, bytes }
  })
}
