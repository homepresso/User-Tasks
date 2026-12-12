/**
 * Server runtime of a custom reference (called by lib/reference-executor for
 * every caller: workflows, forms, agents, MCP, the REST API and the CLI).
 *
 *   1. Validate inputs against their declared types; unknown inputs are
 *      dropped; Fixed inputs take their constant / integration setting and
 *      never the caller's value.
 *   2. Source call through the normal executor path (same base URL, egress
 *      guard, credentials, retries and size caps) — an operation with the
 *      API-side filter/sort/paging parameters, or ONE parameterised SQL
 *      query for a table/view source.
 *   3. Shape: extract collection → filter → distinct → sort → project →
 *      limit / page (lib/custom-references/shaping), bounded in rows and time.
 *
 * Write kinds (Create, Update, Upsert, Delete, Execute) run in
 * lib/custom-references/run-write: one transactional statement (capped,
 * dry-runnable) or the REST request with its built body and idempotency key.
 * Callers that only read (form lookups, Data table sources, reports) pass
 * `readOnly` and a write reference is refused.
 */

import type { ExecuteReferenceResult } from '@/lib/reference-executor'
import { CustomReferenceError, resolveCustomInputs } from './inputs'
import { normalizeCustomConfig } from './normalize'
import { runCustomWrite, type IdempotencyStore, type RunSourceExtra, type WriteMode } from './run-write'
import { CUSTOM_LIMITS, isWriteKind, type CustomReferenceConfig } from './types'
import { apiParameterValues, describeShaping, planShaping, readPath, shapeResult } from './shaping'
import { maxRowsOf } from './inputs'
import { collectionAt } from '@/lib/response-collections'
import { approxBytes } from '@/lib/json-size'
import { effectiveRowLimit, rowLimitSettings, type RowLimitSettings } from './row-limits'
import { compileTableQuery, SQL_DIALECTS, type SqlDialect } from './sql'

/* eslint-disable @typescript-eslint/no-explicit-any -- reference rows are free-form JSON */

/** Keys of a custom reference's request_config that are not part of the source request. */
const NON_SOURCE_KEYS = new Set(['origin', 'custom', 'response_schema'])

/** The source operation's request config (what the executor sends). */
export function sourceRequestConfig(requestConfig: Record<string, any> | null | undefined): Record<string, any> {
  const out: Record<string, any> = {}
  for (const [key, value] of Object.entries(requestConfig ?? {})) if (!NON_SOURCE_KEYS.has(key)) out[key] = value
  return out
}

export interface RunCustomReferenceOptions {
  ref: any
  integrationConfig: any
  inputValues: Record<string, any>
  /** The integration's settings and credentials (loaded only when a Fixed input uses one). */
  loadSettings: () => Promise<Record<string, any>>
  /** Run a request through the executor (source operation or SQL). */
  runSource: (sourceRef: any, values: Record<string, any>, extra?: RunSourceExtra) => Promise<ExecuteReferenceResult>
  /** Return the source response unshaped (builder "Load sample" on a draft). */
  sourceOnly?: boolean
  /** Write kinds: run for real (default) or dry run (DB: rolled back; REST: request rendered, not sent). */
  writeMode?: WriteMode
  /** The caller only reads: a write reference is refused. */
  readOnly?: boolean
  /** Idempotency ledger for Create / Execute with a key (server). */
  idempotency?: (key: string) => IdempotencyStore
  /**
   * The caller's own row limit (an app widget's max_rows, a report's
   * source_max_rows): at most the reference's row limit — it never raises it.
   */
  maxRows?: number | null
  /** The workspace ceiling and read size (default: the instance limits, read here). */
  limits?: RowLimitSettings
  /** Clock (tests). */
  now?: () => number
}

function dialectOf(integrationConfig: any): SqlDialect | 'mongodb' | null {
  const db = integrationConfig?.db_config ?? {}
  const headers = integrationConfig?.headers ?? {}
  const urlType = String(integrationConfig?.base_url ?? '').match(/^([a-z+]+):\/\//i)?.[1]?.replace('+srv', '').toLowerCase()
  const t = String(db.db_type ?? headers.db_type ?? (urlType === 'postgresql' ? 'postgres' : urlType) ?? '').toLowerCase()
  if (t === 'postgresql') return 'postgres'
  if (t === 'mongodb') return 'mongodb'
  return (SQL_DIALECTS as readonly string[]).includes(t) ? (t as SqlDialect) : null
}

/** Replace credential values that might appear in a logged URL. */
function scrubSecrets(text: string | null | undefined, secrets: string[]): string | null {
  if (!text) return text ?? null
  let out = text
  for (const secret of secrets) {
    if (secret.length < 4) continue
    out = out.split(secret).join('***').split(encodeURIComponent(secret)).join('***')
  }
  return out
}

export async function runCustomReference(opts: RunCustomReferenceOptions): Promise<ExecuteReferenceResult> {
  const { ref, integrationConfig } = opts
  let config: CustomReferenceConfig
  try {
    // Runtime is lenient about an empty projection (whole rows are returned).
    config = normalizeCustomConfig(ref.request_config?.custom, { allowNoColumns: true })
  } catch (error: any) {
    throw new Error(`Custom reference "${ref.name ?? ''}" is not valid: ${error?.message ?? error}`)
  }
  // Lists: max_rows becomes the EFFECTIVE row limit — the caller's limit within the reference's, within the
  // workspace ceiling (lib/custom-references/row-limits) — before anything plans, compiles or shapes.
  const limits = opts.limits ?? rowLimitSettings()
  if (config.kind === 'list') {
    config = { ...config, max_rows: effectiveRowLimit({ reference: config.max_rows, requested: opts.maxRows, ceiling: limits.ceiling }) }
  }
  const writes = isWriteKind(config.kind)
  if (writes && opts.readOnly) {
    throw new CustomReferenceError(`"${ref.name ?? 'This reference'}" writes data — it can run from workflows, form rule actions and buttons, table changes, agents and the API, not as a data source`, 403)
  }
  const needsSettings = config.inputs.some((input) => input.mode === 'fixed' && input.fixed_setting)
  const settings = needsSettings ? await opts.loadSettings() : {}
  const { values, sensitive } = resolveCustomInputs(config, opts.inputValues ?? {}, settings)
  const secrets = Array.from(sensitive, (name) => String(values[name] ?? '')).filter(Boolean)
  if (writes) {
    return runCustomWrite({
      ref,
      config,
      values,
      sensitive,
      secrets,
      dialect: config.source.type === 'table' ? dialectOf(integrationConfig) : null,
      mode: opts.writeMode === 'dry_run' ? 'dry_run' : 'run',
      runSource: opts.runSource,
      sourceRequest: sourceRequestConfig(ref.request_config),
      idempotency: opts.idempotency,
      scrubUrl: (url) => scrubSecrets(url, secrets),
    })
  }
  const plan = planShaping(config)
  const stages = describeShaping(config)

  let result: ExecuteReferenceResult
  let total: number | undefined
  if (config.source.type === 'table') {
    const dialect = dialectOf(integrationConfig)
    if (!dialect || dialect === 'mongodb') throw new CustomReferenceError('Table sources need a SQL database integration (PostgreSQL, SQL Server, MySQL, Oracle or Snowflake)')
    const compiled = compileTableQuery(config, values, dialect)
    const sqlRef = (sql: string) => ({
      ...ref,
      inputs: compiled.inputs,
      request_config: { method: 'POST', path_template: '/_internal/db/query', body_template: JSON.stringify({ sql }) },
    })
    result = await opts.runSource(sqlRef(compiled.sql), compiled.values)
    if (compiled.countSql && (result.status ?? 200) < 400) {
      const counted = await opts.runSource(sqlRef(compiled.countSql), compiled.values)
      const row = Array.isArray(counted.data) ? counted.data[0] : counted.data
      const n = Number(row?.total ?? row?.TOTAL)
      if (Number.isFinite(n)) total = n
    }
  } else {
    const sourceRef = { ...ref, inputs: config.source.inputs, request_config: sourceRequestConfig(ref.request_config) }
    result = await opts.runSource(sourceRef, apiParameterValues(config, values, plan))
  }

  const log = result.log ? { ...result.log, url: scrubSecrets(result.log.url, secrets) } : undefined
  // Builder "Load sample" (drafts only): the unshaped source response.
  if (opts.sourceOnly) return { ...result, log, shaping: { stages, stage: 'source' } }
  if ((result.status ?? 200) >= 400) {
    return { ...result, log, shaping: { stages, stage: 'source' } }
  }

  // Follow further pages (operation lists that opted in): the API's next-page link, or the connector's
  // native cursor sent back as an operation parameter — every page's rows, shaped together.
  if (config.follow_pages && config.source.type === 'operation' && config.kind === 'list') {
    const follow = config.follow_pages
    const sourceInputs = config.source.inputs
    const followed = await followPages(config, result, (next) => {
      if (follow.cursor_param) {
        const sourceRef = { ...ref, inputs: sourceInputs, request_config: sourceRequestConfig(ref.request_config) }
        // A structured cursor (Firestore: a list of values) goes as JSON text, as a caller's start_after would.
        return opts.runSource(sourceRef, { ...apiParameterValues(config, values, plan), [follow.cursor_param]: next !== null && typeof next === 'object' ? JSON.stringify(next) : next })
      }
      const sourceRef = {
        ...ref,
        inputs: [...sourceInputs.filter((i) => i.name !== 'next_link'), { name: 'next_link', type: 'string' }],
        request_config: sourceRequestConfig(ref.request_config),
      }
      return opts.runSource(sourceRef, { ...apiParameterValues(config, values, plan), next_link: next })
    }, { maxBytes: limits.maxBytes, now: opts.now })
    const shaped = shapeResult(followed.rows, { ...config, rows_path: '' }, values, { plan, pagingSource: followed.last, complete: !followed.stopped, sourceMore: followed.stopped })
    const stats = { ...shaped.stats, pages: followed.pages, ...(followed.stopped ? { more_pages: true } : {}), ...(followed.reason ? { stopped_by: followed.reason } : {}) }
    const shaping = { stages, stats, ...(shaped.warnings ? { warnings: shaped.warnings } : {}) }
    return { status: result.status ?? 200, data: shaped.data, ...(result.headers ? { headers: result.headers } : {}), log, shaping }
  }

  // One response: a list larger than the read size cap keeps the rows that fit (truncated).
  let sourceData = result.data
  let bytesCapped = false
  if (config.kind === 'list' && config.source.type === 'operation') {
    const list = collectionAt(sourceData, config.rows_path ?? '')
    const kept = capRowsToBytes(list, limits.maxBytes)
    if (kept.length < list.length) { sourceData = kept; bytesCapped = true; config = { ...config, rows_path: '' } }
  }
  const shaped = shapeResult(sourceData, config, values, { plan, ...(bytesCapped ? { sourceMore: true, pagingSource: result.data } : {}) })
  if (bytesCapped) shaped.stats = { ...shaped.stats, truncated: true }
  let data = shaped.data
  if (total !== undefined && data && typeof data === 'object' && !Array.isArray(data) && 'rows' in data) data = { ...(data as object), total }
  const shaping = { stages, stats: { ...shaped.stats, ...(total !== undefined ? { matched: total } : {}), ...(bytesCapped ? { stopped_by: 'bytes' } : {}) }, ...(shaped.warnings ? { warnings: shaped.warnings } : {}) }
  if (shaped.notFound) {
    return { status: 404, data: null, error_message: 'No matching record', log, shaping }
  }
  return { status: result.status ?? 200, data, ...(result.headers ? { headers: result.headers } : {}), log, shaping }
}

/** Why a read stopped following pages before the source ran out. */
export type FollowStop = 'rows' | 'pages' | 'bytes' | 'time' | 'error'

/**
 * The rows of a list that fit in `maxBytes` (JSON size, estimated): all of
 * them when they fit, else the first ones (by the list's average row size).
 */
export function capRowsToBytes<T>(rows: T[], maxBytes: number): T[] {
  if (!rows.length || !Number.isFinite(maxBytes) || maxBytes <= 0) return rows
  const bytes = approxBytes(rows)
  if (bytes <= maxBytes) return rows
  const perRow = bytes / rows.length
  return rows.slice(0, Math.max(0, Math.floor(maxBytes / perRow)))
}

/**
 * Read further pages until the rows reach the row limit (max_rows — the
 * effective limit by now), the page budget runs out, the rows reach the read
 * size cap (references.max_read_bytes), the time budget
 * (CUSTOM_LIMITS.followMs) passes, a page fails, or there is no next page.
 *
 *  - link mode: the next-page link at `follow_pages.next_path`; the executor
 *    only follows a link on the integration's own origin;
 *  - cursor mode (`cursor_param`): the value at `next_path` (any JSON: a
 *    Firestore cursor is a list of values) goes back as that operation
 *    parameter; a cursor seen before stops the loop.
 *
 * `stopped`: a next page was left unread (the result is truncated).
 */
export async function followPages(
  config: CustomReferenceConfig,
  first: ExecuteReferenceResult,
  runPage: (next: any) => Promise<ExecuteReferenceResult>,
  options: { maxBytes?: number; now?: () => number } = {},
): Promise<{ rows: unknown[]; last: unknown; pages: number; stopped: boolean; reason?: FollowStop }> {
  const follow = config.follow_pages!
  const now = options.now ?? Date.now
  const deadline = now() + CUSTOM_LIMITS.followMs
  const maxBytes = options.maxBytes ?? Infinity
  const maxPages = Math.min(follow.max_pages ?? CUSTOM_LIMITS.defaultPages, CUSTOM_LIMITS.maxPages)
  const want = maxRowsOf(config)
  const cursorMode = Boolean(follow.cursor_param)
  let rows: unknown[] = collectionAt(first.data, config.rows_path ?? '')
  let bytes = approxBytes(rows)
  let last: unknown = first.data
  let pages = 1
  let reason: FollowStop | undefined
  const seen = new Set<string>()
  const nextOf = (data: unknown): unknown => {
    const v = readPath(data, follow.next_path)
    if (cursorMode) {
      if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) return null
      return typeof v === 'string' ? v.trim() || null : v
    }
    return typeof v === 'string' && v.trim() ? v.trim() : null
  }
  const keyOf = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v))
  if (bytes > maxBytes) { rows = capRowsToBytes(rows, maxBytes); reason = 'bytes' }
  let next = reason ? null : nextOf(last)
  while (next !== null) {
    if (rows.length >= want) { reason = 'rows'; break }
    if (pages >= maxPages) { reason = 'pages'; break }
    if (now() >= deadline) { reason = 'time'; break }
    const key = keyOf(next)
    if (seen.has(key)) { next = null; break }
    seen.add(key)
    const page = await runPage(next)
    if ((page.status ?? 200) >= 400) { reason = 'error'; break }
    pages++
    last = page.data
    const got = collectionAt(page.data, config.rows_path ?? '')
    const pageBytes = approxBytes(got)
    if (bytes + pageBytes > maxBytes) {
      rows.push(...capRowsToBytes(got, maxBytes - bytes))
      reason = 'bytes'
      break
    }
    bytes += pageBytes
    rows.push(...got)
    next = nextOf(last)
  }
  // Rows past the row limit are not kept (one more than the shaping needs to tell "more" from "exactly").
  const keep = Math.max(want, CUSTOM_LIMITS.serverRows) + 1
  const stopped = next !== null || reason === 'bytes'
  return { rows: rows.length > keep ? rows.slice(0, keep) : rows, last, pages, stopped, ...(stopped && reason ? { reason } : {}) }
}
