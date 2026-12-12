/**
 * Workflow integrity: the ONE checker every path uses (pure, client-safe).
 *
 *  - Flow (no catalog needed): a User Task outcome with no edge, an edge
 *    label that matches no outcome / branch (the engine never follows it),
 *    condition / switch branches with no path, loop edges the engine reads
 *    as neither "Each item" nor "Done", steps that never run (not reachable
 *    from the trigger), a workflow with steps but no edges, several triggers.
 *  - References (with a catalog of what exists): unknown table / form /
 *    decision table / email template / sub-workflow / agent / API reference
 *    / team / person / role ids, literal placeholders ("<form id>") and
 *    unresolved {{ref:…}}, column keys a table does not have, decision
 *    inputs not mapped, form / column type and select option mismatches,
 *    assignees that resolve to nobody, manager assignment without reporting
 *    lines.
 *
 * checkWorkflowIntegrity = validateWorkflowWiring (references, config keys,
 * prefills) + the two above. Callers: the service's warnings
 * (lib/services/workflow-wiring.ts — REST, MCP create / update / validate,
 * publish), the Agent's self-check and build_plan (through workflows_validate),
 * the workflow designer's status bar and step panel (flow + placeholders).
 *
 * Severity: `error` = it cannot work (a missing object, a placeholder id, a
 * workflow with no edges) — publish refuses it and the Agent never shows it
 * on a card; `warning` = very likely wrong; `info` = a note.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- workflow JSON is untyped here */

import { cachedAgentParameters, parameterMappingWarnings } from './agents/parameter-mappings'
import type { AgentParameterSpec } from './agents/parameters'
import { NODE_CATALOG } from './workflow-schema'
import { getBranchLabels, isErrorEdge } from './workflow-branches'
import { validateWorkflowWiring, type WiringInput, type WiringWarning } from './workflow-wiring'
import { effectiveAssigneeTargets } from './tasks/multi-assignee'
import { dataTableIdOf } from './workflow-table-refs'
import { normalizeTaskFields } from './task-field-schema'
import { normalizeOutcomeLabel, outcomeMatchesLabel } from './workflow-outcomes'

type Node = { id: string; type: string; label?: string; config?: Record<string, any> | null }
type Edge = { id?: string; source: string; target: string; label?: string | null }

const TRIGGER_NODE_TYPES = new Set<string>(NODE_CATALOG.filter((n) => n.category === 'trigger').map((n) => n.type))
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// User Task outcome ↔ edge label: lib/workflow-outcomes.ts (shared with the engine's routing).
export { normalizeOutcomeLabel, outcomeMatchesLabel, staleOutcomeEdge } from './workflow-outcomes'

// ─── Flow ───

function issue(node: Node | null, kind: WiringWarning['kind'], message: string, extra: Partial<WiringWarning> = {}): WiringWarning {
  return { node_id: node?.id ?? '', node_label: node?.label || node?.id || 'Workflow', kind, severity: 'warning', message, ...extra }
}

const lower = (s: unknown) => String(s ?? '').toLowerCase().trim()

/** Is this node a trigger (catalog trigger, or of the workflow's trigger type)? */
function isTrigger(node: Node, triggerType?: string | null) {
  return TRIGGER_NODE_TYPES.has(node.type) || (Boolean(triggerType) && node.type === triggerType)
}

export interface FlowInput { nodes: unknown[]; edges: unknown[]; triggerType?: string | null }

export function workflowFlowWarnings(input: FlowInput): WiringWarning[] {
  const nodes = (Array.isArray(input.nodes) ? input.nodes : []).filter((n: any) => n && typeof n === 'object' && typeof n.id === 'string') as Node[]
  const edges = (Array.isArray(input.edges) ? input.edges : []).filter((e: any) => e && typeof e === 'object') as Edge[]
  const out: WiringWarning[] = []
  const steps = nodes.filter((n) => n.type !== 'section_group' && n.type !== 'live_reference')
  const triggers = steps.filter((n) => isTrigger(n, input.triggerType))
  if (triggers.length > 1) out.push(issue(triggers[1], 'flow', `The workflow has ${triggers.length} trigger steps (${triggers.map((t) => t.label || t.type).join(', ')}) — keep one`))
  if (input.triggerType && triggers.length && !triggers.some((t) => t.type === input.triggerType)) {
    out.push(issue(triggers[0], 'trigger', `trigger_type is "${input.triggerType}" but the trigger step is "${triggers[0].type}"`, { severity: 'error' }))
  }
  const actions = steps.filter((n) => !isTrigger(n, input.triggerType))
  if (actions.length && !edges.length) {
    out.push(issue(triggers[0] ?? null, 'flow', `The workflow has ${actions.length} step${actions.length === 1 ? '' : 's'} but no edges: nothing after the trigger runs — connect the steps (edges: [{ source, target, label? }])`, { severity: 'error', key: 'edges' }))
    return out
  }
  const outgoing = new Map<string, Edge[]>()
  for (const e of edges) outgoing.set(e.source, [...(outgoing.get(e.source) ?? []), e])

  for (const node of steps) {
    const outs = (outgoing.get(node.id) ?? []).filter((e) => !isErrorEdge(e as any))
    const c = node.config ?? {}
    if (node.type === 'user_task') {
      const outcomes = getBranchLabels(node as any)
      const unlabelled = outs.filter((e) => !lower(e.label))
      if (outcomes.length > 1 && unlabelled.length) out.push(issue(node, 'flow', `an edge from "${node.label}" has no label: it runs for EVERY outcome (${outcomes.join(', ')}) — label it with the outcome it is for`, { key: 'edges' }))
      for (const e of outs) {
        if (!lower(e.label) || !outcomes.length) continue
        if (!outcomes.some((o) => outcomeMatchesLabel(e.label, o))) {
          out.push(issue(node, 'flow', `the edge labelled "${e.label}" matches none of the outcomes (${outcomes.join(', ')}) — the engine never follows it`, { key: 'edges', suggestion: closest(String(e.label), outcomes) ?? undefined }))
        }
      }
      if (outs.length && !unlabelled.length) {
        for (const o of outcomes) if (!outs.some((e) => outcomeMatchesLabel(e.label, o))) out.push(issue(node, 'flow', `outcome "${o}" has no edge: when someone chooses ${o} the run ends there (nothing is updated, nobody is told) — add an edge labelled "${o}"`, { key: 'edges' }))
      }
      continue
    }
    if (node.type === 'condition' || node.type === 'switch_case') {
      const labels = getBranchLabels(node as any)
      if (!labels.length) continue
      const fallback = node.type === 'condition' ? ['else', 'false'] : ['default']
      for (const e of outs) {
        const l = lower(e.label)
        const legacy = node.type === 'condition' && (l === 'true' || l === 'false')
        if (!labels.some((x) => lower(x) === l) && !legacy) out.push(issue(node, 'flow', `the edge ${l ? `labelled "${e.label}"` : 'with no label'} matches no branch (${labels.join(', ')}) — the engine never follows it`, { key: 'edges', suggestion: closest(String(e.label ?? ''), labels) ?? undefined }))
      }
      for (const label of labels) {
        const l = lower(label)
        const covered = outs.some((e) => lower(e.label) === l || (node.type === 'condition' && ((l === 'true' && lower(e.label) === 'true') || ((l === 'else' || l === 'false') && lower(e.label) === 'false'))))
        if (covered) continue
        if (fallback.includes(l)) out.push(issue(node, 'flow', `no path for "${label}": when nothing matches, the run ends at "${node.label}"`, { key: 'edges', severity: 'info' }))
        else out.push(issue(node, 'flow', `branch "${label}" has no path: when it matches, the run ends at "${node.label}" — add an edge labelled "${label}"`, { key: 'edges' }))
      }
      continue
    }
    if (node.type === 'loop' || node.type === 'loop_n_times') {
      const body = outs.filter((e) => !lower(e.label) || lower(e.label) === 'each item')
      const done = outs.filter((e) => lower(e.label) === 'done')
      for (const e of outs) if (lower(e.label) && !['each item', 'done'].includes(lower(e.label))) out.push(issue(node, 'flow', `the loop edge labelled "${e.label}" is neither "Each Item" nor "Done" — the engine never follows it`, { key: 'edges', suggestion: /done|after|end|finish/i.test(String(e.label)) ? 'Done' : 'Each Item' }))
      if (outs.length && !body.length) out.push(issue(node, 'flow', `the loop has no "Each Item" edge: its body never runs — label the edge into the body "Each Item"`, { key: 'edges' }))
      if (body.length && !done.length && body.some((e) => !lower(e.label)) && outs.length > 1) out.push(issue(node, 'flow', `the loop's edges have no labels: every edge runs once per item (none after the loop) — label them "Each Item" and "Done"`, { key: 'edges' }))
      continue
    }
    if (node.type === 'parallel') {
      const labels = getBranchLabels(node as any)
      for (const e of outs) if (lower(e.label) && !labels.some((x) => lower(x) === lower(e.label))) out.push(issue(node, 'flow', `the edge labelled "${e.label}" matches no branch (${labels.join(', ')})`, { key: 'edges' }))
      void c
    }
  }

  // Reachability: from the trigger(s), along edges and Go To targets.
  if (triggers.length) {
    const reached = new Set<string>()
    const queue = triggers.map((t) => t.id)
    const byId = new Map(nodes.map((n) => [n.id, n]))
    while (queue.length) {
      const id = queue.shift()!
      if (reached.has(id)) continue
      reached.add(id)
      for (const e of outgoing.get(id) ?? []) queue.push(e.target)
      const n = byId.get(id)
      if (n?.type === 'goto_activity' && n.config?.target_node_id) queue.push(String(n.config.target_node_id))
    }
    for (const n of actions) if (!reached.has(n.id)) out.push(issue(n, 'flow', `"${n.label || n.id}" is not connected to the trigger: it never runs — add an edge into it (or remove it)`, { key: 'edges' }))
  }
  return out
}

function closest(word: string, candidates: string[]): string | null {
  const w = normalizeOutcomeLabel(word)
  if (!w) return null
  let best: string | null = null
  let score = Infinity
  for (const c of candidates) {
    const d = distance(w, normalizeOutcomeLabel(c))
    if (d < score) { score = d; best = c }
  }
  return best && score <= Math.max(2, Math.floor(w.length / 3)) ? best : null
}

function distance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 1; j <= b.length; j++) dp[0][j] = j
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
  return dp[a.length][b.length]
}

// ─── Dependencies (the ids a workflow names) ───

export type DependencyKind = 'workflow' | 'data_table' | 'reference' | 'agent' | 'decision_table' | 'workflow_activity' | 'retention_policy' | 'team' | 'user' | 'role' | 'form' | 'email_template'

/** Every id a workflow's nodes and trigger config name, by kind → id → where ("Label (node id)"). */
export function collectWorkflowDependencyIds(nodes: unknown[], triggerType: string, triggerConfig: any): Record<DependencyKind, Map<string, string[]>> {
  const refs: Record<DependencyKind, Map<string, string[]>> = {
    workflow: new Map(), data_table: new Map(), reference: new Map(), agent: new Map(), decision_table: new Map(), workflow_activity: new Map(),
    retention_policy: new Map(), team: new Map(), user: new Map(), role: new Map(), form: new Map(), email_template: new Map(),
  }
  const add = (kind: DependencyKind, id: unknown, source: string) => {
    const v = String(id ?? '').trim()
    if (!v) return
    refs[kind].set(v, [...(refs[kind].get(v) ?? []), source])
  }
  for (const node of Array.isArray(nodes) ? nodes as any[] : []) {
    if (!node || typeof node !== 'object') continue
    const c = node.config && typeof node.config === 'object' ? node.config : {}
    const source = `${String(node.label ?? node.type ?? 'node')} (${String(node.id ?? 'unknown')})`
    add('data_table', dataTableIdOf(c), source)
    add('reference', c.reference_id ?? c.referenceId, source)
    add('workflow', c.sub_workflow_id, source)
    add('agent', c.agent_id, source)
    add('decision_table', c.decision_table_id, source)
    add('workflow_activity', c.custom_activity_id, source)
    add('retention_policy', c.retention_policy_id, source)
    add('team', c.team_id, source)
    add('user', c.assignee_id, source)
    add('user', c.user_id, source)
    add('user', c.assign_to_user_id, source)
    add('role', c.role_id, source)
    add('form', c.form_id, source)
    if (node.type === 'send_email') add('email_template', c.email_template_id, source)
    for (const t of Array.isArray(c.assignees) ? c.assignees : []) {
      if (t?.type === 'user') add('user', t.id, source)
      if (t?.type === 'team') add('team', t.id, source)
      if (t?.type === 'role') add('role', t.id, source)
    }
  }
  if (triggerType === 'data_table_event') add('data_table', triggerConfig?.table_id, 'Trigger config')
  if (triggerType === 'retention_policy_review') {
    if (Array.isArray(triggerConfig?.policy_ids)) for (const id of triggerConfig.policy_ids) add('retention_policy', id, 'Trigger config')
    else add('retention_policy', triggerConfig?.retention_policy_id, 'Trigger config')
  }
  if (triggerType === 'workflow_error') {
    if (Array.isArray(triggerConfig?.workflow_ids)) for (const id of triggerConfig.workflow_ids) add('workflow', id, 'Trigger config')
    else add('workflow', triggerConfig?.workflow_id, 'Trigger config')
  }
  return refs
}

// ─── Catalog ───

export interface CatalogColumn { key: string; name?: string; type?: string; options?: string[] }
export interface CatalogItem {
  name: string
  /** Workflows, agents: active (runs / can be used). */
  active?: boolean
  /** Data tables. */
  columns?: CatalogColumn[]
  /** Forms. */
  fields?: unknown[]
  layout?: unknown
  version?: number
  /** Decision tables. */
  inputs?: Array<{ key: string; label?: string; type?: string }>
  outputs?: Array<{ key: string; label?: string; type?: string }>
  /** Agents: declared parameters (output_config.parameters). */
  parameters?: AgentParameterSpec[]
  /** Teams: active members (0 = nobody receives a team task). People: an active member of the workspace. */
  members?: number
}

/**
 * What exists, for the ids a workflow names. `checked` lists the kinds that
 * were looked up: an id of a checked kind missing from `items[kind]` does
 * not exist (or the caller cannot see it); unchecked kinds are skipped.
 */
export interface IntegrityCatalog {
  checked: Set<DependencyKind>
  items: Partial<Record<DependencyKind, Map<string, CatalogItem>>>
  /** Not created yet but part of the same build (build_plan): checked like real ones, never "missing". */
  planned?: Set<string>
  /** Active members of the workspace and how many have no manager (for manager assignments). */
  people?: { members: number; without_manager: number }
  /**
   * Ids that exist but the caller may not see (object grants: restricted
   * data tables, agents, references of restricted integrations). Treated as
   * unchecked: neither "missing" nor described (no name, no columns).
   */
  restricted?: Set<string>
}

const KIND_NOUN: Record<DependencyKind, string> = {
  workflow: 'workflow', data_table: 'data table', reference: 'API reference', agent: 'agent', decision_table: 'decision table', workflow_activity: 'custom action',
  retention_policy: 'retention policy', team: 'team', user: 'person', role: 'role', form: 'form', email_template: 'email template',
}

/** Is `value` a {{…}} expression (resolved at run time, not an id to check)? */
const isExpression = (v: string) => /\{\{[^}]*\}\}/.test(v) && !/\{\{\s*ref:/.test(v)
/** A literal placeholder copied from an example: "<form id>", "TODO", "{{ref:…}}" outside a plan. */
function placeholderOf(v: string): string | null {
  if (/\{\{\s*ref:[^}]*\}\}/.test(v)) return 'ref'
  if (/^<[^>]*>$/.test(v.trim()) || /^(todo|tbd|placeholder|xxx+|your[-_ ].*|replace[-_ ]?me)$/i.test(v.trim())) return 'literal'
  return null
}

/** The {{ref:…}} / "<…>" placeholders anywhere in a value (paths for the message). */
function placeholders(value: unknown, path: string, out: Array<{ path: string; value: string; kind: string }>) {
  if (typeof value === 'string') {
    if (/\{\{\s*ref:[^}]*\}\}/.test(value)) out.push({ path, value, kind: 'ref' })
    else if (/^<[a-z _-]*(id|key|name|email|uuid)[a-z _-]*>$/i.test(value.trim())) out.push({ path, value, kind: 'literal' })
  } else if (Array.isArray(value)) value.forEach((v, i) => placeholders(v, `${path}[${i}]`, out))
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) placeholders(v, path ? `${path}.${k}` : k, out)
}

/** System columns every row has. */
const SYSTEM_COLUMNS = new Set(['id', 'row_id', 'date_created', 'Date Created', 'created_at', 'updated_at', 'created_by', 'updated_by'])

/** The single reference a value is ("{{form.amount}}" → form.amount), or null. */
function singleRef(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const m = /^\s*\{\{\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\}\}\s*$/.exec(value)
  return m ? m[1] : null
}

/** Field types whose values fit a column type (text and long text take anything). */
const FITS: Record<string, ReadonlySet<string>> = {
  number: new Set(['number', 'currency', 'rating', 'slider', 'scale', 'nps', 'calculated']),
  date: new Set(['date', 'datetime']),
  datetime: new Set(['date', 'datetime']),
  boolean: new Set(['boolean', 'checkbox']),
  select: new Set(['choice', 'text', 'rating', 'likert', 'yes_no_maybe', 'image_choice']),
  multiselect: new Set(['multi_choice', 'text_list', 'ranking', 'image_choice', 'lookup']),
  file: new Set(['attachments', 'image', 'signature']),
}

/** Fields whose value is a list (lib/forms/field-column-types.ts). */
const LIST_FIELDS = new Set(['multi_choice', 'text_list', 'ranking'])

interface FieldInfo { type: string; options: string[]; label: string; multiple?: boolean }

function fieldInfo(raw: unknown[]): Map<string, FieldInfo> {
  const out = new Map<string, FieldInfo>()
  for (const f of normalizeTaskFields(raw ?? []) as any[]) {
    const options = Array.isArray(f.options) ? f.options.map((o: any) => String(typeof o === 'object' ? (o?.value ?? o?.label ?? '') : o)) : []
    const multiple = LIST_FIELDS.has(String(f.type)) || (f.type === 'lookup' && f.lookup?.multiple === true) || (f.type === 'image_choice' && f.survey?.multiple === true)
    out.set(String(f.key), { type: String(f.type), options, label: String(f.label ?? f.key), ...(multiple ? { multiple: true } : {}) })
  }
  return out
}

export interface ReferenceInput { nodes: unknown[]; triggerType?: string | null; triggerConfig?: any; catalog?: IntegrityCatalog | null }

/** Ids, placeholders, columns, decision inputs, types and assignees (catalog-based parts skipped without one). */
export function workflowReferenceWarnings(input: ReferenceInput): WiringWarning[] {
  const nodes = (Array.isArray(input.nodes) ? input.nodes : []).filter((n: any) => n && typeof n === 'object') as Node[]
  const catalog = input.catalog ?? null
  const out: WiringWarning[] = []
  const item = (kind: DependencyKind, id: string): CatalogItem | null | undefined => {
    // undefined: not checked; null: does not exist.
    if (catalog?.planned?.has(id)) return catalog.items[kind]?.get(id) ?? undefined
    if (catalog?.restricted?.has(id)) return undefined
    if (!catalog?.checked.has(kind)) return undefined
    return catalog.items[kind]?.get(id) ?? null
  }
  const ID_KEYS: Array<[string, DependencyKind]> = [
    ['table_id', 'data_table'], ['tableId', 'data_table'], ['data_table_id', 'data_table'], ['form_id', 'form'], ['decision_table_id', 'decision_table'],
    ['email_template_id', 'email_template'], ['sub_workflow_id', 'workflow'], ['agent_id', 'agent'], ['reference_id', 'reference'],
    ['custom_activity_id', 'workflow_activity'], ['retention_policy_id', 'retention_policy'], ['team_id', 'team'], ['assignee_id', 'user'], ['role_id', 'role'],
  ]
  const triggerNode = nodes.find((n) => n.type === 'form_submitted')
  const triggerForm = triggerNode?.config?.form_id ? item('form', String(triggerNode.config.form_id)) : undefined
  const formFields = (n: Node | undefined): Map<string, FieldInfo> | null => {
    const c = n?.config ?? {}
    if (Array.isArray(c.fields) && c.fields.length) return fieldInfo(c.fields)
    const f = c.form_id ? item('form', String(c.form_id)) : undefined
    return f?.fields ? fieldInfo(f.fields) : null
  }
  const triggerFields = triggerNode ? (formFields(triggerNode) ?? (triggerForm?.fields ? fieldInfo(triggerForm.fields) : null)) : null
  const taskFields = new Map<string, FieldInfo>()
  for (const n of nodes) if (n.type === 'user_task') for (const [k, v] of formFields(n) ?? []) taskFields.set(k, v)

  for (const node of nodes) {
    const c = node.config ?? {}
    // Placeholders anywhere in the config (but not in form designs).
    const found: Array<{ path: string; value: string; kind: string }> = []
    for (const [k, v] of Object.entries(c)) if (!['fields', 'form_layout', 'layout', 'start_form', 'buttons'].includes(k)) placeholders(v, k, found)
    for (const p of found) {
      out.push(issue(node, 'placeholder', p.kind === 'ref'
        ? `${p.path} is "${p.value}": {{ref:…}} is only filled in inside build_plan — use the real id (from the item's create result or a list tool)`
        : `${p.path} is the placeholder "${p.value}" — put the real id there`, { severity: 'error', key: p.path }))
    }
    // Ids.
    for (const [key, kind] of ID_KEYS) {
      const raw = c[key]
      if (typeof raw !== 'string' || !raw.trim()) continue
      const v = raw.trim()
      if (isExpression(v) || placeholderOf(v)) continue
      if (key === 'form_id' && node.type !== 'user_task' && node.type !== 'form_submitted') continue
      if (node.type === 'user_task' && (key === 'assignee_id' || key === 'team_id')) continue // assigneeIssues reports these
      if (!UUID.test(v)) {
        // Without a catalog (pure callers, tests) only what exists is unknown; with one, a non-id never resolves.
        if (key === 'role_id' || !catalog?.checked.has(kind)) continue // roles may be named by slug
        out.push(issue(node, 'reference', `${key} "${v}" is not an id — look the ${KIND_NOUN[kind]} up (list tool) and use its id`, { severity: 'error', key }))
        continue
      }
      const found = item(kind, v)
      if (found === null) out.push(issue(node, 'reference', `${key}: ${KIND_NOUN[kind]} ${v} does not exist in this workspace (or you can't see it)`, { severity: 'error', key }))
      else if (found && kind === 'workflow' && found.active === false) out.push(issue(node, 'reference', `the sub-workflow "${found.name}" is not active: this step fails until it is published`, { key }))
      else if (found && kind === 'agent' && found.active === false) out.push(issue(node, 'reference', `the agent "${found.name}" is inactive: this step fails with "Agent is inactive" until it is turned on`, { key }))
    }

    // Data table steps: column keys, match column, filters, types.
    if (node.type === 'update_data_table') {
      const tableId = dataTableIdOf(c)
      const table = tableId && UUID.test(tableId) ? item('data_table', tableId) : undefined
      if (table?.columns) {
        const cols = new Map(table.columns.map((col) => [col.key, col]))
        const has = (k: string) => cols.has(k) || SYSTEM_COLUMNS.has(k)
        const keys = (table.columns ?? []).map((col) => col.key)
        const names = (k: string) => { const close = closest(k, keys); return close ? ` — did you mean "${close}"?` : ` (columns: ${keys.slice(0, 12).join(', ')})` }
        const values: Record<string, unknown> = c.column_values && typeof c.column_values === 'object' ? c.column_values : {}
        for (const k of Object.keys(values)) if (!has(k)) out.push(issue(node, 'column', `column_values writes "${k}", which "${table.name}" does not have: the value is stored where no grid, report or lookup shows it${names(k)}`, { key: `column_values.${k}`, suggestion: closest(k, keys) ?? undefined }))
        if (typeof c.match_column === 'string' && c.match_column && !has(c.match_column)) out.push(issue(node, 'column', `match_column "${c.match_column}" is not a column of "${table.name}"${names(c.match_column)}`, { key: 'match_column' }))
        for (const [i, f] of (Array.isArray(c.filters) ? c.filters : []).entries()) {
          if (f?.column && !has(String(f.column))) out.push(issue(node, 'column', `filter ${i + 1} is on "${f.column}", which "${table.name}" does not have${names(String(f.column))}`, { key: `filters[${i}].column` }))
        }
        for (const [field, col] of Object.entries<any>(c.field_mappings && typeof c.field_mappings === 'object' ? c.field_mappings : {})) {
          if (col && !has(String(col)) && !c.auto_create_columns) out.push(issue(node, 'column', `field_mappings maps ${field} to "${col}", which "${table.name}" does not have`, { key: `field_mappings.${field}` }))
        }
        // Types: a single form / task field into a column; literals into select / number columns.
        for (const [k, v] of Object.entries(values)) {
          const col = cols.get(k)
          if (!col) continue
          out.push(...typeIssues(node, k, col, v, table.name, triggerFields, taskFields))
        }
      }
    }

    // Decision tables: every input mapped, mappings name declared inputs.
    if (node.type === 'decision_table' && typeof c.decision_table_id === 'string') {
      const dt = UUID.test(c.decision_table_id) ? item('decision_table', c.decision_table_id) : undefined
      if (dt?.inputs) {
        const map: Record<string, unknown> = c.input_mappings && typeof c.input_mappings === 'object' ? c.input_mappings : {}
        const keys = dt.inputs.map((i) => i.key)
        for (const k of Object.keys(map)) if (!keys.includes(k)) out.push(issue(node, 'reference', `input_mappings names "${k}", which "${dt.name}" does not take (inputs: ${keys.join(', ')})`, { key: `input_mappings.${k}`, suggestion: closest(k, keys) ?? undefined }))
        for (const k of keys) if (!String(map[k] ?? '').trim()) out.push(issue(node, 'reference', `decision input "${k}" is not mapped: rules on it never match — set input_mappings.${k}`, { key: `input_mappings.${k}` }))
      }
    }

    // Run Agent: parameter mappings against the agent's declarations.
    if (node.type === 'run_agent' && typeof c.agent_id === 'string') {
      const agent = UUID.test(c.agent_id) ? item('agent', c.agent_id) : undefined
      const specs = agent?.parameters ?? (agent ? [] : cachedAgentParameters(c))
      if (specs) for (const w of parameterMappingWarnings(c.parameter_mappings, specs)) out.push(issue(node, 'reference', w.message, { key: `parameter_mappings.${w.key}` }))
    }

    // A Form submitted trigger must name its form; a User Task's form must exist (checked above).
    if (node.type === 'form_submitted' && !String(c.form_id ?? '').trim()) out.push(issue(node, 'trigger', 'the Form submitted trigger names no form (config.form_id): it never starts', { severity: 'error', key: 'form_id' }))

    // Assignees resolve to real people / teams; manager chains exist.
    if (node.type === 'user_task') out.push(...assigneeIssues(node, item, catalog))
  }
  return out
}

function typeIssues(node: Node, key: string, col: CatalogColumn, value: unknown, tableName: string, triggerFields: Map<string, FieldInfo> | null, taskFields: Map<string, FieldInfo>): WiringWarning[] {
  const out: WiringWarning[] = []
  const type = String(col.type ?? 'text')
  const ref = singleRef(value)
  if (ref) {
    const [scope, field] = ref.split('.')
    const info = scope === 'form' && field ? triggerFields?.get(field) : scope === 'task_data' && field ? taskFields.get(field) : undefined
    if (!info) return out
    const fits = FITS[type]
    if (fits && !fits.has(info.type)) {
      out.push(issue(node, 'type', `"${info.label}" is a ${info.type} field but "${col.name ?? key}" in "${tableName}" is a ${type} column — ${type === 'number' ? 'non-numbers are stored as text, so sums, sorting and filters are wrong' : 'the values will not match the column'}: change the field to ${[...fits][0]} or the column type`, { key: `column_values.${key}` }))
    }
    // Values that lose something in the column (Map to data event tables made before Date & time / Multi-select columns existed).
    const colName = col.name ?? key
    if (type === 'date' && info.type === 'datetime') {
      out.push(issue(node, 'type', `"${info.label}" is a Date & time field mapped to the Date column "${colName}" in "${tableName}": the column shows and filters by the day only, and editing the cell there drops the time — change the column to Date & time`, { key: `column_values.${key}` }))
    }
    if (info.multiple && (type === 'text' || type === 'longtext' || (type === 'select' && fits?.has(info.type)))) {
      out.push(issue(node, 'type', `"${info.label}" holds a list of values but "${colName}" in "${tableName}" is a ${type === 'select' ? 'one-choice' : 'text'} column: the list is stored as data the grid, filters and reports read as one value — change the column to Multi-select`, { key: `column_values.${key}` }))
    }
    if ((info.type === 'attachments' || info.type === 'image' || info.type === 'signature') && (type === 'text' || type === 'longtext')) {
      out.push(issue(node, 'type', `"${info.label}" holds files but "${colName}" in "${tableName}" is a text column: the file details are stored as data, not as files people can open — change the column to File`, { key: `column_values.${key}` }))
    }
    if (type === 'select' && col.options?.length && info.options.length) {
      const extra = info.options.filter((o) => !col.options!.includes(o))
      if (extra.length) out.push(issue(node, 'type', `"${info.label}" offers ${extra.map((o) => `"${o}"`).join(', ')}, which the "${col.name ?? key}" column's options (${col.options.join(', ')}) do not have — make the options the same`, { key: `column_values.${key}` }))
    }
    return out
  }
  if (typeof value === 'string' && value.trim() && !/\{\{/.test(value)) {
    if (type === 'select' && col.options?.length && !col.options.includes(value)) out.push(issue(node, 'type', `"${value}" is not one of the "${col.name ?? key}" column's options (${col.options.join(', ')})`, { key: `column_values.${key}`, suggestion: closest(value, col.options) ?? undefined }))
    if (type === 'number' && !Number.isFinite(Number(value))) out.push(issue(node, 'type', `"${value}" is written to the number column "${col.name ?? key}"`, { key: `column_values.${key}` }))
  }
  return out
}

function assigneeIssues(node: Node, item: (kind: DependencyKind, id: string) => CatalogItem | null | undefined, catalog: IntegrityCatalog | null): WiringWarning[] {
  const out: WiringWarning[] = []
  const c = node.config ?? {}
  if (c._assigned_for_testing === true) return out
  const targets = effectiveAssigneeTargets(c)
  for (const t of targets) {
    if (t.type === 'user' && UUID.test(t.id)) {
      const person = item('user', t.id)
      if (person === null) out.push(issue(node, 'assignee', `the assignee ${t.name ? `"${t.name}" ` : ''}(${t.id}) is not a member of this workspace: the task goes to nobody`, { severity: 'error', key: 'assignee_id' }))
    }
    if (t.type === 'team' && UUID.test(t.id)) {
      const team = item('team', t.id)
      if (team === null) out.push(issue(node, 'assignee', `the team ${t.name ? `"${t.name}" ` : ''}(${t.id}) does not exist`, { severity: 'error', key: 'team_id' }))
      else if (team && team.members === 0) out.push(issue(node, 'assignee', `the team "${team.name}" has no members: its tasks wait with nobody to pick them up`, { key: 'team_id' }))
    }
  }
  const usesManager = targets.some((t) => t.type === 'initiator_manager' || (t.type === 'variable' && /manager/i.test(t.value)))
  if (usesManager && catalog?.people) {
    const { members, without_manager } = catalog.people
    const fallback = targets.some((t) => t.type === 'user' || t.type === 'team')
    if (members > 0 && without_manager === members) out.push(issue(node, 'assignee', `"${node.label}" goes to the submitter's manager, but nobody in this workspace has a manager set (reporting lines are empty): every task would be unassigned — set managers (Settings → Org chart) or add a fallback assignee`, { key: 'assignee_variable' }))
    else if (without_manager > 0 && !fallback) out.push(issue(node, 'assignee', `"${node.label}" goes to the submitter's manager: ${without_manager} of ${members} people have no manager, so their requests would sit unassigned — add a fallback assignee (assignees: [{ type: "initiator_manager" }, { type: "user", id }]) or set their managers`, { key: 'assignee_variable' }))
  }
  return out
}

// ─── Everything ───

export interface IntegrityInput extends WiringInput { triggerType?: string | null; triggerConfig?: any; catalog?: IntegrityCatalog | null }

/**
 * Nodes with what the catalog knows filled in the way the designer caches it:
 * a decision step's _decision_inputs / _decision_outputs, so the wiring
 * check knows the variables it sets.
 */
export function withCatalogFacts(nodes: unknown[], catalog: IntegrityCatalog | null | undefined): unknown[] {
  if (!catalog) return nodes
  return (Array.isArray(nodes) ? nodes : []).map((n: any) => {
    if (n?.type !== 'decision_table' || !n.config?.decision_table_id || n.config._decision_outputs) return n
    const dt = catalog.items.decision_table?.get(String(n.config.decision_table_id))
    if (!dt?.outputs) return n
    const fields = (xs: CatalogItem['inputs']) => (xs ?? []).map((f) => ({ key: f.key, label: f.label ?? f.key, type: f.type ?? 'text' }))
    return { ...n, config: { ...n.config, _decision_inputs: fields(dt.inputs), _decision_outputs: fields(dt.outputs) } }
  })
}

/** Linked forms for the wiring check, from the catalog (when the caller passed none). */
function catalogForms(catalog: IntegrityCatalog | null | undefined) {
  const out: Record<string, { fields: unknown; layout: unknown; version?: number; name: string }> = {}
  for (const [id, f] of catalog?.items.form ?? []) if (f.fields) out[id] = { fields: f.fields, layout: f.layout ?? null, version: f.version, name: f.name }
  return out
}

/** The whole check: wiring + flow + references, most serious first, one line per problem. */
export function checkWorkflowIntegrity(input: IntegrityInput): WiringWarning[] {
  const nodes = withCatalogFacts(input.nodes, input.catalog)
  const linkedForms = { ...catalogForms(input.catalog), ...(input.linkedForms ?? {}) }
  let wiring: WiringWarning[] = []
  try { wiring = validateWorkflowWiring({ ...input, nodes, linkedForms }) } catch { wiring = [] }
  const all = [
    ...workflowFlowWarnings({ nodes, edges: input.edges, triggerType: input.triggerType }),
    ...workflowReferenceWarnings({ nodes, triggerType: input.triggerType, triggerConfig: input.triggerConfig, catalog: input.catalog }),
    ...wiring,
  ].filter((w) => !input.onlyNodeIds?.length || input.onlyNodeIds.includes(w.node_id))
  const seen = new Set<string>()
  const rank = { error: 0, warning: 1, info: 2 } as const
  return all.filter((w) => { const k = `${w.node_id}|${w.message}`; if (seen.has(k)) return false; seen.add(k); return true })
    .sort((a, b) => rank[a.severity ?? 'warning'] - rank[b.severity ?? 'warning'])
}

/** Warnings that make a workflow unable to work (publish refuses them). */
export function integrityErrors(warnings: WiringWarning[]): WiringWarning[] {
  return warnings.filter((w) => w.severity === 'error')
}
