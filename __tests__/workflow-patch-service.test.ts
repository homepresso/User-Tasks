/**
 * The layout / patch services (lib/services/workflow-patch) save through
 * updateWorkflow: the draft only, only what changed, the same validation
 * and permission as workflows_update, guarded on updated_at — and return a
 * compact summary, never the definition. Also: the MCP gate classifies the
 * new tools (a viewer is refused).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from './helpers/fake-supabase'
import { bigWorkflow } from './helpers/big-workflow'
import type { ServiceContext } from '@/lib/services/context'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/data-table-workflow-triggers', () => ({ invalidateDataTableTriggerCache: vi.fn() }))

import { layoutWorkflowDraft, patchWorkflowDraft } from '@/lib/services/workflow-patch'
import { checkToolPermission } from '@/lib/mcp/authz'

const T = '11111111-1111-4111-8111-111111111111'
const ACTOR = '33333333-3333-4333-8333-333333333331'
const WF = 'ffffffff-ffff-4fff-8fff-fffffffffff1'
const MW = 'ffffffff-ffff-4fff-8fff-fffffffffff2'
const STAMP = '2026-12-01T10:00:00.000Z'

let fake: ReturnType<typeof createFakeSupabase>
const ctx = (perms: string[] = ['workflows.view', 'workflows.edit']): ServiceContext =>
  ({ supabase: fake.client, db: fake.client, tenantId: T, actorId: ACTOR, permissions: new Set(perms), authKind: 'mcp', source: 'mcp' }) as unknown as ServiceContext

beforeEach(() => {
  const big = bigWorkflow()
  fake = createFakeSupabase({
    workflows: [
      { id: WF, tenant_id: T, name: big.name, description: big.description, trigger_type: big.trigger_type, trigger_config: { a: 1 }, nodes: big.nodes, edges: big.edges, user_variables: [{ id: 'v', name: 'x' }], swimlanes: big.swimlanes, sections: [], tags: ['t'], is_active: true, has_unpublished_changes: false, updated_at: STAMP },
      {
        id: MW, tenant_id: T, name: 'Middleware', description: null, trigger_type: 'middleware_received', trigger_config: {},
        nodes: [{ id: 'trg', type: 'middleware_received', label: 'In', position: { x: 0, y: 0 }, config: {} }, { id: 'out', type: 'end_workflow', label: 'Out', position: { x: 0, y: 200 }, config: {} }],
        edges: [{ id: 'e', source: 'trg', target: 'out' }], user_variables: [], swimlanes: [], sections: [], tags: [], is_active: false, has_unpublished_changes: false, updated_at: STAMP,
      },
    ],
    object_permissions: [], user_roles: [], user_teams: [], teams: [],
  })
})

const row = (id = WF) => fake.tables.workflows.find((w: any) => w.id === id) as any

describe('layoutWorkflowDraft', () => {
  it('tidies a 46-node workflow in one call: only positions / section boxes saved, a compact summary back', async () => {
    const before = structuredClone(row())
    const out: any = await layoutWorkflowDraft(ctx(), WF, { mode: 'auto' })
    const after = row()
    for (const key of ['name', 'description', 'trigger_type', 'trigger_config', 'edges', 'user_variables', 'sections', 'tags', 'is_active']) {
      expect(JSON.stringify(after[key]), key).toBe(JSON.stringify(before[key]))
    }
    expect(after.has_unpublished_changes).toBe(true)
    after.nodes.forEach((node: any, i: number) => {
      const was = before.nodes[i]
      const strip = (x: any) => ({ ...x, position: null, config: x.type === 'section_group' ? { ...x.config, width: null, height: null } : x.config })
      expect(JSON.stringify(strip(node))).toBe(JSON.stringify(strip(was)))
    })
    expect(out.changed).toBe(true)
    expect(out.moved).toBeGreaterThan(30)
    expect(out.nodes).toBe(45)
    expect(out).not.toHaveProperty('definition')
    expect(JSON.stringify(out).length).toBeLessThan(1500)
    expect(out.updated_at).toBe(STAMP)
  })

  it('a stale expected_updated_at is a conflict and nothing is saved', async () => {
    const before = structuredClone(row())
    await expect(layoutWorkflowDraft(ctx(), WF, { mode: 'auto', expected_updated_at: '2026-11-01T00:00:00.000Z' })).rejects.toMatchObject({ code: 'conflict' })
    expect(row()).toEqual(before)
  })

  it('a viewer (no workflows.edit, no grant) is refused', async () => {
    await expect(layoutWorkflowDraft(ctx(['workflows.view']), WF, { mode: 'auto' })).rejects.toMatchObject({ code: 'forbidden' })
  })
})

describe('patchWorkflowDraft', () => {
  it('applies ops by id and saves the draft; returns what changed and the touched steps\' problems only', async () => {
    const out: any = await patchWorkflowDraft(ctx(), WF, { ops: [{ op: 'update_node', node_id: 's3', label: 'Renamed' }, { op: 'add_node', node: { id: 'n_new', type: 'log', label: 'New log' }, after: 's40' }] })
    expect(out.applied).toHaveLength(2)
    expect(out.added_node_ids).toEqual(['n_new'])
    expect(row().nodes.find((x: any) => x.id === 's3').label).toBe('Renamed')
    expect(row().edges.some((x: any) => x.source === 's40' && x.target === 'n_new')).toBe(true)
    expect(out).not.toHaveProperty('nodes')
    for (const w of out.warnings) expect(['s3', 'n_new']).toContain(w.node_id)
  })

  it('a resulting graph that fails validation is refused with nothing saved', async () => {
    const before = structuredClone(row(MW))
    // Middleware workflows cannot contain user tasks (the same check as workflows_update).
    await expect(patchWorkflowDraft(ctx(), MW, { ops: [{ op: 'insert_node', node: { id: 'ut', type: 'user_task', label: 'Approve' }, edge_id: 'e' }] }))
      .rejects.toMatchObject({ code: 'validation_error', message: expect.stringMatching(/user_task/) })
    expect(row(MW)).toEqual(before)
    // A bad op: refused, nothing saved.
    await expect(patchWorkflowDraft(ctx(), MW, { ops: [{ op: 'add_edge', source: 'trg', target: 'ghost' }] })).rejects.toMatchObject({ code: 'validation_error' })
    expect(row(MW)).toEqual(before)
  })
})

describe('MCP gate', () => {
  const mcp = (permissions: string[]) => ({ tenantId: T, supabase: {}, actingUserId: ACTOR, keyType: 'user', permissions, scopes: { workflow_ids: [], table_ids: [] } }) as any
  it('needs workflows.edit / forms.edit: a viewer is refused', () => {
    for (const tool of ['workflows_layout', 'workflows_patch']) {
      expect(checkToolPermission(mcp(['workflows.view']), tool)).not.toBeNull()
      expect(checkToolPermission(mcp(['workflows.view', 'workflows.edit']), tool)).toBeNull()
    }
    expect(checkToolPermission(mcp(['forms.view']), 'forms_patch')).not.toBeNull()
    expect(checkToolPermission(mcp(['forms.view', 'forms.edit']), 'forms_patch')).toBeNull()
  })
})
