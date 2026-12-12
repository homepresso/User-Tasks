/**
 * Integrity warnings (lib/workflow-integrity.ts: wiring + flow + references)
 * for programmatic builders: REST create / update, MCP workflows_create /
 * workflows_update / workflows_validate, publish, and the Agent (through
 * workflows_validate). What the nodes name is read once per kind (one query
 * each): linked forms (so `{{form.<key>}}` and User Task fields are checked
 * even when a node has no cached `fields` copy), data tables (columns),
 * decision tables (inputs / outputs), email templates, sub-workflows,
 * agents, API references, custom actions, retention policies, teams, people
 * and roles. Items of a build that are not created yet (`planned`) are
 * checked as if they existed. Never throws: warnings are advisory (callers
 * decide what blocks, e.g. publish refuses `severity: 'error'`).
 */

import { agentParameterSpecs } from '@/lib/agents/parameters'
import type { LinkedFormLike, PickerWorkflowVariable } from '@/lib/workflow-data-picker'
import type { WiringWarning } from '@/lib/workflow-wiring'
import { checkWorkflowIntegrity, collectWorkflowDependencyIds, type CatalogItem, type DependencyKind, type IntegrityCatalog } from '@/lib/workflow-integrity'
import { effectiveAssigneeTargets } from '@/lib/tasks/multi-assignee'
import type { ServiceContext } from '@/lib/services/context'
import { deniedObjectIds } from '@/lib/services/object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- workflow JSON is untyped here */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_WARNINGS = 100
const MAX_IDS = 50

/** Latest versions of the forms `nodes` link (form_id), by id. */
export async function loadWiringForms(db: any, tenantId: string, nodes: unknown): Promise<Record<string, LinkedFormLike>> {
  const ids = new Set<string>()
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const formId = (node as any)?.config?.form_id
    if (typeof formId === 'string' && UUID.test(formId)) ids.add(formId)
  }
  if (!ids.size) return {}
  const { data } = await db.from('forms').select('id, name, version, fields, layout').eq('tenant_id', tenantId).in('id', [...ids].slice(0, 50))
  return Object.fromEntries(((data ?? []) as any[]).map((form) => [String(form.id), { fields: form.fields, layout: form.layout, version: form.version, name: form.name }]))
}

/** Items of the same build that are not created yet, keyed by their stand-in ids (build_plan). */
export interface PlannedItems {
  tables?: Array<{ id: string; name: string; columns?: unknown }>
  forms?: Array<{ id: string; name: string; fields?: unknown; layout?: unknown }>
  decision_tables?: Array<{ id: string; name: string; inputs?: unknown; outputs?: unknown }>
  workflows?: Array<{ id: string; name: string }>
}

const LOADERS: Partial<Record<DependencyKind, { table: string; select: string; item: (row: any) => CatalogItem }>> = {
  data_table: { table: 'custom_tables', select: 'id, name, columns', item: (r) => ({ name: r.name, columns: Array.isArray(r.columns) ? r.columns.map((c: any) => ({ key: String(c?.key ?? ''), name: c?.name, type: c?.type, options: Array.isArray(c?.options) ? c.options.map(String) : undefined })) : [] }) },
  form: { table: 'forms', select: 'id, name, version, fields, layout', item: (r) => ({ name: r.name, fields: Array.isArray(r.fields) ? r.fields : [], layout: r.layout, version: r.version }) },
  decision_table: { table: 'decision_tables', select: 'id, name, inputs, outputs', item: (r) => ({ name: r.name, inputs: Array.isArray(r.inputs) ? r.inputs : [], outputs: Array.isArray(r.outputs) ? r.outputs : [] }) },
  email_template: { table: 'email_templates', select: 'id, name', item: (r) => ({ name: r.name }) },
  workflow: { table: 'workflows', select: 'id, name, is_active', item: (r) => ({ name: r.name, active: r.is_active !== false }) },
  agent: { table: 'agents', select: 'id, name, is_active, output_config', item: (r) => ({ name: r.name, active: r.is_active !== false, ...(agentParameterSpecs(r.output_config).length ? { parameters: agentParameterSpecs(r.output_config) } : {}) }) },
  reference: { table: 'integration_references', select: 'id, name, integration_id', item: (r) => ({ name: r.name }) },
  workflow_activity: { table: 'custom_workflow_activities', select: 'id, name', item: (r) => ({ name: r.name }) },
  retention_policy: { table: 'retention_policies', select: 'id, name', item: (r) => ({ name: r.name }) },
  team: { table: 'teams', select: 'id, name', item: (r) => ({ name: r.name }) },
  role: { table: 'roles', select: 'id, name', item: (r) => ({ name: r.name }) },
}

function plannedItems(planned: PlannedItems | null | undefined): Array<[DependencyKind, string, CatalogItem]> {
  const out: Array<[DependencyKind, string, CatalogItem]> = []
  for (const t of planned?.tables ?? []) out.push(['data_table', t.id, LOADERS.data_table!.item(t)])
  for (const f of planned?.forms ?? []) out.push(['form', f.id, LOADERS.form!.item(f)])
  for (const d of planned?.decision_tables ?? []) out.push(['decision_table', d.id, LOADERS.decision_table!.item(d)])
  for (const w of planned?.workflows ?? []) out.push(['workflow', w.id, { name: w.name }])
  return out
}

/** Object-grant lookups of the caller (whose grants trim what the catalog may describe). */
interface RestrictionCheck { denied: (kind: DependencyKind, row: any) => boolean }

async function restrictionsFor(access: ServiceContext | null | undefined): Promise<RestrictionCheck | null> {
  if (!access) return null
  // Fail closed: when the grants can't be read, nothing restricted is described.
  const [tables, agents, integrations] = await Promise.all([
    deniedObjectIds(access, 'data_table', 'view').catch(() => null),
    deniedObjectIds(access, 'agent', 'view').catch(() => null),
    deniedObjectIds(access, 'integration', 'view').catch(() => null),
  ])
  return {
    denied: (kind, row) => {
      const id = String(row?.id ?? '')
      if (kind === 'data_table') return tables === null || tables.has(id)
      if (kind === 'agent') return agents === null || agents.has(id)
      if (kind === 'reference') return integrations === null || integrations.has(String(row?.integration_id ?? ''))
      return false
    },
  }
}

/**
 * What exists of the ids the workflow names (each kind read once; a kind
 * whose read fails stays unchecked, so nothing is reported missing on a
 * failed read). With `access`, objects the caller's grants hide (restricted
 * data tables, agents, references of restricted integrations) are neither
 * described (name, columns) nor reported missing: they are left unchecked.
 */
export async function loadIntegrityCatalog(db: any, tenantId: string, input: { nodes: unknown; triggerType?: string | null; triggerConfig?: unknown }, planned?: PlannedItems | null, access?: ServiceContext | null): Promise<IntegrityCatalog> {
  const nodes = Array.isArray(input.nodes) ? input.nodes : []
  const refs = collectWorkflowDependencyIds(nodes, String(input.triggerType ?? ''), input.triggerConfig ?? {})
  const catalog: IntegrityCatalog = { checked: new Set(), items: {}, planned: new Set(), restricted: new Set() }
  const restrictions = await restrictionsFor(access)
  for (const [kind, id, item] of plannedItems(planned)) {
    catalog.planned!.add(id)
    ;(catalog.items[kind] ??= new Map()).set(id, item)
  }
  const ids = (kind: DependencyKind) => [...refs[kind].keys()].filter((id) => UUID.test(id) && !catalog.planned!.has(id)).slice(0, MAX_IDS)
  const reads: Array<Promise<void>> = []
  for (const [kind, loader] of Object.entries(LOADERS) as Array<[DependencyKind, NonNullable<(typeof LOADERS)[DependencyKind]>]>) {
    const wanted = ids(kind)
    if (!wanted.length) { catalog.checked.add(kind); continue }
    reads.push((async () => {
      const { data, error } = await db.from(loader.table).select(loader.select).eq('tenant_id', tenantId).in('id', wanted)
      if (error || !Array.isArray(data)) return
      const map = (catalog.items[kind] ??= new Map())
      for (const row of data) {
        if (!row?.id) continue
        if (restrictions?.denied(kind, row)) { catalog.restricted!.add(String(row.id)); continue }
        map.set(String(row.id), loader.item(row))
      }
      catalog.checked.add(kind)
    })().catch(() => undefined))
  }
  // People: active members of this workspace.
  const people = ids('user')
  if (people.length) {
    reads.push((async () => {
      const { data, error } = await db.from('user_memberships').select('user_id').eq('tenant_id', tenantId).eq('is_active', true).in('user_id', people)
      if (error || !Array.isArray(data)) return
      const map = (catalog.items.user ??= new Map())
      for (const row of data) if (row?.user_id) map.set(String(row.user_id), { name: String(row.user_id) })
      catalog.checked.add('user')
    })().catch(() => undefined))
  } else catalog.checked.add('user')
  await Promise.all(reads)
  // Teams named by steps: how many members (an empty team's tasks reach nobody).
  const teams = [...(catalog.items.team?.keys() ?? [])].filter((id) => !catalog.planned!.has(id))
  if (teams.length) {
    try {
      const { data, error } = await db.from('user_teams').select('team_id').in('team_id', teams)
      if (!error && Array.isArray(data)) for (const id of teams) catalog.items.team!.get(id)!.members = data.filter((r: any) => String(r?.team_id) === id).length
    } catch { /* member counts are advisory */ }
  }
  // Manager assignments: how many active members have no manager.
  const usesManager = nodes.some((n: any) => n?.type === 'user_task' && effectiveAssigneeTargets(n.config).some((t) => t.type === 'initiator_manager' || (t.type === 'variable' && /manager/i.test(t.value))))
  if (usesManager) {
    try {
      const [all, missing] = await Promise.all([
        db.from('user_memberships').select('user_id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('is_active', true),
        db.from('user_memberships').select('user_id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('is_active', true).is('manager_user_id', null),
      ])
      if (!all?.error && !missing?.error && typeof all?.count === 'number' && typeof missing?.count === 'number') catalog.people = { members: all.count, without_manager: missing.count }
    } catch { /* reporting lines are advisory */ }
  }
  return catalog
}

/** The response shape: `{ node_id, node_label, kind, severity?, message, suggestion?, reference?, key? }`. */
export type WorkflowWarning = WiringWarning

export async function workflowWiringWarnings(
  db: any,
  tenantId: string,
  definition: { nodes?: unknown; edges?: unknown; user_variables?: unknown; trigger_type?: unknown; trigger_config?: unknown },
  options: { planned?: PlannedItems | null; access?: ServiceContext | null } = {},
): Promise<WorkflowWarning[]> {
  try {
    const nodes = Array.isArray(definition.nodes) ? definition.nodes : []
    if (!nodes.length) return []
    const triggerType = typeof definition.trigger_type === 'string' && definition.trigger_type ? definition.trigger_type : null
    const catalog = await loadIntegrityCatalog(db, tenantId, { nodes, triggerType, triggerConfig: definition.trigger_config }, options.planned, options.access).catch(() => null)
    const linkedForms = catalog ? undefined : await loadWiringForms(db, tenantId, nodes).catch(() => ({}))
    return checkWorkflowIntegrity({
      nodes,
      edges: Array.isArray(definition.edges) ? definition.edges : [],
      workflowVariables: Array.isArray(definition.user_variables) ? (definition.user_variables as PickerWorkflowVariable[]) : [],
      linkedForms: linkedForms ?? null,
      triggerType,
      triggerConfig: definition.trigger_config,
      catalog,
    }).slice(0, MAX_WARNINGS)
  } catch {
    return []
  }
}
