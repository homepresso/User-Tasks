/**
 * Workflow readability (lib/workflow-readability): the server's layout step
 * for API / MCP / Agent writes (Tidy only a missing or degenerate layout,
 * place a few new steps, never move a deliberate layout), the suggested
 * sections, and the readability tips.
 */
import { describe, expect, it } from 'vitest'
import type { NodeType, WorkflowEdge, WorkflowNode } from '@/lib/workflow-schema'
import {
  applySuggestedSections, assessWorkflowLayout, autoLayoutWorkflow, decideWorkflowLayout, isGenericStepLabel,
  suggestWorkflowSections, unplacedNodeIds, workflowReadabilityChecks,
} from '@/lib/workflow-readability'

const node = (id: string, type: string, label: string, x = 0, y = 0, config: Record<string, unknown> = {}): WorkflowNode =>
  ({ id, type: type as NodeType, label, position: { x, y }, config })
const edge = (source: string, target: string, label?: string): WorkflowEdge => ({ id: `${source}-${target}`, source, target, ...(label ? { label } : {}) })

/** An approval flow: trigger → look up → condition (2 branches of 3) → join → task (approve / reject) → end. */
function approval(at: (i: number) => { x: number; y: number } = () => ({ x: 0, y: 0 })) {
  const ids = ['trg', 'lookup', 'enrich', 'check', 'big1', 'big2', 'big3', 'small1', 'small2', 'small3', 'join', 'task', 'ok1', 'ok2', 'no1', 'no2', 'end']
  const types: Record<string, string> = { trg: 'form_submitted', check: 'condition', task: 'user_task', end: 'end_workflow' }
  const nodes = ids.map((id, i) => {
    const p = at(i)
    const config = id === 'check' ? { branches: [{ label: 'Over $5,000' }], has_else: true } : id === 'task' ? { outcomes: ['Approved', 'Rejected'] } : {}
    return node(id, types[id] ?? 'log', `Do ${id}`, p.x, p.y, config)
  })
  const edges = [
    edge('trg', 'lookup'), edge('lookup', 'enrich'), edge('enrich', 'check'),
    edge('check', 'big1', 'Over $5,000'), edge('big1', 'big2'), edge('big2', 'big3'), edge('big3', 'join'),
    edge('check', 'small1', 'Else'), edge('small1', 'small2'), edge('small2', 'small3'), edge('small3', 'join'),
    edge('join', 'task'), edge('task', 'ok1', 'Approved'), edge('ok1', 'ok2'), edge('ok2', 'end'),
    edge('task', 'no1', 'Rejected'), edge('no1', 'no2'), edge('no2', 'end'),
  ]
  return { nodes, edges }
}

const overlaps = (nodes: WorkflowNode[]) => assessWorkflowLayout(nodes).overlapping.length

describe('server layout step', () => {
  it('tidies a workflow whose steps all sit at the origin', () => {
    const { nodes, edges } = approval()
    expect(assessWorkflowLayout(nodes).stacked).toBe(true)
    const out = autoLayoutWorkflow({ nodes, edges })
    expect(out.outcome).toBe('tidied')
    expect(overlaps(out.nodes)).toBe(0)
    // Top-down: the trigger is above the end.
    const y = (id: string) => out.nodes.find((n) => n.id === id)!.position.y
    expect(y('trg')).toBeLessThan(y('check'))
    expect(y('check')).toBeLessThan(y('join'))
    expect(y('join')).toBeLessThan(y('end'))
  })

  it('tidies when most steps were sent without a position', () => {
    const { nodes, edges } = approval((i) => ({ x: 220, y: 160 + i * 140 }))
    const unplaced = nodes.slice(2).map((n) => n.id)
    expect(decideWorkflowLayout(nodes, { unplaced }).action).toBe('tidy')
  })

  it('reads which raw nodes had no position', () => {
    expect(unplacedNodeIds([{ id: 'a', position: { x: 1, y: 2 } }, { id: 'b' }, { id: 'c', position: { x: 'x' } }])).toEqual(['b', 'c'])
  })

  it('never moves a deliberate layout', () => {
    const { nodes, edges } = approval((i) => ({ x: (i % 3) * 300, y: i * 160 }))
    expect(overlaps(nodes)).toBe(0)
    const out = autoLayoutWorkflow({ nodes, edges })
    expect(out.outcome).toBe('kept')
    expect(out.nodes).toBe(nodes)
  })

  it('a single overlapping pair in a big deliberate layout is a tip, not a re-layout', () => {
    const { nodes, edges } = approval((i) => ({ x: (i % 3) * 300, y: i * 160 }))
    nodes[5].position = { ...nodes[4].position }
    expect(decideWorkflowLayout(nodes).action).toBe('keep')
    expect(workflowReadabilityChecks({ nodes, edges }).some((c) => c.code === 'overlapping_nodes' && c.fix === 'tidy')).toBe(true)
  })

  it('layout "keep" saves even a stacked layout as sent; "auto" always tidies', () => {
    const stacked = approval()
    expect(autoLayoutWorkflow({ ...stacked, layout: 'keep' }).outcome).toBe('kept')
    const deliberate = approval((i) => ({ x: (i % 3) * 300, y: i * 160 }))
    expect(autoLayoutWorkflow({ ...deliberate, layout: 'auto' }).outcome).toBe('tidied')
  })

  it('places a few new steps below the step before them, clear of the others, and moves nothing else', () => {
    const { nodes, edges } = approval((i) => ({ x: (i % 3) * 300, y: i * 160 }))
    nodes.push(node('extra', 'log', 'Write the audit line', 220, 160))
    edges.push(edge('lookup', 'extra'))
    const out = autoLayoutWorkflow({ nodes, edges, unplaced: ['extra'] })
    expect(out.outcome).toBe('placed')
    for (const n of nodes.filter((x) => x.id !== 'extra')) expect(out.nodes.find((m) => m.id === n.id)!.position).toEqual(n.position)
    const placed = out.nodes.find((n) => n.id === 'extra')!
    const lookup = nodes.find((n) => n.id === 'lookup')!
    expect(placed.position.y).toBeGreaterThan(lookup.position.y)
    expect(assessWorkflowLayout(out.nodes).overlapping).not.toContain('extra')
  })
})

describe('suggested sections', () => {
  it('a branch with its paths and a task with its outcomes become sections, named after their step', () => {
    const { nodes, edges } = approval((i) => ({ x: 0, y: i * 160 }))
    const sections = suggestWorkflowSections(nodes, edges)
    // The two plain steps before the condition stay out (fewer than 3).
    expect(sections.map((s) => s.label)).toEqual(['Do check', 'Do task'])
    expect(sections[0].node_ids).toEqual(expect.arrayContaining(['check', 'big1', 'big3', 'small1', 'small3']))
    expect(sections[0].node_ids).not.toContain('join')
    expect(sections[1].node_ids).toEqual(expect.arrayContaining(['task', 'ok1', 'no2']))
    expect(sections[1].node_ids).not.toContain('end')
    // Deterministic.
    expect(suggestWorkflowSections(nodes, edges)).toEqual(sections)
  })

  it('nothing is suggested when the workflow has sections already or is small', () => {
    const { nodes, edges } = approval()
    expect(suggestWorkflowSections([...nodes, node('sec', 'section_group', 'Intake')], edges)).toEqual([])
    expect(suggestWorkflowSections(nodes.slice(0, 4), edges.slice(0, 3))).toEqual([])
  })

  it('applying them adds section boxes around their steps and tidies', () => {
    const { nodes, edges } = approval()
    const sections = suggestWorkflowSections(nodes, edges)
    const out = applySuggestedSections({ nodes, edges }, sections, (i) => `sec${i}`)
    const groups = out.nodes.filter((n) => n.type === 'section_group')
    expect(groups.map((g) => g.label)).toEqual(sections.map((s) => s.label))
    expect(out.nodes.find((n) => n.id === 'big2')!.sectionId).toBe('sec0')
    expect(overlaps(out.nodes)).toBe(0)
  })
})

describe('readability tips', () => {
  it('generic labels: type names, numbered defaults, snake_case and ids', () => {
    expect(isGenericStepLabel({ id: 'a', type: 'set_variable' as NodeType, label: 'Set Variable' })).toBe(true)
    expect(isGenericStepLabel({ id: 'a', type: 'condition' as NodeType, label: 'Condition 2' })).toBe(true)
    expect(isGenericStepLabel({ id: 'a', type: 'log' as NodeType, label: 'send_email' })).toBe(true)
    expect(isGenericStepLabel({ id: 'step_3', type: 'log' as NodeType, label: 'step_3' })).toBe(true)
    expect(isGenericStepLabel({ id: 'a', type: 'log' as NodeType, label: 'Step' })).toBe(true)
    expect(isGenericStepLabel({ id: 'a', type: 'condition' as NodeType, label: 'Check the amount' })).toBe(false)
  })

  it('lists label, branch, section, dead-end and variable problems with the call that fixes each', () => {
    const nodes = [
      node('trg', 'manual', 'Start'),
      node('a', 'set_variable', 'Set Variable', 0, 200),
      node('b', 'condition', '', 0, 400, { branches: [{ label: 'Branch 1' }], has_else: true }),
      node('c', 'log', 'Write the log', 0, 600),
      node('d', 'log', 'Write the log', 300, 600),
    ]
    const edges = [edge('trg', 'a'), edge('a', 'b'), edge('b', 'c', 'Branch 1'), edge('b', 'd', 'Else')]
    const checks = workflowReadabilityChecks({ description: '', nodes, edges, user_variables: [{ name: 'amount' }, { name: 'used_one', description: 'x' }] })
    const codes = checks.map((c) => c.code)
    expect(codes).toEqual(expect.arrayContaining(['no_description', 'generic_label', 'missing_label', 'generic_branch_label', 'duplicate_label', 'dead_end', 'variable_no_description', 'unused_variable']))
    expect(checks.find((c) => c.code === 'generic_label')).toMatchObject({ node_id: 'a', hint: expect.stringContaining('update_node') })
    expect(checks.find((c) => c.code === 'missing_label')).toMatchObject({ node_id: 'b' })
    expect(checks.filter((c) => c.code === 'dead_end').map((c) => c.node_id)).toEqual(['c', 'd'])
    for (const c of checks) expect(c.hint.length).toBeGreaterThan(5)
  })

  it('a long workflow without sections gets a tip with the proposed sections and the add_sections fix', () => {
    const { nodes, edges } = approval((i) => ({ x: 0, y: i * 160 }))
    const tip = workflowReadabilityChecks({ nodes, edges }).find((c) => c.code === 'no_sections')
    expect(tip).toMatchObject({ severity: 'warning', fix: 'add_sections' })
    expect(tip!.sections!.length).toBeGreaterThanOrEqual(2)
    expect(tip!.hint).toContain('workflows_layout')
  })

  it('the description is only checked when it is known (the designer does not edit it)', () => {
    const { nodes, edges } = approval((i) => ({ x: 0, y: i * 160 }))
    expect(workflowReadabilityChecks({ nodes, edges }).some((c) => c.code === 'no_description')).toBe(false)
    expect(workflowReadabilityChecks({ nodes, edges, description: null }).some((c) => c.code === 'no_description')).toBe(true)
  })

  it('a clean, labelled, sectioned workflow has no warnings', () => {
    const nodes = [node('trg', 'manual', 'Start'), node('a', 'log', 'Record the request', 0, 200), node('end', 'end_workflow', 'Done', 0, 400)]
    const edges = [edge('trg', 'a'), edge('a', 'end')]
    expect(workflowReadabilityChecks({ description: 'Records requests.', nodes, edges, user_variables: [] }).filter((c) => c.severity === 'warning')).toEqual([])
  })
})
