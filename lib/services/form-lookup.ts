/**
 * forms.lookup — suggestions for Autocomplete / lookup fields
 * (lib/forms/lookup.ts), and the server-side check of what was selected.
 *
 * Security model:
 *  - Authorised by the TASK, not by data-table / integration permissions:
 *    the caller must hold tasks.complete and be able to act on that open
 *    task (assignee, collaborator, member of the assigned team, or a queue
 *    manager). Tenant API keys with tasks.complete act on any task of their
 *    tenant, like POST /tasks/{id}/action.
 *  - The field config is read from the task's stored form
 *    (metadata.fields), never from the request. The request only carries
 *    the field key, the typed text and the form's current values (used for
 *    {{task_data.<key>}} placeholders in filters / reference inputs;
 *    read-only fields use their stored value).
 *  - Only the configured source is queried, only on the configured
 *    columns / filters, and results are trimmed to the configured display /
 *    value / fill fields. Column names are validated against the table's
 *    columns and an identifier pattern; the typed text is escaped.
 *  - Integration credentials stay on the server (lib/reference-executor).
 *  - Tenant-scoped; rate limited per user (LOOKUP_RATE); 5 s / 8 s timeouts;
 *    friendly errors (no internal detail).
 *  - Designer preview (`previewLookup`): the config comes from the designer
 *    (it is not saved yet), so it requires workflows.edit or forms.edit —
 *    the people who could put the same query into a workflow anyway.
 *
 * Reference responses are cached per `cache_ttl_s` (in-process, bounded).
 * Items served to a task's form are remembered for 24 h (cache store) so
 * completion can confirm a reference value without calling the API again.
 */

import { createHash } from 'node:crypto'
import {
  LOOKUP_LIMITS, LOOKUP_ROW_ID, isLookupColumn, lookupFillValues, lookupItemKey, lookupMaxResults, lookupMinChars, lookupResultsArray,
  lookupItemFields, lookupLabelKey, lookupStoredLabels, lookupTableColumns, lookupValueField, lookupValues, normalizeLookupConfig, resolveLookupTemplate, toLookupItem,
  type LookupConfig, type LookupFilter, type LookupItem,
} from '@/lib/forms/lookup'
import { answersLookups, normalizeTaskFields, type TaskFieldDef } from '@/lib/task-field-schema'
import { LOOKUP_ROW_KEY } from '@/lib/forms/lookup'
import { childListAt, type ListFieldConfig } from '@/lib/forms/list-field'
import { findFieldDeep } from '@/lib/forms/repeating-section'
import type { DataTableColumn } from '@/lib/forms/data-table'
import { isPlainObject } from '@/lib/utils/guards'
import { hasPerm, isAnonymous, rateSubject, requirePerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { serviceRoleClient } from './_shared'
import { formAuthors, requireDelegatedSourceAccess, requireOwnSourceAccess, RESTRICTED_SOURCE_MESSAGE, taskVouchers, type SourceGate } from './object-access-forms'
import { fixedInputNames } from '@/lib/integrations/identity-trust'

/* eslint-disable @typescript-eslint/no-explicit-any -- task metadata and table rows are free-form JSON */

export const LOOKUP_RATE = { max: 120, windowMs: 60_000 } as const
const TABLE_TIMEOUT_MS = 5000
const REFERENCE_TIMEOUT_MS = 8000
const SERVED_TTL_MS = 24 * 60 * 60 * 1000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface LookupInput {
  field_key: string
  query?: string
  /** The form's current values (for {{task_data.<key>}} in filters / inputs). */
  values?: Record<string, unknown>
  /**
   * Resolve these stored values to their items (labels) instead of
   * searching: a form opening with a value (default, task data, draft)
   * shows its display label. Same source, filters and permission rules as a
   * search; at most LOOKUP_LIMITS.maxSelections values.
   */
  resolve?: string[]
  /** The form's parameters by name ({{param.<name>}}; a task form's come from the task, never from here). */
  params?: Record<string, unknown>
  /** The form's variables by name ({{var.<name>}}). */
  variables?: Record<string, unknown>
}

/**
 * The form's parameters and variables for {{param.x}} / {{var.x}}, re-validated
 * against the saved declarations (lib/forms/form-params.ts) — a task form's
 * parameters are what the workflow passed, never the request's. Untrusted
 * input like any value: they only fill placeholders in the saved config.
 */
export async function contextScope(layout: unknown, input: { values?: unknown; params?: unknown; variables?: unknown }, storedParams?: unknown, fields: TaskFieldDef[] = []): Promise<Record<string, unknown>> {
  const { hasFormContext, serverFormContext } = await import('@/lib/forms/form-params')
  const { serverControlEntries } = await import('@/lib/forms/rule-variables')
  // {{control.*}}: rebuilt from the request (declared controls, declared columns, bounded).
  const controls = serverControlEntries(layout, fields, input.values)
  if (!hasFormContext(layout)) return controls
  return { ...serverFormContext(layout, input, { storedParams: storedParams ?? null }).entries, ...controls }
}

export interface LookupResult {
  items: LookupItem[]
  /** More rows matched than were returned. */
  truncated?: boolean
  /** The reference response came from the cache. */
  cached?: boolean
  /** Fewer characters than the field's minimum: nothing was queried. */
  too_short?: boolean
  /**
   * Designer preview only, when nothing matched: rows that match the typed
   * text but the lookup's filters hide (`count` capped; `more` when there are
   * more), and the filters in words — "Active = true".
   */
  hidden_by_filters?: { count: number; more?: boolean; filters: string }
}

/* ── Typed text ──────────────────────────────────────────────────────── */

/**
 * The typed text, cleaned: control characters and PostgREST's `*` wildcard
 * alias (which no escaping turns off) replaced by spaces, whitespace
 * collapsed, length-capped. LIKE wildcards are escaped where the text
 * becomes a pattern (likeEscape) and the `or` filter quotes it, so commas,
 * parentheses and quotes match literally.
 */
export function lookupSearchTerm(raw: unknown): string {
  return String(raw ?? '')
    .slice(0, LOOKUP_LIMITS.maxQuery)
    .replace(/[\u0000-\u001f\u007f*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** LIKE wildcards (and the escape character) of user text made literal. */
function likeEscape(term: string): string {
  return term.replace(/[\\%_]/g, '\\$&')
}

/** A value inside a PostgREST `or=(…)` list: double-quoted, `\` and `"` backslash-escaped. */
function orValue(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&')}"`
}

/* ── Data table queries ──────────────────────────────────────────────── */

export interface TableQueryPlan {
  /** PostgREST `or` filter for the search (null = no search text). */
  search: string | null
  filters: Array<{ column: string; op: string; value: unknown }>
  sort: { column: string; ascending: boolean } | null
  limit: number
}

function columnRef(column: string): string {
  return column === LOOKUP_ROW_ID ? 'id' : `data->>${column}`
}

/**
 * The query a table lookup runs (pure, so tests can assert it): only the
 * configured search columns, filters (templates resolved against the form's
 * values) and sort. Throws on a column the table doesn't have.
 */
export function buildTableQueryPlan(
  config: LookupConfig,
  tableColumns: string[],
  input: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null },
  options: { byValues?: string[] } = {},
): TableQueryPlan {
  const known = new Set([...tableColumns, LOOKUP_ROW_ID])
  for (const column of lookupTableColumns(config)) {
    if (!isLookupColumn(column) || !known.has(column)) throw ServiceError.validation(`The lookup refers to a column "${column}" the table does not have`)
  }
  const filters: TableQueryPlan['filters'] = []
  for (const f of config.filters ?? []) filters.push(filterClause(f, input))
  let search: string | null = null
  if (options.byValues) {
    const valueColumn = lookupValueField(config)
    const values = valueColumn === LOOKUP_ROW_ID ? options.byValues.filter((v) => UUID_RE.test(v)) : options.byValues
    filters.push({ column: columnRef(valueColumn), op: 'in', value: values })
  } else if (input.search) {
    const pattern = config.match === 'prefix' ? `${likeEscape(input.search)}%` : `%${likeEscape(input.search)}%`
    const columns = (config.search_columns ?? []).filter((c) => c !== LOOKUP_ROW_ID)
    const valueColumn = lookupValueField(config)
    if (config.search_value && valueColumn !== LOOKUP_ROW_ID && !columns.includes(valueColumn)) columns.push(valueColumn)
    const terms = columns.map((c) => `${columnRef(c)}.ilike.${orValue(pattern)}`)
    // The row id can't be pattern-matched: a typed id matches exactly.
    if (config.search_value && valueColumn === LOOKUP_ROW_ID && UUID_RE.test(input.search)) terms.push(`id.eq.${input.search.toLowerCase()}`)
    if (terms.length) search = terms.join(',')
  }
  const sort = config.sort ? { column: columnRef(config.sort.column), ascending: config.sort.direction !== 'desc' } : null
  const limit = options.byValues ? Math.max(1, options.byValues.length) : lookupMaxResults(config) + 1
  return { search, filters, sort, limit }
}

function filterClause(filter: LookupFilter, input: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null }) {
  const column = columnRef(filter.column)
  if (filter.operator === 'is_set') return { column, op: 'not_null', value: null }
  if (filter.operator === 'is_not_set') return { column, op: 'is_null', value: null }
  const resolved = resolveLookupTemplate(filter.value ?? '', { search: input.search, values: input.values, task: input.task })
  const text = resolved === null || resolved === undefined ? '' : typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved)
  if (filter.operator === 'contains') return { column, op: 'ilike', value: `%${likeEscape(lookupSearchTerm(text))}%` }
  return { column, op: filter.operator, value: text }
}

function applyPlan(query: any, plan: TableQueryPlan): any {
  let q = query
  for (const f of plan.filters) {
    switch (f.op) {
      case 'eq': q = q.eq(f.column, f.value); break
      case 'neq': q = q.neq(f.column, f.value); break
      case 'gt': q = q.gt(f.column, f.value); break
      case 'gte': q = q.gte(f.column, f.value); break
      case 'lt': q = q.lt(f.column, f.value); break
      case 'lte': q = q.lte(f.column, f.value); break
      case 'ilike': q = q.ilike(f.column, f.value); break
      case 'not_null': q = q.not(f.column, 'is', null); break
      case 'is_null': q = q.is(f.column, null); break
      case 'in': q = q.in(f.column, f.value as string[]); break
    }
  }
  if (plan.search) q = q.or(plan.search)
  q = plan.sort ? q.order(plan.sort.column, { ascending: plan.sort.ascending }) : q.order('created_at', { ascending: true })
  return q.limit(plan.limit)
}

async function tableColumnsOf(db: AnySupabaseClient, tenantId: string, tableId: string): Promise<string[]> {
  const { data } = await (db as any).from('custom_tables').select('columns').eq('tenant_id', tenantId).eq('id', tableId).maybeSingle()
  if (!data) throw ServiceError.notFound('The lookup\'s data table no longer exists')
  const raw = Array.isArray(data.columns) ? data.columns : isPlainObject(data.columns) ? Object.keys(data.columns).map((key) => ({ key })) : []
  return raw.map((c: any) => String(c?.key ?? c?.name ?? '')).filter(Boolean)
}

async function runTable(db: AnySupabaseClient, tenantId: string, config: LookupConfig, input: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null }, byValues?: string[]): Promise<{ items: LookupItem[]; truncated: boolean }> {
  if (!config.table_id) throw ServiceError.validation('The lookup has no data table')
  const columns = await tableColumnsOf(db, tenantId, config.table_id)
  const plan = buildTableQueryPlan(config, columns, input, { byValues })
  if (byValues && (plan.filters.at(-1)?.value as string[] | undefined)?.length === 0) return { items: [], truncated: false }
  const base = (db as any).from('custom_table_rows').select('id, data').eq('tenant_id', tenantId).eq('table_id', config.table_id)
  let query = applyPlan(base, plan)
  if (typeof query.abortSignal === 'function') query = query.abortSignal(AbortSignal.timeout(TABLE_TIMEOUT_MS))
  const { data, error } = await query
  if (error) {
    if (/abort/i.test(String(error.message ?? ''))) throw new ServiceError('internal', 'The lookup took too long — try again', { status: 504 })
    console.error('[forms.lookup] table query failed:', error.message)
    throw new ServiceError('internal', 'The lookup is not available right now', { status: 502 })
  }
  const rows = (data ?? []) as Array<{ id: string; data: Record<string, unknown> | null }>
  const max = byValues ? rows.length : lookupMaxResults(config)
  const items: LookupItem[] = []
  for (const row of rows.slice(0, max)) {
    const item = toLookupItem(config, { ...(isPlainObject(row.data) ? row.data : {}), [LOOKUP_ROW_ID]: row.id })
    if (item) items.push(item)
  }
  return { items, truncated: rows.length > max }
}

/* ── Extension lists (ServerExtension.lookupSources) ──────────────────── */

export interface ExtensionQueryPlan {
  listId: string
  search: string
  match: 'contains' | 'prefix'
  searchColumns: string[]
  filters: Array<{ column: string; operator: LookupFilter['operator']; value?: string }>
  sort: { column: string; direction: 'asc' | 'desc' } | null
  limit: number
  offset: number
  values?: string[]
  valueColumn: string
  columns: string[]
}

/**
 * The query an extension list lookup sends its provider (pure): the
 * configured search columns, filters with their templates resolved against
 * the form's values (cascading: {{task_data.<key>}} / {{form.<key>}} read
 * the other fields as they are now), sort and one page.
 */
export function buildExtensionQueryPlan(
  config: LookupConfig,
  input: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null },
  options: { byValues?: string[]; offset?: number } = {},
): ExtensionQueryPlan {
  if (!config.source_id) throw ServiceError.validation('The lookup has no list')
  const filters: ExtensionQueryPlan['filters'] = (config.filters ?? []).map((f) => {
    if (f.operator === 'is_set' || f.operator === 'is_not_set') return { column: f.column, operator: f.operator }
    const resolved = resolveLookupTemplate(f.value ?? '', { search: input.search, values: input.values, task: input.task })
    const text = resolved === null || resolved === undefined ? '' : Array.isArray(resolved) ? resolved.map(String).join(',') : typeof resolved === 'object' ? JSON.stringify(resolved) : String(resolved)
    return { column: f.column, operator: f.operator, value: f.operator === 'contains' ? lookupSearchTerm(text) : text }
  })
  const valueColumn = lookupValueField(config)
  const searchColumns = [...(config.search_columns ?? [])]
  if (config.search_value && !searchColumns.includes(valueColumn)) searchColumns.push(valueColumn)
  return {
    listId: config.source_id,
    search: options.byValues ? '' : input.search,
    match: config.match === 'prefix' ? 'prefix' : 'contains',
    searchColumns,
    filters,
    sort: config.sort ?? null,
    limit: options.byValues ? Math.max(1, options.byValues.length) : lookupMaxResults(config) + 1,
    offset: Math.max(0, Math.floor(options.offset ?? 0)),
    ...(options.byValues ? { values: options.byValues.slice(0, LOOKUP_LIMITS.maxSelections) } : {}),
    valueColumn,
    columns: lookupItemFields(config),
  }
}

/** A filter that compares to an empty value (a cascading parent not chosen yet): no rows rather than every row. */
function blockedByEmptyParent(config: LookupConfig, plan: ExtensionQueryPlan): boolean {
  return plan.filters.some((f, i) => f.operator !== 'is_set' && f.operator !== 'is_not_set' && f.value === '' && /\{\{/.test(config.filters?.[i]?.value ?? ''))
}

async function extensionProvider(config: { extension?: string; provider?: string }) {
  if (!config.extension || !config.provider) throw ServiceError.validation('The lookup has no list')
  const { getServerExtension } = await import('@/lib/extensions/server-registry')
  const provider = getServerExtension(config.extension)?.lookupSources?.[config.provider]
  if (!provider) throw new ServiceError('validation_error', 'The list this lookup reads is not available (its extension is not installed)', { status: 400 })
  return provider
}

/** The provider runs with no permissions of its own: it may only read the list through its connection (core keeps the configured columns). */
async function extensionContext(extensionId: string, tenantId: string) {
  const { createExtensionContext } = await import('@/lib/extensions/host')
  return createExtensionContext({ extensionId, tenantId, permissions: [] } as any)
}

/** One page of an extension list (the provider's `query`), as no one in particular: core keeps only the configured columns. */
export async function queryExtensionList(tenantId: string, source: { extension?: string; provider?: string }, plan: ExtensionQueryPlan): Promise<{ rows: Array<Record<string, unknown>>; more?: boolean }> {
  const provider = await extensionProvider(source)
  const ctx = await extensionContext(source.extension!, tenantId)
  if (provider.feature) await (ctx as any).licence?.assert?.(provider.feature)
  try {
    const result = await provider.query({ ctx, ...plan })
    const rows = (Array.isArray(result?.rows) ? result.rows : []).filter(isPlainObject).map((row) => {
      const kept: Record<string, unknown> = {}
      for (const c of new Set([...plan.columns, plan.valueColumn])) if (Object.prototype.hasOwnProperty.call(row, c)) kept[c] = row[c]
      return kept
    })
    return { rows, ...(result?.more ? { more: true } : {}) }
  } catch (error) {
    console.error('[forms.lookup] extension list query failed:', (error as Error)?.message)
    throw new ServiceError('internal', 'The list is not available right now', { status: 502 })
  }
}

async function runExtension(tenantId: string, config: LookupConfig, input: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null }, byValues?: string[]): Promise<{ items: LookupItem[]; truncated: boolean }> {
  const plan = buildExtensionQueryPlan(config, input, { byValues })
  if (byValues && !plan.values?.length) return { items: [], truncated: false }
  if (!byValues && blockedByEmptyParent(config, plan)) return { items: [], truncated: false }
  const result = await queryExtensionList(tenantId, { extension: config.extension, provider: config.provider }, plan)
  const rows = Array.isArray(result?.rows) ? result.rows : []
  const max = byValues ? rows.length : lookupMaxResults(config)
  const items: LookupItem[] = []
  for (const row of rows.slice(0, max)) {
    const item = toLookupItem(config, row)
    if (item && (!byValues || byValues.includes(item.value))) items.push(item)
  }
  return { items, truncated: rows.length > max || Boolean(result?.more && !byValues) }
}

/** The lists every installed extension offers as lookup sources (the designer's "Connected list" picker), as the person. */
export async function extensionLookupLists(ctx: ServiceContext): Promise<Array<{ extension: string; provider: string; label: string; lists: Array<{ id: string; label: string; columns: Array<{ key: string; label: string; type?: string; choices?: string[] }>; valueColumn?: string; labelColumn?: string }>; error?: string }>> {
  const { getServerExtensions } = await import('@/lib/extensions/server-registry')
  const all = getServerExtensions() as Array<{ id: string; lookupSources?: Record<string, any> }>
  const out: Awaited<ReturnType<typeof extensionLookupLists>> = []
  for (const ext of all) {
    for (const [key, provider] of Object.entries(ext.lookupSources ?? {})) {
      try {
        const { createExtensionContext } = await import('@/lib/extensions/host')
        const xctx = createExtensionContext({ extensionId: ext.id, tenantId: ctx.tenantId, actorId: ctx.actorId ?? undefined, permissions: ctx.permissions === null ? undefined : [...ctx.permissions] } as any)
        if (provider.feature) await (xctx as any).licence?.assert?.(provider.feature)
        const lists = await provider.lists({ ctx: xctx })
        out.push({ extension: ext.id, provider: key, label: String(provider.label ?? key), lists: (Array.isArray(lists) ? lists : []).slice(0, 500) })
      } catch (error) {
        out.push({ extension: ext.id, provider: key, label: String(provider.label ?? key), lists: [], error: (error as Error)?.message?.slice(0, 200) ?? 'Not available' })
      }
    }
  }
  return out
}

/* ── Reference queries ───────────────────────────────────────────────── */

const responseCache = new Map<string, { expires: number; items: LookupItem[]; truncated: boolean }>()
const RESPONSE_CACHE_MAX = 500

/** Test hook. */
export function clearLookupCache() {
  responseCache.clear()
}

function cacheKey(tenantId: string, config: LookupConfig, inputs: Record<string, string>): string {
  return createHash('sha256').update(JSON.stringify([tenantId, config.reference_id, inputs, config.results_path ?? '', config.display_fields ?? [], config.value_field ?? '', config.fill ?? [], lookupMaxResults(config)])).digest('hex')
}

/** Reference inputs for a lookup: each mapping resolved ({{search}}, {{task_data.<key>}}). */
export function referenceLookupInputs(config: LookupConfig, input: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null }): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, templateText] of Object.entries(config.input_mappings ?? {})) {
    const v = resolveLookupTemplate(templateText, input)
    out[name] = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
  }
  return out
}

/** Executor seam (tests replace it). */
export const lookupDeps = {
  executeReference: async (opts: Parameters<typeof import('@/lib/reference-executor').executeReference>[0]) => (await import('@/lib/reference-executor')).executeReference(opts),
  now: () => Date.now(),
}

async function runReference(db: AnySupabaseClient, tenantId: string, config: LookupConfig, input: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null }, callerId: string | null): Promise<{ items: LookupItem[]; truncated: boolean; cached: boolean }> {
  if (!config.reference_id) throw ServiceError.validation('The lookup has no API reference')
  const inputs = referenceLookupInputs(config, input)
  const ttl = (config.cache_ttl_s ?? 0) * 1000
  const key = ttl > 0 ? cacheKey(tenantId, config, inputs) : ''
  if (key) {
    const hit = responseCache.get(key)
    if (hit && hit.expires > lookupDeps.now()) return { items: hit.items, truncated: hit.truncated, cached: true }
    if (hit) responseCache.delete(key)
  }
  let data: unknown
  let status = 200
  try {
    const { newTraceId } = await import('@/lib/trace')
    const result = await lookupDeps.executeReference({
      supabase: db as any,
      referenceId: config.reference_id,
      inputValues: inputs,
      timeout: REFERENCE_TIMEOUT_MS,
      expectedTenantId: tenantId,
      caller: { traceId: newTraceId(), callerType: 'form_lookup', callerId },
      readOnly: true,
      // {{search}} and field values come from the person (or a public visitor): only mappings the
      // designer fixed may choose who the call acts as (Firebase as_uid …). Lookups are cached per
      // inputs and shared, so no person is passed (an "Act as: signed-in person" connector uses its fixed uid or refuses).
      inputTrust: { fixed: fixedInputNames(config.input_mappings) },
    })
    data = result.data
    status = result.status ?? 200
  } catch (error: any) {
    const message = String(error?.message ?? '')
    if (/reference not found/i.test(message)) throw ServiceError.notFound('The lookup\'s API reference no longer exists')
    if (/abort|timed? ?out/i.test(message)) throw new ServiceError('internal', 'The lookup took too long — try again', { status: 504 })
    console.warn('[forms.lookup] reference call failed:', message.slice(0, 300))
    throw new ServiceError('internal', 'The lookup service is not available right now', { status: 502 })
  }
  if (status >= 400) throw new ServiceError('internal', 'The lookup service is not available right now', { status: 502 })
  const max = lookupMaxResults(config)
  const results = lookupResultsArray(config, data)
  const items: LookupItem[] = []
  for (const record of results) {
    const item = toLookupItem(config, record)
    if (item && !items.some((i) => i.value === item.value)) items.push(item)
    if (items.length > max) break
  }
  const out = { items: items.slice(0, max), truncated: items.length > max }
  if (key) {
    if (responseCache.size >= RESPONSE_CACHE_MAX) {
      const oldest = responseCache.keys().next().value
      if (oldest !== undefined) responseCache.delete(oldest)
    }
    responseCache.set(key, { expires: lookupDeps.now() + ttl, ...out })
  }
  return { ...out, cached: false }
}

/* ── Served items (reference values confirmed at completion) ─────────── */

function servedKey(taskId: string, fieldKey: string, value: string): string {
  return `lookup:served:${createHash('sha256').update(`${taskId}\u0000${fieldKey}\u0000${value}`).digest('hex')}`
}

const pendingServedWrites = new Set<Promise<void>>()

/** Remember served items in the background; completion re-queries if the write has not landed. */
function rememberServedInBackground(taskId: string, fieldKey: string, items: LookupItem[]) {
  const write = rememberServed(taskId, fieldKey, items).finally(() => { pendingServedWrites.delete(write) })
  pendingServedWrites.add(write)
}

/** Test hook: wait for background served-item writes (slower cache stores, e.g. postgres, finish later). */
export async function settleServedWrites(): Promise<void> {
  while (pendingServedWrites.size) await Promise.all([...pendingServedWrites])
}

async function rememberServed(taskId: string, fieldKey: string, items: LookupItem[]) {
  try {
    const store = await (await import('@/lib/providers/cache')).getCacheStore()
    await Promise.all(items.map(async (item) => {
      const json = JSON.stringify(item)
      if (json.length <= 4096) await store.set(servedKey(taskId, fieldKey, item.value), json, SERVED_TTL_MS)
    }))
  } catch { /* best effort: completion re-queries instead */ }
}

async function recallServed(taskId: string, fieldKey: string, value: string): Promise<LookupItem | null> {
  try {
    const store = await (await import('@/lib/providers/cache')).getCacheStore()
    const json = await store.get(servedKey(taskId, fieldKey, value))
    if (!json) return null
    const item = JSON.parse(json)
    return isPlainObject(item) && item.value === value ? item as unknown as LookupItem : null
  } catch {
    return null
  }
}

/* ── Running a lookup ────────────────────────────────────────────────── */

/** Form values for placeholders: the submitted values of editable fields over the stored ones. */
export function lookupScopeValues(fields: TaskFieldDef[], stored: Record<string, unknown>, submitted: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = { ...stored }
  if (!submitted) return out
  for (const field of fields) {
    if (field.read_only || field.type === 'heading' || field.type === 'divider') continue
    if (Object.prototype.hasOwnProperty.call(submitted, field.key)) out[field.key] = submitted[field.key]
  }
  return out
}

/** The values a resolve request names (strings, de-duplicated, bounded). */
export function resolveRequestValues(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null
  const out: string[] = []
  for (const v of raw) {
    const s = typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, 1000) : ''
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= LOOKUP_LIMITS.maxSelections) break
  }
  return out
}

/** Items for stored values (labels for a form that opens with a value): only from the field's own source. */
async function resolveItems(db: AnySupabaseClient, tenantId: string, field: TaskFieldDef, config: LookupConfig, values: string[], scope: Record<string, unknown>, options: { taskId?: string | null; task?: Record<string, unknown> | null }): Promise<LookupResult> {
  if (!values.length) return { items: [] }
  const found = await findByValues(db, tenantId, field, config, values, scope, options)
  return { items: values.map((v) => found.get(v)).filter((i): i is LookupItem => Boolean(i)) }
}

async function runLookup(db: AnySupabaseClient, tenantId: string, config: LookupConfig, input: { search: string; values: Record<string, unknown>; task?: Record<string, unknown> | null }, callerId: string | null): Promise<LookupResult> {
  if (input.search.length < lookupMinChars(config)) return { items: [], too_short: true }
  if (config.source === 'reference') {
    const { items, truncated, cached } = await runReference(db, tenantId, config, input, callerId)
    return { items, ...(truncated ? { truncated } : {}), ...(cached ? { cached } : {}) }
  }
  if (config.source === 'extension') {
    const { items, truncated } = await runExtension(tenantId, config, input)
    return { items, ...(truncated ? { truncated } : {}) }
  }
  const { items, truncated } = await runTable(db, tenantId, config, input)
  return { items, ...(truncated ? { truncated } : {}) }
}

async function rateLimited(ctx: ServiceContext) {
  const { rateLimit } = await import('@/lib/rate-limit')
  const who = rateSubject(ctx)
  const hit = await rateLimit(`form-lookup:${ctx.tenantId}:${who}`, LOOKUP_RATE)
  if (!hit.ok) throw new ServiceError('rate_limited', 'Too many lookups — wait a moment and try again', { details: { retry_after_ms: hit.retryAfterMs } })
}

const TASK_COLUMNS = 'id, tenant_id, title, status, priority, assignee_id, assigned_team_id, metadata, deleted_at'

/**
 * Load a task the caller may run lookups on: tasks.complete, same tenant,
 * open, and (for a user) assignee / collaborator / team member / queue
 * manager.
 */
export async function loadLookupTask(ctx: ServiceContext, db: AnySupabaseClient, taskId: string): Promise<Record<string, any>> {
  requirePerm(ctx, 'tasks.complete')
  if (!UUID_RE.test(taskId)) throw ServiceError.notFound('Task not found')
  const { data: task } = await (db as any).from('tasks').select(TASK_COLUMNS).eq('id', taskId).eq('tenant_id', ctx.tenantId).is('deleted_at', null).maybeSingle()
  if (!task) throw ServiceError.notFound('Task not found')
  if (task.status === 'completed' || task.status === 'cancelled') throw ServiceError.conflict('This task is closed')
  if (ctx.actorId && !(await canActOnTask(ctx, db, task))) throw ServiceError.forbidden('Forbidden: you cannot act on that task')
  return task
}

async function canActOnTask(ctx: ServiceContext, db: AnySupabaseClient, task: Record<string, any>): Promise<boolean> {
  const userId = ctx.actorId!
  if (task.assignee_id === userId) return true
  if (ctx.permissions !== null && hasPerm(ctx, 'tasks.manage_queue')) return true
  const { data: collaborator } = await (db as any).from('task_assignees').select('task_id').eq('tenant_id', ctx.tenantId).eq('task_id', task.id).eq('user_id', userId).maybeSingle()
  if (collaborator) return true
  if (task.assigned_team_id) {
    const { data: member } = await (db as any).from('user_teams').select('user_id').eq('team_id', task.assigned_team_id).eq('user_id', userId).maybeSingle()
    if (member) return true
  }
  return false
}

function taskScope(task: Record<string, any>) {
  return { id: task.id, title: task.title, priority: task.priority, status: task.status }
}

/** Suggestions for a lookup field of a task's form (task screen, REST, MCP). */
export async function lookupTaskField(ctx: ServiceContext, taskId: string, input: LookupInput): Promise<LookupResult> {
  const db = await serviceRoleClient(ctx)
  const task = await loadLookupTask(ctx, db, taskId)
  const meta = (task.metadata ?? {}) as Record<string, any>
  const fields = normalizeTaskFields(meta.fields)
  const field = lookupTargetField(fields, input.field_key)
  if (!field?.lookup) throw ServiceError.notFound(`The task's form has no lookup field "${String(input.field_key).slice(0, 64)}"`)
  // Object grants on the source: the person, else the workflow's publisher (the task authorises the read).
  await requireDelegatedSourceAccess(ctx, db, field.lookup, () => taskVouchers(db, ctx.tenantId, task))
  await rateLimited(ctx)
  const stored = isPlainObject(meta.template_values) ? meta.template_values : {}
  const values = { ...lookupScopeValues(fields, stored, isPlainObject(input.values) ? input.values : undefined), ...await contextScope(meta.form_layout, input, isPlainObject(meta.form_params) ? meta.form_params : {}, fields), ...rowScope(fields, field.key, input.values) }
  const resolve = resolveRequestValues(input.resolve)
  if (resolve) return resolveItems(db, ctx.tenantId, field, field.lookup, resolve, values, { taskId: task.id, task: taskScope(task) })
  const result = await runLookup(db, ctx.tenantId, field.lookup, { search: lookupSearchTerm(input.query), values, task: taskScope(task) }, task.id)
  if (field.lookup.source === 'reference' && result.items.length) rememberServedInBackground(task.id, field.key, result.items)
  return result
}

/**
 * Suggestions on a reusable form's own page (/f/<id>): authorised by
 * forms.submit, the config read from the stored form (latest version), the
 * same limits as task lookups. Items served are remembered per form and
 * submitter, so the submission confirms reference values like a task does.
 */
export async function lookupFormField(ctx: ServiceContext, formId: string, input: LookupInput): Promise<LookupResult> {
  requirePerm(ctx, 'forms.submit')
  if (!UUID_RE.test(formId)) throw ServiceError.notFound('Form not found')
  const db = await serviceRoleClient(ctx)
  const { data: form } = await (db as any).from('forms').select('id, fields, layout').eq('id', formId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (!form) throw ServiceError.notFound('Form not found')
  const fields = normalizeTaskFields(form.fields)
  const field = lookupTargetField(fields, input.field_key)
  if (!field?.lookup) throw ServiceError.notFound(`The form has no lookup field "${String(input.field_key).slice(0, 64)}"`)
  // Anonymous visitors (lib/services/anonymous-forms.ts): only this link's form, only a lookup
  // the author opened with "Allow anonymous read", never a custom control's, results capped.
  let lookup = field.lookup
  if (isAnonymous(ctx)) {
    if (ctx.anonymous.formId !== formId) throw ServiceError.notFound('Form not found')
    if (field.type !== 'lookup' || lookup.anonymous_read !== true) throw ServiceError.forbidden('This lookup is not available on a public form')
    const { ANONYMOUS_LIMITS } = await import('@/lib/forms/anonymous')
    lookup = { ...lookup, max_results: Math.min(lookup.max_results ?? LOOKUP_LIMITS.defaultMaxResults, ANONYMOUS_LIMITS.maxLookupResults) }
  }
  // Object grants on the source: the person (never for anonymous visitors), else the form's author.
  await requireDelegatedSourceAccess(ctx, db, lookup, () => formAuthors(db, ctx.tenantId, formId))
  await rateLimited(ctx)
  const values = { ...lookupScopeValues(fields, {}, isPlainObject(input.values) ? input.values : undefined), ...await contextScope(form.layout, input, undefined, fields), ...rowScope(fields, field.key, input.values) }
  const scope = formLookupScope(formId, lookupSubject(ctx))
  const resolve = resolveRequestValues(input.resolve)
  if (resolve) return resolveItems(db, ctx.tenantId, field, lookup, resolve.slice(0, isAnonymous(ctx) ? 20 : resolve.length), values, { taskId: scope, task: null })
  const result = await runLookup(db, ctx.tenantId, lookup, { search: lookupSearchTerm(input.query), values, task: null }, scope)
  if (field.lookup.source === 'reference' && result.items.length) rememberServedInBackground(scope, field.key, result.items)
  return result
}

/**
 * The lookup a request names: a lookup field (`customer`), or a List's
 * lookup column (`line_items.product` — its own source, read from the saved
 * form like a field's). Null when the form has neither.
 */
export function lookupTargetField(fields: TaskFieldDef[], key: unknown): TaskFieldDef | null {
  const k = String(key ?? '')
  const direct = fields.find((f) => f.key === k && answersLookups(f))
  if (direct) return direct
  // A control inside a repeating section (inner keys are unique over the form, any level).
  const inner = findFieldDeep(fields, k)?.field
  if (inner && answersLookups(inner)) return inner
  // A Data table's bound column (lib/grid/column-model.ts): `<field>.<column>` — the column key may be an API path.
  const table = dataTableColumnAt(fields, k)
  if (table) return table.column.binding ? { key: k, label: table.column.label, type: 'lookup', lookup: table.column.binding } : null
  // A nested List's lookup column too: `orders.lines.product` (the List, its nested List columns, the lookup column).
  const m = /^([a-z0-9][a-z0-9_]*)((?:\.[a-z][a-z0-9_]*){0,2})\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(k)
  if (!m) return null
  const config = listLevel(fields, m[1], m[2])
  const column = config?.columns.find((c) => c.key === m[3] && c.type === 'lookup' && c.lookup)
  return column ? { key: k, label: column.label, type: 'lookup', lookup: column.lookup } : null
}

/** The List level a lookup key names: the field's List, or a nested List by its `.lines(.serials)` path. */
function listLevel(fields: TaskFieldDef[], listKey: string, nested: string): ListFieldConfig | null {
  const list = fields.find((f) => f.key === listKey && f.type === 'list')
  if (!list?.list) return null
  const path = nested.split('.').filter(Boolean)
  return path.length ? childListAt(list.list, path)?.config ?? null : list.list
}

/** The Data table field and column a `<field>.<column>` key names (null when the field is not a Data table). */
function dataTableColumnAt(fields: TaskFieldDef[], key: string): { field: TaskFieldDef; column: DataTableColumn } | null {
  const dot = key.indexOf('.')
  if (dot <= 0) return null
  const field = fields.find((f) => f.key === key.slice(0, dot) && f.type === 'data_table')
  const column = field?.data_table?.columns.find((c) => c.key === key.slice(dot + 1))
  return field && column ? { field, column } : null
}

/** {{row.<column>}} for a List lookup column or a Data table bound column: the row being edited, its declared columns' plain values only. */
function rowScope(fields: TaskFieldDef[], key: string, values: unknown): Record<string, unknown> {
  const parts = key.split('.')
  const table = dataTableColumnAt(fields, key)
  const config: { columns: Array<{ key: string }> } | null = table ? table.field.data_table ?? null : parts.length >= 2 ? listLevel(fields, parts[0], parts.slice(1, -1).join('.')) : null
  const raw = isPlainObject(values) ? values[LOOKUP_ROW_KEY] : undefined
  if (!config || !isPlainObject(raw)) return {}
  const row: Record<string, unknown> = {}
  for (const c of config.columns) {
    const v = raw[c.key]
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) row[c.key] = typeof v === 'string' ? v.slice(0, 500) : v
  }
  return { [LOOKUP_ROW_KEY]: row }
}

/**
 * List lookup cells on submit: each value confirmed in its column's source
 * (with the same row / form scope a search had), the display label beside it
 * (`<column>_label`) taken from the source — never as sent. A value the
 * source doesn't offer is an error (unless free text is allowed).
 */
export async function verifyListLookups(db: AnySupabaseClient, tenantId: string, fields: TaskFieldDef[], values: Record<string, unknown>, options: { strict: boolean; taskId?: string | null; task?: Record<string, unknown> | null; keys?: string[]; mayUse: SourceGate; layout?: unknown }): Promise<{ errors: Record<string, string>; values: Record<string, unknown> }> {
  const errors: Record<string, string> = {}
  const out: Record<string, unknown> = {}
  const { childListColumns, listLabelKey } = await import('@/lib/forms/list-field')
  // Columns filled by an "Add row to list" rule from an autocomplete input that allows free text take free text too (`<list>.<column>`).
  const freeTextColumns = options.layout ? (await import('@/lib/forms/form-rules')).freeTextListColumns(options.layout, fields) : new Set<string>()
  // One List level's rows (nested Lists too: their lookup columns are keyed `<list>.<nested path>.<column>`).
  const verifyRows = async (config: ListFieldConfig, rowsValue: unknown, lookupBase: string, where: string, list: TaskFieldDef): Promise<{ rows: Array<Record<string, unknown>>; error: string | null }> => {
    const rows = Array.isArray(rowsValue) ? (rowsValue as unknown[]).filter(isPlainObject).map((r) => ({ ...r })) : []
    for (const column of config.columns.filter((c) => c.type === 'lookup' && c.lookup)) {
      const field: TaskFieldDef = { key: `${lookupBase}.${column.key}`, label: column.label, type: 'lookup', lookup: column.lookup }
      const lookup = normalizeLookupConfig(column.lookup)
      // Object grants: the column's source, under the same delegated rule as the search that offered its values.
      const allowed = await options.mayUse(lookup)
      for (const [i, row] of rows.entries()) {
        const value = row[column.key]
        if (value === null || value === undefined || value === '') continue
        if (!allowed) {
          if (options.strict && !lookup.allow_free_text) return { rows, error: `${list.label}: ${where}row ${i + 1}: ${column.label} can't be checked — ${RESTRICTED_SOURCE_MESSAGE}` }
          continue
        }
        let found = new Map<string, LookupItem>()
        try {
          found = await findByValues(db, tenantId, field, lookup, [String(value)], { ...values, [LOOKUP_ROW_KEY]: row }, options)
        } catch { /* judged below as not found */ }
        const item = found.get(String(value))
        const freeText = lookup.allow_free_text === true || freeTextColumns.has(field.key)
        if (item) row[listLabelKey(column.key)] = item.label
        // Free text: the typed value is its own label (never a label sent beside it).
        else if (freeText) row[listLabelKey(column.key)] = String(value).slice(0, 1000)
        else if (options.strict) return { rows, error: `${list.label}: ${where}row ${i + 1}: ${column.label} must be one of the suggestions` }
      }
    }
    for (const column of childListColumns(config)) {
      for (const [i, row] of rows.entries()) {
        const inner = await verifyRows(column.list!, row[column.key], `${lookupBase}.${column.key}`, `${where}row ${i + 1}, ${column.label} `, list)
        if (Array.isArray(row[column.key])) row[column.key] = inner.rows
        if (inner.error) return { rows, error: inner.error }
      }
    }
    return { rows, error: null }
  }
  const hasLookups = (config: ListFieldConfig | undefined): boolean => Boolean(config?.columns.some((c) => (c.type === 'lookup' && c.lookup) || (c.type === 'list' && hasLookups(c.list))))
  for (const list of fields) {
    if (list.type !== 'list' || !list.list || list.read_only || (options.keys && !options.keys.includes(list.key))) continue
    const rows = Array.isArray(values[list.key]) ? (values[list.key] as Array<Record<string, unknown>>) : []
    if (!hasLookups(list.list) || !rows.length) continue
    const checked = await verifyRows(list.list, rows, list.key, '', list)
    if (checked.error) errors[list.key] = checked.error
    out[list.key] = checked.rows
  }
  return { errors, values: out }
}

/** Whose served items a form lookup remembers: the user, or an anonymous visitor's IP hash. */
export function lookupSubject(ctx: ServiceContext): string | null {
  return ctx.actorId ?? (ctx.anonymous ? `anon-${ctx.anonymous.ipHash}` : null)
}

/** The served-items scope of a standalone form (form + submitter), used instead of a task id. */
export function formLookupScope(formId: string, actorId: string | null): string {
  return `form:${formId}:${actorId ?? 'tenant'}`
}

/**
 * Designer preview: the real lookup on a config that isn't saved yet.
 * Requires workflows.edit or forms.edit; tenant-scoped; rate limited.
 */
export async function previewLookup(ctx: ServiceContext, input: { field: unknown; query?: string; values?: Record<string, unknown>; resolve?: string[] }): Promise<LookupResult> {
  if (!hasPerm(ctx, 'workflows.edit') && !hasPerm(ctx, 'forms.edit')) {
    throw ServiceError.forbidden("Forbidden: previewing a lookup needs the 'workflows.edit' or 'forms.edit' permission")
  }
  const [field] = normalizeTaskFields([input.field])
  if (!field || !answersLookups(field) || !field.lookup) throw ServiceError.validation('Not a lookup field')
  await rateLimited(ctx)
  const db = await serviceRoleClient(ctx)
  // Designer preview: the designer's own grant on the source.
  await requireOwnSourceAccess(ctx, db, field.lookup)
  const values = isPlainObject(input.values) ? input.values : {}
  const resolve = resolveRequestValues(input.resolve)
  if (resolve) return resolveItems(db, ctx.tenantId, field, field.lookup, resolve, values, { taskId: null, task: null })
  const search = lookupSearchTerm(input.query)
  const result = await runLookup(db, ctx.tenantId, field.lookup, { search, values, task: null }, null)
  // Nothing matched on a filtered table: say whether the filters hid rows ("1 row is hidden by this lookup's filter (Active = true)").
  if (!result.items.length && !result.too_short && field.lookup.source === 'table' && field.lookup.filters?.length) {
    try {
      const unfiltered = await runTable(db, ctx.tenantId, { ...field.lookup, filters: [], max_results: HIDDEN_PREVIEW_MAX }, { search, values, task: null })
      if (unfiltered.items.length) return { ...result, hidden_by_filters: { count: unfiltered.items.length, ...(unfiltered.truncated ? { more: true } : {}), filters: describeLookupFilters(field.lookup.filters) } }
    } catch { /* the plain empty result stands */ }
  }
  return result
}

const HIDDEN_PREVIEW_MAX = 20
const FILTER_WORDS: Record<LookupFilter['operator'], string> = { eq: '=', neq: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', contains: 'contains', is_set: 'is set', is_not_set: 'is empty' }

/** A lookup's filters in words: "Active = true, Region = {{task_data.region}}" (column names capitalised, values as configured). */
export function describeLookupFilters(filters: LookupFilter[]): string {
  return filters.map((f) => {
    const column = f.column === LOOKUP_ROW_ID ? 'Row id' : f.column.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
    const op = FILTER_WORDS[f.operator] ?? f.operator
    return f.operator === 'is_set' || f.operator === 'is_not_set' ? `${column} ${op}` : `${column} ${op} ${f.value ?? ''}`.trim()
  }).join(', ')
}

/* ── Completion: confirm selections, compute `<key>_item` ───────────── */

export interface LookupSelectionResult {
  errors: Record<string, string>
  /** `<key>_item` values to store (object, array or null). */
  items: Record<string, unknown>
  /**
   * "Fill other fields" values from the server-verified item (target key →
   * raw value, null when nothing is selected / the value was not found). A
   * multi-select fills from its last item, like the browser does.
   */
  fills: Record<string, unknown>
}

function fillsFrom(config: LookupConfig, item: unknown): Record<string, unknown> {
  return lookupFillValues(config, isPlainObject(item) ? { value: '', label: '', fields: item } : null)
}

function itemFields(item: LookupItem): Record<string, unknown> {
  return item.fields
}

/**
 * Check every lookup field's value against its source (re-query by value
 * with the same config and the final form values) and build the stored
 * `<key>_item`. `strict` (completion) turns a value that is not in the
 * source into an error unless the field allows free text; drafts only
 * resolve what they can. A value unchanged since the last save keeps its
 * stored item without a query.
 */
export async function resolveLookupSelections(
  db: AnySupabaseClient,
  tenantId: string,
  fields: TaskFieldDef[],
  values: Record<string, unknown>,
  options: { strict: boolean; taskId?: string | null; previous?: Record<string, unknown>; task?: Record<string, unknown> | null; keys?: string[]; mayUse: SourceGate },
): Promise<LookupSelectionResult> {
  const errors: Record<string, string> = {}
  const items: Record<string, unknown> = {}
  const fills: Record<string, unknown> = {}
  const lastItem = (stored: unknown) => (Array.isArray(stored) ? stored[stored.length - 1] : stored)
  for (const field of fields) {
    if (field.type !== 'lookup' || !field.lookup) continue
    if (options.keys && !options.keys.includes(field.key)) continue
    const config = normalizeLookupConfig(field.lookup)
    const selected = lookupValues(values[field.key], config.multiple)
    const itemKey = lookupItemKey(field.key)
    // `<key>_label` — unless another field already owns that key (older forms keep their field).
    const labelKey = fields.some((f) => f.key === lookupLabelKey(field.key)) ? `\u0000skip` : lookupLabelKey(field.key)
    if (!selected.length) { items[itemKey] = config.multiple ? [] : null; items[labelKey] = config.multiple ? [] : null; Object.assign(fills, fillsFrom(config, null)); continue }
    const prevValues = lookupValues(options.previous?.[field.key], config.multiple)
    const prevItem = options.previous?.[itemKey]
    if (prevItem !== undefined && prevValues.length === selected.length && prevValues.every((v, i) => v === selected[i])) {
      items[itemKey] = prevItem
      items[labelKey] = lookupStoredLabels(config, selected, prevItem)
      Object.assign(fills, fillsFrom(config, lastItem(prevItem)))
      continue
    }
    let found = new Map<string, LookupItem>()
    try {
      // Object grants: the lookup's source, under the same delegated rule as the search that offered the value.
      if (!(await options.mayUse(config))) throw ServiceError.forbidden(`the value can't be checked — ${RESTRICTED_SOURCE_MESSAGE}`)
      found = await findByValues(db, tenantId, field, config, selected, values, options)
    } catch (error) {
      if (options.strict && !config.allow_free_text) {
        errors[field.key] = `${field.label}: ${error instanceof ServiceError ? error.message : 'the lookup could not confirm the value'}`
      }
      items[itemKey] = config.multiple ? [] : null
      items[labelKey] = lookupStoredLabels(config, selected, null)
      Object.assign(fills, fillsFrom(config, null))
      continue
    }
    const missing = selected.filter((v) => !found.has(v))
    if (missing.length && options.strict && !config.allow_free_text) {
      errors[field.key] = selected.length > 1
        ? `${field.label}: "${missing[0].slice(0, 80)}" is not one of the available options`
        : `${field.label}: choose one of the suggestions`
    }
    const chosen = selected.map((v) => found.get(v)).filter((i): i is LookupItem => Boolean(i)).map(itemFields)
    items[itemKey] = config.multiple ? chosen : (chosen[0] ?? null)
    // The display label(s) beside the value: what read-only views, submissions and workflows ({{<key>_label}}) show.
    items[labelKey] = selected.map((v) => found.get(v)?.label ?? v).slice(0, LOOKUP_LIMITS.maxSelections)
    if (!config.multiple) items[labelKey] = (items[labelKey] as string[])[0] ?? null
    Object.assign(fills, fillsFrom(config, config.multiple ? chosen[chosen.length - 1] : chosen[0]))
  }
  delete items['\u0000skip']
  return { errors, items, fills }
}

async function findByValues(db: AnySupabaseClient, tenantId: string, field: TaskFieldDef, config: LookupConfig, selected: string[], values: Record<string, unknown>, options: { taskId?: string | null; task?: Record<string, unknown> | null }): Promise<Map<string, LookupItem>> {
  const found = new Map<string, LookupItem>()
  if (config.source === 'extension') {
    const { items } = await runExtension(tenantId, config, { search: '', values, task: options.task ?? null }, selected)
    for (const item of items) if (selected.includes(item.value)) found.set(item.value, item)
    return found
  }
  if (config.source === 'table') {
    const { items } = await runTable(db, tenantId, config, { search: '', values, task: options.task ?? null }, selected)
    for (const item of items) if (selected.includes(item.value)) found.set(item.value, item)
    return found
  }
  // Reference: items this task's form was served, else ask the API with the value as the search text.
  for (const value of selected) {
    const served = options.taskId ? await recallServed(options.taskId, field.key, value) : null
    if (served) { found.set(value, served); continue }
    const { items } = await runReference(db, tenantId, config, { search: value, values, task: options.task ?? null }, options.taskId ?? null)
    const hit = items.find((i) => i.value === value)
    if (hit) found.set(value, hit)
  }
  return found
}

/* ── Other grids: the Data grid's bound columns (lib/services/data-table-views.ts) ── */

/**
 * The lookup engine on a config the CALLER loaded from saved state (a Data
 * grid view's column binding): search, or resolve stored values to their
 * items. `scope` names the served-items memory (reference values confirmed
 * later without calling the API again) — e.g. `grid:<table>:<view>:<user>`.
 * Authorisation is the caller's job; this only runs the query.
 */
export async function runBoundLookup(
  db: AnySupabaseClient,
  tenantId: string,
  config: LookupConfig,
  input: { query?: string; values?: Record<string, unknown>; resolve?: string[] },
  scope: { key: string; column: string },
): Promise<LookupResult> {
  const values = isPlainObject(input.values) ? input.values : {}
  const field: TaskFieldDef = { key: scope.column, label: scope.column, type: 'lookup', lookup: config }
  if (input.resolve) return resolveItems(db, tenantId, field, config, input.resolve.slice(0, LOOKUP_LIMITS.maxSelections), values, { taskId: scope.key, task: null })
  const result = await runLookup(db, tenantId, config, { search: lookupSearchTerm(input.query), values, task: null }, scope.key)
  if (config.source === 'reference' && result.items.length) rememberServedInBackground(scope.key, scope.column, result.items)
  return result
}

/** Which of `values` the bound source offers (with the same row scope a search had): value → item. */
export async function confirmBoundValues(
  db: AnySupabaseClient,
  tenantId: string,
  config: LookupConfig,
  values: string[],
  scopeValues: Record<string, unknown>,
  scope: { key: string; column: string },
): Promise<Map<string, LookupItem>> {
  const field: TaskFieldDef = { key: scope.column, label: scope.column, type: 'lookup', lookup: config }
  return findByValues(db, tenantId, field, config, values, scopeValues, { taskId: scope.key, task: null })
}

/** The per-user lookup rate limit (shared with form lookups). */
export async function lookupRateLimit(ctx: ServiceContext) {
  await rateLimited(ctx)
}
