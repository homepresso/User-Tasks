/**
 * The "New reference" wizard's model (R2, P2): request → test → pick the
 * JSON level → pick columns → save, as a CUSTOM reference (request_config
 * .custom: rows_path = the level, columns = the picked fields) — the runtime,
 * every consumer, MCP, REST and the CLI already read those. Existing
 * references are never changed: "Create reference from these rows" makes a
 * new one over the old.
 *
 * Defaults that stop a level from truncating silently: the reference returns
 * up to CUSTOM_LIMITS.defaultRows rows (not the 100-row page default), keeps the
 * response's paging fields next to the rows, and follows the API's
 * next-page link when the response has one.
 *
 * Pure and client-safe.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- reference rows are free-form JSON */

import { valueAtPath } from '@/lib/response-schema'
import { collectionAt } from '@/lib/response-collections'
import { pagingSummary, resultCell, type PickedColumn, type PagingSummary } from '@/lib/data-sources/result-table'
import { CUSTOM_LIMITS, type CustomKind } from '@/lib/custom-references/types'

/** Column paths a custom reference accepts (3 levels, no spaces). */
const COLUMN_PATH = /^[A-Za-z0-9_$@-]{1,64}(\.[A-Za-z0-9_$@-]{1,64}){0,2}$/
const INPUT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export type WizardInputType = 'string' | 'number' | 'integer' | 'boolean' | 'date'
export const WIZARD_INPUT_TYPES: readonly WizardInputType[] = ['string', 'number', 'integer', 'boolean', 'date']

export interface WizardSourceInput {
  name: string
  required?: boolean
  description?: string
  default_value?: unknown
  type?: string
  /** path / query / header (endpoint sources). */
  location?: string
  /** Added by the person in the wizard (a query or header parameter): always an input of the new reference. */
  declared?: boolean
}

export type WizardSource =
  | { kind: 'reference'; id: string; name: string; method: string; inputs: WizardSourceInput[] }
  | { kind: 'template'; key: string; name: string; method: string; inputs: WizardSourceInput[] }
  | { kind: 'openapi'; key: string; name: string; method: string; inputs: WizardSourceInput[] }
  | { kind: 'endpoint'; method: string; path_template: string; body_template?: string; name?: string; inputs: WizardSourceInput[] }

/** An address as typed: OpenAPI-style `{id}` path parameters become `{{id}}` placeholders. */
export function normalizeEndpointPath(path: string): string {
  return String(path ?? '').replace(/(^|[^{])\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,99})\s*\}(?!\})/g, '$1{{$2}}')
}

/** Placeholders of an endpoint (`/users/{{id}}?q={{q}}`) as its inputs: path ones required. */
export function endpointInputs(pathTemplate: string, bodyTemplate = ''): WizardSourceInput[] {
  const names = new Set<string>()
  for (const m of `${normalizeEndpointPath(pathTemplate)} ${bodyTemplate}`.matchAll(/\{\{\s*([A-Za-z0-9_.$-]{1,100})\s*\}\}/g)) names.add(m[1])
  const pathPart = normalizeEndpointPath(pathTemplate).split('?')[0]
  return Array.from(names, (name) => {
    const inPath = pathPart.includes(`{{${name}}}`)
    return { name, required: inPath, location: inPath ? 'path' : 'query' }
  })
}

/** A parameter the person adds in the request step (query or header), as a declared input. */
export function declaredInput(raw: { name: string; type?: string; location?: string; required?: boolean; description?: string }): WizardSourceInput | null {
  const name = String(raw.name ?? '').trim()
  if (!INPUT_NAME.test(name)) return null
  const type = (WIZARD_INPUT_TYPES as readonly string[]).includes(String(raw.type)) ? String(raw.type) : 'string'
  return { name, type, location: raw.location === 'header' ? 'header' : 'query', required: Boolean(raw.required), declared: true, ...(raw.description ? { description: raw.description } : {}) }
}

/**
 * The reference's own inputs: each required operation input, and each
 * optional one given a sample value, is asked of callers (the sample becomes
 * an optional input's default) and passed straight through.
 */
export function wizardInputs(source: WizardSource, samples: Record<string, string>) {
  const inputs: Array<{ name: string; type: string; mode: 'ask'; required?: boolean; default_value?: string; description?: string }> = []
  const params: Array<{ name: string; value: string }> = []
  for (const i of source.inputs) {
    if (!INPUT_NAME.test(i.name)) continue
    const sample = String(samples[i.name] ?? '').trim()
    const type = (WIZARD_INPUT_TYPES as readonly string[]).includes(String(i.type)) ? String(i.type) : 'string'
    // A parameter added in the wizard is always an input; its sample value is only for the test.
    if (i.declared) {
      inputs.push({ name: i.name, type, mode: 'ask', ...(i.required ? { required: true } : {}), ...(i.description ? { description: String(i.description).slice(0, 300) } : {}) })
      params.push({ name: i.name, value: `{{input.${i.name}}}` })
      continue
    }
    if (!i.required && !sample) continue
    inputs.push({ name: i.name, type, mode: 'ask', ...(i.required ? { required: true } : { default_value: sample }), ...(i.description ? { description: String(i.description).slice(0, 300) } : {}) })
    params.push({ name: i.name, value: `{{input.${i.name}}}` })
  }
  return { inputs, params }
}

/** The `custom.source` of the wizard's source. */
export function wizardSourcePayload(source: WizardSource, params: Array<{ name: string; value: string }>): Record<string, unknown> {
  const base = { type: 'operation', params }
  switch (source.kind) {
    case 'reference': return { ...base, reference_id: source.id }
    case 'template': return { ...base, from: 'template', key: source.key }
    case 'openapi': return { ...base, from: 'openapi', key: source.key }
    default: {
      // Query / header parameters added in the wizard are declared on the endpoint (the executor places them by location).
      const declared = source.inputs.filter((i) => i.declared).map((i) => ({ name: i.name, type: i.type ?? 'string', required: Boolean(i.required), location: i.location === 'header' ? 'header' : 'query' }))
      return { ...base, from: 'endpoint', method: source.method, path_template: normalizeEndpointPath(source.path_template), ...(source.body_template ? { body_template: source.body_template } : {}), ...(declared.length ? { inputs: declared } : {}) }
    }
  }
}

export interface LevelSummary {
  kind: CustomKind
  /** Rows at the level in the sample (1 for a record). */
  count: number
  /** "25 rows from data.items" / "one record from data.user" / "the whole response as one record". */
  text: string
}

/** What a reference at this level returns: a list (rows) or one record. */
export function levelSummary(sample: unknown, level: string): LevelSummary {
  const at = level ? valueAtPath(sample, level.replace(/\[\]$/, '')) : sample
  const list = level.includes('[]') || Array.isArray(at)
  if (list) {
    const count = collectionAt(sample, level).length
    return { kind: 'list', count, text: `${count} ${count === 1 ? 'row' : 'rows'} from ${level || 'the response'}` }
  }
  return { kind: 'read', count: at && typeof at === 'object' ? 1 : 0, text: level ? `one record from ${level}` : 'the whole response as one record' }
}

/** Picked columns a custom reference can store (valid paths; ungrouped). */
export function storableColumns(columns: PickedColumn[]): PickedColumn[] {
  return columns.filter((c) => !c.group && COLUMN_PATH.test(c.path))
}

/** The rows at a level projected to the picked columns (the live preview). */
export function projectRows(sample: unknown, level: string, columns: PickedColumn[], max = 50, firstItem = false): Array<Record<string, unknown>> {
  const summary = levelSummary(sample, level)
  const rows = summary.kind === 'list' ? collectionAt(sample, level).slice(0, firstItem ? 1 : undefined) : [level ? valueAtPath(sample, level) : sample]
  return rows.slice(0, max).map((row) => {
    const out: Record<string, unknown> = {}
    const record = row && typeof row === 'object' && !Array.isArray(row) ? row as Record<string, unknown> : { value: row }
    for (const c of columns) out[c.name] = resultCell(record, c.path) ?? null
    return out
  })
}

export interface WizardPaging {
  /** Rows the reference returns at most (page_size = max_rows). */
  maxRows: number
  /** Keep the response's paging fields (total, next link …) next to the rows. */
  keepMeta: boolean
  /** Follow the next-page link (REST, when the response has one). */
  follow: boolean
  maxPages: number
}

/** Paging defaults for a sample at a level: everything on, so a level never truncates silently. */
export function defaultPaging(summary: PagingSummary): WizardPaging {
  return { maxRows: CUSTOM_LIMITS.defaultRows, keepMeta: summary.hints.length > 0, follow: Boolean(summary.nextLink), maxPages: CUSTOM_LIMITS.defaultPages }
}

/** The paging fields a level's wrapper offers, as paging_meta (unique names, at most CUSTOM_LIMITS.maxPagingMeta). */
export function pagingMeta(summary: PagingSummary, taken: readonly string[] = []): Array<{ name: string; path: string }> {
  const names = new Set<string>(['rows', ...taken])
  const out: Array<{ name: string; path: string }> = []
  for (const h of summary.hints) {
    if (out.length >= CUSTOM_LIMITS.maxPagingMeta) break
    const base = h.kind === 'next_link' ? 'next_link' : h.kind === 'cursor' ? 'next_cursor' : h.kind === 'has_more' ? 'has_more' : 'total_count'
    let name = base
    let n = 2
    while (names.has(name)) name = `${base}_${n++}`
    names.add(name)
    out.push({ name, path: h.path })
  }
  return out
}

/** Paging hints of the response that holds a level (keys next to the list, or the top level). */
export function levelPaging(sample: unknown, level: string): PagingSummary {
  if (!level || level.includes('[]')) return pagingSummary(sample)
  const parts = level.split('.')
  parts.pop()
  const parent = parts.length ? valueAtPath(sample, parts.join('.')) : sample
  const own = pagingSummary(parent)
  if (!parts.length) return own
  // Paging at the top level too (`{ data: { items }, next }`).
  const top = pagingSummary(sample)
  const prefixed = own.hints.map((h) => ({ ...h, path: `${parts.join('.')}.${h.path}` }))
  const hints = [...prefixed, ...top.hints.filter((h) => !prefixed.some((p) => p.path === h.path))]
  const find = (k: string) => hints.find((h) => h.kind === k) ?? null
  return { pages: Boolean(find('next_link') || find('cursor') || find('has_more')), total: find('total'), nextLink: find('next_link'), cursor: find('cursor'), hasMore: find('has_more'), hints }
}

/** A name for the new reference: "<operation> (<level's last name>)". */
export function suggestReferenceName(sourceName: string, level: string): string {
  const base = sourceName.trim() || 'New reference'
  const last = level.replace(/\[\]/g, '').split('.').filter(Boolean).pop()
  return (last && !base.toLowerCase().includes(last.toLowerCase()) ? `${base} (${last})` : base).slice(0, 120)
}

export interface WizardDraft {
  source: WizardSource
  samples: Record<string, string>
  level: string
  kind: CustomKind
  columns: PickedColumn[]
  paging: WizardPaging
  /** The response's paging fields (from levelPaging) — kept when paging.keepMeta. */
  pagingSummary: PagingSummary
  /** The captured source model (response_schema of the source). */
  sourceModel?: unknown
}

/** The custom reference config the wizard saves. */
export function wizardCustomConfig(draft: WizardDraft): Record<string, unknown> {
  const { inputs, params } = wizardInputs(draft.source, draft.samples)
  const columns = storableColumns(draft.columns).map((c) => {
    const last = c.path.split('.').pop()
    return { path: c.path, ...(c.name && c.name !== last ? { alias: c.name } : {}), ...(c.type && c.type !== 'any' && c.type !== 'null' ? { type: c.type === 'integer' ? 'integer' : c.type } : {}) }
  })
  const list = draft.kind === 'list'
  const maxRows = Math.max(1, Math.min(Math.floor(draft.paging.maxRows) || CUSTOM_LIMITS.defaultRows, CUSTOM_LIMITS.maxRows))
  const meta = list && draft.paging.keepMeta ? pagingMeta(draft.pagingSummary, draft.columns.map((c) => c.name)) : []
  return {
    version: 1,
    kind: draft.kind,
    source: wizardSourcePayload(draft.source, params),
    inputs,
    rows_path: draft.level,
    columns,
    ...(list ? { page_size: maxRows, max_rows: maxRows } : { read: { not_found: 'null' } }),
    ...(meta.length ? { paging_meta: meta } : {}),
    ...(list && draft.paging.follow && draft.pagingSummary.nextLink ? { follow_pages: { next_path: draft.pagingSummary.nextLink.path, max_pages: draft.paging.maxPages } } : {}),
    ...(draft.sourceModel ? { source_model: draft.sourceModel } : {}),
  }
}

/** A reference only reads (usable in reports and app widgets) when its operation is a GET. */
export function readsOnly(method: string | undefined): boolean {
  return String(method ?? 'GET').toUpperCase() === 'GET'
}

/**
 * "Create reference from these rows" is offered on a test of a plain
 * reference (not custom, not an object's, not a write) that returned an
 * object or a list.
 */
export function canCreateFromRows(ref: { request_config?: any } | null | undefined, data: unknown): boolean {
  const rc = ref?.request_config ?? {}
  if (rc.origin === 'custom' || rc.object_id || rc._executor === 'object') return false
  if (!readsOnly(rc.method)) return false
  return data !== null && typeof data === 'object'
}

/** A record at a level: the object there, or the first item of a list ("first item"). */
export function recordAt(sample: unknown, level: string, firstItem: boolean): unknown {
  if (firstItem) return collectionAt(sample, level)[0]
  return level ? valueAtPath(sample, level) : sample
}

/** Offer "first item" for a list level: always possible; the default when the list holds one record. */
export function firstItemDefault(sample: unknown, level: string): boolean {
  const s = levelSummary(sample, level)
  return s.kind === 'list' && s.count === 1
}

/**
 * Collection pickers: a connector template source whose input names a
 * collection (Firebase Query Collection / List Collection Documents …), on a
 * connector that can list its collections (list_collection_ids). Returns the
 * input to offer the collection ids for, or null.
 */
export function collectionPickerInput(source: WizardSource | null, templateKeys: readonly string[]): string | null {
  if (!source || source.kind !== 'template' || !templateKeys.includes('list_collection_ids')) return null
  const input = source.inputs.find((i) => i.name === 'collection' || i.name === 'collection_path')
  return input ? input.name : null
}
