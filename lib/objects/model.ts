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
 * Rows come back nested by alias: `{ customers: {...}, orders: {...} }`.
 */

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
): ObjectReferenceShape {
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
  for (const source of sources) {
    const fields = source.sourceType === 'table'
      ? tableObjectFields(lookup.tables.get(String(source.tableId))?.columns)
      : referenceObjectFields(lookup.references.get(String(source.referenceId))?.outputs)
    for (const field of fields) {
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
