/** A 46-node workflow draft in a mess (layout / patch tests). */
import type { NodeType, WorkflowEdge, WorkflowNode } from '@/lib/workflow-schema'
import type { WorkflowDraftParts } from '@/lib/workflow-patch'

const n = (id: string, type: NodeType, config: Record<string, unknown> = {}, extra: Partial<WorkflowNode> = {}, i = 0): WorkflowNode =>
  ({ id, type, label: `Step ${id}`, position: { x: (i * 337) % 900, y: 100 + ((i * 211) % 1700) }, config, ...extra })
const e = (source: string, target: string, label?: string): WorkflowEdge => ({ id: `${source}-${target}${label ? `-${label}` : ''}`, source, target, ...(label ? { label } : {}) })

/** A 46-node workflow in a mess: a trigger, a long chain with a condition branch and a user task with outcomes, a section, a swimlane. */
export function bigWorkflow(): WorkflowDraftParts {
  const nodes: WorkflowNode[] = [n('trigger', 'task_created' as NodeType, {}, {}, 0)]
  const edges: WorkflowEdge[] = []
  let prev = 'trigger'
  for (let i = 1; i <= 40; i++) {
    const id = `s${i}`
    if (i === 10) nodes.push(n(id, 'condition' as NodeType, { branches: [{ label: 'Yes' }], has_else: true }, {}, i))
    else if (i === 20) nodes.push(n(id, 'user_task' as NodeType, { title: 'Approve', outcomes: ['Approve', 'Reject'], assignment_type: 'user', assignee_id: 'u1' }, {}, i))
    else nodes.push(n(id, 'set_variable' as NodeType, { variable_name: `v${i}`, value: `{{x}} ${i}`, nested: { keep: [1, 2, i] } }, {}, i))
    if (i === 11) edges.push(e('s10', id, 'Yes'))
    else if (i === 12) { edges.push(e('s10', id, 'Else')); edges.push(e('s11', id)) }
    else if (i === 21) edges.push(e('s20', id, 'Approve'))
    else edges.push(e(prev, id))
    prev = id
  }
  nodes.push(n('reject_log', 'log' as NodeType, { message: 'rejected' }, {}, 41))
  edges.push(e('s20', 'reject_log', 'Reject'))
  nodes.push(n('end', 'end_workflow' as NodeType, {}, {}, 42))
  edges.push(e('s40', 'end'), e('reject_log', 'end'))
  nodes.push(n('sec', 'section_group' as NodeType, { width: 300, height: 200, color: '#4F7A5B' }, { label: 'Approval' }, 43))
  for (const id of ['s20', 's21', 'reject_log']) nodes.find((x) => x.id === id)!.sectionId = 'sec'
  nodes.push(n('note1', 'log' as NodeType, { message: 'orphan' }, {}, 44), n('note2', 'log' as NodeType, { message: 'orphan 2' }, {}, 45))
  return { name: 'Big', description: 'd', trigger_type: 'task_created', nodes, edges, swimlanes: [{ id: 'lane1', label: 'Intake', color: '#EEF2FF', y: 0, height: 400 }] }
}

