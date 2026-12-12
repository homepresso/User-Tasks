/**
 * Workflow readability (pure, client-safe): can a person who opens the
 * designer follow how the workflow flows? Used by
 *
 *  - workflows_create / workflows_update / workflows_patch (MCP, REST, the
 *    Agent): a workflow written without a usable layout is laid out with the
 *    designer's Tidy (lib/workflow-layout) — `autoLayoutWorkflow` — and the
 *    result carries `readability` tips (never blocking);
 *  - the workflow designer's Readability panel (the same tips, with one-click
 *    fixes where the fix is safe: Tidy, add the suggested sections).
 *
 * Layout rules (predictable, never moves a deliberate layout):
 *  - `layout: "keep"`: positions are saved exactly as sent;
 *  - `layout: "auto"`: always Tidy;
 *  - default: Tidy when most steps came without a position, when every step
 *    sits on the same spot, or when many cards overlap (≥ 2 and ≥ 15 % of
 *    the steps); a few new steps without a position (the rest placed) are
 *    put below the step that leads into them, nudged right until they no
 *    longer cover another card; otherwise nothing moves.
 *
 * Sections are never added on their own: `suggestWorkflowSections` proposes
 * them from the graph (a branch with everything up to where its paths join,
 * a loop with its body, runs of plain steps between them) and the tip
 * carries the proposal — the designer applies it in one click, an API
 * client with workflows_layout { mode: "auto", sections: [...] }.
 */

import { createDefaultNode, nodeCatalogEntry, type NodeType, type WorkflowEdge, type WorkflowNode } from './workflow-schema'
import { getBranchLabels, isErrorEdge } from './workflow-branches'
import { nodeBox, type SizeMap } from './workflow-edge-routing'
import { SECTION_COLORS } from './workflow-sections'
import { LAYOUT, tidyWorkflow, type LayoutSwimlane } from './workflow-layout'

/* ── Shared shape ─────────────────────────────────────────────────── */

export type ReadabilitySeverity = 'warning' | 'info'

/** One readability tip. `hint` says which API / MCP call fixes it. */
export interface ReadabilityCheck {
  code: string
  severity: ReadabilitySeverity
  message: string
  hint: string
  /** A safe one-click fix the designer offers. */
  fix?: string
}

export type WorkflowReadabilityCode =
  | 'no_description' | 'missing_label' | 'generic_label' | 'duplicate_label' | 'generic_branch_label'
  | 'no_sections' | 'overlapping_nodes' | 'dead_end' | 'variable_no_description' | 'unused_variable' | 'long_unlabeled_edge'

export interface SuggestedSection { label: string; node_ids: string[]; color: string }

export interface WorkflowReadabilityCheck extends ReadabilityCheck {
  code: WorkflowReadabilityCode
  node_id?: string
  edge_id?: string
  variable?: string
  fix?: 'tidy' | 'add_sections'
  /** no_sections: the proposed sections (label, steps). */
  sections?: SuggestedSection[]
}

/** More steps than this without a section: a tip to group them. */
export const SECTION_TIP_STEPS = 12

const TRIGGER = (n: Pick<WorkflowNode, 'type'>) => nodeCatalogEntry(n.type)?.category === 'trigger'
const isStep = (n: Pick<WorkflowNode, 'type'>) => n.type !== 'section_group' && n.type !== 'live_reference' && !TRIGGER(n)
const END_TYPES = new Set(['end_workflow', 'goto_activity'])
const finitePos = (p: unknown): p is { x: number; y: number } => !!p && typeof p === 'object' && Number.isFinite((p as { x: unknown }).x) && Number.isFinite((p as { y: unknown }).y)
const quote = (s: string) => `“${s}”`

/* ── Layout assessment ────────────────────────────────────────────── */

export interface LayoutAssessment {
  /** Nodes laid out (steps and triggers, not sections or hidden members). */
  count: number
  /** Ids of cards that cover (a quarter or more of) another card. */
  overlapping: string[]
  /** Every card on the same spot. */
  stacked: boolean
  degenerate: boolean
}

function visibleNodes(nodes: WorkflowNode[]): WorkflowNode[] {
  const collapsed = new Set(nodes.filter((n) => n.type === 'section_group' && n.collapsed).map((n) => n.id))
  return nodes.filter((n) => n.type !== 'section_group' && !(n.sectionId && collapsed.has(n.sectionId)))
}

export function assessWorkflowLayout(nodes: WorkflowNode[], sizes?: SizeMap): LayoutAssessment {
  const vis = visibleNodes(nodes).filter((n) => finitePos(n.position))
  const boxes = vis.map((n) => nodeBox(n, sizes))
  const hit = new Set<string>()
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
      const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
      if (w <= 0 || h <= 0) continue
      if (w * h >= 0.25 * Math.min(a.width * a.height, b.width * b.height)) { hit.add(vis[i].id); hit.add(vis[j].id) }
    }
  }
  const stacked = vis.length >= 2 && vis.every((n) => n.position.x === vis[0].position.x && n.position.y === vis[0].position.y)
  const overlapping = vis.filter((n) => hit.has(n.id)).map((n) => n.id)
  const degenerate = stacked || (overlapping.length >= 2 && overlapping.length >= Math.ceil(0.15 * vis.length))
  return { count: vis.length, overlapping, stacked, degenerate }
}

/** Node ids without a usable position (before defaults are filled in). */
export function unplacedNodeIds(rawNodes: unknown): string[] {
  if (!Array.isArray(rawNodes)) return []
  return rawNodes
    .filter((n) => n && typeof n === 'object' && !finitePos((n as { position?: unknown }).position))
    .map((n) => String((n as { id?: unknown }).id ?? ''))
    .filter(Boolean)
}

export type LayoutMode = 'auto' | 'keep'
export type LayoutOutcome = 'tidied' | 'placed' | 'kept'

/** What the server does with the layout of a workflow it is given (see the header). */
export function decideWorkflowLayout(nodes: WorkflowNode[], opts: { layout?: LayoutMode | null; unplaced?: string[] } = {}): { action: 'tidy' | 'place' | 'keep'; reason: string } {
  if (opts.layout === 'keep') return { action: 'keep', reason: 'layout "keep": positions saved as sent' }
  if (opts.layout === 'auto') return { action: 'tidy', reason: 'layout "auto"' }
  const known = new Set(nodes.filter((n) => n.type !== 'section_group').map((n) => n.id))
  const unplaced = (opts.unplaced ?? []).filter((id) => known.has(id))
  if (known.size && unplaced.length >= Math.ceil(known.size / 2)) return { action: 'tidy', reason: `${unplaced.length} of ${known.size} steps had no position` }
  const a = assessWorkflowLayout(nodes)
  if (a.stacked) return { action: 'tidy', reason: 'every step was on the same spot' }
  if (a.degenerate) return { action: 'tidy', reason: `${a.overlapping.length} steps overlapped` }
  if (unplaced.length) return { action: 'place', reason: `${unplaced.length} new step${unplaced.length === 1 ? '' : 's'} placed below the step before ${unplaced.length === 1 ? 'it' : 'them'}` }
  return { action: 'keep', reason: 'positions kept' }
}

const snap = (v: number) => Math.round(v / LAYOUT.GRID) * LAYOUT.GRID

/**
 * Put the given nodes below the step leading into them (or below everything),
 * nudged right until they cover no other card. Every other node stays put.
 */
export function placeNodes(nodes: WorkflowNode[], edges: WorkflowEdge[], ids: string[]): WorkflowNode[] {
  const todo = new Set(ids)
  const out = nodes.map((n) => ({ ...n }))
  const byId = new Map(out.map((n) => [n.id, n]))
  const placed = () => out.filter((n) => !todo.has(n.id) && n.type !== 'section_group' && finitePos(n.position))
  const covers = (box: { x: number; y: number; width: number; height: number }) => placed().some((o) => {
    const b = nodeBox(o)
    return box.x < b.x + b.width + LAYOUT.GRID && b.x < box.x + box.width + LAYOUT.GRID && box.y < b.y + b.height + LAYOUT.GRID && b.y < box.y + box.height + LAYOUT.GRID
  })
  // Predecessors first, so a chain of new steps goes down in order.
  const order: string[] = []
  const visit = (id: string, seen: Set<string>) => {
    if (!todo.has(id) || order.includes(id) || seen.has(id)) return
    seen.add(id)
    for (const e of edges) if (e.target === id) visit(e.source, seen)
    order.push(id)
  }
  for (const id of ids) visit(id, new Set())
  for (const id of order) {
    const node = byId.get(id)
    if (!node) { todo.delete(id); continue }
    const pred = edges.map((e) => (e.target === id ? byId.get(e.source) : undefined)).find((p) => p && !todo.has(p.id) && finitePos(p.position))
    const rest = placed()
    const lowest = rest.reduce((m, n) => Math.max(m, n.position.y + nodeBox(n).height), 0)
    let x = pred ? pred.position.x : LAYOUT.LEFT + 180
    const y = pred ? snap(pred.position.y + nodeBox(pred).height + LAYOUT.GAP_Y + 28) : snap(lowest + LAYOUT.GAP_Y + 40)
    const size = nodeBox({ ...node, position: { x, y } })
    for (let k = 0; k < 60 && covers({ ...size, x, y }); k++) x += size.width + LAYOUT.GAP_X
    node.position = { x: snap(x), y }
    todo.delete(id)
  }
  return out
}

/**
 * The server's layout step for a workflow write (see the header): returns
 * the nodes (and lanes) to save and what was done.
 */
export function autoLayoutWorkflow<L extends LayoutSwimlane>(input: { nodes: WorkflowNode[]; edges: WorkflowEdge[]; swimlanes?: L[]; layout?: LayoutMode | null; unplaced?: string[] }): { nodes: WorkflowNode[]; swimlanes: L[] | undefined; outcome: LayoutOutcome; reason: string } {
  const decision = decideWorkflowLayout(input.nodes, { layout: input.layout, unplaced: input.unplaced })
  if (decision.action === 'tidy' && input.nodes.length) {
    try {
      const tidied = tidyWorkflow({ nodes: input.nodes, edges: input.edges, swimlanes: input.swimlanes ?? [] })
      return { nodes: tidied.nodes, swimlanes: input.swimlanes ? tidied.swimlanes : undefined, outcome: 'tidied', reason: decision.reason }
    } catch {
      return { nodes: input.nodes, swimlanes: input.swimlanes, outcome: 'kept', reason: 'the layout could not be tidied' }
    }
  }
  if (decision.action === 'place') return { nodes: placeNodes(input.nodes, input.edges, input.unplaced ?? []), swimlanes: input.swimlanes, outcome: 'placed', reason: decision.reason }
  return { nodes: input.nodes, swimlanes: input.swimlanes, outcome: 'kept', reason: decision.reason }
}

/* ── Suggested sections ───────────────────────────────────────────── */

/**
 * Sections from the graph, deterministic: walking down the main flow from
 * the trigger, a branching step (condition, switch, parallel, a task with
 * outcomes) with everything until its paths join — or a loop with its body —
 * is one section named after that step; the plain steps between them form
 * sections named after their first step (at most 8 steps each). Error
 * handler flows become "Error handling". Small pieces (< 3 steps) stay out.
 * Returned only when it is worth it: ≥ 2 sections covering at least half
 * the steps, and none in the workflow yet.
 */
export function suggestWorkflowSections(nodes: WorkflowNode[], edges: WorkflowEdge[]): SuggestedSection[] {
  if (nodes.some((n) => n.type === 'section_group')) return []
  const steps = nodes.filter(isStep)
  if (steps.length < 6) return []
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const succ = new Map<string, string[]>()
  for (const e of edges) {
    if (!byId.has(e.source) || !byId.has(e.target) || e.source === e.target) continue
    const list = succ.get(e.source) ?? []
    if (!list.includes(e.target)) list.push(e.target)
    succ.set(e.source, list)
  }
  // Back-edges (loops back up) removed by a DFS from the triggers.
  const state = new Map<string, number>()
  const fwd = new Map<string, string[]>()
  const triggers = nodes.filter(TRIGGER)
  const roots = [...triggers.filter((t) => t.type !== 'workflow_error'), ...triggers.filter((t) => t.type === 'workflow_error'), ...steps]
  for (const r of roots) {
    if (state.get(r.id)) continue
    const stack: [string, number][] = [[r.id, 0]]
    state.set(r.id, 1)
    while (stack.length) {
      const top = stack[stack.length - 1]
      const out = succ.get(top[0]) ?? []
      if (top[1] >= out.length) { state.set(top[0], 2); stack.pop(); continue }
      const t = out[top[1]++]
      if (state.get(t) === 1 || TRIGGER(byId.get(t)!)) continue
      fwd.set(top[0], [...(fwd.get(top[0]) ?? []), t])
      if (!state.get(t)) { state.set(t, 1); stack.push([t, 0]) }
    }
  }
  const next = (id: string) => fwd.get(id) ?? []
  const reach = (from: string[], stop: Set<string>): Set<string> => {
    const seen = new Set<string>()
    const queue = [...from]
    while (queue.length) {
      const v = queue.pop()!
      if (seen.has(v) || stop.has(v)) continue
      seen.add(v)
      queue.push(...next(v))
    }
    return seen
  }
  // Join of a branching step: the first node every path reaches (the nearest common descendant in BFS order).
  const joinOf = (id: string): string | null => {
    const outs = next(id)
    if (outs.length < 2) return outs[0] ?? null
    const sets = outs.map((o) => reach([o], new Set([id])))
    const order: string[] = []
    const seen = new Set<string>()
    const queue = [...outs]
    while (queue.length) {
      const v = queue.shift()!
      if (seen.has(v)) continue
      seen.add(v)
      order.push(v)
      queue.push(...next(v))
    }
    return order.find((v) => sets.every((s) => s.has(v))) ?? null
  }

  const sections: SuggestedSection[] = []
  const used = new Set<string>()
  const add = (label: string, ids: string[]) => {
    const members = ids.filter((id) => !used.has(id) && byId.get(id) && isStep(byId.get(id)!))
    if (members.length < 3) return false
    members.forEach((id) => used.add(id))
    sections.push({ label: label.slice(0, 120), node_ids: members, color: SECTION_COLORS[sections.length % SECTION_COLORS.length] })
    return true
  }
  const nameOf = (id: string) => (byId.get(id)?.label || byId.get(id)?.type || 'Steps').trim()

  const walk = (start: string | undefined) => {
    let run: string[] = []
    const flush = () => {
      while (run.length) {
        const chunk = run.slice(0, 8)
        run = run.slice(8)
        add(nameOf(chunk[0]), chunk)
      }
      run = []
    }
    let cur: string | null = start ?? null
    const visited = new Set<string>()
    while (cur && !visited.has(cur)) {
      visited.add(cur)
      const node = byId.get(cur)!
      const outs = next(cur)
      const isLoop = node.type === 'loop' || node.type === 'loop_n_times'
      if (isLoop || outs.length >= 2) {
        let region: Set<string>
        let after: string | null
        if (isLoop) {
          const labels = getBranchLabels(node)
          const doneEdge = edges.find((e) => e.source === cur && (e.label ?? '').trim().toLowerCase() === (labels[0] ?? 'done').toLowerCase())
          after = doneEdge?.target ?? null
          region = reach(outs.filter((o) => o !== after), new Set([cur, ...(after ? [after] : [])]))
        } else {
          after = joinOf(cur)
          region = reach(outs, new Set([cur, ...(after ? [after] : [])]))
        }
        const block = [cur, ...[...region].filter((id) => !used.has(id))]
        if (block.length >= 3 && block.length <= 30) {
          flush()
          add(nameOf(cur), block)
        } else {
          run.push(cur)
          if (block.length > 30) {
            // A very large branch: section each path on its own.
            flush()
            for (const o of outs) if (o !== after) walk(o)
          }
        }
        cur = after
        continue
      }
      if (isStep(node)) run.push(cur)
      cur = outs[0] ?? null
    }
    flush()
  }
  const main = triggers.find((t) => t.type !== 'workflow_error')
  if (main) for (const o of next(main.id)) walk(o)
  for (const t of triggers.filter((x) => x.type === 'workflow_error')) add('Error handling', [...reach(next(t.id), new Set())])

  const covered = sections.reduce((s, x) => s + x.node_ids.length, 0)
  return sections.length >= 2 && covered >= steps.length / 2 ? sections : []
}

/**
 * Add sections (section_group nodes, members by sectionId) and Tidy so each
 * box fits its steps — the designer's one-click fix (the API does the same
 * with workflows_layout { mode: "auto", sections }).
 */
export function applySuggestedSections<L extends LayoutSwimlane>(input: { nodes: WorkflowNode[]; edges: WorkflowEdge[]; swimlanes?: L[] }, sections: SuggestedSection[], newId: (i: number) => string = (i) => `section_${Date.now().toString(36)}_${i}`): { nodes: WorkflowNode[]; swimlanes: L[]; bounds: { x: number; y: number; width: number; height: number } } {
  const member = new Map<string, string>()
  const groups: WorkflowNode[] = sections.map((s, i) => {
    const id = newId(i)
    for (const n of s.node_ids) if (!member.has(n)) member.set(n, id)
    const base = createDefaultNode('section_group' as NodeType, 0, 0)
    return { ...base, id, label: s.label, config: { ...base.config, color: s.color } }
  })
  const nodes = [...input.nodes.map((n) => (member.has(n.id) && isStep(n) ? { ...n, sectionId: member.get(n.id) } : n)), ...groups]
  const tidied = tidyWorkflow({ nodes, edges: input.edges, swimlanes: input.swimlanes ?? [] })
  return { nodes: tidied.nodes, swimlanes: tidied.swimlanes, bounds: tidied.result.bounds }
}

/* ── Checks ───────────────────────────────────────────────────────── */

export interface WorkflowReadabilityInput {
  name?: string | null
  /** Omitted: not checked (null / '' = missing). */
  description?: string | null
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
  user_variables?: unknown[] | null
  trigger_config?: unknown
}

const GENERIC_WORDS = /^(step|node|action|activity|task|new step|new node|untitled|unnamed|todo|tbd|label|do something|process)$/
const GENERIC_BRANCH = /^(branch|path|option|case|condition|outcome|choice|rule|if|route)\s*\d*$/i

/** A label that says what kind of step it is, not what it does ("Set Variable", "Condition 2", "send_email"). */
export function isGenericStepLabel(node: Pick<WorkflowNode, 'id' | 'type' | 'label'>): boolean {
  const raw = String(node.label ?? '').trim()
  if (!raw) return false
  const l = raw.toLowerCase().replace(/\s*(\(\d+\)|#?\d+)$/, '').trim()
  const catalog = nodeCatalogEntry(node.type)?.label?.toLowerCase()
  const type = node.type.toLowerCase()
  return l === catalog || l === type || l === type.replace(/_/g, ' ') || l === node.id.toLowerCase() || GENERIC_WORDS.test(l) || raw === raw.toLowerCase() && /^[a-z0-9]+(_[a-z0-9]+)+$/.test(raw)
}

/** Every `{{…}}` / bare name a value mentions (for "is this variable used?"). */
function mentions(text: string, name: string): boolean {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^A-Za-z0-9_])${esc}([^A-Za-z0-9_]|$)`).test(text)
}

export function workflowReadabilityChecks(def: WorkflowReadabilityInput): WorkflowReadabilityCheck[] {
  const out: WorkflowReadabilityCheck[] = []
  const nodes = Array.isArray(def.nodes) ? def.nodes.filter((n) => n && typeof n.id === 'string' && typeof n.type === 'string') : []
  const edges = Array.isArray(def.edges) ? def.edges.filter((e) => e && typeof e.source === 'string') : []
  const steps = nodes.filter(isStep)
  const nameOf = (n: WorkflowNode) => n.label?.trim() || n.type

  // description undefined: not known here (the designer does not edit it).
  if (def.description !== undefined && !String(def.description ?? '').trim() && steps.length) {
    out.push({ code: 'no_description', severity: 'info', message: 'The workflow has no description — say in a sentence what it does and when it runs.', hint: 'workflows_patch ops: [{ op: "set_description", description }]' })
  }

  // Labels.
  for (const n of steps) {
    if (!String(n.label ?? '').trim()) {
      out.push({ code: 'missing_label', severity: 'warning', node_id: n.id, message: `A ${nodeCatalogEntry(n.type)?.label ?? n.type} step has no label — name it after what it does.`, hint: `workflows_patch ops: [{ op: "update_node", node_id: "${n.id}", label }]` })
    } else if (isGenericStepLabel(n)) {
      out.push({ code: 'generic_label', severity: 'warning', node_id: n.id, message: `${quote(n.label)} says what kind of step it is, not what it does — e.g. “Check the amount”, “Email the requester”.`, hint: `workflows_patch ops: [{ op: "update_node", node_id: "${n.id}", label }]` })
    }
  }
  const byLabel = new Map<string, WorkflowNode[]>()
  for (const n of steps) {
    const l = String(n.label ?? '').trim().toLowerCase()
    if (l && !isGenericStepLabel(n) && !END_TYPES.has(n.type)) byLabel.set(l, [...(byLabel.get(l) ?? []), n])
  }
  for (const group of byLabel.values()) {
    if (group.length < 2) continue
    out.push({ code: 'duplicate_label', severity: 'info', node_id: group[1].id, message: `${group.length} steps are called ${quote(group[0].label)} — make each label say how it differs.`, hint: `workflows_patch ops: [{ op: "update_node", node_id: "${group[1].id}", label }]` })
  }

  // Branch labels.
  for (const n of steps) {
    if (!['condition', 'switch_case', 'parallel', 'user_task'].includes(n.type)) continue
    const generic = getBranchLabels(n).filter((l) => GENERIC_BRANCH.test(l.trim()) || !l.trim())
    if (!generic.length) continue
    const where = n.type === 'user_task' ? 'config.outcomes' : n.type === 'switch_case' ? 'config.cases' : 'config.branches[].label'
    out.push({ code: 'generic_branch_label', severity: 'warning', node_id: n.id, message: `${quote(nameOf(n))}: the path${generic.length === 1 ? '' : 's'} ${generic.map((g) => quote(g || '(empty)')).join(', ')} ${generic.length === 1 ? 'does' : 'do'} not say when ${generic.length === 1 ? 'it runs' : 'they run'} — e.g. “Over $5,000”, “Approved”.`, hint: `workflows_patch ops: [{ op: "update_node", node_id: "${n.id}", config: { ${where.split('.')[1].replace('[]', '')}: … } }] and update_edge labels to match` })
  }

  // Long edges without a label from a step with several paths (that are not branch ports: those are wiring warnings).
  const pos = new Map(nodes.filter((n) => finitePos(n.position)).map((n) => [n.id, n]))
  const outCount = new Map<string, number>()
  for (const e of edges) if (!isErrorEdge(e)) outCount.set(e.source, (outCount.get(e.source) ?? 0) + 1)
  for (const e of edges) {
    const s = pos.get(e.source), t = pos.get(e.target)
    if (!s || !t || (e.label ?? '').trim() || (outCount.get(e.source) ?? 0) < 2 || getBranchLabels(s).length) continue
    if (Math.abs(t.position.y - s.position.y) + Math.abs(t.position.x - s.position.x) < 600) continue
    out.push({ code: 'long_unlabeled_edge', severity: 'info', node_id: s.id, edge_id: e.id, message: `A long connection from ${quote(nameOf(s))} to ${quote(nameOf(t))} has no label — say when it is taken.`, hint: `workflows_patch ops: [{ op: "update_edge", edge_id: "${e.id}", label }]` })
  }

  // Sections.
  const hasSections = nodes.some((n) => n.type === 'section_group')
  if (!hasSections && steps.length > SECTION_TIP_STEPS) {
    const sections = suggestWorkflowSections(nodes, edges)
    out.push({
      code: 'no_sections', severity: 'warning',
      message: `${steps.length} steps and no sections — group them into titled sections (phases) so the flow reads at a glance.${sections.length ? ` Suggested: ${sections.map((s) => quote(s.label)).join(', ')}.` : ''}`,
      hint: 'workflows_layout { mode: "auto", sections: [{ op: "add", label, node_ids }] } — name each section after its phase',
      ...(sections.length ? { fix: 'add_sections' as const, sections } : {}),
    })
  }

  // Overlapping cards.
  const layout = assessWorkflowLayout(nodes)
  if (layout.overlapping.length) {
    out.push({ code: 'overlapping_nodes', severity: 'warning', node_id: layout.overlapping[0], fix: 'tidy', message: `${layout.overlapping.length} steps overlap on the canvas — Tidy lays the flow out top-down.`, hint: 'workflows_layout { mode: "auto" }' })
  }

  // Dead ends: more than one place where the flow just stops (not an End step).
  const hasOut = new Set(edges.map((e) => e.source))
  const leaves = steps.filter((n) => !hasOut.has(n.id) && !END_TYPES.has(n.type))
  if (leaves.length > 1) {
    for (const n of leaves.slice(0, 5)) {
      out.push({ code: 'dead_end', severity: 'info', node_id: n.id, message: `The flow stops after ${quote(nameOf(n))} — connect it on, or end it with an End step so readers see this path finishes.`, hint: `workflows_patch ops: [{ op: "add_node", after: "${n.id}", node: { type: "end_workflow", label } }] or add_edge` })
    }
  }

  // Variables.
  const vars = (Array.isArray(def.user_variables) ? def.user_variables : []).filter((v): v is { name: string; description?: string } => !!v && typeof v === 'object' && typeof (v as { name?: unknown }).name === 'string' && !!(v as { name: string }).name)
  const text = JSON.stringify({ n: nodes.map((n) => ({ c: n.config, l: n.label })), e: edges.map((e) => e.label), t: def.trigger_config ?? null })
  for (const v of vars) {
    if (!String(v.description ?? '').trim()) out.push({ code: 'variable_no_description', severity: 'info', variable: v.name, message: `Variable ${quote(v.name)} has no description — say what it holds (it is also the start input's help).`, hint: 'workflows_update user_variables (each with a description)' })
    if (!mentions(text, v.name)) out.push({ code: 'unused_variable', severity: 'info', variable: v.name, message: `Variable ${quote(v.name)} is not used by any step — remove it or use it.`, hint: 'workflows_update user_variables' })
  }
  return out.slice(0, 40)
}

/** One line per tip (the Agent's self-check, CLI output). */
export function formatReadability(checks: ReadabilityCheck[]): string[] {
  return checks.map((c) => `${c.message} (fix: ${c.hint})`)
}
