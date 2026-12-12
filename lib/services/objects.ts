/**
 * Composite objects: joins over data tables and/or references, each with its
 * own callable reference ("Object: <name>") under the tenant's internal
 * `__objects__` integration, which runs the object (lib/objects/run).
 * Shared by the integrations view (app/actions/integration-objects),
 * /api/v1/objects, the MCP objects_* tools and the CLI. An update accepts
 * what getObject returns (snake_case source rows; ids, timestamps and
 * references are ignored). The source model and its validation live in
 * lib/objects/model, so the builder shows the same messages.
 */

import { executeReference as runReference } from '@/lib/reference-executor'
import { EgressBlockedError } from '@/lib/egress-guard'
import {
  isObjectQueryReference,
  isObjectReference,
  OBJECT_CONFIG_VERSION,
  normalizeObjectConfig,
  objectConfigIssues,
  objectSourceIssues,
  objectSourceRows,
  orderObjectSources,
  type ObjectColumn,
  type ObjectConfig,
  type ObjectShape,
  type ObjectSource,
} from '@/lib/objects/model'
import { runObject } from '@/lib/objects/run'
import { loadObjectReferenceShape } from '@/lib/objects/shape'
import { requireAny, requirePerm, ServiceError, type ServiceContext } from './context'
import { applyPage, audit, dbError, syncChange, type Page } from './_shared'
import { bypassesGrants, deniedObjectIds } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- object/source rows are untyped tables */

export const OBJECTS_INTEGRATION_NAME = '__objects__'

export interface ObjectSourceInput {
  sourceType?: 'table' | 'reference'
  source_type?: 'table' | 'reference'
  tableId?: string | null
  table_id?: string | null
  referenceId?: string | null
  reference_id?: string | null
  alias: string
  isPrimary?: boolean
  is_primary?: boolean
  joinType?: string | null
  join_type?: string | null
  joinOnLocal?: string | null
  join_on_local?: string | null
  joinOnForeign?: string | null
  join_on_foreign?: string | null
  joinToAlias?: string | null
  join_to_alias?: string | null
}

/** Validate (lib/objects/model) and order the sources: primary first. Rejects with every problem in `details`. */
function validateSources(raw: unknown): ObjectSource[] {
  const issues = objectSourceIssues(raw)
  if (issues.length) throw ServiceError.validation(issues[0].message, { issues })
  return orderObjectSources(raw as unknown[])
}

/**
 * Every table/reference a source points at must belong to the tenant, and a
 * reference source may not be an object's reference (objects don't nest).
 */
async function assertSourcesOwned(ctx: ServiceContext, sources: ObjectSource[]) {
  const tableIds = [...new Set(sources.filter((s) => s.sourceType === 'table').map((s) => s.tableId!))]
  const referenceIds = [...new Set(sources.filter((s) => s.sourceType === 'reference').map((s) => s.referenceId!))]
  if (tableIds.length) {
    const { data, error } = await ctx.supabase.from('custom_tables').select('id').eq('tenant_id', ctx.tenantId).in('id', tableIds)
    if (error) throw dbError(error)
    const found = new Set((data ?? []).map((row: any) => row.id))
    const missing = tableIds.filter((id) => !found.has(id))
    if (missing.length) throw ServiceError.validation(`Data table not found: ${missing.join(', ')}`)
  }
  if (referenceIds.length) {
    const { data, error } = await ctx.supabase.from('integration_references').select('id, name, request_config').eq('tenant_id', ctx.tenantId).in('id', referenceIds)
    if (error) throw dbError(error)
    const found = new Map((data ?? []).map((row: any) => [row.id, row]))
    const missing = referenceIds.filter((id) => !found.has(id))
    if (missing.length) throw ServiceError.validation(`Reference not found: ${missing.join(', ')}`)
    const nested = referenceIds.map((id) => found.get(id)).find((row: any) => isObjectReference(row))
    if (nested) throw ServiceError.validation(`"${(nested as any).name}" belongs to an object: use its sources directly (objects cannot be nested)`)
  }
  // Object grants: building or testing over a restricted table / integration needs a grant on it (as reading it would).
  const rows = sources.map((src) => ({ source_type: src.sourceType, table_id: src.tableId ?? null, reference_id: src.referenceId ?? null }))
  if (!(await trimObjectsBySourceGrants(ctx, [{ sources: rows }])).length) {
    throw ServiceError.forbidden('Forbidden: a source of this object is restricted, and you don\'t have a grant to use it. Ask an owner or admin.')
  }
}

/** Inputs / outputs / request_config of the object's own reference, for these sources and config. */
function referenceShape(ctx: ServiceContext, objectId: string, sources: ObjectSource[], config: ObjectConfig) {
  return loadObjectReferenceShape(ctx.supabase, ctx.tenantId, objectId, sources, config)
}

/** Shape / columns / levels as callers send them (all optional; additive to config). */
export interface ObjectShapeInput {
  shape?: ObjectShape | null
  /** `name` defaults to the field. */
  columns?: Array<Omit<ObjectColumn, 'name'> & { name?: string }> | null
  levels?: Record<string, string> | null
}

/**
 * The config to store: the existing one with the caller's shape / columns /
 * levels applied (omitted = kept; null = cleared). Switching to nested drops
 * the columns. Validated against the sources.
 */
function mergeObjectConfig(existing: unknown, input: ObjectShapeInput, sources: ObjectSource[], options: { stamp?: boolean } = {}): ObjectConfig {
  const base = normalizeObjectConfig(existing)
  const next: Record<string, unknown> = { ...base }
  // Created, or saved with shape / columns / levels, by this release: reads declared levels (usesDeclaredLevels).
  if (options.stamp) next.version = OBJECT_CONFIG_VERSION
  if (input.shape !== undefined) { if (input.shape === null) delete next.shape; else next.shape = input.shape }
  if (input.columns !== undefined) { if (input.columns === null || !input.columns.length) delete next.columns; else next.columns = input.columns }
  if (input.levels !== undefined) { if (input.levels === null || !Object.keys(input.levels).length) delete next.levels; else next.levels = input.levels }
  if (next.shape !== 'flat') delete next.columns
  const issues = objectConfigIssues(next, sources)
  if (issues.length) throw ServiceError.validation(issues[0].message, { issues })
  // Levels of sources that are gone are dropped.
  const config = normalizeObjectConfig(next)
  if (config.levels) {
    const aliases = new Set(sources.filter((s) => s.sourceType === 'reference').map((s) => s.alias))
    config.levels = Object.fromEntries(Object.entries(config.levels).filter(([a]) => aliases.has(a)))
    if (!Object.keys(config.levels).length) delete config.levels
  }
  return config
}

async function getObjectsIntegrationId(ctx: ServiceContext): Promise<string> {
  const { data: existing, error: existingError } = await ctx.supabase.from('integrations')
    .select('id').eq('tenant_id', ctx.tenantId).eq('name', OBJECTS_INTEGRATION_NAME).maybeSingle()
  if (existingError) throw dbError(existingError)
  if (existing?.id) return existing.id

  const { data: created, error: createError } = await ctx.supabase.from('integrations').insert({
    tenant_id: ctx.tenantId,
    name: OBJECTS_INTEGRATION_NAME,
    type: 'rest_api',
    config: { base_url: 'internal://objects', _executor: 'object' },
    is_active: true,
  }).select('id').single()
  if (createError || !created?.id) throw dbError(createError, 'Failed to create objects integration')
  return created.id
}

async function loadOwned(ctx: ServiceContext, objectId: string) {
  const { data, error } = await ctx.supabase.from('integration_objects')
    .select('*').eq('id', objectId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Object not found')
  // Object grants: an object over a restricted source is not found for people outside its grants
  // (as in lists) — get, update, delete, generate references and test all load it here.
  if (!bypassesGrants(ctx)) {
    const { data: sources, error: sourceError } = await ctx.supabase.from('integration_object_sources').select('source_type, table_id, reference_id').eq('object_id', objectId)
    if (sourceError) throw dbError(sourceError)
    if (!(await trimObjectsBySourceGrants(ctx, [{ sources: (sources ?? []) as any[] }])).length) throw ServiceError.notFound('Object not found')
  }
  return data as any
}

export async function listObjects(ctx: ServiceContext, page: Page) {
  requirePerm(ctx, 'integrations.view')
  const { data: objects, count, error } = await applyPage(
    ctx.supabase.from('integration_objects')
      .select('*', { count: 'exact' })
      .eq('tenant_id', ctx.tenantId)
      .order('created_at', { ascending: false }),
    page,
  )
  if (error) throw dbError(error)
  if (!objects?.length) return { objects: [] as any[], total: count ?? 0 }

  const { data: sources, error: sourcesError } = await ctx.supabase.from('integration_object_sources')
    .select('*').in('object_id', objects.map((obj: any) => obj.id)).order('sort_order')
  if (sourcesError) throw dbError(sourcesError)
  const listed = objects.map((obj: any) => ({ ...obj, sources: (sources ?? []).filter((source: any) => source.object_id === obj.id) }))
  const visible = await trimObjectsBySourceGrants(ctx, listed)
  return {
    objects: visible,
    total: Math.max(0, (count ?? objects.length) - (listed.length - visible.length)),
  }
}

/**
 * Security trimming (object grants): an object built over a restricted table
 * or a reference of a restricted integration the caller holds no View grant
 * on is left out of lists (it would expose that source).
 */
async function trimObjectsBySourceGrants<T extends { sources: any[] }>(ctx: ServiceContext, objects: T[]): Promise<T[]> {
  if (!objects.length || bypassesGrants(ctx)) return objects
  const [hiddenTables, hiddenIntegrations] = await Promise.all([deniedObjectIds(ctx, 'data_table'), deniedObjectIds(ctx, 'integration')])
  if (!hiddenTables.size && !hiddenIntegrations.size) return objects
  const refIds = [...new Set(objects.flatMap((o) => o.sources.filter((s: any) => s.source_type === 'reference' && s.reference_id).map((s: any) => String(s.reference_id))))]
  const integrationOf = new Map<string, string>()
  if (refIds.length && hiddenIntegrations.size) {
    const { data, error } = await ctx.supabase.from('integration_references').select('id, integration_id').eq('tenant_id', ctx.tenantId).in('id', refIds)
    if (error) throw dbError(error)
    for (const r of (data ?? []) as any[]) integrationOf.set(String(r.id), String(r.integration_id))
  }
  return objects.filter((o) => !o.sources.some((s: any) => (s.source_type === 'table' && hiddenTables.has(String(s.table_id)))
    || (s.source_type === 'reference' && hiddenIntegrations.has(integrationOf.get(String(s.reference_id)) ?? ''))))
}

export async function getObject(ctx: ServiceContext, objectId: string) {
  requirePerm(ctx, 'integrations.view')
  const objectRow = await loadOwned(ctx, objectId)
  const [{ data: sources }, { data: references }] = await Promise.all([
    ctx.supabase.from('integration_object_sources').select('*').eq('object_id', objectId).order('sort_order'),
    ctx.supabase.from('integration_references')
      .select('id, name, description, request_config, inputs, outputs')
      .eq('tenant_id', ctx.tenantId)
      .filter('request_config->>object_id', 'eq', objectId),
  ])
  return { ...objectRow, sources: sources ?? [], references: references ?? [] }
}

/** The object's own reference ("Object: <name>"), if it still exists. */
async function findQueryReference(ctx: ServiceContext, objectId: string) {
  const { data, error } = await ctx.supabase.from('integration_references')
    .select('id, name, request_config').eq('tenant_id', ctx.tenantId).filter('request_config->>object_id', 'eq', objectId)
  if (error) throw dbError(error)
  const all = (data ?? []) as any[]
  return { all, query: all.find((ref) => isObjectQueryReference(ref, objectId)) ?? null }
}

/** Create or refresh the object's own reference (keeping its id, so workflows that call it keep working). */
async function writeQueryReference(ctx: ServiceContext, objectId: string, name: string, description: string | null, sources: ObjectSource[], config: ObjectConfig) {
  const shape = await referenceShape(ctx, objectId, sources, config)
  const fields = { name: `Object: ${name}`, description: description ?? `Composite object ${name}`, ...shape }
  const { query } = await findQueryReference(ctx, objectId)
  if (query) {
    const { data, error } = await ctx.supabase.from('integration_references').update(fields)
      .eq('id', query.id).eq('tenant_id', ctx.tenantId).select('id, name').single()
    if (error) throw dbError(error)
    return data as { id: string; name: string }
  }
  const integrationId = await getObjectsIntegrationId(ctx)
  const { data, error } = await ctx.supabase.from('integration_references')
    .insert({ tenant_id: ctx.tenantId, integration_id: integrationId, ...fields }).select('id, name').single()
  if (error) throw dbError(error)
  return data as { id: string; name: string }
}

/**
 * Create an object. Without `shape` it returns rows nested by source alias
 * (as before); `shape: 'flat'` returns one key per column (`columns`, or
 * every field with the join keys once).
 */
export async function createObject(ctx: ServiceContext, input: { name: string; description?: string | null; sources: unknown } & ObjectShapeInput) {
  requirePerm(ctx, 'integrations.edit')
  const name = String(input.name ?? '').trim()
  if (!name) throw ServiceError.validation('Give the object a name')
  const description = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : null
  const sources = validateSources(input.sources)
  const config = mergeObjectConfig({}, input, sources, { stamp: true })
  await assertSourcesOwned(ctx, sources)

  const { data: objectRow, error: objectError } = await ctx.supabase.from('integration_objects').insert({
    tenant_id: ctx.tenantId,
    name,
    description,
    config,
  }).select('id, name').single()
  if (objectError || !objectRow?.id) throw dbError(objectError, 'Failed to create object')

  try {
    const rows = objectSourceRows(objectRow.id, sources)
    const { error: sourceError } = await ctx.supabase.from('integration_object_sources').insert(rows)
    if (sourceError) throw dbError(sourceError)
    const reference = await writeQueryReference(ctx, objectRow.id, name, description, sources, config)

    await audit(ctx, {
      objectType: 'integration', objectId: objectRow.id, action: 'create',
      summary: `Created object "${name}"`, metadata: { kind: 'object', source_count: sources.length, shape: config.shape ?? 'nested' },
    })
    void syncChange(ctx, 'object', objectRow)
    if (reference?.id) void syncChange(ctx, 'reference', reference)
    return { object: objectRow as { id: string; name: string }, sources: rows, generated_reference: reference }
  } catch (error) {
    await ctx.supabase.from('integration_references').delete().eq('tenant_id', ctx.tenantId).filter('request_config->>object_id', 'eq', objectRow.id)
    await ctx.supabase.from('integration_object_sources').delete().eq('object_id', objectRow.id)
    await ctx.supabase.from('integration_objects').delete().eq('id', objectRow.id).eq('tenant_id', ctx.tenantId)
    throw error
  }
}

/**
 * Update name / description and (optionally) replace the sources. The
 * object's own reference follows (renamed; inputs and outputs rebuilt when
 * the sources change; recreated if it was deleted), and references
 * "Generate references" made are renamed with the object. Sending
 * getObject's output back unedited changes nothing.
 */
export async function updateObject(ctx: ServiceContext, objectId: string, input: { name?: string; description?: string | null; sources?: unknown } & ObjectShapeInput) {
  requirePerm(ctx, 'integrations.edit')
  const existing = await loadOwned(ctx, objectId)
  const objectUpdate: Record<string, unknown> = {}
  if (input.name !== undefined) {
    const name = String(input.name ?? '').trim()
    if (!name) throw ServiceError.validation('Object name cannot be empty')
    if (name !== existing.name) objectUpdate.name = name
  }
  if (input.description !== undefined) {
    const description = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : null
    if (description !== (existing.description ?? null)) objectUpdate.description = description
  }

  const { data: currentRows, error: currentError } = await ctx.supabase.from('integration_object_sources').select('*').eq('object_id', objectId).order('sort_order')
  if (currentError) throw dbError(currentError)
  const current = orderObjectSources((currentRows ?? []) as unknown[])
  let sources: ObjectSource[] | null = null
  if (input.sources !== undefined) {
    const incoming = validateSources(input.sources)
    const comparable = (list: ObjectSource[]) => JSON.stringify(objectSourceRows(objectId, list))
    if (comparable(current) !== comparable(incoming)) {
      await assertSourcesOwned(ctx, incoming)
      sources = incoming
    }
  }
  // Shape / columns / levels (switching nested ↔ flat changes the paths callers read: a deliberate choice).
  const currentConfig = normalizeObjectConfig(existing.config)
  const config = mergeObjectConfig(existing.config, input, sources ?? current, { stamp: input.shape !== undefined || input.columns !== undefined || input.levels !== undefined })
  const configChanged = JSON.stringify(config) !== JSON.stringify(currentConfig)
  if (configChanged) objectUpdate.config = config
  const { all: references } = await findQueryReference(ctx, objectId)
  if (!Object.keys(objectUpdate).length && !sources) return { ...(await getObject(ctx, objectId)), changed: false }

  if (Object.keys(objectUpdate).length) {
    const { error } = await ctx.supabase.from('integration_objects').update({ ...objectUpdate, updated_at: new Date().toISOString() }).eq('id', objectId).eq('tenant_id', ctx.tenantId)
    if (error) throw dbError(error)
  }
  if (sources) {
    const { error: deleteError } = await ctx.supabase.from('integration_object_sources').delete().eq('object_id', objectId)
    if (deleteError) throw dbError(deleteError)
    const { error: insertError } = await ctx.supabase.from('integration_object_sources').insert(objectSourceRows(objectId, sources))
    if (insertError) {
      // Put the previous sources back: an object never ends up without any.
      await ctx.supabase.from('integration_object_sources').insert(objectSourceRows(objectId, current))
      throw dbError(insertError)
    }
  }

  const name = String(objectUpdate.name ?? existing.name)
  const description = (objectUpdate.description !== undefined ? objectUpdate.description : existing.description ?? null) as string | null
  const reference = await writeQueryReference(ctx, objectId, name, description, sources ?? current, config)
  // "<old name>: List All" → "<new name>: List All".
  if (objectUpdate.name !== undefined) {
    const prefix = `${existing.name}: `
    for (const ref of references) {
      if (ref.id === reference.id || !String(ref.name ?? '').startsWith(prefix)) continue
      const renamed = `${name}: ${String(ref.name).slice(prefix.length)}`
      const { error } = await ctx.supabase.from('integration_references').update({ name: renamed }).eq('id', ref.id).eq('tenant_id', ctx.tenantId)
      if (error) throw dbError(error)
      void syncChange(ctx, 'reference', { id: ref.id, name: renamed })
    }
  }

  const fields = [...Object.keys(objectUpdate), ...(sources ? ['sources'] : [])]
  await audit(ctx, {
    objectType: 'integration', objectId, action: 'update',
    summary: `Updated object "${name}"`,
    metadata: { kind: 'object', fields, ...(sources ? { source_count: sources.length } : {}) },
  })
  void syncChange(ctx, 'object', { id: objectId, name })
  void syncChange(ctx, 'reference', reference)
  return { ...(await getObject(ctx, objectId)), changed: true }
}

async function savedSourceRows(ctx: ServiceContext, objectId: string): Promise<unknown[]> {
  const { data, error } = await ctx.supabase.from('integration_object_sources').select('*').eq('object_id', objectId).order('sort_order')
  if (error) throw dbError(error)
  return (data ?? []) as unknown[]
}

/** Delete an object, its sources and its generated references. */
export async function deleteObject(ctx: ServiceContext, objectId: string) {
  requirePerm(ctx, 'integrations.delete')
  const existing = await loadOwned(ctx, objectId)

  const { all: references } = await findQueryReference(ctx, objectId)
  const refIds = references.map((ref: any) => ref.id)
  if (refIds.length) {
    const { error } = await ctx.supabase.from('integration_references').delete().eq('tenant_id', ctx.tenantId).in('id', refIds)
    if (error) throw dbError(error)
  }

  const { error: sourceDeleteError } = await ctx.supabase.from('integration_object_sources').delete().eq('object_id', objectId)
  if (sourceDeleteError) throw dbError(sourceDeleteError)
  const { error } = await ctx.supabase.from('integration_objects').delete().eq('id', objectId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)

  await audit(ctx, {
    objectType: 'integration', objectId, action: 'delete',
    summary: `Deleted object "${existing.name}"`, metadata: { kind: 'object', deleted_reference_count: refIds.length },
  })
  void syncChange(ctx, 'object', existing, 'delete')
  for (const ref of references) void syncChange(ctx, 'reference', ref as any, 'delete')
  return { deleted: true as const, id: objectId, deleted_reference_count: refIds.length }
}

/** Same reference again on a second "Generate references": by operation, table and linked reference. */
function generatedKey(config: any): string {
  return [config?.operation ?? '', config?.table_id ?? '', config?.source_reference_id ?? '', config?.source_alias ?? ''].join('|')
}

/**
 * Generate callable references for an object (integrations view, "Generate
 * references"): full CRUD over the primary table when every source is a data
 * table, otherwise a passthrough per linked reference (it runs that
 * reference) plus a list per table. The sources are read from the database,
 * not taken from the caller. Running it again refreshes the references it
 * made before (same ids) instead of adding copies.
 */
export async function generateObjectReferences(ctx: ServiceContext, objectId: string) {
  requirePerm(ctx, 'integrations.manage_references')
  const object = await loadOwned(ctx, objectId)
  const { data: sourceRowsData, error: sourcesError } = await ctx.supabase.from('integration_object_sources')
    .select('*').eq('object_id', objectId).order('sort_order')
  if (sourcesError) throw dbError(sourcesError)
  const srcs = (sourceRowsData ?? []) as any[]
  const primarySrc = srcs.find((s) => s.is_primary)
  if (!primarySrc) throw ServiceError.validation('Object has no primary source')

  const tenantId = ctx.tenantId
  const integrationId = await getObjectsIntegrationId(ctx)
  const baseConfig = { _executor: 'object', object_id: objectId }
  const tableColumns = async (tableId: string) => {
    const { data } = await ctx.supabase.from('custom_tables').select('name, columns').eq('id', tableId).eq('tenant_id', tenantId).maybeSingle()
    return data as { name?: string; columns?: any[] } | null
  }
  const refs: any[] = []

  if (srcs.every((s) => s.source_type === 'table')) {
    // Full CRUD over the primary table (object executor, not SQL/HTTP).
    const primaryTable = primarySrc.table_id ? await tableColumns(primarySrc.table_id) : null
    if (!primaryTable) throw ServiceError.validation('The primary data table no longer exists')
    const cols = ((primaryTable.columns ?? []) as any[]).filter((c) => c && (c.key || c.name) && c.key !== 'id' && c.key !== 'date_created')
    const colKey = (c: any) => String(c.key ?? c.name)
    const colOutputs = [{ id: crypto.randomUUID(), name: 'id', path: 'id', type: 'string' }, ...cols.map((c) => ({ id: crypto.randomUUID(), name: c.name ?? colKey(c), path: colKey(c), type: c.type ?? 'string' }))]
    const idInput = () => ({ id: crypto.randomUUID(), name: 'id', type: 'string', required: true, location: 'path' })
    const bodyInputs = () => cols.map((c) => ({ id: crypto.randomUUID(), name: c.name ?? colKey(c), type: c.type ?? 'string', required: false, location: 'body' }))
    const table = { table_id: primarySrc.table_id }
    refs.push(
      { name: `${object.name}: List All`, description: `Query all rows from ${object.name}`,
        request_config: { ...baseConfig, ...table, method: 'GET', operation: 'list' },
        inputs: [{ id: crypto.randomUUID(), name: 'limit', type: 'number', required: false, default_value: '50', location: 'query' }, { id: crypto.randomUUID(), name: 'offset', type: 'number', required: false, default_value: '0', location: 'query' }],
        outputs: [{ id: crypto.randomUUID(), name: 'rows', path: '', type: 'array' }, ...colOutputs.map((o) => ({ ...o, path: `[].${o.path}` }))] },
      { name: `${object.name}: Get by ID`, description: 'Get a single row by ID',
        request_config: { ...baseConfig, ...table, method: 'GET', operation: 'get' },
        inputs: [idInput()], outputs: colOutputs },
      { name: `${object.name}: Insert`, description: 'Insert a new row',
        request_config: { ...baseConfig, ...table, method: 'POST', operation: 'insert' },
        inputs: bodyInputs(), outputs: [{ id: crypto.randomUUID(), name: 'id', path: 'id', type: 'string' }] },
      { name: `${object.name}: Update`, description: 'Update a row by ID',
        request_config: { ...baseConfig, ...table, method: 'PUT', operation: 'update' },
        inputs: [idInput(), ...bodyInputs()], outputs: [{ id: crypto.randomUUID(), name: 'updated', path: 'updated', type: 'boolean' }] },
      { name: `${object.name}: Delete`, description: 'Delete a row by ID',
        request_config: { ...baseConfig, ...table, method: 'DELETE', operation: 'delete' },
        inputs: [idInput()], outputs: [{ id: crypto.randomUUID(), name: 'deleted', path: 'deleted', type: 'boolean' }] },
    )
  } else {
    // Mixed (tables + API references): a passthrough per linked reference…
    const refSources = srcs.filter((s) => s.source_type === 'reference' && s.reference_id)
    const refIds = refSources.map((s) => s.reference_id as string)
    const { data: linkedRefs, error: linkedError } = refIds.length
      ? await ctx.supabase.from('integration_references').select('id, name, inputs, outputs, request_config').eq('tenant_id', tenantId).in('id', refIds)
      : { data: [], error: null }
    if (linkedError) throw dbError(linkedError)
    for (const linkedRef of (linkedRefs ?? []) as any[]) {
      const src = refSources.find((s) => s.reference_id === linkedRef.id)
      const refMethod = linkedRef.request_config?.method ?? 'GET'
      refs.push({
        name: `${object.name}: ${linkedRef.name}`,
        description: `${refMethod} via ${object.name} object (runs ${linkedRef.name}, source ${src?.alias ?? 'ref'})`,
        request_config: { ...baseConfig, method: refMethod, operation: 'reference', source_reference_id: linkedRef.id },
        inputs: linkedRef.inputs ?? [],
        outputs: linkedRef.outputs ?? [],
      })
    }
    // …and a list for each table source.
    for (const tblSrc of srcs.filter((s) => s.source_type === 'table' && s.table_id)) {
      const tbl = await tableColumns(tblSrc.table_id)
      if (!tbl) continue
      const cols = ((tbl.columns ?? []) as any[]).filter((c) => c && (c.key || c.name) && c.key !== 'id' && c.key !== 'date_created')
      refs.push({
        name: `${object.name}: List ${tbl.name ?? tblSrc.alias}`,
        description: `Query rows from ${tbl.name ?? 'table'} (${tblSrc.alias})`,
        request_config: { ...baseConfig, method: 'GET', operation: 'list', source_alias: tblSrc.alias, table_id: tblSrc.table_id },
        inputs: [{ id: crypto.randomUUID(), name: 'limit', type: 'number', required: false, default_value: '50', location: 'query' }, { id: crypto.randomUUID(), name: 'offset', type: 'number', required: false, default_value: '0', location: 'query' }],
        outputs: [{ id: crypto.randomUUID(), name: 'rows', path: '', type: 'array' }, ...cols.map((c) => ({ id: crypto.randomUUID(), name: c.name ?? c.key, path: `[].${c.key ?? c.name}`, type: c.type ?? 'string' }))],
      })
    }
  }

  if (refs.length === 0) return { created: 0, updated: 0, references: [] as Array<{ id: string; name: string }> }

  const { all: existingRefs } = await findQueryReference(ctx, objectId)
  const existingByKey = new Map<string, any>()
  for (const ref of existingRefs) if (!isObjectQueryReference(ref, objectId)) existingByKey.set(generatedKey(ref.request_config), ref)
  const toInsert: any[] = []
  const written: Array<{ id: string; name: string }> = []
  let updated = 0
  for (const ref of refs) {
    const match = existingByKey.get(generatedKey(ref.request_config))
    if (match) {
      const { error } = await ctx.supabase.from('integration_references').update(ref).eq('id', match.id).eq('tenant_id', tenantId)
      if (error) throw dbError(error, 'Failed to update the references')
      written.push({ id: match.id, name: ref.name })
      updated++
    } else {
      toInsert.push({ tenant_id: tenantId, integration_id: integrationId, ...ref })
    }
  }
  if (toInsert.length) {
    const { data: created, error } = await ctx.supabase.from('integration_references').insert(toInsert).select('id, name')
    if (error) throw dbError(error, 'Failed to create the references')
    written.push(...((created ?? []) as Array<{ id: string; name: string }>))
  }
  for (const ref of written) void syncChange(ctx, 'reference', ref)
  await audit(ctx, {
    objectType: 'integration', objectId, action: 'update',
    summary: `Generated ${refs.length} reference${refs.length === 1 ? '' : 's'} for object "${object.name}"`,
    metadata: { kind: 'object', generated_reference_count: toInsert.length, refreshed_reference_count: updated },
  })
  return { created: toInsert.length, updated, references: written }
}

/**
 * Test an object: run it (primary + joins, lib/objects/run) with sample
 * inputs and return the rows with each source's row count, timing and
 * errors. With `sources`, the unsaved list (the builder's draft) is run
 * instead of the stored one. Reads only; reference sources make real calls
 * (recorded in the call log) — the same rule as testing a reference.
 */
export async function testObject(
  ctx: ServiceContext,
  objectId: string | null,
  input: { sources?: unknown; inputs?: Record<string, unknown> } & ObjectShapeInput = {},
) {
  requireAny(ctx, ['integrations.test', 'integrations.edit'])
  let sources: ObjectSource[] | undefined
  const existing = objectId ? await loadOwned(ctx, objectId) : null
  if (input.sources !== undefined) {
    sources = validateSources(input.sources)
    await assertSourcesOwned(ctx, sources)
  } else if (!objectId) {
    throw ServiceError.validation('Test a saved object (object id) or send its sources')
  }
  try {
    const result = await runObject({
      db: ctx.supabase,
      tenantId: ctx.tenantId,
      ...(sources ? { sources } : { objectId: objectId! }),
      // A draft's shape / columns / levels (over the saved config when testing a saved object).
      ...(input.shape !== undefined || input.columns !== undefined || input.levels !== undefined || sources
        ? { config: mergeObjectConfig(existing?.config ?? {}, input, sources ?? orderObjectSources(await savedSourceRows(ctx, objectId!)), { stamp: !existing || input.shape !== undefined || input.columns !== undefined || input.levels !== undefined }) }
        : {}),
      inputs: input.inputs ?? {},
      runReference: (referenceId, values) => runReference({
        supabase: ctx.supabase,
        referenceId,
        inputValues: values,
        timeout: 30000,
        caller: { traceId: '', callerType: ctx.source === 'ui' || ctx.source === 'job' ? 'manual_test' : ctx.source === 'mcp' ? 'mcp' : 'api', callerId: ctx.actorId },
        expectedTenantId: ctx.tenantId,
        // A test never writes: a write reference as a source is refused.
        readOnly: true,
      }),
    })
    return { ok: result.errors.length === 0, ...result }
  } catch (error: any) {
    if (error instanceof EgressBlockedError) throw ServiceError.validation(error.message)
    if (error instanceof ServiceError) throw error
    throw new ServiceError('internal', `Test failed: ${error?.message ?? 'unknown error'}`, { status: 502 })
  }
}

