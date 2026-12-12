/**
 * API reference reads for app widgets (card view, data grid, table, list,
 * record card, record details, conversation, metric, KPI, goal, gauge,
 * chart): ONE path, so every widget gets the same rules —
 *
 *  - the reference runs with the WORKSPACE connection, so:
 *     · read-only references only: a custom reference that writes, or a
 *       connector reference whose risk is write / destructive, is refused
 *       before it runs, and the executor runs with readOnly (it refuses
 *       anything that would change data);
 *     · people with View integrations see the data; other app viewers only
 *       when a designer with Manage references turned on "Allow app viewers"
 *       (checked again when the page is saved — lib/services/apps.ts — and
 *       audited); builder previews always need View integrations;
 *     · a reference whose integration is restricted runs only for viewers
 *       with an Execute grant on it ("Allow app viewers" does not lift a grant);
 *     · inputs only through the reference's DECLARED inputs, from a fixed
 *       value, the viewer, a page filter / parameter / variable, a where list
 *       built from filters, or the grid's paging tokens
 *       (lib/apps/reference-source.ts) — nothing else reaches the request;
 *  - responses shared across widgets, lookups and cards asking the same
 *    question (lib/services/reference-read-cache.ts): one call in flight,
 *    fresh for cache_ttl_s (default 60), then stale-while-revalidate; an
 *    explicit refresh skips the cache; uncached calls rate-limited per viewer
 *    and widget; credentials, URLs and request details never leave the server.
 */

import type { ReferenceClause, ReferenceInputValue } from '@/lib/apps/schema'
import { allClausesInMemory, buildsWhere, filterInMemory, isMissingIndexError, splitMemoryClauses, type MemoryClause } from '@/lib/apps/memory-where'
import { resolveReferenceInputs, unresolvedRequiredInputs, waitingFor, type PageTokens } from '@/lib/apps/reference-source'
import type { FilterValues } from '@/lib/apps/widgets'
import { hasPerm, ServiceError, type ServiceContext } from './context'
import { dbError, serviceRoleClient } from './_shared'
import { requireObjectAccess } from './object-access'
import { fixedInputNames } from '@/lib/integrations/identity-trust'
import { requestMemo } from '@/lib/request-scope'
import { _resetReadCache, readCacheKey, sharedRead } from './reference-read-cache'
import { DEFAULT_ROW_LIMIT_CEILING, REFERENCE_DEFAULT_WIDGET_ROWS, referenceRowLimit, ROW_LIMIT_HARD_MAX, rowLimitNote, rowLimitSettings } from '@/lib/custom-references/row-limits'

/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies and rows */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const REFERENCE_TIMEOUT_MS = 8000
/** Most uncached reference calls one viewer makes for one widget per minute. */
export const REFERENCE_RATE_PER_MIN = 20
/**
 * Rows a widget keeps from one response of a reference without a row limit
 * of its own (a connector / plain reference), unless the widget sets max_rows.
 * A custom reference's widget keeps up to the reference's Row limit.
 */
export const REFERENCE_ROW_CAP = REFERENCE_DEFAULT_WIDGET_ROWS
/** The largest max_rows a widget config may store; reads are held to the workspace ceiling (references.max_rows_ceiling). */
export const REFERENCE_ROW_CAP_MAX = ROW_LIMIT_HARD_MAX
/**
 * The rows a read keeps: the caller's cap, else the widget's max_rows (at
 * most the reference's own row limit, when it has one), else the reference's
 * row limit, else REFERENCE_ROW_CAP — always within the workspace ceiling.
 */
export function rowCapOf(c: { max_rows?: number | null }, cap?: number, opts: { referenceLimit?: number | null; ceiling?: number } = {}): number {
  if (cap !== undefined) return cap
  const ceiling = opts.ceiling ?? DEFAULT_ROW_LIMIT_CEILING
  const ref = opts.referenceLimit ?? null
  const n = Math.floor(Number(c.max_rows))
  const asked = Number.isFinite(n) && n >= 1 ? n : null
  const base = asked !== null ? (ref !== null ? Math.min(asked, ref) : asked) : (ref ?? REFERENCE_ROW_CAP)
  return Math.max(1, Math.min(base, ceiling))
}

export interface ReferenceSourceConfig {
  reference_id?: unknown
  reference_inputs?: Record<string, ReferenceInputValue> | null
  results_path?: string | null
  allow_viewers?: boolean | null
  cache_ttl_s?: number | null
  next_cursor_path?: string | null
  /** Clauses applied to the returned rows in memory (lib/apps/memory-where.ts). */
  reference_where?: ReferenceClause[] | null
  /**
   * Rows one read keeps (the widget's Row limit): charts / numbers over a
   * long period. At most the reference's own row limit (a custom reference
   * reads no more than this) and the workspace ceiling; default the
   * reference's limit (REFERENCE_ROW_CAP for references without one).
   */
  max_rows?: number | null
}

export interface ReferenceReadExtra {
  filters: FilterValues; widgetKey: string; preview: boolean
  /** An explicit refresh (or one after an action): skip the cached answer. */
  fresh?: boolean
}

export interface ReferenceRead {
  /** The records at results_path (a list; one object becomes one record), capped. */
  records: Array<Record<string, unknown>>
  /** The value at results_path when it is one object (record card, metric "value"). */
  single: Record<string, unknown> | null
  /** The whole response (for paths outside results_path, e.g. next_cursor). Never sent to the browser. */
  next_cursor: string | null
  cached: boolean
  /** Rows were left out (the read kept its cap, or the reference stopped at its row limit). */
  truncated: boolean
  /** When truncated: what to tell the viewer (rowLimitNote — "raise the row limit on the reference"). */
  truncated_note?: string | null
  /** The rows this read keeps at most. */
  row_limit?: number
  /** The reference's name (headings, empty states). */
  name: string
  /** Set when filters were applied in memory after the source refused them (e.g. a missing index): for editors. */
  notice?: string | null
  /** Values at other paths of the same response (opts.alsoPaths), e.g. the record a thread belongs to. */
  extras?: Record<string, unknown>
}

/* ── Cache and rate limit (in-process, bounded) ──────────────────────── */

const calls = new Map<string, number[]>()
export const referenceDeps = {
  now: () => Date.now(),
  /** The reference executor (a seam for benchmarks). */
  execute: async (opts: Record<string, unknown>) => (await import('@/lib/reference-executor')).executeReference(opts as never),
}

export function rateLimited(key: string, now = referenceDeps.now()): boolean {
  const recent = (calls.get(key) ?? []).filter((t) => now - t < 60_000)
  if (recent.length >= REFERENCE_RATE_PER_MIN) { calls.set(key, recent); return true }
  recent.push(now)
  calls.set(key, recent)
  if (calls.size > 2000) calls.delete(calls.keys().next().value as string)
  return false
}

export function _resetReferenceCache() { _resetReadCache(); calls.clear() }

const isRecord = (r: unknown): r is Record<string, unknown> => !!r && typeof r === 'object' && !Array.isArray(r)

/** May this viewer run the widget's reference at all (before loading it)? */
export function requireReferenceViewer(ctx: ServiceContext, c: Pick<ReferenceSourceConfig, 'allow_viewers'>, preview: boolean): void {
  const canIntegrations = hasPerm(ctx, 'integrations.view')
  if (preview && !canIntegrations) throw ServiceError.forbidden('Binding an API reference needs View integrations')
  if (!canIntegrations && !c.allow_viewers) throw ServiceError.forbidden('This API data is only shown to people with integration access')
}

/** Refuse a reference that changes data (custom write kinds; connector templates of risk write / destructive). */
export async function requireReadReference(ref: { request_config?: any }, what = 'widgets only read'): Promise<void> {
  const { referenceChangesData, changesDataMessage } = await import('@/lib/integrations/reference-changes')
  const kind = referenceChangesData(ref)
  if (kind) throw ServiceError.validation(changesDataMessage(kind, what))
}

/**
 * Run a widget's reference (or reuse its cached response): records at
 * results_path, the one-record value, the next page's cursor. `page`: the
 * grid's {{page.*}} values (part of the cache key).
 */
export async function readReferenceSource(ctx: ServiceContext, c: ReferenceSourceConfig, extra: ReferenceReadExtra, opts: { cap?: number; page?: PageTokens; what?: string; alsoPaths?: string[]; inputMax?: number } = {}): Promise<ReferenceRead | { type: 'empty'; reason: string }> {
  const referenceId = typeof c.reference_id === 'string' && UUID_RE.test(c.reference_id) ? c.reference_id : null
  if (!referenceId) return { type: 'empty', reason: 'Choose an API reference' }
  requireReferenceViewer(ctx, c, extra.preview)
  const db = await serviceRoleClient(ctx)
  // Within one request (a page's widgets and their lookups) the row and the grant check are loaded once.
  const { data: ref, error } = await requestMemo(`ref-row:${ctx.tenantId}:${referenceId}`, async () =>
    await (db as any).from('integration_references').select('id, name, inputs, request_config, integration_id').eq('tenant_id', ctx.tenantId).eq('id', referenceId).maybeSingle() as { data: any; error: any })
  if (error) throw dbError(error)
  if (!ref) return { type: 'empty', reason: 'This API reference no longer exists' }
  if (ref.integration_id) {
    const integrationId = String(ref.integration_id)
    await requestMemo(`ref-grant:${ctx.tenantId}:${ctx.actorId ?? 'anon'}:${integrationId}`, () => requireObjectAccess(ctx, 'integration', integrationId, 'execute'))
      .catch(() => { throw ServiceError.forbidden('This API data is restricted to the people given access to its integration') })
  }
  await requireReadReference(ref, opts.what)
  const declared = ((Array.isArray(ref.inputs) ? ref.inputs : []) as any[]).map((i) => String(i?.name ?? i?.key ?? '')).filter(Boolean)
  const split = splitMemoryClauses(c.reference_inputs ?? {}, (c.reference_where ?? []) as MemoryClause[])
  const resolveCtx = { userId: ctx.actorId ?? null, email: null as string | null, filters: extra.filters, page: opts.page }
  const finish = (read: ReferenceRead, memory: MemoryClause[], notice: string | null = null): ReferenceRead => {
    if (!memory.length && !notice) return read
    const records = filterInMemory(read.records, memory, resolveCtx)
    return { ...read, records, notice: notice ?? read.notice ?? null }
  }
  // Row limits: a custom list reference has its own (max_rows, default 1,000); the widget's max_rows may only
  // lower it; the workspace ceiling bounds both (lib/custom-references/row-limits).
  const ceiling = rowLimitSettings(ctx.tenantId).ceiling
  const custom = ref.request_config?.origin === 'custom' && ref.request_config?.custom && typeof ref.request_config.custom === 'object' ? ref.request_config.custom : null
  const referenceLimit = custom && (custom.kind ?? 'list') === 'list' ? referenceRowLimit(custom.max_rows, ceiling) : null
  const capFor = () => rowCapOf(c, opts.cap, { referenceLimit, ceiling })
  // The custom reference itself reads no more than this read keeps (a smaller read, a separate cache entry):
  // the widget's max_rows, or the caller's cap — a server-paged grid's page size, so a reference that follows
  // pages reads ONE page there (its next_cursor is then the grid's next page), a record card's 1.
  const askedRows = opts.cap !== undefined ? Math.floor(opts.cap) : Math.floor(Number(c.max_rows))
  const readMax = referenceLimit !== null && Number.isFinite(askedRows) && askedRows >= 1 && askedRows < referenceLimit ? askedRows : null
  try {
    return await readOnce(split.inputs, split.memory)
  } catch (e) {
    // The source refused the query for a missing index (Firestore FAILED_PRECONDITION): once more
    // with every built where clause applied to the rows in memory instead.
    if (!(e instanceof IndexError) || !buildsWhere(split.inputs)) throw e instanceof IndexError ? new ServiceError('internal', 'The API behind this widget isn’t available right now', { status: 502 }) : e
    const all = allClausesInMemory(c.reference_inputs ?? {}, (c.reference_where ?? []) as MemoryClause[])
    return await readOnce(all.inputs, all.memory, `The source needs an index for these filters, so they were applied to the first ${capFor().toLocaleString('en-US')} rows in memory (create the index from the source's error to filter on the server).`)
  }

  async function readOnce(mapping: Record<string, ReferenceInputValue>, memory: MemoryClause[], notice: string | null = null): Promise<ReferenceRead | { type: 'empty'; reason: string }> {
  let email: string | null = null
  if (JSON.stringify(mapping).includes('me_email') && ctx.actorId) {
    const actorId = ctx.actorId
    email = await requestMemo(`ref-email:${ctx.tenantId}:${actorId}`, async () => {
      const { data: u } = await (db as any).from('users').select('email').eq('id', actorId).maybeSingle()
      return (u?.email as string | undefined) ?? null
    })
  }
  resolveCtx.email = email
  const inputs = resolveReferenceInputs(mapping, declared, { userId: ctx.actorId ?? null, email, filters: extra.filters, page: opts.page, ...(opts.inputMax ? { maxLength: opts.inputMax } : {}) })
  // A required input the widget binds (a filter, a variable another widget publishes, a parameter) that has
  // no value yet: the widget waits for it — the reference is not called without it (it could only fail).
  const missing = unresolvedRequiredInputs(ref.inputs, mapping, inputs)
  if (missing.length) return waitingFor(missing)
  const cap = capFor()
  const ttl = typeof c.cache_ttl_s === 'number' ? c.cache_ttl_s : 60
  // A Cloud Functions reference may act as the viewer (Firebase "Act as: signed-in person"): its answer is per person.
  const perViewer = actsAsViewer(ref) ? ctx.actorId ?? 'anon' : ''
  const trusted = fixedInputNames(mapping, VIEWER_TOKENS)
  // Shared by every widget, lookup and card asking the same question (lib/services/reference-read-cache.ts):
  // access was checked above, for this viewer, before the cache is consulted.
  const key = readCacheKey({ tenantId: ctx.tenantId, referenceId: String(referenceId), definition: [ref.request_config ?? null, ref.inputs ?? null, ref.integration_id ?? null], inputs, trusted, viewer: perViewer, ...(readMax !== null || referenceLimit !== null ? { variant: `rows:${readMax ?? referenceLimit}` } : {}) })
  let shared: Awaited<ReturnType<typeof sharedRead>>
  try {
    shared = await sharedRead(key, {
      ttlMs: Math.max(0, ttl) * 1000,
      now: referenceDeps.now(),
      fresh: !!extra.fresh,
      // Uncached calls stay rate-limited per viewer and widget (a shared or cached answer costs nothing).
      admit: () => { if (rateLimited(`${ctx.actorId ?? 'anon'}:${extra.widgetKey}`)) throw new ServiceError('rate_limited', 'Too many refreshes — try again in a minute', { status: 429 }) },
      run: async () => {
        const { newTraceId } = await import('@/lib/trace')
        const result = await referenceDeps.execute({
          supabase: db as any, referenceId, inputValues: inputs, timeout: REFERENCE_TIMEOUT_MS, expectedTenantId: ctx.tenantId,
          caller: { traceId: newTraceId(), callerType: 'app_widget', callerId: ctx.actorId ?? null }, readOnly: true,
          // The viewer is the signed-in person; only inputs the designer fixed may choose an identity (as_uid …).
          actor: ctx.actorId ? { userId: ctx.actorId } : null,
          inputTrust: { fixed: trusted },
          ...(readMax !== null ? { maxRows: readMax } : {}),
        } as any)
        if ((result.status ?? 200) >= 400) throw Object.assign(new Error('status'), { status: result.status, detail: `${(result as any).error_message ?? ''} ${JSON.stringify((result as any).data ?? '').slice(0, 2000)}` })
        // A custom reference says when it stopped at its row limit (shaping.stats): kept beside the answer.
        const stats = (result as any).shaping?.stats
        return stats && typeof stats === 'object' ? { [ROW_LIMIT_ENVELOPE]: true, data: result.data, truncated: !!stats.truncated, limit: Number(stats.limit) || null } : result.data
      },
    })
  } catch (e: any) {
    if (e instanceof ServiceError) throw e
    if (e?.status === 404) return { type: 'empty', reason: 'Nothing found for these values' }
    if (isMissingIndexError(e?.detail ?? e?.message)) throw new IndexError()
    throw new ServiceError('internal', 'The API behind this widget isn’t available right now', { status: 502 })
  }
  const envelope = isRecord(shared.data) && shared.data[ROW_LIMIT_ENVELOPE] === true ? shared.data as { data: unknown; truncated: boolean; limit: number | null } : null
  const data = envelope ? envelope.data : shared.data
  const { readResultPath } = await import('@/lib/forms/reference-results')
  const body = readResultPath(data, c.results_path ?? '')
  const list = Array.isArray(body) ? body : isRecord(body) ? [body] : []
  const records = list.slice(0, cap).filter(isRecord)
  const cursorRaw = readResultPath(data, c.next_cursor_path || 'next_cursor')
  const next_cursor = cursorRaw === null || cursorRaw === undefined || cursorRaw === '' || (Array.isArray(cursorRaw) && !cursorRaw.length)
    ? null : (typeof cursorRaw === 'string' ? cursorRaw : JSON.stringify(cursorRaw)).slice(0, 400)
  const extras = opts.alsoPaths?.length ? Object.fromEntries(opts.alsoPaths.slice(0, 5).map((p) => [p, readResultPath(data, p)])) : undefined
  // Truncated: the widget kept fewer rows than the response held, or the reference stopped at its row limit
  // (a one-record read — cap 1 — is never "truncated" by the reference's own limit).
  const cutHere = list.length > cap
  const refStopped = !!envelope?.truncated && cap > 1 && records.length >= Math.min(cap, envelope.limit ?? cap)
  // The widget's OWN max_rows (the designer's deliberate "latest N") was the limit that held and the read stopped
  // exactly there: that is intentional, not truncated — no "raise the row limit" note. A read cut by the
  // reference's limit, the workspace ceiling or a smaller caller cap (cap below the widget's max_rows) keeps its note.
  const intentional = widgetOwnLimit(c, cap) && records.length >= cap
  const truncated = (cutHere || refStopped) && !intentional
  const shownLimit = Math.min(cap, list.length)
  const read: Omit<ReferenceRead, 'cached'> = {
    records, single: isRecord(body) ? body : null, next_cursor, truncated, row_limit: cap,
    ...(truncated ? { truncated_note: rowLimitNote(shownLimit, cutHere && !refStopped && (referenceLimit === null || cap < referenceLimit) && opts.cap === undefined ? 'widget' : 'reference') } : {}),
    name: String(ref.name ?? 'API reference'), ...(extras ? { extras } : {}),
  }
  return finish({ ...read, cached: shared.cached }, memory, notice)
  }
}

/**
 * Is the read's cap exactly the widget's own explicit max_rows (neither the
 * reference's limit, the workspace ceiling nor a caller cap below it — a
 * timeline's own limit equal to it counts too)? Such a read stopping at the
 * cap is the designer's "latest N": it shows no row-limit note.
 */
export function widgetOwnLimit(c: { max_rows?: number | null }, cap: number): boolean {
  const n = Math.floor(Number(c.max_rows))
  return Number.isFinite(n) && n >= 1 && n === cap
}

/** Marks a cached answer that carries a custom reference's row-limit flags beside its data. */
const ROW_LIMIT_ENVELOPE = '__ut_row_limit'

/** Tokens the server fills for the viewer (they cannot choose them): allowed in a fixed identity input. */
const VIEWER_TOKENS = /^\{\{\s*(me_id|me_email)\s*\}\}$/

/** A Firebase Cloud Functions reference (it may act as the viewer). */
export function actsAsViewer(ref: { request_config?: any } | null | undefined): boolean {
  return /^\/_firebase\/fn_/.test(String(ref?.request_config?.path_template ?? ''))
}

/** A read the source refused for a missing index (retried with the filters in memory). */
class IndexError extends Error {}
