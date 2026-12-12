/**
 * Small edits to a workflow draft, without resending the whole definition
 * (pure: the draft in, the edited draft out).
 *
 *  - applyWorkflowLayout: where things sit on the canvas — the designer's
 *    Tidy (lib/workflow-layout tidyWorkflow, the same engine), moving named
 *    nodes, and the visual groups the canvas has: sections (section_group
 *    nodes; members carry `sectionId`) and swimlanes (horizontal bands).
 *    Nothing else changes: every other node, config and edge is the same
 *    object it was.
 *  - applyWorkflowPatch: edits by id — a node's label / settings, add,
 *    insert or remove steps, add / change / remove connections, rename.
 *
 * Shared by lib/services/workflow-patch (POST /workflows/{id}/layout and
 * /patch, MCP workflows_layout / workflows_patch, the in-app Agent). Errors
 * throw WorkflowPatchError naming the failing op; the caller saves nothing.
 */

import { createDefaultNode, nodeCatalogEntry, type NodeType, type WorkflowEdge, type WorkflowNode } from './workflow-schema'
import { LAYOUT, tidyWorkflow } from './workflow-layout'
import { nodeBox } from './workflow-edge-routing'
import { SECTION_COLORS, SECTION_HEADER_HEIGHT, autoAssignSection } from './workflow-sections'
import { normalizeWorkflowNodeConfig } from './portability/normalize'
import { isPlainObject } from './utils/guards'

export class WorkflowPatchError extends Error {
  constructor(message: string, readonly opIndex?: number) {
    super(opIndex === undefined ? message : `ops[${opIndex}]: ${message}`)
    this.name = 'WorkflowPatchError'
  }
}

export interface WorkflowSwimlane { id: string; label: string; color: string; y: number; height: number; [key: string]: unknown }

export interface WorkflowDraftParts {
  name: string
  description: string | null
  trigger_type: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  swimlanes: WorkflowSwimlane[]
}

export interface Bounds { x: number; y: number; width: number; height: number }

const newId = (prefix: string) => `${prefix}_${(globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2)).replace(/-/g, '').slice(0, 10)}`
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const snap = (v: number) => Math.round(v / LAYOUT.GRID) * LAYOUT.GRID
const isTrigger = (node: WorkflowNode) => nodeCatalogEntry(node.type)?.category === 'trigger'

/** The union of the node boxes (default card sizes; section boxes from their config). */
export function canvasBounds(nodes: WorkflowNode[]): Bounds {
  const hidden = new Set(nodes.filter((n) => n.type === 'section_group' && n.collapsed).map((n) => n.id))
  const boxes = nodes.filter((n) => !(n.sectionId && hidden.has(n.sectionId))).map((n) => nodeBox(n))
  if (!boxes.length) return { x: 0, y: 0, width: 0, height: 0 }
  const x = Math.min(...boxes.map((b) => b.x))
  const y = Math.min(...boxes.map((b) => b.y))
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y }
}

// ─── Layout ───

export type SectionOp =
  | { op: 'add'; id?: string; label: string; color?: string; node_ids: string[]; collapsed?: boolean }
  | { op: 'update'; id: string; label?: string; color?: string; collapsed?: boolean; add_node_ids?: string[]; remove_node_ids?: string[] }
  | { op: 'remove'; id: string }

export type SwimlaneOp =
  | { op: 'add'; id?: string; label: string; color?: string; y?: number; height?: number }
  | { op: 'update'; id: string; label?: string; color?: string; y?: number; height?: number }
  | { op: 'remove'; id: string }

export interface WorkflowLayoutInput {
  /** auto: the designer's Tidy (every node, section box and lane band); keep (default): only what is named. */
  mode?: 'auto' | 'keep'
  /** Top-left canvas positions for named nodes (applied after mode auto). */
  positions?: Array<{ node_id: string; x: number; y: number }>
  sections?: SectionOp[]
  swimlanes?: SwimlaneOp[]
}

export interface WorkflowLayoutResult {
  nodes: WorkflowNode[]
  swimlanes: WorkflowSwimlane[]
  summary: {
    mode: 'auto' | 'keep'
    nodes: number
    moved: number
    sections: number
    swimlanes: number
    bounds: Bounds
    changes: string[]
  }
}

const SECTION_LANE_DEFAULT_HEIGHT = 300
const LANE_COLORS = ['#EEF2FF', '#ECFDF5', '#FFF7ED', '#FDF2F8', '#F0F9FF', '#FEFCE8']

/** A section box around its members (header + padding), snapped to the grid (kept for when a collapsed one is expanded); unchanged when it has none. */
function fitSection(section: WorkflowNode, nodes: WorkflowNode[]): WorkflowNode {
  const members = nodes.filter((n) => n.sectionId === section.id && n.type !== 'section_group')
  if (!members.length) return section
  const boxes = members.map((n) => nodeBox(n))
  const pad = LAYOUT.SECTION_PAD
  const x = snap(Math.min(...boxes.map((b) => b.x)) - pad)
  const y = snap(Math.min(...boxes.map((b) => b.y)) - pad - SECTION_HEADER_HEIGHT)
  const right = Math.max(...boxes.map((b) => b.x + b.width)) + pad
  const bottom = Math.max(...boxes.map((b) => b.y + b.height)) + pad
  const width = Math.ceil((right - x) / LAYOUT.GRID) * LAYOUT.GRID
  const height = Math.ceil((bottom - y) / LAYOUT.GRID) * LAYOUT.GRID
  if (section.position.x === x && section.position.y === y && section.config?.width === width && section.config?.height === height) return section
  return { ...section, position: { x, y }, config: { ...section.config, width, height } }
}

/**
 * Apply a layout change. Order: swimlanes, sections (membership), mode auto
 * (Tidy), positions, then sections whose members moved or changed are
 * re-fitted around them (Tidy fits every section itself).
 */
export function applyWorkflowLayout(draft: Pick<WorkflowDraftParts, 'nodes' | 'edges' | 'swimlanes'>, input: WorkflowLayoutInput): WorkflowLayoutResult {
  const mode = input.mode ?? 'keep'
  const positions = input.positions ?? []
  const sectionOps = input.sections ?? []
  const laneOps = input.swimlanes ?? []
  if (mode !== 'auto' && !positions.length && !sectionOps.length && !laneOps.length) {
    throw new WorkflowPatchError('Nothing to change: pass mode "auto", positions, sections or swimlanes')
  }
  let nodes = draft.nodes.slice()
  let lanes = draft.swimlanes.slice()
  const changes: string[] = []
  const byId = () => new Map(nodes.map((n, i) => [n.id, i]))

  // Swimlanes (bands; a node belongs to the lane its card sits in).
  laneOps.forEach((op, i) => {
    const at = lanes.findIndex((l) => l.id === (op as { id?: string }).id)
    if (op.op === 'add') {
      if (op.id && at >= 0) throw new WorkflowPatchError(`swimlanes[${i}]: a lane with id "${op.id}" already exists`)
      const last = lanes.reduce((m, l) => Math.max(m, l.y + l.height), 0)
      const lane: WorkflowSwimlane = {
        id: op.id || newId('lane'), label: op.label, color: op.color ?? LANE_COLORS[lanes.length % LANE_COLORS.length],
        y: finite(op.y) ? Math.round(op.y) : last, height: finite(op.height) ? Math.max(LAYOUT.GRID * 4, Math.round(op.height)) : SECTION_LANE_DEFAULT_HEIGHT,
      }
      lanes.push(lane)
      changes.push(`Added swimlane “${lane.label}”`)
      return
    }
    if (at < 0) throw new WorkflowPatchError(`swimlanes[${i}]: no swimlane with id "${op.id}"`)
    if (op.op === 'remove') {
      changes.push(`Removed swimlane “${lanes[at].label}”`)
      lanes = lanes.filter((_, j) => j !== at)
      return
    }
    const next = { ...lanes[at] }
    if (op.label !== undefined) next.label = op.label
    if (op.color !== undefined) next.color = op.color
    if (finite(op.y)) next.y = Math.round(op.y)
    if (finite(op.height)) next.height = Math.max(LAYOUT.GRID * 4, Math.round(op.height))
    lanes[at] = next
    changes.push(`Updated swimlane “${next.label}”`)
  })

  // Sections (section_group nodes; members by sectionId).
  const refit = new Set<string>()
  const setMembers = (sectionId: string | undefined, ids: string[], where: string) => {
    const index = byId()
    for (const id of ids) {
      const at = index.get(id)
      if (at === undefined) throw new WorkflowPatchError(`${where}: no node with id "${id}"`)
      const node = nodes[at]
      if (node.type === 'section_group') throw new WorkflowPatchError(`${where}: "${id}" is a section (sections do not nest)`)
      if (sectionId && isTrigger(node)) throw new WorkflowPatchError(`${where}: "${id}" is a trigger (triggers stay in the trigger lane, outside sections)`)
      if ((node.sectionId ?? undefined) === sectionId) continue
      if (node.sectionId) refit.add(node.sectionId)
      const next = { ...node }
      if (sectionId) next.sectionId = sectionId
      else delete next.sectionId
      nodes[at] = next
    }
    if (sectionId) refit.add(sectionId)
  }
  sectionOps.forEach((op, i) => {
    const where = `sections[${i}]`
    const at = nodes.findIndex((n) => n.id === (op as { id?: string }).id)
    if (op.op === 'add') {
      if (op.id && at >= 0) throw new WorkflowPatchError(`${where}: a node with id "${op.id}" already exists`)
      if (!op.node_ids.length) throw new WorkflowPatchError(`${where}: a new section needs node_ids (the steps it groups)`)
      const count = nodes.filter((n) => n.type === 'section_group').length
      const section: WorkflowNode = {
        ...createDefaultNode('section_group' as NodeType, 0, 0),
        id: op.id || newId('section'),
        label: op.label,
        ...(op.collapsed ? { collapsed: true } : {}),
      }
      section.config = { ...section.config, color: op.color ?? SECTION_COLORS[count % SECTION_COLORS.length] }
      nodes.push(section)
      setMembers(section.id, op.node_ids, where)
      changes.push(`Added section “${op.label}” (${op.node_ids.length} step${op.node_ids.length === 1 ? '' : 's'})`)
      return
    }
    if (at < 0 || nodes[at].type !== 'section_group') throw new WorkflowPatchError(`${where}: no section with id "${op.id}"`)
    const label = nodes[at].label
    if (op.op === 'remove') {
      nodes = nodes.filter((n) => n.id !== op.id).map((n) => {
        if (n.sectionId !== op.id) return n
        const next = { ...n }
        delete next.sectionId
        return next
      })
      refit.delete(op.id)
      changes.push(`Removed section “${label}” (its steps stay)`)
      return
    }
    const next = { ...nodes[at] }
    if (op.label !== undefined) next.label = op.label
    if (op.color !== undefined) next.config = { ...next.config, color: op.color }
    if (op.collapsed !== undefined) {
      if (op.collapsed) next.collapsed = true
      else delete next.collapsed
    }
    nodes[at] = next
    if (op.add_node_ids?.length) setMembers(op.id, op.add_node_ids, where)
    if (op.remove_node_ids?.length) {
      const stray = op.remove_node_ids.filter((id) => nodes.find((n) => n.id === id)?.sectionId !== op.id)
      if (stray.length) throw new WorkflowPatchError(`${where}: not in this section: ${stray.join(', ')}`)
      setMembers(undefined, op.remove_node_ids, where)
      refit.add(op.id)
    }
    changes.push(`Updated section “${next.label}”`)
  })

  // Tidy: the same engine and options as the canvas's Tidy button.
  if (mode === 'auto') {
    const tidied = tidyWorkflow({ nodes, edges: draft.edges, swimlanes: lanes })
    nodes = tidied.nodes
    lanes = tidied.swimlanes
    refit.clear()
    changes.push('Tidied the layout (top-down flowchart)')
  }

  // Named moves. Moving a section moves its members with it; a moved step joins the section it lands in (as on the canvas).
  let moved = 0
  if (positions.length) {
    const index = byId()
    const explicit = new Set(positions.map((p) => p.node_id))
    positions.forEach((p, i) => {
      const at = index.get(p.node_id)
      if (at === undefined) throw new WorkflowPatchError(`positions[${i}]: no node with id "${p.node_id}"`)
      if (!finite(p.x) || !finite(p.y)) throw new WorkflowPatchError(`positions[${i}]: x and y must be numbers`)
      const node = nodes[at]
      const x = Math.round(p.x)
      const y = Math.round(p.y)
      if (node.position?.x === x && node.position?.y === y) return
      const dx = x - (node.position?.x ?? 0)
      const dy = y - (node.position?.y ?? 0)
      nodes[at] = { ...node, position: { x, y } }
      moved += 1
      if (node.type === 'section_group') {
        nodes = nodes.map((n) => (n.sectionId === node.id && !explicit.has(n.id) ? { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } } : n))
      }
    })
    // Membership follows where a moved step now sits (sections themselves first, so a moved section takes its new box).
    const after = byId()
    for (const p of positions) {
      const at = after.get(p.node_id)!
      const node = nodes[at]
      if (node.type === 'section_group') continue
      if (isTrigger(node)) continue
      const landed = autoAssignSection(node, nodes)
      if ((landed ?? undefined) !== (node.sectionId ?? undefined)) {
        if (node.sectionId) refit.add(node.sectionId)
        const next = { ...node }
        if (landed) next.sectionId = landed
        else delete next.sectionId
        nodes[at] = next
      } else if (node.sectionId) refit.add(node.sectionId)
    }
    changes.push(`Moved ${moved} node${moved === 1 ? '' : 's'}`)
  }

  // Sections whose members changed or moved fit around them again.
  if (refit.size) nodes = nodes.map((n) => (n.type === 'section_group' && refit.has(n.id) ? fitSection(n, nodes) : n))

  const beforeById = new Map(draft.nodes.map((n) => [n.id, n]))
  // Steps only (section boxes aren't steps), so the count reads "n of <steps> steps".
  const movedTotal = mode === 'auto' ? nodes.filter((n) => {
    if (n.type === 'section_group') return false
    const before = beforeById.get(n.id)
    return !before || before.position?.x !== n.position?.x || before.position?.y !== n.position?.y
  }).length : moved
  return {
    nodes,
    swimlanes: lanes,
    summary: {
      mode,
      nodes: nodes.filter((n) => n.type !== 'section_group').length,
      moved: movedTotal,
      sections: nodes.filter((n) => n.type === 'section_group').length,
      swimlanes: lanes.length,
      bounds: canvasBounds(nodes),
      changes,
    },
  }
}

// ─── Partial edits ───

type NodeInput = { id?: string; type: string; label?: string; config?: Record<string, unknown>; position?: { x: number; y: number }; section_id?: string; on_error?: 'stop' | 'continue'; execution_mode?: 'sync' | 'async' }
type EdgeRef = { edge_id?: string; source?: string; target?: string; label?: string }

export type WorkflowPatchOp =
  | { op: 'update_node'; node_id: string; label?: string; config?: Record<string, unknown>; unset?: string[]; replace_config?: boolean; on_error?: 'stop' | 'continue'; execution_mode?: 'sync' | 'async'; collapsed?: boolean }
  | { op: 'add_node'; node: NodeInput; after?: string; before?: string; edge_label?: string }
  | { op: 'insert_node'; node: NodeInput; edge_id?: string; source?: string; target?: string; label?: string }
  | { op: 'remove_node'; node_id: string; reconnect?: boolean }
  | { op: 'add_edge'; id?: string; source: string; target: string; label?: string; source_port?: 'bottom' | 'left' | 'right' }
  | ({ op: 'update_edge'; new_label?: string | null; new_target?: string; source_port?: 'bottom' | 'left' | 'right' } & EdgeRef)
  | ({ op: 'remove_edge' } & EdgeRef)
  | { op: 'rename'; name: string }
  | { op: 'set_description'; description: string | null }

export interface WorkflowPatchResult {
  name: string
  description: string | null
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  applied: string[]
  added_node_ids: string[]
  /** Nodes added or changed (their validation problems are reported). */
  touched_node_ids: string[]
}

const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const nodeName = (n: WorkflowNode | undefined, id: string) => (n?.label ? `“${n.label}”` : `“${id}”`)

/** Apply edits by id, in order (later ops see earlier ones). */
export function applyWorkflowPatch(draft: WorkflowDraftParts, ops: WorkflowPatchOp[]): WorkflowPatchResult {
  if (!Array.isArray(ops) || !ops.length) throw new WorkflowPatchError('ops must list at least one change')
  let nodes = draft.nodes.slice()
  let edges = draft.edges.slice()
  let name = draft.name
  let description = draft.description
  const applied: string[] = []
  const added: string[] = []
  const touched = new Set<string>()

  const nodeAt = (id: string, i: number) => {
    const at = nodes.findIndex((n) => n.id === id)
    if (at < 0) throw new WorkflowPatchError(`no node with id "${id}"`, i)
    return at
  }
  const findEdges = (ref: EdgeRef, i: number) => {
    if (ref.edge_id) {
      const hit = edges.filter((e) => e.id === ref.edge_id)
      if (!hit.length) throw new WorkflowPatchError(`no edge with id "${ref.edge_id}"`, i)
      return hit
    }
    if (!ref.source || !ref.target) throw new WorkflowPatchError('name the edge by edge_id, or by source and target (and label when several connect them)', i)
    const hit = edges.filter((e) => e.source === ref.source && e.target === ref.target && (ref.label === undefined || (e.label ?? '') === ref.label))
    if (!hit.length) throw new WorkflowPatchError(`no edge from "${ref.source}" to "${ref.target}"${ref.label !== undefined ? ` labelled "${ref.label}"` : ''}`, i)
    return hit
  }
  const pushEdge = (edge: WorkflowEdge, i: number) => {
    if (edge.source === edge.target) throw new WorkflowPatchError(`an edge cannot connect "${edge.source}" to itself`, i)
    for (const end of [edge.source, edge.target]) nodeAt(end, i)
    if (edges.some((e) => e.id === edge.id)) throw new WorkflowPatchError(`an edge with id "${edge.id}" already exists`, i)
    if (edges.some((e) => e.source === edge.source && e.target === edge.target && (e.label ?? '') === (edge.label ?? ''))) return false
    edges.push(edge)
    return true
  }
  const makeNode = (input: NodeInput, i: number, near?: WorkflowNode): WorkflowNode => {
    if (!isPlainObject(input) || typeof input.type !== 'string' || !input.type) throw new WorkflowPatchError('node.type is required', i)
    if (!nodeCatalogEntry(input.type) && !input.type.startsWith('ext.')) throw new WorkflowPatchError(`unknown node type "${input.type}" (workflows_catalog lists them)`, i)
    if (nodeCatalogEntry(input.type)?.category === 'trigger') throw new WorkflowPatchError('add triggers with workflows_update (trigger_type / trigger_config)', i)
    const id = String(input.id ?? '').trim() || newId('node')
    if (nodes.some((n) => n.id === id)) throw new WorkflowPatchError(`a node with id "${id}" already exists`, i)
    const lowest = nodes.reduce((m, n) => Math.max(m, n.position?.y ?? 0), 0)
    const position = input.position && finite(input.position.x) && finite(input.position.y)
      ? { x: Math.round(input.position.x), y: Math.round(input.position.y) }
      : near ? { x: near.position.x, y: near.position.y + LAYOUT.MIN_PITCH + LAYOUT.GAP_Y } : { x: LAYOUT.LEFT + 180, y: snap(lowest + 160) }
    const defaults = createDefaultNode(input.type as NodeType, position.x, position.y)
    const config = { ...defaults.config, ...(isPlainObject(input.config) ? input.config : {}) }
    const node: WorkflowNode = { ...defaults, id, label: String(input.label ?? defaults.label ?? input.type), position, config: normalizeWorkflowNodeConfig(input.type, config) }
    if (input.on_error) node.onError = input.on_error
    if (input.execution_mode) node.executionMode = input.execution_mode
    if (input.section_id) {
      const section = nodes.find((n) => n.id === input.section_id && n.type === 'section_group')
      if (!section) throw new WorkflowPatchError(`no section with id "${input.section_id}"`, i)
      node.sectionId = section.id
    }
    return node
  }

  ops.forEach((op, i) => {
    if (!isPlainObject(op)) throw new WorkflowPatchError('each op must be an object', i)
    switch (op.op) {
      case 'update_node': {
        const at = nodeAt(op.node_id, i)
        const node = { ...nodes[at] }
        const what: string[] = []
        if (op.label !== undefined) {
          if (!String(op.label).trim()) throw new WorkflowPatchError('label cannot be empty', i)
          node.label = String(op.label); what.push(`label → “${node.label}”`)
        }
        if (op.config !== undefined || op.unset?.length || op.replace_config) {
          if (op.config !== undefined && !isPlainObject(op.config)) throw new WorkflowPatchError('config must be an object', i)
          const bad = [...Object.keys(op.config ?? {}), ...(op.unset ?? [])].find((k) => FORBIDDEN_CONFIG_KEYS.has(k))
          if (bad) throw new WorkflowPatchError(`"${bad}" is not a config key`, i)
          const base: Record<string, unknown> = op.replace_config ? {} : { ...(node.config ?? {}) }
          for (const key of op.unset ?? []) delete base[key]
          node.config = normalizeWorkflowNodeConfig(node.type, { ...base, ...(op.config ?? {}) })
          what.push(op.replace_config ? 'all settings' : `settings (${[...Object.keys(op.config ?? {}), ...(op.unset ?? []).map((k) => `-${k}`)].join(', ')})`)
        }
        if (op.on_error !== undefined) { node.onError = op.on_error; what.push('on error') }
        if (op.execution_mode !== undefined) { node.executionMode = op.execution_mode; what.push('execution mode') }
        if (op.collapsed !== undefined) {
          if (op.collapsed) node.collapsed = true
          else delete node.collapsed
          what.push(op.collapsed ? 'collapsed' : 'expanded')
        }
        if (!what.length) throw new WorkflowPatchError('update_node needs label, config, unset, replace_config, on_error, execution_mode or collapsed', i)
        applied.push(`Changed ${nodeName(nodes[at], node.id)}: ${what.join(', ')}`)
        nodes[at] = node
        touched.add(node.id)
        break
      }
      case 'add_node': {
        const after = op.after ? nodes[nodeAt(op.after, i)] : undefined
        if (op.before) nodeAt(op.before, i)
        const node = makeNode(op.node, i, after)
        nodes.push(node)
        if (after) pushEdge({ id: newId('edge'), source: after.id, target: node.id, ...(op.edge_label ? { label: op.edge_label } : {}) }, i)
        if (op.before) pushEdge({ id: newId('edge'), source: node.id, target: op.before }, i)
        added.push(node.id)
        touched.add(node.id)
        applied.push(`Added ${nodeName(node, node.id)} (${node.type}, id ${node.id})${after ? ` after ${nodeName(after, after.id)}` : ''}`)
        break
      }
      case 'insert_node': {
        const [edge, ...more] = findEdges(op, i)
        if (more.length) throw new WorkflowPatchError('several edges match: pass edge_id or label', i)
        const source = nodes[nodeAt(edge.source, i)]
        const target = nodes[nodeAt(edge.target, i)]
        const mid = { x: source.position.x, y: Math.round((source.position.y + target.position.y) / 2) }
        const node = makeNode({ ...op.node, position: op.node.position ?? mid }, i)
        nodes.push(node)
        edges = edges.filter((e) => e.id !== edge.id)
        pushEdge({ ...edge, id: newId('edge'), target: node.id }, i)
        pushEdge({ id: newId('edge'), source: node.id, target: target.id }, i)
        added.push(node.id)
        touched.add(node.id)
        applied.push(`Inserted ${nodeName(node, node.id)} (${node.type}, id ${node.id}) between ${nodeName(source, source.id)} and ${nodeName(target, target.id)}`)
        break
      }
      case 'remove_node': {
        const at = nodeAt(op.node_id, i)
        const node = nodes[at]
        if (node.type === draft.trigger_type && nodes.filter((n) => n.type === draft.trigger_type).length === 1) {
          throw new WorkflowPatchError('the trigger cannot be removed (change it with workflows_update trigger_type)', i)
        }
        const incoming = edges.filter((e) => e.target === node.id && e.source !== node.id)
        const outgoing = edges.filter((e) => e.source === node.id && e.target !== node.id)
        edges = edges.filter((e) => e.source !== node.id && e.target !== node.id)
        nodes = nodes.filter((n) => n.id !== node.id).map((n) => {
          if (n.sectionId !== node.id) return n
          const next = { ...n }
          delete next.sectionId
          return next
        })
        let joined = 0
        if (op.reconnect && incoming.length && outgoing.length) {
          if (outgoing.length > 1) throw new WorkflowPatchError(`reconnect needs ${nodeName(node, node.id)} to have one outgoing path (it has ${outgoing.length}); remove it and add the edges you want`, i)
          for (const e of incoming) if (pushEdge({ ...e, id: newId('edge'), target: outgoing[0].target }, i)) joined += 1
        }
        touched.delete(node.id)
        applied.push(`Removed ${nodeName(node, node.id)} and its ${incoming.length + outgoing.length} connection${incoming.length + outgoing.length === 1 ? '' : 's'}${joined ? ` (reconnected ${joined})` : ''}`)
        break
      }
      case 'add_edge': {
        const edge: WorkflowEdge = { id: op.id || newId('edge'), source: op.source, target: op.target, ...(op.label ? { label: op.label } : {}), ...(op.source_port ? { sourcePort: op.source_port } : {}) }
        const fresh = pushEdge(edge, i)
        applied.push(fresh ? `Connected ${nodeName(nodes.find((n) => n.id === op.source), op.source)} → ${nodeName(nodes.find((n) => n.id === op.target), op.target)}${op.label ? ` (${op.label})` : ''}` : `Already connected: ${op.source} → ${op.target}`)
        break
      }
      case 'update_edge': {
        const hit = findEdges(op, i)
        if (hit.length > 1) throw new WorkflowPatchError('several edges match: pass edge_id or label', i)
        const edge = { ...hit[0] }
        if (op.new_label !== undefined) {
          if (op.new_label === null || op.new_label === '') delete edge.label
          else edge.label = op.new_label
        }
        if (op.new_target !== undefined) { nodeAt(op.new_target, i); edge.target = op.new_target }
        if (op.source_port !== undefined) edge.sourcePort = op.source_port
        if (edge.source === edge.target) throw new WorkflowPatchError('an edge cannot connect a node to itself', i)
        edges = edges.map((e) => (e.id === edge.id ? edge : e))
        applied.push(`Changed the connection ${edge.source} → ${edge.target}${edge.label ? ` (${edge.label})` : ''}`)
        break
      }
      case 'remove_edge': {
        const hit = new Set(findEdges(op, i).map((e) => e.id))
        edges = edges.filter((e) => !hit.has(e.id))
        applied.push(`Removed ${hit.size} connection${hit.size === 1 ? '' : 's'}`)
        break
      }
      case 'rename': {
        const next = String(op.name ?? '').trim()
        if (!next) throw new WorkflowPatchError('name cannot be empty', i)
        name = next
        applied.push(`Renamed the workflow to “${next}”`)
        break
      }
      case 'set_description':
        description = op.description === null ? null : String(op.description)
        applied.push(op.description ? 'Changed the description' : 'Cleared the description')
        break
      default:
        throw new WorkflowPatchError(`unknown op "${(op as { op?: unknown }).op}"`, i)
    }
  })

  return { name, description, nodes, edges, applied, added_node_ids: added, touched_node_ids: [...touched].filter((id) => nodes.some((n) => n.id === id)) }
}
