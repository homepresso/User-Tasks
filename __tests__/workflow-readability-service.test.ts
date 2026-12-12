/**
 * Workflow writes through the service (POST / PATCH /workflows, MCP
 * workflows_create / workflows_update, the Agent): a workflow sent without
 * positions is saved tidied, a deliberate layout is saved as sent, layout
 * "keep" opts out, and the result carries readability tips.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from './helpers/fake-supabase'
import type { ServiceContext } from '@/lib/services/context'
import { assessWorkflowLayout } from '@/lib/workflow-readability'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/data-table-workflow-triggers', () => ({ invalidateDataTableTriggerCache: vi.fn() }))

import { createWorkflow, updateWorkflow } from '@/lib/services/workflows'
import { patchWorkflowDraft } from '@/lib/services/workflow-patch'

const T = '11111111-1111-4111-8111-111111111111'
const ACTOR = '33333333-3333-4333-8333-333333333331'

let fake: ReturnType<typeof createFakeSupabase>
const ctx = (): ServiceContext =>
  ({ supabase: fake.client, db: fake.client, tenantId: T, actorId: ACTOR, permissions: new Set(['workflows.view', 'workflows.edit', 'workflows.create']), authKind: 'mcp', source: 'mcp' }) as unknown as ServiceContext

beforeEach(() => {
  fake = createFakeSupabase({ workflows: [], object_permissions: [], user_roles: [], user_teams: [], teams: [] })
})

/** What a model typically sends: every step at the origin, generic labels, no description. */
const messy = () => ({
  name: 'Expense approval',
  trigger_type: 'manual',
  nodes: [
    { id: 'trg', type: 'manual', label: 'Manual', position: { x: 0, y: 0 }, config: {} },
    { id: 'a', type: 'set_variable', label: 'Set Variable', position: { x: 0, y: 0 }, config: { variable_name: 'x', value: '1' } },
    { id: 'b', type: 'condition', label: 'Condition 1', position: { x: 0, y: 0 }, config: { branches: [{ label: 'Branch 1', rules: [{ field: 'x', operator: 'equals', value: '1' }] }], has_else: true } },
    { id: 'c', type: 'log', label: 'Log', position: { x: 0, y: 0 }, config: { message: 'yes' } },
    { id: 'd', type: 'log', label: 'Log 2', position: { x: 0, y: 0 }, config: { message: 'no' } },
  ],
  edges: [{ id: 'e1', source: 'trg', target: 'a' }, { id: 'e2', source: 'a', target: 'b' }, { id: 'e3', source: 'b', target: 'c', label: 'Branch 1' }, { id: 'e4', source: 'b', target: 'd', label: 'Else' }],
})

const stored = () => fake.tables.workflows[0] as any

describe('workflow writes come out readable', () => {
  it('create: a stacked layout is saved tidied, with readability tips', async () => {
    const out: any = await createWorkflow(ctx(), messy() as any)
    expect(out.layout).toMatchObject({ outcome: 'tidied' })
    expect(assessWorkflowLayout(stored().nodes).overlapping).toEqual([])
    const codes = out.readability.map((c: any) => c.code)
    expect(codes).toEqual(expect.arrayContaining(['no_description', 'generic_label', 'generic_branch_label']))
    expect(out.readability.find((c: any) => c.code === 'generic_label').hint).toContain('workflows_patch')
  })

  it('create with layout "keep" saves the positions as sent', async () => {
    const out: any = await createWorkflow(ctx(), { ...messy(), layout: 'keep' } as any)
    expect(out.layout).toMatchObject({ outcome: 'kept' })
    expect(stored().nodes.every((n: any) => n.position.x === 0 && n.position.y === 0)).toBe(true)
    expect(out.readability.some((c: any) => c.code === 'overlapping_nodes')).toBe(true)
  })

  it('update: a deliberate layout is kept; unplaced new steps are placed; tips come back', async () => {
    const created: any = await createWorkflow(ctx(), messy() as any)
    const laid = structuredClone(stored().nodes)
    const nodes = [...laid, { id: 'z', type: 'log', label: 'Record the outcome', position: { x: 220, y: 160 }, config: { message: 'z' } }]
    const edges = [...stored().edges, { id: 'e5', source: 'c', target: 'z' }]
    const out: any = await updateWorkflow(ctx(), created.workflow_id, { nodes, edges, description: 'Approves expenses.' }, { unplacedNodeIds: ['z'] })
    expect(out.layout).toMatchObject({ outcome: 'placed' })
    for (const n of laid) expect(stored().nodes.find((m: any) => m.id === n.id).position).toEqual(n.position)
    expect(assessWorkflowLayout(stored().nodes).overlapping).toEqual([])
    expect(out.readability.some((c: any) => c.code === 'no_description')).toBe(false)
  })

  it('patch: a new step without a position lands clear of the others', async () => {
    const created: any = await createWorkflow(ctx(), messy() as any)
    const out: any = await patchWorkflowDraft(ctx(), created.workflow_id, { ops: [{ op: 'add_node', after: 'c', node: { type: 'log', label: 'Tell the team', config: { message: 't' } } } as any] })
    expect(assessWorkflowLayout(stored().nodes).overlapping).toEqual([])
    expect(Array.isArray(out.readability)).toBe(true)
  })
})
