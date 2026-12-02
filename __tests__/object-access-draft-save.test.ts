/**
 * Object grants on DRAFT saves of a workflow (lib/services/object-bindings):
 * binding a restricted data table, API reference (its integration) or agent
 * into a step needs a grant on it on every draft save — not only on publish:
 *  - the designer's save action (app/actions/automations saveWorkflow, also
 *    autosave) and restoring a version into the draft (revertToVersion):
 *    refused with the same message as publish, returned (not thrown) so the
 *    designer shows it, and nothing is written;
 *  - the service draft save (lib/services/workflows updateWorkflow), which
 *    REST PATCH /api/v1/workflows/{id}, MCP workflows_update and the in-app
 *    Agent's designer tools all use.
 * Bindings the stored draft already has are not re-checked (someone editing
 * a workflow that already uses a restricted table isn't blocked by it); a
 * granted person and an owner / admin save as before; objects without grants
 * never block.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase } from './helpers/fake-supabase'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const OUTSIDER = '33333333-3333-4333-8333-333333333331'
const GRANTED = '33333333-3333-4333-8333-333333333332'
const PAYROLL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OPEN_TABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const HR_AGENT = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const BANK = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const BANK_REF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
const WF = 'ffffffff-ffff-4fff-8fff-fffffffffff1'
const VERSION = 'ffffffff-ffff-4fff-8fff-fffffffffff2'

const state = vi.hoisted(() => ({ fake: null as any, actor: '' as string, extra: [] as string[] }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/data-table-workflow-triggers', () => ({ invalidateDataTableTriggerCache: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => state.fake.client), getCachedUser: vi.fn(async () => ({ id: state.actor })) }))
vi.mock('@/lib/permissions-server', () => ({
  getUserPermissions: vi.fn(async () => new Set(['workflows.edit', 'workflows.activate', ...state.extra])),
  requirePermission: vi.fn(async () => {}),
}))
vi.mock('@/lib/services/context', async (orig) => ({
  ...(await orig<typeof import('@/lib/services/context')>()),
  fromSession: vi.fn(async () => ctxFor(state.fake.client, state.actor, state.extra)),
}))

import { revertToVersion, saveWorkflow } from '@/app/actions/automations'
import { updateWorkflow } from '@/lib/services/workflows'

function ctxFor(db: any, actorId: string, extra: string[] = []): ServiceContext {
  return { supabase: db, db, tenantId: T, actorId, permissions: new Set(['workflows.edit', 'workflows.view', 'workflows.activate', 'data.view', ...extra]), authKind: 'mcp', source: 'mcp' } as unknown as ServiceContext
}

const grant = (type: string, id: string) => ({
  id: `${type}-${id}`, tenant_id: T, object_type: type, object_id: id, user_id: GRANTED, role_id: null, team_id: null,
  can_view: true, can_edit: false, can_delete: false, can_execute: true,
})

const trigger = { id: 'trigger', type: 'webhook_received', label: 'Webhook', position: { x: 0, y: 0 }, config: {} }
const step = (config: Record<string, unknown>, label = 'Record pay') => ({ id: 'step', type: 'update_data_table', label, position: { x: 0, y: 100 }, config })
const edges = [{ id: 'e1', source: 'trigger', target: 'step' }]

function seed(nodes: unknown[] = [trigger]) {
  return createFakeSupabase({
    workflows: [{ id: WF, tenant_id: T, name: 'Payroll run', trigger_type: 'webhook_received', trigger_config: {}, nodes, edges: [], user_variables: [], swimlanes: [], sections: [], is_active: false, has_unpublished_changes: false }],
    workflow_versions: [{ id: VERSION, workflow_id: WF, tenant_id: T, version_number: 1, nodes: [trigger, step({ tableId: PAYROLL })], edges, trigger_type: 'webhook_received', trigger_config: {}, user_variables: [], swimlanes: [] }],
    custom_tables: [{ id: PAYROLL, tenant_id: T, name: 'Payroll' }, { id: OPEN_TABLE, tenant_id: T, name: 'FAQ' }],
    agents: [{ id: HR_AGENT, tenant_id: T, name: 'HR' }],
    integrations: [{ id: BANK, tenant_id: T, name: 'Bank' }],
    integration_references: [{ id: BANK_REF, tenant_id: T, name: 'Payout', integration_id: BANK }],
    user_roles: [], user_teams: [], teams: [],
    object_permissions: [grant('data_table', PAYROLL), grant('agent', HR_AGENT), grant('integration', BANK)],
  })
}

const storedNodes = () => state.fake.tables.workflows[0].nodes as any[]

beforeEach(() => {
  state.fake = seed()
  state.actor = OUTSIDER
  state.extra = []
})

describe('the designer save action (saveWorkflow, autosave)', () => {
  it('refuses a person outside the grants who adds a restricted table, reference or agent — nothing is written', async () => {
    for (const config of [{ tableId: PAYROLL }, { referenceId: BANK_REF }, { agent_id: HR_AGENT }]) {
      state.fake = seed()
      const result = await saveWorkflow(WF, { nodes: [trigger, step(config)], edges })
      expect(result, JSON.stringify(config)).toMatchObject({ error: expect.stringMatching(/restricted objects you have no grant on .*“Record pay”.*ask an owner or admin/) })
      expect(storedNodes()).toEqual([trigger])
      expect(state.fake.tables.workflows[0].has_unpublished_changes).toBe(false)
    }
  })

  it('the same message as publish', async () => {
    const result = await saveWorkflow(WF, { nodes: [trigger, step({ tableId: PAYROLL })], edges }) as { error: string }
    expect(result.error).toContain('A workflow acts with the access of whoever publishes it')
  })

  it('a granted person and an owner / admin save; an unrestricted table never blocks', async () => {
    state.actor = GRANTED
    expect(await saveWorkflow(WF, { nodes: [trigger, step({ tableId: PAYROLL })], edges })).toBeUndefined()
    expect(storedNodes()).toHaveLength(2)

    state.fake = seed()
    state.actor = OUTSIDER
    state.extra = ['team.change_roles']
    expect(await saveWorkflow(WF, { nodes: [trigger, step({ agent_id: HR_AGENT })], edges })).toBeUndefined()
    expect(storedNodes()).toHaveLength(2)

    state.fake = seed()
    state.extra = []
    expect(await saveWorkflow(WF, { nodes: [trigger, step({ tableId: OPEN_TABLE })], edges })).toBeUndefined()
    expect(storedNodes()).toHaveLength(2)
  })

  it('a binding the stored draft already has is not re-checked (editing around it saves)', async () => {
    state.fake = seed([trigger, step({ tableId: PAYROLL })])
    expect(await saveWorkflow(WF, { nodes: [trigger, step({ tableId: PAYROLL }, 'Renamed step')], edges })).toBeUndefined()
    expect(storedNodes()[1].label).toBe('Renamed step')
  })

  it('a save without nodes (rename only) is not checked', async () => {
    expect(await saveWorkflow(WF, { name: 'Renamed' } as any)).toBeUndefined()
    expect(state.fake.tables.workflows[0].name).toBe('Renamed')
  })
})

describe('restoring a version into the draft (revertToVersion)', () => {
  it('refuses when the version adds a restricted binding the person has no grant on', async () => {
    const result = await revertToVersion(WF, VERSION)
    expect(result).toMatchObject({ error: expect.stringMatching(/restricted objects you have no grant on/) })
    expect(storedNodes()).toEqual([trigger])
  })

  it('a granted person restores it', async () => {
    state.actor = GRANTED
    expect(await revertToVersion(WF, VERSION)).toBeUndefined()
    expect(storedNodes()).toHaveLength(2)
  })
})

describe('the service draft save (REST PATCH, MCP workflows_update, the Agent)', () => {
  it('refuses an added restricted binding with the same message; a granted person saves', async () => {
    await expect(updateWorkflow(ctxFor(state.fake.client, OUTSIDER), WF, { nodes: [trigger, step({ referenceId: BANK_REF })], edges } as any))
      .rejects.toMatchObject({ code: 'forbidden', message: expect.stringMatching(/an API reference in “Record pay”/) })
    expect(storedNodes()).toEqual([trigger])
    const saved = await updateWorkflow(ctxFor(state.fake.client, GRANTED), WF, { nodes: [trigger, step({ referenceId: BANK_REF })], edges } as any)
    expect(saved.changed).toBe(true)
  })
})
