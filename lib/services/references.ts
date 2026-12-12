/**
 * Integration references: the callable operations behind workflow
 * call_reference nodes and agent tools. Shared by /api/v1, the MCP
 * references_* tools and the reference-builder server actions.
 *
 * Side effects match the UI actions: GitHub-sync capture of the reference
 * asset on every save/delete, plus an audit row (integration_reference).
 */

import { isWriteReference } from '@/lib/custom-references/types'
import { getConnectorDefinition } from '@/lib/connectors/registry'
import { DESTRUCTIVE_CONFIRM_MESSAGE, referenceRisk, riskRequiresConfirmation } from '@/lib/connectors/reference-risk'
import { executeReference as runReference } from '@/lib/reference-executor'
import { ReadOnlyReferenceError, staticReferenceReadVerdict } from '@/lib/integrations/read-only-reference'
import { captureResponseSample, normalizeResponseSchema, referenceResponseSchema } from '@/lib/response-schema'
import { EgressBlockedError } from '@/lib/egress-guard'
import { unwrapExecutorResult } from '@/lib/response-collections'
import { hasPerm, requirePerm, ServiceError, type ServiceContext } from './context'
import { applyPage, audit, dbError, ilikeTerm, maskSecrets, syncChange, type Page } from './_shared'
import { canAccessObject, deniedObjectIds, requireObjectAccess, type ObjectCapability, applyIdFilter } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- reference inputs/outputs/request_config are free-form JSON */

export const MAX_REFERENCES_PER_IMPORT = 500

export interface ReferenceInput {
  name: string
  description?: string | null
  method?: string
  path_template?: string
  pathTemplate?: string
  body_template?: string
  bodyTemplate?: string
  headers?: Record<string, string>
  query_params?: Record<string, unknown>
  request_config?: Record<string, any>
  inputs?: any[] | null
  outputs?: any[] | null
  /** Response model (see lib/response-schema); stored at request_config.response_schema. */
  response_schema?: unknown
  responseSchema?: unknown
  tags?: string[] | null
}

export function normalizeReferenceInput(input: any) {
  return {
    id: input.id ?? crypto.randomUUID(),
    name: input.name,
    type: input.type ?? 'string',
    required: input.required ?? false,
    description: input.description ?? '',
    default_value: input.default_value ?? input.defaultValue ?? '',
    location: input.location ?? 'query',
    source: input.source ?? 'variable',
  }
}

export function normalizeReferenceOutput(output: any) {
  return {
    id: output.id ?? crypto.randomUUID(),
    name: output.name,
    path: output.path ?? '',
    type: output.type ?? 'string',
  }
}

/** Row for integration_references from a loose reference description (camelCase or snake_case). */
export function buildReferenceInsert(params: { tenantId: string; integrationId: string; reference: ReferenceInput }) {
  const ref = params.reference as any
  return {
    integration_id: params.integrationId,
    tenant_id: params.tenantId,
    name: String(ref.name ?? '').trim().slice(0, 160) || 'Untitled reference',
    description: ref.description || null,
    tags: Array.isArray(ref.tags) ? ref.tags : [],
    inputs: Array.isArray(ref.inputs) ? ref.inputs.map(normalizeReferenceInput) : [],
    outputs: Array.isArray(ref.outputs) ? ref.outputs.map(normalizeReferenceOutput) : [],
    request_config: {
      method: String(ref.method ?? ref.request_config?.method ?? 'GET').toUpperCase(),
      path_template: ref.path_template ?? ref.pathTemplate ?? ref.request_config?.path_template ?? '',
      body_template: ref.body_template ?? ref.bodyTemplate ?? ref.request_config?.body_template ?? '',
      query_params: ref.query_params ?? ref.request_config?.query_params ?? {},
      headers: ref.headers ?? ref.request_config?.headers ?? {},
      ...(ref.request_config && typeof ref.request_config === 'object' ? ref.request_config : {}),
      ...withResponseSchema(ref.response_schema ?? ref.responseSchema ?? ref.request_config?.response_schema),
    },
  }
}

/** `{ response_schema }` when the value is a valid model, else nothing (an invalid one is dropped, not stored). */
function withResponseSchema(raw: unknown): { response_schema?: ReturnType<typeof normalizeResponseSchema> } {
  const schema = normalizeResponseSchema(raw)
  return schema ? { response_schema: schema } : { response_schema: undefined }
}

/** Mask anything credential-shaped a reference's request headers may carry. */
// The response model is lifted out of request_config to a top-level
// `response_schema` (derived from the declared outputs when none is stored),
// so API/MCP/CLI callers read and write it as its own field.
function presentReference<T extends Record<string, any>>(row: T): T & { response_schema: ReturnType<typeof referenceResponseSchema> } {
  const response_schema = referenceResponseSchema(row)
  if (!row.request_config) return { ...row, response_schema }
  const { response_schema: _stored, ...requestConfig } = row.request_config as Record<string, any>
  void _stored
  return { ...row, request_config: maskSecrets(requestConfig), response_schema }
}

/**
 * The integration, in the caller's workspace, that the caller may use for
 * `capability` (object grants on the integration — lib/services/object-access:
 * a restricted integration is not found for people outside its grants).
 */
async function requireOwnedIntegration(ctx: ServiceContext, integrationId: string, capability: ObjectCapability = 'view') {
  const { data, error } = await ctx.supabase.from('integrations')
    .select('id, name').eq('id', integrationId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Integration not found')
  await requireObjectAccess(ctx, 'integration', String((data as any).id), capability)
  return data as { id: string; name: string }
}

/**
 * A reference of the caller's workspace. Its integration's grants govern it:
 * a reference of a restricted integration is not found for people outside
 * the grants; `capability` (edit / execute) must be granted too.
 */
async function requireOwnedReference(ctx: ServiceContext, referenceId: string, select = 'id, name, integration_id, request_config', capability: ObjectCapability = 'view') {
  const columns = /\bintegration_id\b/.test(select) ? select : `${select}, integration_id`
  const { data, error } = await ctx.supabase.from('integration_references')
    .select(columns).eq('id', referenceId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Reference not found')
  try {
    await requireObjectAccess(ctx, 'integration', (data as any).integration_id ? String((data as any).integration_id) : null, capability)
  } catch (e) {
    if (e instanceof ServiceError && e.code === 'not_found') throw ServiceError.notFound('Reference not found')
    throw e
  }
  return data as any
}

/** References of the rows whose integration the caller may see (security trimming). */
async function trimReferences<T extends { integration_id?: unknown }>(ctx: ServiceContext, rows: T[]): Promise<T[]> {
  const denied = await deniedObjectIds(ctx, 'integration', 'view')
  return denied.size ? rows.filter((r) => !denied.has(String(r.integration_id ?? ''))) : rows
}

export async function listReferences(
  ctx: ServiceContext,
  filters: { integrationId?: string; search?: string },
  page: Page,
) {
  requirePerm(ctx, 'integrations.view')
  if (filters.integrationId) await requireOwnedIntegration(ctx, filters.integrationId)
  let query = ctx.supabase.from('integration_references')
    .select('id, name, description, tags, created_at, updated_at, integration_id, integration:integrations(id, name, type, is_active)', { count: 'exact' })
    .eq('tenant_id', ctx.tenantId)
    .order('name')
  if (filters.integrationId) query = query.eq('integration_id', filters.integrationId)
  // Security trimming: references of restricted integrations the caller has no grant on are not listed (nor counted).
  const denied = await deniedObjectIds(ctx, 'integration', 'view')
  query = applyIdFilter(query, denied, 'integration_id')
  if (filters.search?.trim()) {
    const term = ilikeTerm(filters.search)
    query = query.or(`name.ilike.%${term}%,description.ilike.%${term}%`)
  }
  const { data, count, error } = await applyPage(query, page)
  if (error) throw dbError(error)
  return { references: (data ?? []) as any[], total: count ?? (data ?? []).length }
}

export async function getReference(ctx: ServiceContext, referenceId: string) {
  requirePerm(ctx, 'integrations.view')
  const { data, error } = await ctx.supabase.from('integration_references')
    .select('*, integration:integrations(id, name, type, is_active)')
    .eq('id', referenceId)
    .eq('tenant_id', ctx.tenantId)
    .maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Reference not found')
  if ((await trimReferences(ctx, [data as any])).length === 0) throw ServiceError.notFound('Reference not found')
  return presentReference(data as any)
}

/**
 * A custom reference (request_config.origin = 'custom' with
 * request_config.custom): the source request, public inputs, outputs and
 * response model are built on the server from the shaping config.
 */
export function isCustomReferenceInput(input: { request_config?: Record<string, any> | null } | null | undefined): boolean {
  const rc = input?.request_config
  return !!rc && typeof rc === 'object' && rc.origin === 'custom' && !!rc.custom && typeof rc.custom === 'object'
}

async function buildCustom(ctx: ServiceContext, integrationId: string, input: ReferenceInput | ReferenceUpdateInput, existing: any | null) {
  const { materializeCustomReference } = await import('./custom-references')
  return materializeCustomReference(ctx, integrationId, { custom: input.request_config!.custom, request_config: input.request_config ?? undefined }, existing)
}

export async function createReference(ctx: ServiceContext, integrationId: string, input: ReferenceInput, options: { prebuilt?: boolean } = {}) {
  requirePerm(ctx, 'integrations.manage_references')
  if (!String(input.name ?? '').trim()) throw ServiceError.validation('Reference name is required')
  await requireOwnedIntegration(ctx, integrationId, 'edit')
  if (isCustomReferenceInput(input) && !options.prebuilt) {
    const built = await buildCustom(ctx, integrationId, input, null)
    input = { name: input.name, description: input.description, tags: input.tags, request_config: built.request_config, inputs: built.inputs, outputs: built.outputs }
  }

  const row = buildReferenceInsert({ tenantId: ctx.tenantId, integrationId, reference: input })
  const { data, error } = await ctx.supabase.from('integration_references')
    .insert(row).select('id, name, integration_id').single()
  if (error || !data) throw dbError(error, 'Failed to create reference')

  await audit(ctx, {
    objectType: 'integration_reference', objectId: data.id, action: 'create',
    summary: `Created reference "${data.name}"`, metadata: { integration_id: integrationId },
  })
  void syncChange(ctx, 'reference', { id: data.id, name: data.name })
  return data as { id: string; name: string; integration_id: string }
}

export interface ReferenceUpdateInput {
  name?: string
  description?: string | null
  method?: string
  request_config?: Record<string, any>
  inputs?: any[]
  outputs?: any[]
  /** A model to store, or null to clear it (it is then derived from outputs again). */
  response_schema?: unknown
  tags?: string[] | null
}

export async function updateReference(ctx: ServiceContext, referenceId: string, input: ReferenceUpdateInput) {
  requirePerm(ctx, 'integrations.manage_references')
  let existing = await requireOwnedReference(ctx, referenceId, undefined, 'edit')
  if (isCustomReferenceInput(input)) {
    existing = await requireOwnedReference(ctx, referenceId, 'id, name, integration_id, request_config, inputs, outputs', 'edit')
    const built = await buildCustom(ctx, existing.integration_id, input, existing)
    // Fixed values, shaping and the source live in request_config; the public
    // inputs and outputs follow it (callers never see Fixed inputs).
    input = { ...input, request_config: built.request_config, inputs: built.inputs, outputs: built.outputs, response_schema: undefined, method: undefined }
  }

  const updates: Record<string, any> = {}
  if (input.name !== undefined) {
    if (!input.name.trim()) throw ServiceError.validation('Reference name cannot be empty')
    updates.name = input.name
  }
  if (input.description !== undefined) updates.description = input.description
  if (input.inputs !== undefined) updates.inputs = input.inputs
  if (input.outputs !== undefined) updates.outputs = input.outputs
  if (input.tags !== undefined) updates.tags = input.tags
  if (input.request_config !== undefined || input.method !== undefined || input.response_schema !== undefined) {
    // `method` and the response model live inside request_config (there is no
    // column for either). A request_config sent without `response_schema`
    // (e.g. the masked GET shape, which lifts it out) keeps the stored model.
    const base: Record<string, any> = { ...(input.request_config ?? existing.request_config ?? {}) }
    if (input.request_config && !('response_schema' in input.request_config) && existing.request_config?.response_schema) {
      base.response_schema = existing.request_config.response_schema
    }
    if (input.response_schema !== undefined) {
      if (input.response_schema === null) delete base.response_schema
      else {
        const schema = normalizeResponseSchema(input.response_schema)
        if (!schema) throw ServiceError.validation('response_schema must be a model ({ root: { type, fields?, items? } }) or null')
        base.response_schema = schema
      }
    } else if ('response_schema' in base) {
      const schema = normalizeResponseSchema(base.response_schema)
      if (schema) base.response_schema = schema
      else delete base.response_schema
    }
    updates.request_config = input.method !== undefined ? { ...base, method: input.method.toUpperCase() } : base
  }
  if (Object.keys(updates).length === 0) throw ServiceError.validation('No fields to update')

  const { error } = await ctx.supabase.from('integration_references')
    .update(updates).eq('id', referenceId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)

  await audit(ctx, {
    objectType: 'integration_reference', objectId: referenceId, action: 'update',
    summary: `Updated reference "${updates.name ?? existing.name}"`,
    metadata: { fields: Object.keys(updates) },
  })
  void syncChange(ctx, 'reference', { id: referenceId, name: updates.name ?? existing.name })
  return { id: referenceId, updated_fields: Object.keys(updates) }
}

export async function deleteReference(ctx: ServiceContext, referenceId: string) {
  requirePerm(ctx, 'integrations.manage_references')
  const existing = await requireOwnedReference(ctx, referenceId, 'id, name', 'edit')
  const { error } = await ctx.supabase.from('integration_references')
    .delete().eq('id', referenceId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)
  await audit(ctx, {
    objectType: 'integration_reference', objectId: referenceId, action: 'delete',
    summary: `Deleted reference "${existing.name}"`,
  })
  void syncChange(ctx, 'reference', { id: referenceId, name: existing.name }, 'delete')
  return { deleted: true as const, id: referenceId }
}

/** Delete many references; ids outside the tenant are ignored (not counted). */
export async function bulkDeleteReferences(ctx: ServiceContext, referenceIds: string[]) {
  requirePerm(ctx, 'integrations.manage_references')
  const uniqueIds = Array.from(new Set(referenceIds.map((id) => id.trim()).filter(Boolean)))
  if (uniqueIds.length === 0) return { deleted: 0, ids: [] as string[] }

  const { data: owned, error: ownedError } = await ctx.supabase.from('integration_references')
    .select('id, name, integration_id').eq('tenant_id', ctx.tenantId).in('id', uniqueIds)
  if (ownedError) throw dbError(ownedError)
  // References of integrations the caller may not edit are skipped (like ids of another workspace).
  const deniedEdit = await deniedObjectIds(ctx, 'integration', 'edit')
  const rows = ((owned ?? []) as Array<{ id: string; name: string; integration_id?: string }>).filter((r) => !deniedEdit.has(String(r.integration_id ?? '')))
  if (rows.length === 0) return { deleted: 0, ids: [] as string[] }

  const ids = rows.map((row) => row.id)
  const { error } = await ctx.supabase.from('integration_references')
    .delete().eq('tenant_id', ctx.tenantId).in('id', ids)
  if (error) throw dbError(error)

  for (const row of rows) {
    void audit(ctx, { objectType: 'integration_reference', objectId: row.id, action: 'delete', summary: `Deleted reference "${row.name}"` })
    void syncChange(ctx, 'reference', row, 'delete')
  }
  return { deleted: ids.length, ids }
}

/** Run a reference against its integration (egress guard + call log live in the executor). */
/** The shaping stats a reference execute returns (`stats`): row counts and why a read stopped. */
export interface ReferenceReadStats {
  /** The read stopped at its row limit (rows were, or may have been, left behind). */
  truncated: boolean
  /** The row limit the read was held to. */
  limit?: number
  /** Why paging stopped early: rows (the limit), pages (max_pages), time, bytes (read size), error. */
  stopped_by?: string
  /** The source said more pages were left when paging stopped. */
  more_pages?: boolean
  /** Pages read (follow_pages). */
  pages?: number
  /** Rows fetched from the source / returned after shaping. */
  fetched?: number
  returned?: number
  /** Rows the source matched in all (when it says). */
  matched?: number
}

/** Pick the documented row-limit stats from a custom reference's shaping.stats (null: none). */
export function referenceReadStats(raw: unknown): ReferenceReadStats | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const s = raw as Record<string, unknown>
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const out: ReferenceReadStats = { truncated: s.truncated === true }
  for (const k of ['limit', 'pages', 'fetched', 'returned', 'matched'] as const) { const n = num(s[k]); if (n !== undefined) out[k] = n }
  if (typeof s.stopped_by === 'string' && s.stopped_by) out.stopped_by = s.stopped_by
  if (s.more_pages === true) out.more_pages = true
  return out
}

export async function executeReference(
  ctx: ServiceContext,
  referenceId: string,
  inputs: Record<string, unknown> = {},
  options: {
    captureSchema?: boolean
    /**
     * MCP: a destructive reference (lib/connectors/reference-risk) runs only
     * when the caller also passed confirm: true.
     */
    requireConfirmationForDestructive?: boolean
    confirm?: boolean
    /**
     * Read-only call (lib/integrations/read-only-reference, the executor's
     * rule for every executor): a connector template declared 'read' runs;
     * 'write' / 'destructive' never do; a hand-built reference runs only when
     * what it sends can only read (GET / HEAD / OPTIONS, one SELECT, …).
     * Refused calls throw a 403 ServiceError (code forbidden) before anything
     * is sent. The in-app Agent's read tool uses it.
     */
    readOnly?: boolean
  } = {},
) {
  if (options.readOnly && options.captureSchema) throw ServiceError.validation('capture_schema changes the reference: not with a read-only call')
  requirePerm(ctx, 'integrations.test')
  if (options.captureSchema) requirePerm(ctx, 'integrations.manage_references')
  // The integration's Execute grant (object grants: lib/services/object-access) — for every caller: REST, MCP, the Agent, the UI.
  const owned = await requireOwnedReference(ctx, referenceId, 'id, request_config, integration_id, integration:integrations(type)', 'execute')
  // Saving the captured model changes the reference: the Edit grant too (checked before the call runs).
  if (options.captureSchema) await requireObjectAccess(ctx, 'integration', owned.integration_id ? String(owned.integration_id) : null, 'edit')
  if (options.requireConfirmationForDestructive && options.confirm !== true) {
    const type = owned?.integration?.type
    const risk = referenceRisk(owned, type ? getConnectorDefinition(String(type)) : null)
    if (riskRequiresConfirmation(risk)) {
      throw new ServiceError('conflict', DESTRUCTIVE_CONFIRM_MESSAGE, { details: { code: 'confirmation_required', risk } })
    }
  }
  try {
    const result = await runReference({
      supabase: ctx.supabase,
      referenceId,
      inputValues: inputs as Record<string, string>,
      timeout: 30000,
      caller: { traceId: '', callerType: ctx.via === 'agent' ? 'agent_tool' : ctx.source === 'ui' || ctx.source === 'job' ? 'manual_test' : ctx.source === 'anonymous' ? 'form_submit' : ctx.source, callerId: ctx.actorId },
      expectedTenantId: ctx.tenantId,
      ...(options.readOnly ? { readOnly: true } : {}),
      // The person calling (Firebase "Act as: signed-in person"); none for a tenant API key.
      actor: ctx.actorId ? { userId: ctx.actorId } : null,
      // as_uid / as_user only from people who can edit the reference or its connector — never
      // from the in-app Agent (inputs a model wrote).
      ...((await mayChooseIdentity(ctx, owned.integration_id ? String(owned.integration_id) : null)) ? {} : { inputTrust: { fixed: [] } }),
    })
    const status = result.status ?? 200
    // A custom reference's row-limit stats (truncated, limit, stopped_by, more_pages …) beside the data —
    // only when the reference has them, so other callers see the same response as before.
    const stats = referenceReadStats((result as { shaping?: { stats?: unknown } }).shaping?.stats)
    const response = { status, data: result.data ?? null, headers: result.headers ?? {}, ...(stats ? { stats } : {}) }
    if (options.captureSchema && status < 400 && result.data !== undefined && result.data !== null) {
      const captured = await captureReferenceSchema(ctx, referenceId, result.data)
      return { ...response, response_schema: captured }
    }
    return response
  } catch (error: any) {
    if (error instanceof EgressBlockedError) throw ServiceError.validation(error.message)
    if (error instanceof ReadOnlyReferenceError) throw new ServiceError('forbidden', error.message, { details: { code: 'read_only' } })
    if (error instanceof ServiceError) throw error
    throw new ServiceError('internal', `Execution failed: ${error?.message ?? 'unknown error'}`, { status: 502 })
  }
}

/** May this caller choose who a reference call acts as (Firebase as_uid / as_user / auth)? Editors of the reference / connector only. */
export async function mayChooseIdentity(ctx: ServiceContext, integrationId: string | null): Promise<boolean> {
  if (ctx.via === 'agent') return false
  if (!hasPerm(ctx, 'integrations.manage_references')) return false
  return integrationId ? canAccessObject(ctx, 'integration', integrationId, 'edit') : true
}

/** A reference's risk as a caller can rely on it: the connector template's declared risk, else what it sends (read / write / depends on its inputs). */
export type EffectiveReferenceRisk = 'read' | 'write' | 'destructive' | 'depends'

export function effectiveReferenceRisk(ref: { request_config?: any } | null | undefined, integrationType: string | null | undefined): EffectiveReferenceRisk {
  const definition = integrationType ? getConnectorDefinition(String(integrationType)) : null
  const declared = ref?.request_config?.connector_template ? referenceRisk(ref, definition) : null
  if (declared === 'destructive') return 'destructive'
  return staticReferenceReadVerdict(ref, integrationType ?? null, declared)
}

/** One reference the caller may RUN (integrations.test + Execute access), as listExecutableReferences shows it; 404 otherwise. */
export async function getExecutableReference(ctx: ServiceContext, referenceId: string) {
  requirePerm(ctx, 'integrations.test')
  const r = await requireOwnedReference(ctx, referenceId, 'id, name, description, inputs, request_config, integration_id, integration:integrations(id, name, type, is_active)', 'execute')
  return {
    id: String(r.id),
    name: String(r.name ?? ''),
    description: r.description ?? null,
    integration: r.integration ? { id: String(r.integration.id), name: String(r.integration.name ?? ''), type: String(r.integration.type ?? ''), is_active: r.integration.is_active !== false } : null,
    method: typeof r.request_config?.method === 'string' ? String(r.request_config.method).toUpperCase() : null,
    path: typeof r.request_config?.path_template === 'string' ? String(r.request_config.path_template).slice(0, 300) : null,
    risk: effectiveReferenceRisk(r, r.integration?.type ?? null),
  }
}

/**
 * The references the caller may RUN (integrations.test, and the
 * integration's Execute access — object grants), with their inputs and
 * effective risk (effectiveReferenceRisk). Active integrations only.
 */
export async function listExecutableReferences(ctx: ServiceContext, filters: { search?: string | null; limit?: number } = {}) {
  requirePerm(ctx, 'integrations.test')
  let query = ctx.supabase.from('integration_references')
    .select('id, name, description, inputs, request_config, integration_id, integration:integrations(id, name, type, is_active)')
    .eq('tenant_id', ctx.tenantId)
    .order('name')
    .limit(Math.min(Math.max(filters.limit ?? 200, 1), 500))
  const denied = await deniedObjectIds(ctx, 'integration', 'execute')
  query = applyIdFilter(query, denied, 'integration_id')
  if (filters.search?.trim()) {
    const term = ilikeTerm(filters.search)
    query = query.or(`name.ilike.%${term}%,description.ilike.%${term}%`)
  }
  const { data, error } = await query
  if (error) throw dbError(error)
  return ((data ?? []) as any[])
    // Belt and braces: a restricted integration is never listed (the query filter above, and here).
    .filter((r) => !denied.has(String(r.integration_id ?? '')) && r.integration?.is_active !== false)
    .map((r) => ({
      id: String(r.id),
      name: String(r.name ?? ''),
      description: r.description ?? null,
      integration: r.integration ? { id: String(r.integration.id), name: String(r.integration.name ?? ''), type: String(r.integration.type ?? '') } : null,
      inputs: (Array.isArray(r.inputs) ? r.inputs : []).filter((i: any) => i && typeof i === 'object' && i.name).map((i: any) => ({ name: String(i.name), type: i.type ? String(i.type) : 'string', required: i.required === true, ...(i.description ? { description: String(i.description).slice(0, 300) } : {}) })),
      method: typeof r.request_config?.method === 'string' ? String(r.request_config.method).toUpperCase() : null,
      risk: effectiveReferenceRisk(r, r.integration?.type ?? null),
    }))
}

/** Add one tag to many references (bulk "Add tag"); ids outside the tenant are ignored. */
export async function addTagToReferences(ctx: ServiceContext, referenceIds: string[], rawTag: string) {
  requirePerm(ctx, 'integrations.manage_references')
  const tag = String(rawTag ?? '').trim().toLowerCase()
  if (!tag || tag.length > 60) throw ServiceError.validation('Tag must be 1-60 characters')
  const ids = Array.from(new Set((referenceIds ?? []).map((id) => String(id).trim()).filter(Boolean))).slice(0, MAX_REFERENCES_PER_IMPORT)
  if (ids.length === 0) return { updated: 0 }

  const { data, error } = await ctx.supabase.from('integration_references')
    .select('id, name, tags, integration_id').eq('tenant_id', ctx.tenantId).in('id', ids)
  if (error) throw dbError(error)
  const deniedEdit = await deniedObjectIds(ctx, 'integration', 'edit')
  let updated = 0
  for (const row of (data ?? []) as Array<{ id: string; name: string; tags: string[] | null; integration_id?: string }>) {
    if (deniedEdit.has(String(row.integration_id ?? ''))) continue
    const current = row.tags ?? []
    if (current.includes(tag)) continue
    const { error: updateError } = await ctx.supabase.from('integration_references')
      .update({ tags: [...current, tag] }).eq('id', row.id).eq('tenant_id', ctx.tenantId)
    if (updateError) throw dbError(updateError)
    updated++
    void syncChange(ctx, 'reference', row)
  }
  return { updated }
}

/**
 * Fold a successful response into the reference's model (inferred from the
 * sample, merged with earlier samples; spec/manual models only gain fields
 * and examples) and store it. Returns the stored model.
 */
export async function captureReferenceSchema(
  ctx: ServiceContext,
  referenceId: string,
  sample: unknown,
  options: { onlyIfInferred?: boolean } = {},
) {
  requirePerm(ctx, 'integrations.manage_references')
  const existing = await requireOwnedReference(ctx, referenceId, 'id, name, request_config, outputs', 'edit')
  const prior = referenceResponseSchema(existing)
  // "auto" capture (every builder test) never touches a spec/manual/database model.
  // Connector catalogue models only name the top-level fields, so a real response fills them in too.
  if (options.onlyIfInferred && prior && !['sample', 'outputs', 'connector'].includes(prior.source)) return prior
  const captured = captureResponseSample(prior, sample)
  const requestConfig = { ...(existing.request_config ?? {}), response_schema: captured }
  const { error } = await ctx.supabase.from('integration_references')
    .update({ request_config: requestConfig }).eq('id', referenceId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)
  void syncChange(ctx, 'reference', { id: referenceId, name: existing.name })
  return captured
}

/**
 * "Load sample" in the designers (form Data table / lookup, workflow Loop and
 * response model): run the reference once with sample inputs — through the
 * executor, so the egress guard, credential handling and call log apply —
 * and fold the response into its model. Needs integrations.test (or
 * integrations.edit, as on the integration page's Test). With
 * integrations.manage_references the merged model is saved on the reference
 * (`saved: true`); without it the model is returned for this session only.
 * Only the trimmed sample travels back, never the whole response.
 */
export async function loadReferenceSample(ctx: ServiceContext, referenceId: string, inputs: Record<string, unknown> = {}) {
  if (!hasPerm(ctx, 'integrations.test') && !hasPerm(ctx, 'integrations.edit')) requirePerm(ctx, 'integrations.test')
  const existing = await requireOwnedReference(ctx, referenceId, 'id, name, request_config, outputs', 'execute')
  // A sample would run the write for real: write references keep the model built from their columns.
  if (isWriteReference(existing as any)) throw ServiceError.validation('This reference writes data — its model comes from its columns; there is no sample to load')
  // A connector reference that changes data (Set / Delete Document…) is never run to get a sample: use its Test (confirmed) instead.
  const { referenceChangesData, changesDataMessage } = await import('@/lib/integrations/reference-changes')
  const changes = referenceChangesData(existing as any)
  if (changes) throw ServiceError.validation(changesDataMessage(changes, 'there is no sample to load (run its Test and confirm to call it for real)'))
  const cleanInputs: Record<string, string> = {}
  for (const [name, value] of Object.entries(inputs ?? {}).slice(0, 50)) {
    if (!/^[A-Za-z0-9_.$-]{1,100}$/.test(name) || value === undefined || value === null) continue
    cleanInputs[name] = typeof value === 'string' ? value.slice(0, 2000) : JSON.stringify(value).slice(0, 2000)
  }
  let result: Awaited<ReturnType<typeof runReference>>
  try {
    result = await referenceSampleDeps.execute({
      supabase: ctx.supabase,
      referenceId,
      inputValues: cleanInputs,
      timeout: 30000,
      caller: { traceId: '', callerType: 'manual_test', callerId: ctx.actorId },
      expectedTenantId: ctx.tenantId,
      // Silent: a sample never changes data (the executor refuses a write by method / operation / statement too).
      readOnly: true,
    })
  } catch (error: any) {
    if (error instanceof EgressBlockedError) throw ServiceError.validation(error.message)
    if (error instanceof ReadOnlyReferenceError) throw ServiceError.validation(`${error.message} — a sample only reads; run its Test and confirm to call it for real`)
    if (error instanceof ServiceError) throw error
    throw new ServiceError('internal', `The call failed: ${String(error?.message ?? 'unknown error').slice(0, 300)}`, { status: 502 })
  }
  const status = result.status ?? 200
  if (status >= 400) {
    const detail = result.error_message ? `: ${String(result.error_message).slice(0, 300)}` : ''
    throw ServiceError.validation(`The API answered ${status}${detail}`)
  }
  const body = unwrapExecutorResult(result.data)
  if (body === undefined || body === null || (typeof body === 'string' && !body.trim())) {
    throw ServiceError.validation('The API returned an empty response — there is nothing to build a model from')
  }
  if (hasPerm(ctx, 'integrations.manage_references') && await canAccessObject(ctx, 'integration', existing.integration_id ? String(existing.integration_id) : null, 'edit')) {
    const response_schema = await captureReferenceSchema(ctx, referenceId, body)
    return { status, response_schema, saved: true }
  }
  return { status, response_schema: captureResponseSample(referenceResponseSchema(existing), body), saved: false }
}

/** Seams for tests. */
export const referenceSampleDeps = { execute: runReference }

/**
 * "Duplicate as custom": a custom reference built on this reference's
 * operation (all inputs asked and passed through, the rows list and its
 * top-level fields picked from the response model) — a starting point to tidy.
 */
export async function duplicateAsCustom(ctx: ServiceContext, referenceId: string, name?: string) {
  requirePerm(ctx, 'integrations.manage_references')
  const ref = await requireOwnedReference(ctx, referenceId, 'id, name, description, integration_id, inputs, outputs, request_config', 'edit')
  const { customConfigFromReference, materializeCustomReference } = await import('./custom-references')
  if (ref.request_config?.origin === 'custom') throw ServiceError.validation('This is already a custom reference')
  const custom = customConfigFromReference(ref)
  const built = await materializeCustomReference(ctx, ref.integration_id, { custom }, null, { draft: true })
  return createReference(ctx, ref.integration_id, {
    name: (name?.trim() || `${ref.name} (custom)`).slice(0, 160),
    description: ref.description ?? null,
    request_config: built.request_config,
    inputs: built.inputs,
    outputs: built.outputs,
  }, { prebuilt: true })
}
