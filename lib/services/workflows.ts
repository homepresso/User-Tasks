/**
 * Workflow lifecycle: delete (deletion queue), activate / deactivate and
 * published version history. Shared by /api/v1/workflows/{id}[/activate|
 * /deactivate|/versions…] and the MCP workflows_delete / workflows_toggle /
 * workflows_versions_list tools.
 *
 * Mirrors the UI actions (app/actions/automations.ts): delete → workflows.delete,
 * queued hard delete (versions, runs and spawned tasks go with it), audit +
 * sync capture; toggle → workflows.activate, audit + sync capture. Keys
 * restricted to specific workflows only reach those workflows.
 */

import { requireDesignAccess } from './design-access'
import { requireObjectAccess, type ObjectCapability } from './object-access'
import { hasPerm, requirePerm, ServiceError, type ServiceContext } from './context'
import { diffValues } from '@/lib/portability/plan'
import { WORKFLOW_DEFINITION_FIELDS } from '@/lib/api-schemas/workflows'
import { applyPage, audit, dbError, queueDeletion, serviceRoleClient, syncChange, type Page } from './_shared'
import { assertWorkflowActivatable } from '@/lib/packages/activation'
import { invalidateDataTableTriggerCache } from '@/lib/data-table-workflow-triggers'
import { isPlainObject } from '@/lib/utils/guards'
import { pinWorkflowForms } from './forms'
import { pinWorkflowAgents } from '@/lib/agents/pins'
import { workflowWiringWarnings } from './workflow-wiring'
import { integrityErrors } from '@/lib/workflow-integrity'
import { validateWorkflow } from '@/lib/workflow-validation'
import { entraGroupCapabilities } from '@/lib/directory-sync/entra-groups'
import type { WorkflowNode } from '@/lib/workflow-schema'
import { assertGovernancePublishable } from './workflow-governance'
import { assertInstancePublish, assertInstanceSave } from './instance-admin/authoring'
import { assertObjectsBindable } from './object-bindings'
import { autoLayoutWorkflow, workflowReadabilityChecks } from '@/lib/workflow-readability'

/* eslint-disable @typescript-eslint/no-explicit-any -- workflow rows are untyped here */

const VERSION_LIST_COLUMNS = 'id, workflow_id, version_number, is_active, publish_notes, trigger_type, published_by, published_at'

function requireWorkflowScope(ctx: ServiceContext, workflowId: string) {
  const allow = ctx.resourceScopes?.workflow_ids
  if (allow?.length && !allow.includes(workflowId)) {
    throw ServiceError.forbidden('Forbidden: this credential is not allowed to access that workflow')
  }
}

/**
 * The credential's workflow allowlist, then the asset scope (Personal
 * builder, lib/asset-scope.ts): their own workflows and the ones granted to
 * them for `capability` only (not found / forbidden like a restricted object).
 */
export async function requireWorkflowAccess(ctx: ServiceContext, workflowId: string, capability: ObjectCapability = 'view') {
  requireWorkflowScope(ctx, workflowId)
  await requireObjectAccess(ctx, 'workflow', workflowId, capability)
}

async function loadOwned(ctx: ServiceContext, workflowId: string, capability: ObjectCapability = 'view') {
  await requireWorkflowAccess(ctx, workflowId, capability)
  const { data, error } = await (ctx.supabase as any).from('workflows')
    .select('id, name, is_active').eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Workflow not found')
  return data as { id: string; name: string; is_active: boolean }
}

/** Queue the workflow for deletion (definition, versions, runs and the tasks it spawned). */
export async function deleteWorkflow(ctx: ServiceContext, workflowId: string) {
  requirePerm(ctx, 'workflows.delete')
  const workflow = await loadOwned(ctx, workflowId, 'delete')
  await queueDeletion(ctx, 'workflow', workflowId, { name: workflow.name ?? null })
  invalidateDataTableTriggerCache(ctx.tenantId)
  await audit(ctx, {
    objectType: 'workflow', objectId: workflowId, action: 'delete',
    summary: `Queued deletion for workflow "${workflow.name}"`,
  })
  await syncChange(ctx, 'workflow', workflow, 'delete')
  return { deleted: true as const, id: workflowId, queued: true }
}

/** Package installs with incomplete setup keep their workflows inactive (lib/packages/activation). */
async function assertActivatable(ctx: ServiceContext, workflowId: string) {
  let admin
  try {
    admin = await serviceRoleClient(ctx)
  } catch {
    return // no service-role credentials configured (unit tests)
  }
  await assertWorkflowActivatable(admin, workflowId, ctx.tenantId)
}

/** Activate or deactivate (active workflows respond to their triggers). */
export async function setWorkflowActive(ctx: ServiceContext, workflowId: string, active: boolean) {
  requirePerm(ctx, 'workflows.activate')
  const workflow = await loadOwned(ctx, workflowId, 'edit')
  if (active && !workflow.is_active) await assertActivatable(ctx, workflowId)
  const { error } = await (ctx.supabase as any).from('workflows')
    .update({ is_active: active }).eq('id', workflowId).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)
  invalidateDataTableTriggerCache(ctx.tenantId)
  if (workflow.is_active !== active) {
    await audit(ctx, {
      objectType: 'workflow', objectId: workflowId, action: 'toggle',
      summary: active ? 'Activated workflow' : 'Deactivated workflow',
      diff: { is_active: { before: workflow.is_active, after: active } },
    })
    await syncChange(ctx, 'workflow', workflow)
  }
  return { id: workflowId, is_active: active }
}

export async function listWorkflowVersions(ctx: ServiceContext, workflowId: string, page: Page) {
  requirePerm(ctx, 'workflows.view')
  await loadOwned(ctx, workflowId)
  const query = (ctx.supabase as any).from('workflow_versions')
    .select(VERSION_LIST_COLUMNS, { count: 'exact' })
    .eq('workflow_id', workflowId)
    .eq('tenant_id', ctx.tenantId)
    .order('version_number', { ascending: false })
  const [{ data, count, error }, live] = await Promise.all([
    applyPage(query, page),
    // Best effort: a failing count must not fail the version list.
    Promise.resolve()
      .then(() => (ctx.supabase as any).rpc('workflow_live_instance_counts', { p_tenant_id: ctx.tenantId, p_workflow_id: workflowId }))
      .catch(() => ({ data: [] })),
  ])
  if (error) throw dbError(error)
  // Live (waiting / paused) runs per version; 0 when the count is unavailable.
  const liveByVersion = new Map(((live?.data ?? []) as Array<{ version_id: string | null; instances: number }>).map((r) => [r.version_id, Number(r.instances) || 0]))
  const versions = ((data ?? []) as any[]).map((v) => ({ ...v, active_instances: liveByVersion.get(v.id) ?? 0 }))
  return { versions, total: (count ?? versions.length) as number }
}

/** One published snapshot with its full definition (nodes, edges, trigger config, variables). */
export async function getWorkflowVersion(ctx: ServiceContext, workflowId: string, versionId: string) {
  requirePerm(ctx, 'workflows.view')
  await loadOwned(ctx, workflowId)
  const { data, error } = await (ctx.supabase as any).from('workflow_versions')
    .select('*').eq('id', versionId).eq('workflow_id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Workflow version not found')
  return data
}

// ─── Authoring: definition read, create, update (draft) and publish ───
//
// Shared by POST /api/v1/workflows, /api/v1/workflows/{id}[/definition|
// /publish] and the MCP workflows_get_definition / workflows_create /
// workflows_update / workflows_publish tools. Same draft model as the editor
// (app/actions/automations.ts): saving edits the draft and sets
// has_unpublished_changes; publishing snapshots the draft into a new active
// workflow_versions row, which is what runs execute.

export { WORKFLOW_DEFINITION_FIELDS, unwrapWorkflowBody } from '@/lib/api-schemas/workflows'

export type WorkflowDefinitionField = (typeof WORKFLOW_DEFINITION_FIELDS)[number]
export type WorkflowDefinition = { [K in WorkflowDefinitionField]: any }

export interface WorkflowWriteInput extends Partial<WorkflowDefinition> {
  is_active?: boolean
  publish?: boolean
  publish_notes?: string | null
  /**
   * Canvas layout of the nodes sent (lib/workflow-readability autoLayoutWorkflow):
   * "auto" always Tidies, "keep" saves positions as sent; omitted, the server
   * Tidies only a missing / degenerate layout and places new steps that have
   * no position.
   */
  layout?: 'auto' | 'keep' | null
}

export interface WorkflowLayoutOptions {
  /** Ids of nodes the caller sent without a position (defaults were filled in before the save). */
  unplacedNodeIds?: string[]
}

/** The layout step of a write that sends nodes, and its summary for the result. */
function laidOut(nodes: unknown, edges: unknown, swimlanes: unknown, layout: WorkflowWriteInput['layout'], unplaced: string[] | undefined) {
  if (!Array.isArray(nodes) || !Array.isArray(edges)) return null
  const lanes = Array.isArray(swimlanes) ? swimlanes.filter((l) => isPlainObject(l) && typeof l.id === 'string' && Number.isFinite(l.y) && Number.isFinite(l.height)) as any[] : undefined
  const res = autoLayoutWorkflow({ nodes: nodes as WorkflowNode[], edges: edges as any[], swimlanes: lanes, layout: layout ?? null, unplaced })
  return { nodes: res.nodes, swimlanes: res.outcome === 'tidied' && lanes?.length ? res.swimlanes : undefined, summary: { outcome: res.outcome, reason: res.reason } }
}

/** Readability tips of a saved definition (never block). */
export function readabilityOf(def: { name?: unknown; description?: unknown; nodes?: unknown; edges?: unknown; user_variables?: unknown; trigger_config?: unknown }) {
  try {
    return workflowReadabilityChecks({ name: def.name as string, description: def.description === undefined ? undefined : (def.description ?? null) as string | null, nodes: (Array.isArray(def.nodes) ? def.nodes : []) as WorkflowNode[], edges: (Array.isArray(def.edges) ? def.edges : []) as any[], user_variables: Array.isArray(def.user_variables) ? def.user_variables : [], trigger_config: def.trigger_config })
  } catch {
    return []
  }
}

const DEFINITION_DEFAULTS: Record<WorkflowDefinitionField, unknown> = {
  name: '', description: null, trigger_type: 'manual', trigger_config: {}, nodes: [], edges: [],
  user_variables: [], swimlanes: [], sections: [], tags: [],
}

/** The author payload (exactly what PATCH /workflows/{id} and POST /workflows accept) from a workflow row. */
export function toWorkflowDefinition(row: Record<string, any>): WorkflowDefinition {
  const out = {} as WorkflowDefinition
  for (const field of WORKFLOW_DEFINITION_FIELDS) out[field] = row[field] ?? DEFINITION_DEFAULTS[field]
  return out
}

function middlewareViolation(triggerType: string, nodes: unknown[]): string | null {
  if (triggerType !== 'middleware_received') return null
  if (nodes.some((node) => isPlainObject(node) && node.type === 'user_task')) {
    return 'Middleware workflows cannot contain user_task nodes. Remove user tasks before adding or publishing middleware flows.'
  }
  if (nodes.length > 0 && !nodes.some((node) => isPlainObject(node) && node.type === 'end_workflow')) {
    return 'Middleware workflows must include an end_workflow node so the synchronous response can be returned to the caller.'
  }
  return null
}

/** Node ids unique, every edge endpoint a known node, middleware rules. */
function validateGraph(triggerType: string, nodes: unknown, edges: unknown) {
  if (!Array.isArray(nodes)) throw ServiceError.validation('nodes must be an array')
  if (!Array.isArray(edges)) throw ServiceError.validation('edges must be an array')
  const ids = new Set<string>()
  for (const node of nodes) {
    if (!isPlainObject(node) || typeof node.id !== 'string' || !node.id) throw ServiceError.validation('Every node needs a string id')
    if (ids.has(node.id)) throw ServiceError.validation(`Duplicate node id '${node.id}'`)
    ids.add(node.id)
  }
  for (const edge of edges) {
    if (!isPlainObject(edge)) throw ServiceError.validation('Every edge must be an object')
    if (!ids.has(edge.source as string)) throw ServiceError.validation(`Edge '${edge.id}' references unknown source node '${edge.source}'`)
    if (!ids.has(edge.target as string)) throw ServiceError.validation(`Edge '${edge.id}' references unknown target node '${edge.target}'`)
  }
  const violation = middlewareViolation(triggerType, nodes)
  if (violation) throw ServiceError.validation(violation)
}

/** The draft definition (what the editor shows), in author-payload shape. */
export async function getWorkflowDefinition(ctx: ServiceContext, workflowId: string): Promise<WorkflowDefinition> {
  requirePerm(ctx, 'workflows.view')
  await requireWorkflowAccess(ctx, workflowId)
  const { data, error } = await (ctx.supabase as any).from('workflows')
    .select(WORKFLOW_DEFINITION_FIELDS.join(', ')).eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Workflow not found')
  return toWorkflowDefinition(data)
}

/**
 * Create a workflow from an author payload. The nodes must include the
 * trigger node (type = trigger_type). `publish: true` also publishes v1
 * (needs workflows.activate).
 */
export async function createWorkflow(ctx: ServiceContext, input: WorkflowWriteInput & { name: string }, options: WorkflowLayoutOptions = {}) {
  // The UI and MCP gate creation on workflows.create, the API has always
  // used workflows.edit: either is enough.
  if (!hasPerm(ctx, 'workflows.create')) requirePerm(ctx, 'workflows.edit')
  if (input.publish) requirePerm(ctx, 'workflows.activate')
  if (ctx.resourceScopes?.workflow_ids?.length) throw ServiceError.forbidden('Creating workflows is not allowed for workflow-scoped credentials')
  const name = String(input.name ?? '').trim()
  if (!name) throw ServiceError.validation('name is required')
  const triggerType = input.trigger_type || 'webhook_received'
  let nodes = input.nodes ?? []
  const edges = input.edges ?? []
  if (!Array.isArray(nodes) || !nodes.some((node) => isPlainObject(node) && node.type === triggerType)) {
    throw ServiceError.validation(`Nodes must include a trigger node of type '${triggerType}'`)
  }
  validateGraph(triggerType, nodes, edges)
  // A workflow written without a usable layout comes out readable (Tidy); a deliberate one is kept.
  const layout = laidOut(nodes, edges, input.swimlanes, input.layout, options.unplacedNodeIds)
  if (layout) nodes = layout.nodes
  const swimlanes = layout?.swimlanes ?? input.swimlanes
  // Restricted tables / references / agents: only someone holding the grant binds them (lib/services/object-bindings).
  await assertObjectsBindable(ctx, nodes)
  // UserTasks instance steps: instance admins only (pen test F-3).
  await assertInstanceSave(ctx, [], nodes, 'workflow')

  const { data, error } = await (ctx.supabase as any).from('workflows').insert({
    tenant_id: ctx.tenantId,
    name,
    description: input.description ?? null,
    trigger_type: triggerType,
    trigger_config: input.trigger_config ?? {},
    nodes,
    edges,
    user_variables: input.user_variables ?? [],
    swimlanes: swimlanes ?? [],
    sections: input.sections ?? [],
    ...(input.tags !== undefined ? { tags: input.tags } : {}),
    is_active: input.publish ? true : (input.is_active ?? false),
    has_unpublished_changes: !input.publish,
    created_by: ctx.actorId,
  }).select('id, name, is_active').single()
  if (error || !data) throw dbError(error, 'Failed to create workflow')
  invalidateDataTableTriggerCache(ctx.tenantId)

  await audit(ctx, {
    objectType: 'workflow', objectId: data.id, action: 'create',
    summary: `Created workflow "${name}"`, metadata: { trigger_type: triggerType },
  })
  await syncChange(ctx, 'workflow', data)

  const published = input.publish ? await publishWorkflow(ctx, data.id, input.publish_notes) : null
  // Wiring warnings (references that will be blank, ignored config keys): advisory, never block the save.
  const warnings = await workflowWiringWarnings(ctx.supabase, ctx.tenantId, { nodes, edges, user_variables: input.user_variables, trigger_type: triggerType, trigger_config: input.trigger_config }, { access: ctx })
  return {
    workflow_id: data.id as string,
    name,
    node_count: nodes.length,
    edge_count: edges.length,
    is_active: published ? true : Boolean(data.is_active),
    published: Boolean(published),
    ...(published ? { version_number: published.version_number, version_id: published.version_id } : {}),
    warnings,
    ...(layout ? { layout: layout.summary } : {}),
    readability: readabilityOf({ name, description: input.description ?? null, nodes, edges, user_variables: input.user_variables, trigger_config: input.trigger_config }),
  }
}

/**
 * Save draft changes. Only the fields given change; a field equal to what is
 * stored is not a change, so sending a fetched definition back unedited
 * reports `changed: false` and leaves has_unpublished_changes alone.
 * `publish: true` then publishes the draft (needs workflows.activate).
 */
export interface WorkflowUpdateOptions {
  /**
   * The draft's updated_at the caller read: a conflict (nothing saved) when
   * the draft was saved since, and the save itself only lands on that
   * version (read-modify-write callers: lib/services/workflow-patch).
   */
  expectedUpdatedAt?: string | null
  /** Skip the wiring warnings (a layout-only save cannot change them). */
  skipWarnings?: boolean
  /** Ids of nodes the caller sent without a position (see WorkflowWriteInput.layout). */
  unplacedNodeIds?: string[]
}

const STALE_DRAFT = 'The workflow draft was changed since you read it. Read it again and retry.'

/**
 * The draft as stored (author payload + updated_at) for an editor: workflows.edit
 * or an Edit grant on it, within the credential's workflow scope.
 */
export async function loadWorkflowDraft(ctx: ServiceContext, workflowId: string): Promise<WorkflowDefinition & { updated_at: string | null }> {
  await requireDesignAccess(ctx, 'workflow', workflowId)
  await requireWorkflowAccess(ctx, workflowId)
  const { data, error } = await (ctx.supabase as any).from('workflows')
    .select(`${WORKFLOW_DEFINITION_FIELDS.join(', ')}, updated_at`).eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!data) throw ServiceError.notFound('Workflow not found')
  return { ...toWorkflowDefinition(data), updated_at: (data.updated_at ?? null) as string | null }
}

export async function updateWorkflow(ctx: ServiceContext, workflowId: string, input: WorkflowWriteInput, options: WorkflowUpdateOptions = {}) {
  // workflows.edit, or (signed in) an Edit grant on this workflow — lib/services/design-access.ts.
  await requireDesignAccess(ctx, 'workflow', workflowId)
  if (input.publish) requirePerm(ctx, 'workflows.activate')
  await requireWorkflowAccess(ctx, workflowId, 'edit')
  const guarded = typeof options.expectedUpdatedAt === 'string' && options.expectedUpdatedAt.length > 0
  const { data: existing, error } = await (ctx.supabase as any).from('workflows')
    .select(`id, is_active, ${WORKFLOW_DEFINITION_FIELDS.join(', ')}${guarded ? ', updated_at' : ''}`).eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!existing) throw ServiceError.notFound('Workflow not found')
  if (guarded && existing.updated_at !== options.expectedUpdatedAt) throw new ServiceError('conflict', STALE_DRAFT, { status: 409, details: { updated_at: existing.updated_at ?? null } })

  const before = toWorkflowDefinition(existing)
  // Nodes sent (or layout "auto"): the layout step — Tidy a missing / degenerate layout, place new steps, keep the rest.
  let layout: ReturnType<typeof laidOut> = null
  if (input.nodes != null || input.layout === 'auto') {
    layout = laidOut(input.nodes ?? before.nodes, input.edges ?? before.edges, input.swimlanes ?? before.swimlanes, input.layout, options.unplacedNodeIds)
    if (layout) input = { ...input, nodes: layout.nodes, ...(layout.swimlanes ? { swimlanes: layout.swimlanes } : {}) }
  }
  const changes: Record<string, unknown> = {}
  for (const field of WORKFLOW_DEFINITION_FIELDS) {
    // null clears a field: back to its default ([] / {}), description stays null.
    const value = input[field] === null ? DEFINITION_DEFAULTS[field] : input[field]
    if (value === undefined) continue
    if (field === 'trigger_type' && !value) throw ServiceError.validation('trigger_type cannot be empty')
    if (field === 'name' && !String(value).trim()) throw ServiceError.validation('name cannot be empty')
    if (diffValues(before[field], value).length > 0) changes[field] = field === 'name' ? String(value).trim() : value
  }
  if (changes.nodes !== undefined || changes.edges !== undefined || changes.trigger_type !== undefined) {
    validateGraph(
      String(changes.trigger_type ?? before.trigger_type),
      changes.nodes ?? before.nodes,
      changes.edges ?? before.edges,
    )
  }
  if (changes.nodes !== undefined) await assertObjectsBindable(ctx, changes.nodes, before.nodes)
  if (changes.nodes !== undefined) await assertInstanceSave(ctx, before.nodes, changes.nodes, 'workflow')
  const activeChange = input.is_active !== undefined && input.is_active !== Boolean(existing.is_active)
  if (activeChange) requirePerm(ctx, 'workflows.activate')
  if (activeChange && input.is_active) await assertActivatable(ctx, workflowId)

  const changedFields = Object.keys(changes)
  let savedAt: string | null = guarded ? (existing.updated_at ?? null) : null
  if (changedFields.length || activeChange) {
    const update: Record<string, unknown> = { ...changes }
    if (changedFields.length) update.has_unpublished_changes = true
    if (activeChange) update.is_active = input.is_active
    let query = (ctx.supabase as any).from('workflows').update(update).eq('id', workflowId).eq('tenant_id', ctx.tenantId)
    if (guarded) query = query.eq('updated_at', existing.updated_at).select('updated_at').maybeSingle()
    const { data: saved, error: updateError } = await query
    if (updateError) throw dbError(updateError, 'Failed to update workflow')
    if (guarded && !saved) throw new ServiceError('conflict', STALE_DRAFT, { status: 409 })
    if (guarded) savedAt = (saved.updated_at ?? null) as string | null
    invalidateDataTableTriggerCache(ctx.tenantId)
    await audit(ctx, {
      objectType: 'workflow', objectId: workflowId, action: 'update',
      summary: `Updated workflow "${String(changes.name ?? before.name)}"`,
      metadata: { fields: [...changedFields, ...(activeChange ? ['is_active'] : [])] },
    })
    await syncChange(ctx, 'workflow', { id: workflowId, name: String(changes.name ?? before.name) })
  }

  const published = input.publish ? await publishWorkflow(ctx, workflowId, input.publish_notes) : null
  // Wiring warnings for the saved draft (advisory, never block the save).
  const warnings = options.skipWarnings ? [] : await workflowWiringWarnings(ctx.supabase, ctx.tenantId, {
    nodes: changes.nodes ?? before.nodes,
    edges: changes.edges ?? before.edges,
    user_variables: changes.user_variables ?? before.user_variables,
    trigger_type: changes.trigger_type ?? before.trigger_type,
    trigger_config: changes.trigger_config ?? before.trigger_config,
  }, { access: ctx })
  return {
    workflow_id: workflowId,
    name: String(changes.name ?? before.name),
    changed: changedFields.length > 0 || activeChange,
    updated_fields: [...changedFields, ...(activeChange ? ['is_active'] : [])],
    ...(guarded ? { updated_at: savedAt } : {}),
    published: Boolean(published),
    ...(published ? { version_number: published.version_number, version_id: published.version_id } : {}),
    warnings,
    ...(layout && input.layout !== 'keep' ? { layout: layout.summary } : {}),
    ...(options.skipWarnings ? {} : { readability: readabilityOf({ name: changes.name ?? before.name, description: changes.description !== undefined ? changes.description : (before.description ?? null), nodes: changes.nodes ?? before.nodes, edges: changes.edges ?? before.edges, user_variables: changes.user_variables ?? before.user_variables, trigger_config: changes.trigger_config ?? before.trigger_config }) }),
  }
}

/** Refused (validation, with the node errors) when the workflow's steps have errors the editor blocks publishing on. */
export async function assertPublishable(ctx: ServiceContext, workflow: { nodes?: unknown; trigger_type?: unknown }) {
  const nodes = (Array.isArray(workflow.nodes) ? workflow.nodes : []) as WorkflowNode[]
  // AAD group assignment needs the workspace's Entra ID connection (as the editor and workflows_validate check it).
  const usesAadGroup = nodes.some((node: any) => node?.type === 'user_task' && node?.config?.assignment_type === 'aad_group')
  const entraGroups = usesAadGroup
    ? (await entraGroupCapabilities(ctx.supabase as any, ctx.tenantId).catch(() => null))?.entraGroups
    : undefined
  const validation = validateWorkflow(nodes, String(workflow.trigger_type ?? '') || undefined, { entraGroups })
  if (validation.valid) return
  const lines = validation.nodeErrors.flatMap((n) => n.errors.map((e) => `${n.nodeLabel || n.nodeId}: ${e}`))
  throw ServiceError.validation(`The workflow can't be published until ${validation.totalErrors === 1 ? 'this step problem is' : `these ${validation.totalErrors} step problems are`} fixed (the editor blocks publishing on them too): ${lines.slice(0, 8).join('; ')}${lines.length > 8 ? '; …' : ''}`, { node_errors: validation.nodeErrors })
}

/** Snapshot the current draft as the next active version (what runs execute) and activate the workflow. */
export async function publishWorkflow(ctx: ServiceContext, workflowId: string, notes?: string | null, options: { onConflict?: 'keep_both' | 'take_over' | null } = {}) {
  requirePerm(ctx, 'workflows.activate')
  await requireWorkflowAccess(ctx, workflowId, 'edit')
  const db = ctx.supabase as any
  const { data: workflow, error } = await db.from('workflows')
    .select('*').eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!workflow) throw ServiceError.notFound('Workflow not found')
  validateGraph(String(workflow.trigger_type ?? ''), workflow.nodes ?? [], workflow.edges ?? [])
  // The editor's publish gate (workflow-builder: Publish is disabled while validateWorkflow reports errors), on every path:
  // REST, MCP, the Agent's run-now, packages and extensions publish only what the editor would.
  await assertPublishable(ctx, workflow)
  // Governance steps (roles, retention changes) publish only for someone who holds their permission.
  assertGovernancePublishable(ctx, workflow.nodes ?? [])
  // UserTasks instance steps: published by an instance admin only (pen test F-3).
  await assertInstancePublish(ctx, workflow.nodes ?? [], 'workflow')
  // Restricted objects the steps use: the publisher vouches, so they must hold the grants (lib/services/object-bindings).
  await assertObjectsBindable(ctx, workflow.nodes ?? [])
  // The integrity check (lib/workflow-integrity.ts): what cannot work refuses the publish; the rest is returned.
  const integrity = await publishIntegrity(ctx, workflow)
  await assertActivatable(ctx, workflowId)
  // Extension steps (ext.<id>.*): installed, enabled and licensed, or no publish (402 / 403).
  if ((workflow.nodes ?? []).some((n: { type?: unknown }) => typeof n?.type === 'string' && n.type.startsWith('ext.'))) {
    const { assertWorkflowExtensionsPublishable } = await import('@/lib/extensions/workflow-gate')
    await assertWorkflowExtensionsPublishable(ctx.tenantId, workflow.nodes)
    // Trigger overlaps with other workflows (TriggerHandler.conflicts): answered in the draft or by on_conflict, else no publish.
    const { resolveConflictsForPublish, TriggerConflictError } = await import('@/lib/extensions/trigger-conflicts')
    try {
      await resolveConflictsForPublish({ tenantId: ctx.tenantId, actorId: ctx.actorId, permissions: ctx.permissions }, workflowId, workflow.nodes, options.onConflict)
    } catch (e) {
      if (e instanceof TriggerConflictError) throw new ServiceError('conflict', e.message, { status: 409, details: { code: 'trigger_conflict', conflicts: e.conflicts } })
      const { isExtensionError } = await import('@/lib/extensions/sdk')
      if (isExtensionError(e)) throw new ServiceError((e as any).code, (e as any).message, { status: (e as any).status })
      throw e
    }
  }

  const { data: last, error: lastError } = await db.from('workflow_versions')
    .select('version_number').eq('workflow_id', workflowId).eq('tenant_id', ctx.tenantId)
    .order('version_number', { ascending: false }).limit(1).maybeSingle()
  if (lastError) throw dbError(lastError)
  const versionNumber = (last?.version_number ?? 0) + 1

  const { error: deactivateError } = await db.from('workflow_versions')
    .update({ is_active: false }).eq('workflow_id', workflowId).eq('tenant_id', ctx.tenantId).eq('is_active', true)
  if (deactivateError) throw dbError(deactivateError)

  // Linked reusable forms are pinned to their current version in the snapshot.
  // Linked reusable forms and Run Agent steps' agents are pinned to their current versions in the snapshot.
  const serviceDb = await serviceRoleClient(ctx)
  const pinned = await pinWorkflowForms(serviceDb, ctx.tenantId, workflow.nodes, workflow.trigger_config ?? {})
  pinned.nodes = await pinWorkflowAgents(serviceDb, ctx.tenantId, pinned.nodes)
  const { data: version, error: versionError } = await db.from('workflow_versions').insert({
    workflow_id: workflowId,
    tenant_id: ctx.tenantId,
    version_number: versionNumber,
    nodes: pinned.nodes,
    edges: workflow.edges,
    user_variables: workflow.user_variables ?? [],
    swimlanes: workflow.swimlanes ?? [],
    sections: workflow.sections ?? [],
    trigger_type: workflow.trigger_type,
    trigger_config: pinned.trigger_config,
    publish_notes: notes || null,
    published_by: ctx.actorId,
    is_active: true,
  }).select('id').single()
  if (versionError || !version) throw dbError(versionError, 'Failed to publish workflow')

  const { error: pointError } = await db.from('workflows').update({
    published_version_id: version.id,
    has_unpublished_changes: false,
    is_active: true,
  }).eq('id', workflowId).eq('tenant_id', ctx.tenantId)
  if (pointError) throw dbError(pointError)
  invalidateDataTableTriggerCache(ctx.tenantId)

  await audit(ctx, {
    objectType: 'workflow', objectId: workflowId, action: 'publish',
    summary: `Published version ${versionNumber} of "${workflow.name}"`,
    metadata: { version_number: versionNumber, version_id: version.id, publish_notes: notes ?? null },
  })
  await syncChange(ctx, 'workflow', workflow)
  return { workflow_id: workflowId, published: true as const, version_number: versionNumber, version_id: version.id as string, ...(integrity.length ? { warnings: integrity } : {}) }
}

/**
 * Publish's integrity gate: severity `error` (a missing table / form /
 * template / decision table, a placeholder id, no edges) refuses the
 * publish with the list; the other warnings are returned with the result.
 * Read with the service-role client (tenant-filtered), so what the
 * publisher can't see is not mistaken for missing.
 */
export async function publishIntegrity(ctx: ServiceContext, workflow: Record<string, any>) {
  let db: any = ctx.supabase
  try { db = await serviceRoleClient(ctx) } catch { /* unit tests: no service-role credentials */ }
  const warnings = await workflowWiringWarnings(db, ctx.tenantId, {
    nodes: workflow.nodes, edges: workflow.edges, user_variables: workflow.user_variables, trigger_type: workflow.trigger_type, trigger_config: workflow.trigger_config,
  }, { access: ctx })
  const errors = integrityErrors(warnings)
  if (errors.length) {
    const lines = errors.map((w) => `${w.node_label}: ${w.message}`)
    throw ServiceError.validation(`The workflow can't be published until ${errors.length === 1 ? 'this problem is' : `these ${errors.length} problems are`} fixed: ${lines.slice(0, 8).join('; ')}${lines.length > 8 ? '; …' : ''}`, { integrity_errors: errors })
  }
  return warnings.filter((w) => w.severity !== 'info')
}

/**
 * The agent versions the published workflow's Run Agent steps are pinned to,
 * with each agent's current version (designer: "pinned to v3 · newer v5").
 */
export async function getWorkflowAgentPins(ctx: ServiceContext, workflowId: string) {
  requirePerm(ctx, 'workflows.view')
  await requireWorkflowAccess(ctx, workflowId)
  const db = ctx.supabase as any
  const { data: workflow } = await db.from('workflows').select('id, published_version_id').eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (!workflow) throw ServiceError.notFound('Workflow not found')
  const { agentPins, currentAgentVersions } = await import('@/lib/agents/pins')
  let pins: ReturnType<typeof agentPins> = []
  let versionNumber: number | null = null
  if (workflow.published_version_id) {
    const { data: version } = await db.from('workflow_versions').select('version_number, nodes').eq('id', workflow.published_version_id).eq('tenant_id', ctx.tenantId).maybeSingle()
    pins = agentPins(version?.nodes)
    versionNumber = version?.version_number ?? null
  }
  const current = await currentAgentVersions(await serviceRoleClient(ctx), ctx.tenantId, pins.map((p) => p.agent_id))
  return {
    workflow_id: workflowId,
    published_version_number: versionNumber,
    pins: pins.map((p) => ({ ...p, current_version: current.get(p.agent_id) ?? null })),
  }
}

/**
 * Re-pin Run Agent steps of the PUBLISHED version to their agents' current
 * versions (one step, or all) — published as a new workflow version that is
 * otherwise identical to the live one; draft changes are not published.
 */
export async function updatePinnedAgentVersion(ctx: ServiceContext, workflowId: string, nodeId?: string | null) {
  requirePerm(ctx, 'workflows.activate')
  await requireWorkflowAccess(ctx, workflowId, 'edit')
  const db = ctx.supabase as any
  const { data: workflow } = await db.from('workflows').select('id, name, published_version_id').eq('id', workflowId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (!workflow) throw ServiceError.notFound('Workflow not found')
  if (!workflow.published_version_id) throw ServiceError.validation('The workflow has no published version — publish it first')
  const { data: live, error } = await db.from('workflow_versions').select('*').eq('id', workflow.published_version_id).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (error) throw dbError(error)
  if (!live) throw ServiceError.notFound('Published version not found')
  // A re-pin publishes a new version in this person's name: same governance gate as publishing.
  assertGovernancePublishable(ctx, live.nodes ?? [])
  await assertInstancePublish(ctx, live.nodes ?? [], 'workflow')
  const { agentPins, currentAgentVersions, pinAgentVersions } = await import('@/lib/agents/pins')
  const pins = agentPins(live.nodes).filter((p) => !nodeId || p.node_id === nodeId)
  if (!pins.length) throw ServiceError.validation(nodeId ? 'That step is not a Run Agent step of the published version' : 'The published version has no Run Agent steps')
  const current = await currentAgentVersions(await serviceRoleClient(ctx), ctx.tenantId, pins.map((p) => p.agent_id))
  const changes = pins.filter((p) => current.has(p.agent_id) && current.get(p.agent_id) !== p.version)
  if (!changes.length) return { workflow_id: workflowId, updated: false as const, version_number: live.version_number as number, version_id: live.id as string, changes: [] }
  const nodes = nodeId ? pinAgentVersions(live.nodes, current, nodeId) : pinAgentVersions(live.nodes, current)

  const { data: last } = await db.from('workflow_versions').select('version_number').eq('workflow_id', workflowId).eq('tenant_id', ctx.tenantId)
    .order('version_number', { ascending: false }).limit(1).maybeSingle()
  const versionNumber = (last?.version_number ?? 0) + 1
  const summary = changes.map((p) => `${p.node_label ?? p.node_id}: v${p.version ?? '?'} → v${current.get(p.agent_id)}`).join(', ')
  const { error: deactivateError } = await db.from('workflow_versions').update({ is_active: false }).eq('workflow_id', workflowId).eq('tenant_id', ctx.tenantId).eq('is_active', true)
  if (deactivateError) throw dbError(deactivateError)
  const { id: _id, version_number: _n, published_at: _at, publish_notes: _notes, published_by: _by, ...copy } = live
  const { data: version, error: insertError } = await db.from('workflow_versions').insert({
    ...copy, nodes, version_number: versionNumber, is_active: true, published_by: ctx.actorId,
    publish_notes: `Updated agent version pins (${summary}) on version ${live.version_number}`,
  }).select('id').single()
  if (insertError || !version) throw dbError(insertError, 'Failed to update the agent version')
  const { error: pointError } = await db.from('workflows').update({ published_version_id: version.id }).eq('id', workflowId).eq('tenant_id', ctx.tenantId)
  if (pointError) throw dbError(pointError)
  invalidateDataTableTriggerCache(ctx.tenantId)
  await audit(ctx, {
    objectType: 'workflow', objectId: workflowId, action: 'publish',
    summary: `Updated agent version pins of "${workflow.name}" (version ${versionNumber}): ${summary}`,
    metadata: { version_number: versionNumber, version_id: version.id, agent_pins: changes.map((p) => ({ node_id: p.node_id, agent_id: p.agent_id, from: p.version, to: current.get(p.agent_id) })) },
  })
  await syncChange(ctx, 'workflow', { id: workflowId, name: workflow.name })
  return { workflow_id: workflowId, updated: true as const, version_number: versionNumber, version_id: version.id as string, changes: changes.map((p) => ({ node_id: p.node_id, from: p.version, to: current.get(p.agent_id) ?? null })) }
}

/** Star / unstar a node type in the designer palette (favorites are tenant-wide). */
export async function setNodeFavorite(ctx: ServiceContext, nodeType: string, favorite: boolean) {
  requirePerm(ctx, 'workflows.edit')
  const type = String(nodeType ?? '').trim()
  if (!type || type.length > 100) throw ServiceError.validation('nodeType is required')
  const db = ctx.supabase as any
  const { error } = favorite
    ? await db.from('node_favorites').insert({ tenant_id: ctx.tenantId, node_type: type })
    : await db.from('node_favorites').delete().eq('tenant_id', ctx.tenantId).eq('node_type', type)
  // Starring twice is not an error.
  if (error && error.code !== '23505') throw dbError(error, 'Failed to update favorites')
  return { node_type: type, favorite }
}
