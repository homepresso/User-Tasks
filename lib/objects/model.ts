/**
 * Composite objects: the source model shared by the builder (integrations
 * view → Objects), lib/services/objects (create / update / test, REST, MCP,
 * CLI), the runtime (lib/objects/run) and import. Pure and client-safe, so
 * the builder shows the same validation messages the server enforces.
 *
 * An object is a primary source (a data table or a reference) plus joined
 * sources. A joined source matches one of ITS fields (`joinOnLocal`) with a
 * field of a source above it (`joinToAlias`.`joinOnForeign`):
 *
 *   customers (primary)
 *   orders   LEFT JOIN on orders.customer_id = customers.customer_id
 *
 * Rows come back nested by alias: `{ customers: {...}, orders: {...} }` —
 * or, for a flat object (config.shape 'flat'), one key per picked column:
 * `{ customer_name, order_total }` (see ObjectConfig below).
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- stored configs are free-form JSON */

import { isPlainObject } from '@/lib/utils/guards'

export type ObjectSourceType = 'table' | 'reference'
export type ObjectJoinType = 'left' | 'inner' | 'right' | 'full' | 'cross'

export const OBJECT_JOIN_TYPES: readonly ObjectJoinType[] = ['left', 'inner', 'right', 'full', 'cross']

export const OBJECT_JOIN_LABELS: Record<ObjectJoinType, string> = {
  left: 'Left join (keep every row above)',
  inner: 'Inner join (only matching rows)',
  right: 'Right join (keep every row of this source)',
  full: 'Full join (keep all rows of both)',
  cross: 'Cross join (every combination)',
}

export const OBJECT_LIMITS = {
  maxSources: 8,
  aliasMax: 40,
  /** Primary rows per run (the `limit` input). */
  defaultLimit: 50,
  maxLimit: 500,
  /** Rows read from one joined source. */
  maxJoinedRows: 5000,
  /** Rows a run returns after joining. */
  maxResultRows: 2000,
} as const

/** Aliases are path segments in the result (`customers.name`): letters, digits, `_`. */
export const OBJECT_ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Inputs the object's own reference takes besides the reference sources' inputs. */
export const OBJECT_QUERY_INPUTS = ['limit', 'offset', 'filter_column', 'filter_value'] as const

export interface ObjectSource {
  sourceType: ObjectSourceType
  tableId: string | null
  referenceId: string | null
  alias: string
  isPrimary: boolean
  joinType: ObjectJoinType | null
  joinOnLocal: string | null
  joinOnForeign: string | null
  joinToAlias: string | null
}

export interface ObjectSourceIssue {
  /** Index in the list as given, or null for an issue with the list itself. */
  index: number | null
  field: 'sources' | 'sourceType' | 'source' | 'alias' | 'joinType' | 'joinOnLocal' | 'joinOnForeign' | 'joinToAlias' | 'isPrimary'
  message: string
}

function text(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const s = String(value).trim()
  return s ? s : null
}

/** Accept the camelCase (builder, MCP) and snake_case (REST, stored rows) shapes. */
export function normalizeObjectSource(raw: unknown): ObjectSource {
  const source = isPlainObject(raw) ? raw : {}
  const sourceType = text(source.sourceType ?? source.source_type) as ObjectSourceType
  const joinType = text(source.joinType ?? source.join_type)?.toLowerCase() ?? null
  return {
    sourceType,
    tableId: text(source.tableId ?? source.table_id),
    referenceId: text(source.referenceId ?? source.reference_id),
    alias: text(source.alias) ?? '',
    isPrimary: Boolean(source.isPrimary ?? source.is_primary),
    joinType: joinType as ObjectJoinType | null,
    joinOnLocal: text(source.joinOnLocal ?? source.join_on_local),
    joinOnForeign: text(source.joinOnForeign ?? source.join_on_foreign),
    joinToAlias: text(source.joinToAlias ?? source.join_to_alias),
  }
}

/**
 * Every problem with a source list, in order (the builder shows them next to
 * the fields; the server rejects the first). Joined sources must join to a
 * source above them, so the runtime can resolve each join in one pass.
 */
export function objectSourceIssues(raw: unknown): ObjectSourceIssue[] {
  const issues: ObjectSourceIssue[] = []
  if (!Array.isArray(raw) || raw.length === 0) return [{ index: null, field: 'sources', message: 'Add at least one source (a data table or a reference)' }]
  if (raw.length > OBJECT_LIMITS.maxSources) issues.push({ index: null, field: 'sources', message: `An object can have at most ${OBJECT_LIMITS.maxSources} sources` })
  const sources = raw.map((item, index) => {
    if (!isPlainObject(item)) issues.push({ index, field: 'sources', message: `Source ${index + 1} must be an object` })
    return normalizeObjectSource(item)
  })
  const primaries = sources.filter((source) => source.isPrimary).length
  if (primaries === 0) issues.push({ index: null, field: 'isPrimary', message: 'Mark one source as the primary' })
  if (primaries > 1) issues.push({ index: null, field: 'isPrimary', message: 'Only one source can be the primary' })

  // The primary is evaluated first, then the others in their order.
  const order = [...sources.keys()].sort((a, b) => Number(sources[b].isPrimary) - Number(sources[a].isPrimary))
  const seen = new Set<string>()
  const above = new Set<string>()
  for (const index of order) {
    const source = sources[index]
    const label = source.alias ? `Source "${source.alias}"` : `Source ${index + 1}`
    if (source.sourceType !== 'table' && source.sourceType !== 'reference') {
      issues.push({ index, field: 'sourceType', message: `${label}: the type must be "table" or "reference"` })
    } else if (source.sourceType === 'table' && !source.tableId) {
      issues.push({ index, field: 'source', message: `${label}: choose a data table` })
    } else if (source.sourceType === 'reference' && !source.referenceId) {
      issues.push({ index, field: 'source', message: `${label}: choose a reference` })
    }
    if (!source.alias) {
      issues.push({ index, field: 'alias', message: `Source ${index + 1}: give it an alias` })
    } else if (!OBJECT_ALIAS_RE.test(source.alias) || source.alias.length > OBJECT_LIMITS.aliasMax) {
      issues.push({ index, field: 'alias', message: `${label}: an alias starts with a letter and uses only letters, digits and _ (at most ${OBJECT_LIMITS.aliasMax})` })
    } else if (seen.has(source.alias)) {
      issues.push({ index, field: 'alias', message: `Two sources are called "${source.alias}": aliases must be unique` })
    }
    if (source.alias) seen.add(source.alias)

    // Without a primary there is nothing to join to yet: that is the one issue.
    if (!source.isPrimary && primaries > 0) {
      const joinType = source.joinType ?? 'left'
      if (!OBJECT_JOIN_TYPES.includes(joinType)) {
        issues.push({ index, field: 'joinType', message: `${label}: the join type must be one of ${OBJECT_JOIN_TYPES.join(', ')}` })
      }
      if (!source.joinToAlias) {
        issues.push({ index, field: 'joinToAlias', message: `${label}: choose the source it joins to` })
      } else if (source.joinToAlias === source.alias) {
        issues.push({ index, field: 'joinToAlias', message: `${label}: a source cannot join to itself` })
      } else if (!above.has(source.joinToAlias)) {
        issues.push({
          index, field: 'joinToAlias',
          message: seen.has(source.joinToAlias) || sources.some((s) => s.alias === source.joinToAlias)
            ? `${label}: it can only join to a source above it ("${source.joinToAlias}" comes later)`
            : `${label}: there is no source called "${source.joinToAlias}"`,
        })
      }
      if (joinType !== 'cross') {
        if (!source.joinOnLocal) issues.push({ index, field: 'joinOnLocal', message: `${label}: choose its field to match on` })
        if (!source.joinOnForeign) issues.push({ index, field: 'joinOnForeign', message: `${label}: choose the field of "${source.joinToAlias ?? 'the source above'}" to match` })
      }
    }
    if (source.alias) above.add(source.alias)
  }
  return issues
}

/** The primary first, then the joined sources in their given order (the order they are stored and run). */
export function orderObjectSources(raw: unknown[]): ObjectSource[] {
  const sources = raw.map(normalizeObjectSource)
  return [...sources.filter((s) => s.isPrimary), ...sources.filter((s) => !s.isPrimary)]
}

/** Stored rows (integration_object_sources) for an ordered, valid source list. */
export function objectSourceRows(objectId: string, sources: ObjectSource[]) {
  return sources.map((source, index) => ({
    object_id: objectId,
    source_type: source.sourceType,
    table_id: source.sourceType === 'table' ? source.tableId : null,
    reference_id: source.sourceType === 'reference' ? source.referenceId : null,
    alias: source.alias,
    is_primary: source.isPrimary,
    join_type: source.isPrimary ? null : (source.joinType ?? 'left'),
    join_on_local: source.isPrimary || source.joinType === 'cross' ? null : source.joinOnLocal,
    join_on_foreign: source.isPrimary || source.joinType === 'cross' ? null : source.joinOnForeign,
    join_to_alias: source.isPrimary ? null : source.joinToAlias,
    sort_order: index,
  }))
}

// ─── Fields ──────────────────────────────────────────────────────────────

export interface ObjectField {
  /** Key in the source's row (`customer_id`, `address.city`). */
  key: string
  label: string
  type: string
}

/** A data table's fields as an object row carries them: the row id, the columns (by key), the creation time. */
export function tableObjectFields(columns: unknown): ObjectField[] {
  const list = Array.isArray(columns) ? columns : []
  const fields: ObjectField[] = [{ key: 'id', label: 'Row ID', type: 'string' }]
  for (const column of list) {
    if (!isPlainObject(column)) continue
    const key = text(column.key) ?? text(column.name)
    if (!key || key === 'id' || key === 'created_at') continue
    fields.push({ key, label: text(column.name) ?? text(column.label) ?? key, type: text(column.type) ?? 'string' })
  }
  fields.push({ key: 'created_at', label: 'Created', type: 'string' })
  return fields
}

/** `[].email`, `data[0].email`, `items[].owner.name` → the path inside one item (`email`, `owner.name`). */
export function itemFieldPath(path: unknown): string {
  const p = String(path ?? '').trim().replace(/^\$\.?/, '')
  const lastIndex = p.lastIndexOf(']')
  const tail = lastIndex >= 0 ? p.slice(lastIndex + 1) : p
  return tail.replace(/^\.+/, '')
}

/** A reference's fields as rows of its result carry them (from its declared outputs). */
export function referenceObjectFields(outputs: unknown): ObjectField[] {
  const list = Array.isArray(outputs) ? outputs : []
  const fields: ObjectField[] = []
  const seen = new Set<string>()
  for (const output of list) {
    if (!isPlainObject(output)) continue
    const key = itemFieldPath(output.path) || text(output.name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    fields.push({ key, label: text(output.name) ?? key, type: text(output.type) ?? 'string' })
  }
  return fields
}

/**
 * A reference's ROW fields: like referenceObjectFields, but when some outputs
 * are per-row (`rows[].id`, `[].name`, `data[0].x`) the others (paging
 * fields such as `total_count`, `next_link`) are left out — they are not
 * columns of a row.
 */
export function referenceRowFields(outputs: unknown): ObjectField[] {
  const list = Array.isArray(outputs) ? outputs : []
  const perRow = list.filter((o) => isPlainObject(o) && /\[\d*\]/.test(String(o.path ?? '')))
  return referenceObjectFields(perRow.length ? perRow : list)
}

// ─── The object's own reference ──────────────────────────────────────────

export interface ObjectReferenceShape {
  request_config: Record<string, unknown>
  inputs: Array<Record<string, unknown>>
  outputs: Array<Record<string, unknown>>
}

/** request_config of an object's own ("Object: …") reference: run the object. */
export function objectReferenceConfig(objectId: string) {
  return { _executor: 'object', method: 'GET', operation: 'query', object_id: objectId }
}

/** Any reference an object made (its own, or one "Generate references" added). */
export function isObjectReference(ref: { request_config?: any } | null | undefined): boolean {
  const config = ref?.request_config
  return Boolean(config?.object_id) || String(config?._executor ?? '').trim() === 'object'
}

/** The object's own reference (not one of the CRUD / per-source references "Generate references" adds). */
export function isObjectQueryReference(ref: { request_config?: any } | null | undefined, objectId?: string): boolean {
  const config = ref?.request_config
  if (!config || config._executor !== 'object' || !config.object_id) return false
  if (objectId && String(config.object_id) !== objectId) return false
  return !config.table_id && !config.source_reference_id && (config.operation === 'query' || config.operation === 'list' || !config.operation)
}

/**
 * Inputs and outputs of the object's own reference. The result is
 * `{ rows, count, first, truncated }`: `rows` for loops and data tables,
 * `first.<alias>.<field>` for single-row lookups (filter_column / filter_value).
 * Each reference source's inputs are offered as `<alias>.<input>`.
 */
export function objectReferenceShape(
  objectId: string,
  sources: ObjectSource[],
  lookup: {
    tables: Map<string, { columns?: unknown }>
    references: Map<string, { inputs?: unknown; outputs?: unknown }>
  },
  rawConfig?: unknown,
): ObjectReferenceShape {
  const config = normalizeObjectConfig(rawConfig)
  const uuid = () => globalThis.crypto.randomUUID()
  const inputs: Array<Record<string, unknown>> = [
    { id: uuid(), name: 'limit', type: 'number', required: false, default_value: String(OBJECT_LIMITS.defaultLimit), location: 'query', description: `Primary rows to read (at most ${OBJECT_LIMITS.maxLimit})` },
    { id: uuid(), name: 'offset', type: 'number', required: false, default_value: '0', location: 'query', description: 'Primary rows to skip' },
    { id: uuid(), name: 'filter_column', type: 'string', required: false, location: 'query', description: 'A field of the primary source to match (optional)' },
    { id: uuid(), name: 'filter_value', type: 'string', required: false, location: 'query', description: 'The value filter_column must equal' },
  ]
  const outputs: Array<Record<string, unknown>> = [
    { id: uuid(), name: 'rows', path: 'rows', type: 'array' },
    { id: uuid(), name: 'count', path: 'count', type: 'number' },
  ]
  const fieldsByAlias = new Map(sources.map((source) => [source.alias, source.sourceType === 'table'
    ? tableObjectFields(lookup.tables.get(String(source.tableId))?.columns)
    : referenceObjectFields(lookup.references.get(String(source.referenceId))?.outputs)]))
  // Flat defaults take only a reference's row fields (not paging fields next to the rows).
  const rowFieldsByAlias = new Map(sources.map((source) => [source.alias, source.sourceType === 'table'
    ? fieldsByAlias.get(source.alias) ?? []
    : referenceRowFields(lookup.references.get(String(source.referenceId))?.outputs)]))
  if (config.shape === 'flat') {
    // Flat rows: one output per column, named as the column (`first.<name>`; reports read the columns by these names).
    for (const c of effectiveObjectColumns(config, sources, rowFieldsByAlias)) {
      const type = c.type ?? rowFieldsByAlias.get(c.alias)?.find((f) => f.key === c.field)?.type ?? 'string'
      outputs.push({ id: uuid(), name: c.name, path: `first.${c.name}`, type })
    }
  }
  for (const source of sources) {
    const fields = fieldsByAlias.get(source.alias) ?? []
    if (config.shape !== 'flat') for (const field of fields) {
      outputs.push({ id: uuid(), name: `${source.alias}.${field.key}`, path: `first.${source.alias}.${field.key}`, type: field.type })
    }
    if (source.sourceType === 'reference') {
      const refInputs = lookup.references.get(String(source.referenceId))?.inputs
      for (const input of Array.isArray(refInputs) ? refInputs : []) {
        if (!isPlainObject(input) || !text(input.name)) continue
        inputs.push({
          id: uuid(), name: `${source.alias}.${text(input.name)}`, type: text(input.type) ?? 'string',
          required: false, location: 'query',
          ...(input.default_value !== undefined && input.default_value !== null && input.default_value !== '' ? { default_value: input.default_value } : {}),
          description: `Input "${text(input.name)}" of the ${source.alias} reference`,
        })
      }
    }
  }
  return { request_config: objectReferenceConfig(objectId), inputs, outputs }
}

// ─── Presentation: objects are references in their own right ─────────────

/** Stored name of the per-tenant internal integration that holds object references (load-bearing: never renamed). */
export const OBJECTS_INTEGRATION = '__objects__'

/** The internal integration that holds object references (hidden from integration lists). */
export function isObjectsIntegration(integration: { name?: string | null; config?: any } | null | undefined): boolean {
  if (!integration) return false
  return integration.name === OBJECTS_INTEGRATION || String(integration.config?._executor ?? '') === 'object'
}

/** Where a reference comes from, for lists and pickers: "Object" for an object's references, else its integration. */
export function referenceSourceLabel(ref: { request_config?: any; integration?: { name?: string | null } | null } | null | undefined): string | undefined {
  if (isObjectReference(ref) || isObjectsIntegration(ref?.integration)) return 'Object'
  return ref?.integration?.name ?? undefined
}

/** A reference's name as shown next to an Object badge ("Object: Customers" → "Customers"). */
export function displayReferenceName(ref: { name?: string | null; request_config?: any } | null | undefined): string {
  const name = String(ref?.name ?? '')
  return isObjectQueryReference(ref) && name.startsWith('Object: ') ? name.slice('Object: '.length) : name
}

/** A reference "Generate references" made for an object (CRUD, per source) — not the object's own. */
export function isGeneratedObjectReference(ref: { request_config?: any } | null | undefined): boolean {
  return isObjectReference(ref) && !isObjectQueryReference(ref)
}

/**
 * Object references in list order: each object's own reference, then the
 * references generated for it (by name), objects by name; generated
 * references whose object's own reference is not in the list come last.
 */
export function orderObjectReferences<T extends { name?: string | null; request_config?: any }>(refs: T[]): T[] {
  const byName = (a: T, b: T) => displayReferenceName(a).localeCompare(displayReferenceName(b))
  const own = refs.filter((r) => isObjectQueryReference(r)).sort(byName)
  const generated = refs.filter((r) => !isObjectQueryReference(r))
  const out: T[] = []
  const placed = new Set<T>()
  for (const ref of own) {
    out.push(ref)
    const objectId = String(ref.request_config?.object_id ?? '')
    for (const g of generated.filter((x) => String(x.request_config?.object_id ?? '') === objectId).sort(byName)) { out.push(g); placed.add(g) }
  }
  out.push(...generated.filter((g) => !placed.has(g)).sort(byName))
  return out
}

// ─── Shape: flat rows and picked columns (integration_objects.config) ─────

export type ObjectShape = 'nested' | 'flat'

/** One output column of a flat object: a field of one source, under its own name. */
export interface ObjectColumn {
  alias: string
  field: string
  name: string
  type?: string
}

/**
 * integration_objects.config (jsonb; `{}` for every object made before R2):
 *  - shape: 'flat' → one key per column (`{ customer_name, order_total }`);
 *    absent / 'nested' → rows nested by source alias (unchanged);
 *  - columns: the flat object's columns, in output order (absent → every
 *    field of every source, see defaultObjectColumns);
 *  - levels: per reference source (by alias), the JSON level its rows come
 *    from — instead of guessing the list in the response.
 */
export interface ObjectConfig {
  /**
   * 2 = created, or saved with shape / columns / levels, by R2 or later: its
   * reference sources also read rows at the level their outputs declare.
   * Absent (objects made before) = the old guess, unless levels are set.
   */
  version?: 2
  shape?: ObjectShape
  columns?: ObjectColumn[]
  levels?: Record<string, string>
}

export const OBJECT_COLUMN_LIMIT = 60
const COLUMN_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const FIELD_RE = /^[A-Za-z0-9_$@ -]{1,100}(\.[A-Za-z0-9_$@ -]{1,100}){0,4}$/
const LEVEL_RE = /^[A-Za-z0-9_$@-]{1,100}(\[\])?(\.[A-Za-z0-9_$@-]{1,100}(\[\])?){0,6}$/
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

export interface ObjectConfigIssue { field: 'shape' | 'columns' | 'levels'; message: string }

/** Every problem with a config for these sources (the builder shows them; the server rejects the first). */
export function objectConfigIssues(raw: unknown, sources: Array<Pick<ObjectSource, 'alias' | 'sourceType'>>): ObjectConfigIssue[] {
  const issues: ObjectConfigIssue[] = []
  if (raw === undefined || raw === null) return issues
  if (!isPlainObject(raw)) return [{ field: 'shape', message: 'The object config must be an object' }]
  const aliases = new Set(sources.map((s) => s.alias))
  if (raw.shape !== undefined && raw.shape !== 'nested' && raw.shape !== 'flat') issues.push({ field: 'shape', message: 'shape must be "nested" or "flat"' })
  if (raw.columns !== undefined && raw.columns !== null) {
    if (!Array.isArray(raw.columns)) issues.push({ field: 'columns', message: 'columns must be a list' })
    else {
      if (raw.columns.length > OBJECT_COLUMN_LIMIT) issues.push({ field: 'columns', message: `An object can have at most ${OBJECT_COLUMN_LIMIT} columns` })
      if (raw.shape !== 'flat' && raw.columns.length) issues.push({ field: 'columns', message: 'Columns apply to flat objects: set shape to "flat"' })
      const names = new Set<string>()
      raw.columns.forEach((c: unknown, i: number) => {
        const col = isPlainObject(c) ? c : {}
        const label = `Column ${i + 1}`
        const alias = text(col.alias)
        const field = text(col.field)
        const name = text(col.name) ?? field
        if (!alias || !aliases.has(alias)) issues.push({ field: 'columns', message: `${label}: there is no source called "${alias ?? ''}"` })
        if (!field || !FIELD_RE.test(field) || field.split('.').some((s) => FORBIDDEN_SEGMENTS.has(s))) issues.push({ field: 'columns', message: `${label}: "${field ?? ''}" is not a field path` })
        if (!name || !COLUMN_NAME_RE.test(name)) issues.push({ field: 'columns', message: `${label}: the name "${name ?? ''}" starts with a letter and uses only letters, digits and _` })
        else if (names.has(name)) issues.push({ field: 'columns', message: `Two columns are called "${name}": names must be unique` })
        if (name) names.add(name)
      })
    }
  }
  if (raw.levels !== undefined && raw.levels !== null) {
    if (!isPlainObject(raw.levels)) issues.push({ field: 'levels', message: 'levels must map a reference source alias to a path' })
    else for (const [alias, path] of Object.entries(raw.levels)) {
      const source = sources.find((s) => s.alias === alias)
      if (!source) issues.push({ field: 'levels', message: `levels: there is no source called "${alias}"` })
      else if (source.sourceType !== 'reference') issues.push({ field: 'levels', message: `levels: "${alias}" is a data table — only reference sources have a level` })
      const p = String(path ?? '')
      if (p && (!LEVEL_RE.test(p) || p.split(/[.[\]]/).some((s) => FORBIDDEN_SEGMENTS.has(s)))) issues.push({ field: 'levels', message: `levels: "${p}" is not a valid path` })
    }
  }
  return issues
}

/** A valid config, cleaned (unknown keys dropped; nested shape keeps no columns). */
export const OBJECT_CONFIG_VERSION = 2 as const

/** Reference sources read rows at the level their outputs declare (R2 objects, or any with levels set); legacy objects keep the guess. */
export function usesDeclaredLevels(config: ObjectConfig): boolean {
  return config.version === OBJECT_CONFIG_VERSION || Boolean(config.levels && Object.keys(config.levels).length)
}

export function normalizeObjectConfig(raw: unknown): ObjectConfig {
  if (!isPlainObject(raw)) return {}
  const out: ObjectConfig = {}
  if (Number(raw.version) >= OBJECT_CONFIG_VERSION) out.version = OBJECT_CONFIG_VERSION
  if (raw.shape === 'flat') {
    out.shape = 'flat'
    if (Array.isArray(raw.columns) && raw.columns.length) {
      out.columns = (raw.columns as Array<Record<string, unknown>>).slice(0, OBJECT_COLUMN_LIMIT).map((c) => ({
        alias: String(c.alias), field: String(c.field), name: String(text(c.name) ?? c.field), ...(text(c.type) ? { type: String(c.type) } : {}),
      }))
    }
  } else if (raw.shape === 'nested') out.shape = 'nested'
  if (isPlainObject(raw.levels)) {
    const levels = Object.fromEntries(Object.entries(raw.levels).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, String(v).trim()]).filter(([, v]) => v))
    if (Object.keys(levels).length) out.levels = levels
  }
  return out
}

export function isFlatObject(config: unknown): boolean {
  return isPlainObject(config) && config.shape === 'flat'
}

/** A unique column name for a field (`name`; taken → `customers_name`, then `_2`). */
function uniqueColumnName(alias: string, field: string, taken: Set<string>): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(\d)/, '_$1').slice(0, 60) || 'value'
  let name = clean(field.split('.').pop() ?? field)
  if (taken.has(name)) name = clean(`${alias}_${field}`)
  const base = name
  let n = 2
  while (taken.has(name)) name = `${base.slice(0, 58)}_${n++}`
  return name
}

/**
 * Default columns of a flat object: every field of the primary, then the
 * fields of each joined source except the one it joins on (it equals the
 * field above); a name taken by an earlier column becomes `<alias>_<field>`.
 */
export function defaultObjectColumns(sources: ObjectSource[], fieldsByAlias: Map<string, ObjectField[]> | Record<string, ObjectField[]>): ObjectColumn[] {
  const get = (alias: string) => (fieldsByAlias instanceof Map ? fieldsByAlias.get(alias) : fieldsByAlias[alias]) ?? []
  const taken = new Set<string>()
  const out: ObjectColumn[] = []
  for (const source of orderObjectSources(sources)) {
    for (const f of get(source.alias)) {
      if (out.length >= OBJECT_COLUMN_LIMIT) return out
      if (!source.isPrimary && f.key === source.joinOnLocal) continue
      const name = uniqueColumnName(source.alias, f.key, taken)
      taken.add(name)
      out.push({ alias: source.alias, field: f.key, name, ...(f.type ? { type: f.type } : {}) })
    }
  }
  return out
}

/** A nested row (`{ customers: {…}, orders: {…} }`) as a flat one: each column from its source's field (null when missing). */
export function flattenObjectRow(row: Record<string, Record<string, unknown> | null>, columns: ObjectColumn[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const c of columns) {
    const record = row?.[c.alias]
    const v = record ? objectFieldValue(record, c.field) : undefined
    out[c.name] = v === undefined ? null : v
  }
  return out
}

/** The columns a flat object returns: its stored ones, else the defaults for its sources. */
export function effectiveObjectColumns(config: ObjectConfig, sources: ObjectSource[], fieldsByAlias: Map<string, ObjectField[]>): ObjectColumn[] {
  return config.columns?.length ? config.columns : defaultObjectColumns(sources, fieldsByAlias)
}

/**
 * The list level of a reference's rows from its declared outputs: outputs
 * like `items[].name` / `data.items[0].id` put the rows at `items` /
 * `data.items` (all must agree); `[].col` = the response is the list.
 * Null when the outputs do not say.
 */
export function referenceOutputsLevel(outputs: unknown): string | null {
  const list = Array.isArray(outputs) ? outputs : []
  const levels = new Set<string>()
  for (const o of list) {
    if (!isPlainObject(o)) continue
    const p = String(o.path ?? '').trim()
    const m = p.match(/^(.*?)\[\d*\]\./)
    if (m) levels.add(m[1].replace(/^\$\.?/, ''))
  }
  return levels.size === 1 ? [...levels][0] : null
}

/** Value at a dotted path in a record (an own key containing dots wins). */
export function objectFieldValue(record: unknown, path: string): unknown {
  if (record === null || typeof record !== 'object') return undefined
  if (Object.prototype.hasOwnProperty.call(record, path)) return (record as Record<string, unknown>)[path]
  let cursor: unknown = record
  for (const segment of path.split('.')) {
    if (FORBIDDEN_SEGMENTS.has(segment) || cursor === null || typeof cursor !== 'object') return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

// ─── Builder helpers ─────────────────────────────────────────────────────

/** An alias from a source's name ("Customer Orders" → "customer_orders"), unique among `taken`. */
export function aliasFromName(name: string, taken: readonly string[]): string {
  let base = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, OBJECT_LIMITS.aliasMax - 3)
  if (!base || !/^[a-z_]/.test(base)) base = `s_${base}`.replace(/_+$/, '') || 'source'
  let alias = base
  let n = 2
  while (taken.includes(alias)) alias = `${base}_${n++}`
  return alias
}

/**
 * Join fields to suggest between a joined source and the source it joins to:
 * the same field name (not id / created_at), else `<target>_id` ↔ `id`
 * (orders.customer_id = customers.id), else `<local>_id` on the target.
 */
export function suggestJoinFields(local: ObjectField[], target: ObjectField[], targetAlias: string, localAlias = ''): { local: string; foreign: string } | null {
  const lk = new Set(local.map((f) => f.key))
  const tk = new Set(target.map((f) => f.key))
  const same = local.find((f) => tk.has(f.key) && f.key !== 'id' && f.key !== 'created_at')
  if (same) return { local: same.key, foreign: same.key }
  const singular = (s: string) => s.replace(/ies$/, 'y').replace(/s$/, '')
  const tFk = `${singular(targetAlias)}_id`
  if (lk.has(tFk) && tk.has('id')) return { local: tFk, foreign: 'id' }
  const lFk = `${singular(localAlias)}_id`
  if (localAlias && tk.has(lFk) && lk.has('id')) return { local: 'id', foreign: lFk }
  return null
}
