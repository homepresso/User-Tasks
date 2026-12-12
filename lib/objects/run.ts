/**
 * Run a composite object: read the primary source, then each joined source,
 * and join the rows in memory (lib/objects/model has the source model).
 *
 * Used by the object's own reference at runtime (lib/reference-executor:
 * workflows, agents, forms, reports, MCP and REST reference execution) and
 * by the Test action (lib/services/objects.testObject: integrations view,
 * POST /api/v1/objects/{id}/test, MCP objects_test, `usertasks objects test`).
 *
 * Data table rows are read with the caller's client, scoped to the tenant
 * (and to RLS when it is a session client). Reference sources run through
 * `runReference` — the reference executor with the caller's identity, egress
 * guard and call log — so this module never imports the executor.
 *
 * Bounded: `limit` primary rows (at most OBJECT_LIMITS.maxLimit); a joined
 * table is read only for the join values the rows above carry (left / inner
 * joins) or up to OBJECT_LIMITS.maxJoinedRows (right / full / cross);
 * the joined result stops at OBJECT_LIMITS.maxResultRows. Anything cut is
 * reported in `warnings` and `truncated`.
 */

import { getCellValue } from '@/lib/data-table-cells'
import { valueAtPath } from '@/lib/response-schema'
import { collectionAt } from '@/lib/response-collections'
import { isPlainObject } from '@/lib/utils/guards'
import {
  OBJECT_LIMITS,
  effectiveObjectColumns,
  flattenObjectRow,
  normalizeObjectConfig,
  orderObjectSources,
  referenceOutputsLevel,
  referenceRowFields,
  usesDeclaredLevels,
  tableObjectFields,
  type ObjectField,
  type ObjectSource,
} from './model'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows and a client of any schema */

export type ObjectRecord = Record<string, unknown>
export type ObjectRow = Record<string, ObjectRecord | null>

export interface ObjectRunReferenceResult {
  status?: number
  data: unknown
  error_message?: string
}

export interface ObjectRunOptions {
  db: any
  tenantId: string
  /** A saved object (its sources are read from the database)… */
  objectId?: string
  /** …or an unsaved source list (validated by the caller). */
  sources?: unknown[]
  /**
   * limit, offset, filter_column, filter_value; reference source inputs as
   * `{ <alias>: { <input>: value } }` or `'<alias>.<input>': value`.
   */
  inputs?: Record<string, unknown>
  runReference: (referenceId: string, inputs: Record<string, unknown>) => Promise<ObjectRunReferenceResult>
  /** The object's config (shape, columns, levels) for unsaved sources; a saved object's is read with it. */
  config?: unknown
}

export interface ObjectRunSourceReport {
  alias: string
  source_type: 'table' | 'reference'
  /** The data table's or the reference's name. */
  name: string | null
  is_primary: boolean
  join_type: string | null
  /** Field keys in this source's records (declared first, then any others the rows carried). */
  fields: string[]
  /** Records read from the source. */
  rows: number
  ms: number
  error?: string
}

export interface ObjectRunResult {
  /** Nested by source alias, or flat (one key per column) for a flat object. */
  rows: Array<Record<string, unknown>>
  /** 'flat' when the rows are flat. */
  shape?: 'flat' | 'nested'
  count: number
  truncated: boolean
  warnings: string[]
  errors: Array<{ alias: string; message: string }>
  sources: ObjectRunSourceReport[]
  timing: { total_ms: number }
}

/** A data table column key safe to use in a `data->>key` filter. */
const FILTER_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9 _-]{0,63}$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Rows per request (PostgREST / pg-query cap reads at 1000 by default). */
const PAGE = 1000
/** Join values per `in` filter. */
const IN_CHUNK = 100
const LIST_KEYS = ['rows', 'data', 'items', 'results', 'records', 'value', 'list', 'entries']

class ObjectSourceError extends Error {}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value)
  if (value === undefined || value === null || value === '' || !Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

/** The comparable form of a join value ('' / null / undefined never match). */
export function joinKey(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'object') return JSON.stringify(value)
  const s = String(value).trim()
  return s === '' ? null : s
}

/** A field of one record: a key that contains dots wins, else a path walk. */
export function fieldValue(record: ObjectRecord | null | undefined, field: string): unknown {
  if (!record) return undefined
  return valueAtPath(record, field)
}

/**
 * The rows of a reference result. With a level (the object's chosen level
 * for this source, or the one the reference's outputs declare) the rows are
 * read there; otherwise: the list itself, a well-known list field, the first
 * list of objects, else the one object.
 */
export function referenceRows(data: unknown, level?: string | null): ObjectRecord[] {
  const asRecords = (list: unknown[]) => list.map((item) => (isPlainObject(item) ? item : { value: item }))
  if (data === undefined || data === null) return []
  if (Array.isArray(data)) return asRecords(data)
  if (level) return asRecords(collectionAt(data, level))
  if (!isPlainObject(data)) return [{ value: data }]
  for (const key of LIST_KEYS) if (Array.isArray(data[key])) return asRecords(data[key] as unknown[])
  for (const key of LIST_KEYS) {
    const inner = data[key]
    if (isPlainObject(inner)) for (const k of LIST_KEYS) if (Array.isArray(inner[k])) return asRecords(inner[k] as unknown[])
  }
  const firstList = Object.values(data).find((value) => Array.isArray(value) && value.some(isPlainObject))
  if (firstList) return asRecords(firstList as unknown[])
  return [data]
}

/** A data table row as an object record: id, the columns by key (legacy name-keyed cells too), created_at. */
function tableRecord(row: any, columns: any[]): ObjectRecord {
  const data = isPlainObject(row?.data) ? row.data : {}
  const record: ObjectRecord = { id: row?.id }
  const usable = columns.filter((column) => isPlainObject(column) && (column.key || column.name))
  if (usable.length) {
    for (const column of usable) {
      const key = String(column.key ?? column.name)
      if (key === 'id' || key === 'created_at') continue
      record[key] = getCellValue(data, { key: column.key, name: String(column.name ?? column.key) }) ?? null
    }
  } else {
    for (const [key, value] of Object.entries(data)) if (key !== 'id') record[key] = value
  }
  record.created_at = row?.created_at ?? null
  return record
}

/** Reference source inputs from `{ alias: {...} }` and `'alias.input'` keys. */
function referenceInputs(inputs: Record<string, unknown>, alias: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const nested = inputs[alias]
  if (isPlainObject(nested)) Object.assign(out, nested)
  const prefix = `${alias}.`
  for (const [key, value] of Object.entries(inputs)) {
    if (key.startsWith(prefix) && key.length > prefix.length && !(key.slice(prefix.length) in out)) out[key.slice(prefix.length)] = value
  }
  return out
}

/** Read up to `cap` rows, a page at a time. `build` returns a fresh query each call. */
async function readPaged(build: () => any, cap: number, offset = 0): Promise<{ rows: any[]; more: boolean }> {
  const rows: any[] = []
  let from = offset
  while (rows.length < cap) {
    const size = Math.min(PAGE, cap - rows.length)
    const { data, error } = await build().range(from, from + size - 1)
    if (error) throw new ObjectSourceError(error.message ?? 'Could not read the data table')
    const page = (data ?? []) as any[]
    rows.push(...page)
    if (page.length < size) return { rows, more: false }
    from += size
  }
  // One more row tells whether the cap cut anything.
  const { data } = await build().range(from, from)
  return { rows, more: Boolean(data?.length) }
}

export async function runObject(options: ObjectRunOptions): Promise<ObjectRunResult> {
  const started = Date.now()
  const { db, tenantId } = options
  const inputs = isPlainObject(options.inputs) ? options.inputs : {}
  const warnings: string[] = []
  const errors: Array<{ alias: string; message: string }> = []
  const reports: ObjectRunSourceReport[] = []
  let truncated = false

  // ── Sources ────────────────────────────────────────────────────────────
  let sources: ObjectSource[]
  let rawConfig: unknown = options.config
  if (options.sources) {
    sources = orderObjectSources(options.sources)
  } else {
    if (!options.objectId) throw new Error('Object id or sources are required')
    const { data: object, error: objectError } = await db.from('integration_objects').select('id, config')
      .eq('id', options.objectId).eq('tenant_id', tenantId).maybeSingle()
    if (objectError) throw new Error(objectError.message)
    if (!object) throw new Error('Object not found')
    if (rawConfig === undefined) rawConfig = (object as any).config
    const { data: rows, error } = await db.from('integration_object_sources').select('*')
      .eq('object_id', options.objectId).order('sort_order')
    if (error) throw new Error(error.message)
    sources = orderObjectSources((rows ?? []) as unknown[])
  }
  if (!sources.length || !sources[0].isPrimary) throw new Error('The object has no primary source')
  const config = normalizeObjectConfig(rawConfig)

  const tableIds = [...new Set(sources.filter((s) => s.sourceType === 'table' && s.tableId).map((s) => s.tableId as string))]
  const referenceIds = [...new Set(sources.filter((s) => s.sourceType === 'reference' && s.referenceId).map((s) => s.referenceId as string))]
  const [{ data: tableRows }, { data: referenceRowsMeta }] = await Promise.all([
    tableIds.length ? db.from('custom_tables').select('id, name, columns').eq('tenant_id', tenantId).in('id', tableIds) : Promise.resolve({ data: [] }),
    referenceIds.length ? db.from('integration_references').select('id, name, outputs').eq('tenant_id', tenantId).in('id', referenceIds) : Promise.resolve({ data: [] }),
  ])
  const tables = new Map<string, any>(((tableRows ?? []) as any[]).map((t) => [t.id, t]))
  const references = new Map<string, any>(((referenceRowsMeta ?? []) as any[]).map((r) => [r.id, r]))

  const declaredFields = (source: ObjectSource): string[] => source.sourceType === 'table'
    ? tableObjectFields(tables.get(String(source.tableId))?.columns).map((f) => f.key)
    : referenceRowFields(references.get(String(source.referenceId))?.outputs).map((f) => f.key)

  const report = (source: ObjectSource, records: ObjectRecord[], ms: number, error?: string) => {
    const fields = declaredFields(source)
    const known = new Set(fields)
    for (const record of records.slice(0, 50)) for (const key of Object.keys(record)) if (!known.has(key)) { known.add(key); fields.push(key) }
    reports.push({
      alias: source.alias,
      source_type: source.sourceType,
      name: source.sourceType === 'table' ? tables.get(String(source.tableId))?.name ?? null : references.get(String(source.referenceId))?.name ?? null,
      is_primary: source.isPrimary,
      join_type: source.isPrimary ? null : source.joinType ?? 'left',
      fields,
      rows: records.length,
      ms,
      ...(error ? { error } : {}),
    })
    if (error) errors.push({ alias: source.alias, message: error })
  }

  const runReferenceSource = async (source: ObjectSource): Promise<ObjectRecord[]> => {
    if (!references.has(String(source.referenceId))) throw new ObjectSourceError('Reference not found (it may have been deleted)')
    const result = await options.runReference(String(source.referenceId), referenceInputs(inputs, source.alias))
    const status = result.status ?? 200
    if (status >= 400) throw new ObjectSourceError(`The reference returned ${status}${result.error_message ? `: ${result.error_message}` : ''}`)
    // The level chosen on the object wins; else (R2 objects only) the one the reference's outputs
    // declare, when it holds rows; else the guess — what objects made before R2 always do.
    const chosen = config.levels?.[source.alias]
    if (chosen) return referenceRows(result.data, chosen)
    const declared = usesDeclaredLevels(config) ? referenceOutputsLevel(references.get(String(source.referenceId))?.outputs) : null
    const atDeclared = declared ? referenceRows(result.data, declared) : []
    return atDeclared.length ? atDeclared : referenceRows(result.data)
  }

  const tableQuery = (tableId: string) => () => db.from('custom_table_rows').select('id, data, created_at')
    .eq('tenant_id', tenantId).eq('table_id', tableId).order('created_at', { ascending: false }).order('id', { ascending: true })

  // ── Primary ────────────────────────────────────────────────────────────
  const primary = sources[0]
  const limit = clampInt(inputs.limit, OBJECT_LIMITS.defaultLimit, 1, OBJECT_LIMITS.maxLimit)
  const offset = clampInt(inputs.offset, 0, 0, 1_000_000)
  const filterColumn = typeof inputs.filter_column === 'string' ? inputs.filter_column.trim() : ''
  const filterValue = inputs.filter_value
  const filtering = Boolean(filterColumn) && filterValue !== undefined && filterValue !== null && filterValue !== ''

  let primaryRecords: ObjectRecord[] = []
  const primaryStarted = Date.now()
  try {
    if (primary.sourceType === 'table') {
      const table = tables.get(String(primary.tableId))
      if (!table) throw new ObjectSourceError('Data table not found (it may have been deleted)')
      const columns = Array.isArray(table.columns) ? table.columns : []
      let build = tableQuery(table.id)
      if (filtering) {
        const fields = tableObjectFields(columns).map((f) => f.key)
        if (!fields.includes(filterColumn)) throw new ObjectSourceError(`filter_column "${filterColumn}" is not a field of ${table.name ?? primary.alias} (fields: ${fields.join(', ')})`)
        const value = String(filterValue)
        const base = build
        if (filterColumn === 'id') {
          build = () => base().eq('id', UUID_RE.test(value) ? value : '00000000-0000-0000-0000-000000000000')
        } else if (filterColumn === 'created_at') {
          build = () => base().eq('created_at', value)
        } else if (FILTER_KEY_RE.test(filterColumn)) {
          build = () => base().filter(`data->>${filterColumn}`, 'eq', value)
        } else {
          throw new ObjectSourceError(`filter_column "${filterColumn}" cannot be filtered on`)
        }
      }
      const { rows, more } = await readPaged(build, limit, offset)
      if (more) warnings.push(`${primary.alias}: showing ${limit} rows from row ${offset + 1}; more rows match (raise limit or use offset)`)
      primaryRecords = rows.map((row) => tableRecord(row, columns))
    } else {
      let records = await runReferenceSource(primary)
      if (filtering) {
        const wanted = joinKey(filterValue)
        records = records.filter((record) => joinKey(fieldValue(record, filterColumn)) === wanted)
      }
      if (records.length > offset + limit) warnings.push(`${primary.alias}: showing ${limit} of ${records.length} rows (raise limit or use offset)`)
      primaryRecords = records.slice(offset, offset + limit)
    }
    report(primary, primaryRecords, Date.now() - primaryStarted)
  } catch (error: any) {
    report(primary, [], Date.now() - primaryStarted, error?.message ?? String(error))
    return { rows: [], count: 0, truncated, warnings, errors, sources: reports, timing: { total_ms: Date.now() - started } }
  }

  let working: ObjectRow[] = primaryRecords.map((record) => ({ [primary.alias]: record }))
  const aliasesSoFar = [primary.alias]

  // ── Joined sources ─────────────────────────────────────────────────────
  for (const source of sources.slice(1)) {
    const joinType = source.joinType ?? 'left'
    const local = source.joinOnLocal ?? ''
    const foreign = source.joinOnForeign ?? ''
    const target = source.joinToAlias ?? ''
    const sourceStarted = Date.now()
    let records: ObjectRecord[] = []
    let failed: string | undefined
    try {
      if (source.sourceType === 'table') {
        const table = tables.get(String(source.tableId))
        if (!table) throw new ObjectSourceError('Data table not found (it may have been deleted)')
        const columns = Array.isArray(table.columns) ? table.columns : []
        const base = tableQuery(table.id)
        // Left / inner joins only need the rows that can match a row above.
        const keyed = (joinType === 'left' || joinType === 'inner') && local && (local === 'id' || FILTER_KEY_RE.test(local)) && local !== 'created_at'
        if (keyed) {
          let values = [...new Set(working.map((row) => joinKey(fieldValue(row[target], foreign))).filter((v): v is string => v !== null))]
          if (local === 'id') values = values.filter((v) => UUID_RE.test(v))
          const column = local === 'id' ? 'id' : `data->>${local}`
          for (let i = 0; i < values.length && records.length < OBJECT_LIMITS.maxJoinedRows; i += IN_CHUNK) {
            const chunk = values.slice(i, i + IN_CHUNK)
            const { rows, more } = await readPaged(() => base().in(column, chunk), OBJECT_LIMITS.maxJoinedRows - records.length)
            records.push(...rows.map((row) => tableRecord(row, columns)))
            if (more) { truncated = true; warnings.push(`${source.alias}: read the first ${OBJECT_LIMITS.maxJoinedRows} matching rows only`); break }
          }
        } else {
          const { rows, more } = await readPaged(base, OBJECT_LIMITS.maxJoinedRows)
          records = rows.map((row) => tableRecord(row, columns))
          if (more) { truncated = true; warnings.push(`${source.alias}: read the first ${OBJECT_LIMITS.maxJoinedRows} rows of the table only; the join may miss rows`) }
        }
      } else {
        records = await runReferenceSource(source)
        if (records.length > OBJECT_LIMITS.maxJoinedRows) {
          truncated = true
          warnings.push(`${source.alias}: used the first ${OBJECT_LIMITS.maxJoinedRows} of ${records.length} rows`)
          records = records.slice(0, OBJECT_LIMITS.maxJoinedRows)
        }
      }
    } catch (error: any) {
      failed = error?.message ?? String(error)
      records = []
    }
    report(source, records, Date.now() - sourceStarted, failed)

    // Index this source's records by their join field.
    const index = new Map<string, number[]>()
    if (joinType !== 'cross') {
      records.forEach((record, i) => {
        const key = joinKey(fieldValue(record, local))
        if (key === null) return
        const list = index.get(key)
        if (list) list.push(i); else index.set(key, [i])
      })
    }
    const used = new Set<number>()
    const next: ObjectRow[] = []
    const push = (row: ObjectRow) => {
      if (next.length >= OBJECT_LIMITS.maxResultRows) { truncated = true; return false }
      next.push(row)
      return true
    }
    outer: for (const row of working) {
      const key = joinType === 'cross' ? null : joinKey(fieldValue(row[target], foreign))
      const matches = joinType === 'cross' ? records.map((_, i) => i) : key === null ? [] : index.get(key) ?? []
      if (matches.length) {
        for (const i of matches) {
          used.add(i)
          if (!push({ ...row, [source.alias]: records[i] })) break outer
        }
      } else if (joinType === 'left' || joinType === 'full') {
        if (!push({ ...row, [source.alias]: null })) break
      }
    }
    if (joinType === 'right' || joinType === 'full') {
      const empty = Object.fromEntries(aliasesSoFar.map((alias) => [alias, null])) as ObjectRow
      records.forEach((record, i) => { if (!used.has(i)) push({ ...empty, [source.alias]: record }) })
    }
    working = next
    aliasesSoFar.push(source.alias)
  }
  if (working.length >= OBJECT_LIMITS.maxResultRows) warnings.push(`Stopped at ${OBJECT_LIMITS.maxResultRows} rows after joining`)

  if (config.shape === 'flat') {
    // Flat rows: each picked column from its source (defaults: every field, the join keys once).
    const fieldsByAlias = new Map<string, ObjectField[]>(reports.map((r) => [r.alias, r.fields.map((key) => ({ key, label: key, type: 'string' }))]))
    const columns = effectiveObjectColumns(config, sources, fieldsByAlias)
    const flat = working.map((row) => flattenObjectRow(row, columns))
    return { rows: flat, shape: 'flat', count: flat.length, truncated, warnings, errors, sources: reports, timing: { total_ms: Date.now() - started } }
  }
  return { rows: working, count: working.length, truncated, warnings, errors, sources: reports, timing: { total_ms: Date.now() - started } }
}

/** What the object's own reference returns to workflows, agents, forms and reports. */
export function objectReferenceData(result: ObjectRunResult) {
  return { rows: result.rows, count: result.count, first: result.rows[0] ?? null, truncated: result.truncated }
}
