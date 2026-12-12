/**
 * Binding restricted objects into a workflow (object grants, design time).
 *
 * A workflow step that points at a data table, an API reference (its
 * integration), an integration or an agent runs as the WORKFLOW — the
 * publisher vouches for it (lib/services/object-access assertRunMayUseObject,
 * checked again at run time). So whoever binds or publishes a step over a
 * RESTRICTED object (one with grants) must hold the grant themselves:
 *
 *  - data table: View (Update Data Table writes are checked at run time
 *    against the publisher's Edit grant);
 *  - reference / integration: Execute on the integration;
 *  - agent: Execute.
 *
 * A Personal builder (lib/asset-scope.ts) may bind only objects in their
 * scope — their own, or granted to them — including forms (View) and other
 * workflows (Execute); for everyone else forms and workflows never block.
 *
 * Saving a draft checks only the bindings it ADDS (someone editing a
 * workflow that already uses a restricted table isn't blocked by it);
 * publishing checks every binding. Objects without grants never block.
 * Used by lib/services/workflows (create / update / publish), so REST, MCP
 * and the in-app Agent's designer tools all get the same rule, and by the
 * designer's own server actions (app/actions/automations: save draft —
 * including autosave —, restore a version into the draft, publish).
 */

import { isPlainObject } from '@/lib/utils/guards'
import { OBJECT_PERMISSION_META } from '@/lib/object-permission-types'
import { getDb, ServiceError, type ServiceContext } from './context'
import { bypassesGrants, deniedObjectIds, type AccessObjectType, type ObjectCapability } from './object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- free-form node config */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ObjectBinding {
  kind: 'data_table' | 'reference' | 'integration' | 'agent' | 'report' | 'form' | 'workflow'
  id: string
  /** The step (node label or id), or for a form the field / rule. */
  step: string
}

const KEY_KIND: Array<[RegExp, ObjectBinding['kind']]> = [
  [/^(table_?id|tableId|target_table_id|source_table_id|to_table_id)$/, 'data_table'],
  [/^(reference_?id|referenceId|source_reference_id)$/, 'reference'],
  [/^(integration_?id|integrationId)$/, 'integration'],
  [/^(agent_?id|agentId)$/, 'agent'],
  // Forms and other workflows: only a Personal builder's scope restricts them (lib/asset-scope.ts).
  [/^(form_?id|formId|start_form_id)$/, 'form'],
  [/^(sub_workflow_id|workflow_?id|workflowId|child_workflow_id)$/, 'workflow'],
]
/** Forms also embed saved reports (the report control). */
const FORM_KEY_KIND: Array<[RegExp, ObjectBinding['kind']]> = [...KEY_KIND, [/^(report_?id|reportId)$/, 'report']]

function scan(value: unknown, step: string, out: ObjectBinding[], depth: number, maxDepth = 4, kinds = KEY_KIND) {
  if (depth > maxDepth) return
  if (Array.isArray(value)) { for (const item of value) scan(item, step, out, depth + 1, maxDepth, kinds); return }
  if (!isPlainObject(value)) return
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === 'string') {
      const kind = kinds.find(([re]) => re.test(key))?.[1]
      if (kind && UUID.test(v.trim())) out.push({ kind, id: v.trim().toLowerCase(), step })
    } else if (v && typeof v === 'object') scan(v, step, out, depth + 1, maxDepth, kinds)
  }
}

function unique(bindings: ObjectBinding[]): ObjectBinding[] {
  const seen = new Set<string>()
  return bindings.filter((b) => { const k = `${b.kind}:${b.id}`; if (seen.has(k)) return false; seen.add(k); return true })
}

/** The tables, references, integrations and agents a workflow's steps point at (literal ids only). */
export function workflowObjectBindings(nodes: unknown): ObjectBinding[] {
  if (!Array.isArray(nodes)) return []
  const out: ObjectBinding[] = []
  for (const node of nodes as any[]) {
    if (!isPlainObject(node)) continue
    scan((node as any).config, String((node as any).label ?? (node as any).id ?? (node as any).type ?? 'a step'), out, 0)
  }
  return unique(out)
}

/** A form's saved content: what its bindings live in. */
export interface FormBindingContent {
  fields?: unknown
  layout?: unknown
  buttons?: unknown
  header?: unknown
}

/**
 * The tables, references, integrations, agents and reports a form points at
 * (literal ids only): lookups, option sources, Data table fields, dynamic
 * values (fields, List columns, repeating sections), form rules' data steps
 * and reference calls, data events, the layout's data binding, report
 * controls and bar buttons. Each binding names the field or rule it is in.
 */
export function formObjectBindings(content: FormBindingContent | null | undefined): ObjectBinding[] {
  if (!content) return []
  const out: ObjectBinding[] = []
  for (const field of Array.isArray(content.fields) ? content.fields as any[] : []) {
    if (isPlainObject(field)) scan(field, `the field “${String(field.label ?? field.key ?? 'a field')}”`, out, 0, 12, FORM_KEY_KIND)
  }
  const layout = isPlainObject(content.layout) ? content.layout as Record<string, unknown> : null
  for (const rule of Array.isArray(layout?.rules) ? layout!.rules as any[] : []) {
    if (isPlainObject(rule)) scan(rule, `the rule “${String(rule.name ?? rule.id ?? 'a rule')}”`, out, 0, 12, FORM_KEY_KIND)
  }
  if (layout) scan(layout, 'the form layout', out, 0, 12, FORM_KEY_KIND)
  scan(content.buttons, 'the form buttons', out, 0, 12, FORM_KEY_KIND)
  scan(content.header, 'the form header', out, 0, 12, FORM_KEY_KIND)
  return unique(out)
}

/**
 * The bindings of `nodes` that `before` (the saved draft) doesn't already
 * have — what a draft save must check. `before` undefined: every binding.
 * Pure, so a caller can skip opening a context when nothing was added.
 */
export function addedObjectBindings(nodes: unknown, before?: unknown): ObjectBinding[] {
  const existing = before === undefined ? new Set<string>() : new Set(workflowObjectBindings(before).map((b) => `${b.kind}:${b.id}`))
  return workflowObjectBindings(nodes).filter((b) => !existing.has(`${b.kind}:${b.id}`))
}

const NEED: Record<ObjectBinding['kind'], { type: AccessObjectType; capability: ObjectCapability }> = {
  data_table: { type: 'data_table', capability: 'view' },
  form: { type: 'form', capability: 'view' },
  workflow: { type: 'workflow', capability: 'execute' },
  reference: { type: 'integration', capability: 'execute' },
  integration: { type: 'integration', capability: 'execute' },
  agent: { type: 'agent', capability: 'execute' },
  report: { type: 'report', capability: 'view' },
}

/**
 * Throw (403) when the caller binds a restricted object they hold no grant
 * on. `before`: the nodes already saved — their bindings are not re-checked
 * (draft saves); omit to check every binding (publish).
 */
export async function assertObjectsBindable(ctx: ServiceContext, nodes: unknown, before?: unknown): Promise<void> {
  if (bypassesGrants(ctx)) return
  const blocked = await blockedBindings(ctx, addedObjectBindings(nodes, before))
  if (!blocked.length) return
  throw ServiceError.forbidden(`This workflow uses restricted objects you have no grant on (${describeBlocked(blocked)}). A workflow acts with the access of whoever publishes it, so ask an owner or admin for access, or to make this change.`)
}

/**
 * Throw (403) when a form save ADDS a binding to a restricted object the
 * caller holds no grant on — a form reads its sources on its author's
 * authority (lib/services/object-access-forms: open access, anonymous read,
 * a task's lookups), so whoever binds one must hold the grant. `before`: the
 * content already saved (the published form, and a design draft) — its
 * bindings are not re-checked; omit for a new form. Used by createForm /
 * updateForm (REST, MCP, the Agent, config apply, duplicate, the wizard) and
 * the design-draft save / restore (the designer).
 */
export async function assertFormObjectsBindable(ctx: ServiceContext, content: FormBindingContent, before?: FormBindingContent | ReadonlyArray<FormBindingContent | null | undefined> | null): Promise<void> {
  if (bypassesGrants(ctx)) return
  const previous = before == null ? [] : Array.isArray(before) ? before : [before as FormBindingContent]
  const existing = new Set(previous.flatMap((c) => formObjectBindings(c)).map((b) => `${b.kind}:${b.id}`))
  const added = formObjectBindings(content).filter((b) => !existing.has(`${b.kind}:${b.id}`))
  const blocked = await blockedBindings(ctx, added)
  if (!blocked.length) return
  throw ServiceError.forbidden(`This form uses restricted objects you have no grant on (${describeBlocked(blocked)}). A form reads its data with the access of whoever saved it, so ask an owner or admin for access, or to make this change.`)
}

function describeBlocked(blocked: ObjectBinding[]): string {
  return blocked.slice(0, 5).map((b) => `${b.kind === 'reference' ? 'an API reference' : `a ${OBJECT_PERMISSION_META[NEED[b.kind].type].label.toLowerCase()}`} in ${b.step.startsWith('the ') ? b.step : `“${b.step}”`}`).join(', ')
}

/** The bindings the caller may not bind (restricted, no grant for the capability the binding needs). */
async function blockedBindings(ctx: ServiceContext, bindings: ObjectBinding[]): Promise<ObjectBinding[]> {
  if (!bindings.length || bypassesGrants(ctx)) return []
  // References count as their integration.
  const refIds = bindings.filter((b) => b.kind === 'reference').map((b) => b.id)
  const integrationOf = new Map<string, string>()
  if (refIds.length) {
    const { data } = await (getDb(ctx) as any).from('integration_references').select('id, integration_id').eq('tenant_id', ctx.tenantId).in('id', refIds)
    for (const r of (data ?? []) as any[]) integrationOf.set(String(r.id).toLowerCase(), String(r.integration_id))
  }
  const denied = new Map<string, Promise<Set<string>>>()
  const deniedFor = (type: AccessObjectType, capability: ObjectCapability) => {
    const key = `${type}:${capability}`
    if (!denied.has(key)) denied.set(key, deniedObjectIds(ctx, type, capability))
    return denied.get(key)!
  }
  const blocked: ObjectBinding[] = []
  for (const b of bindings) {
    const need = NEED[b.kind]
    const id = b.kind === 'reference' ? integrationOf.get(b.id) : b.id
    if (!id) continue
    if ((await deferredHas(deniedFor(need.type, need.capability), id))) blocked.push(b)
  }
  return blocked
}

async function deferredHas(set: Promise<Set<string>>, id: string): Promise<boolean> {
  return (await set).has(id)
}
