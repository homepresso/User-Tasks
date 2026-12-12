/**
 * Pen test SURF-AG-1 / AG-3 / AG-2: agent runs never exceed the credential
 * that started them; table grants on an agent need the saver's own data
 * permissions; a run with no acting person needs the agent creator to still
 * hold the permission; steps can't overwrite the engine-owned identity
 * variables Run Agent reads.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/services/roles', () => ({
  userRolePermissions: async (_ctx: unknown, userId: string) => new Set(userId === 'creator-weak' ? ['agents.view'] : ['data.view', 'data.manage_rows', 'tasks.complete']),
}))

import { beyondCeiling, ceilingAllowsTable, ceilingAllowsWorkflow, ceilingFromJson, credentialCeiling } from '@/lib/agents/ceiling'
import { permissionsResolver, requireActingPermission, type AgentToolRuntime } from '@/lib/agents/tools/runtime'
import { agentMayUseTable } from '@/lib/agents/tools/data'
import { agentGrantPermissionsNeeded } from '@/lib/services/agents'
import { INITIATOR_VARIABLES } from '@/lib/workflow-initiator'
import { restoreInitiatorVariables, snapshotInitiatorVariables } from '@/lib/workflow-engine'

function fakeDb(createdBy: string | null) {
  const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: { created_by: createdBy } }) }
  return { from: () => q } as any
}

function runtime(over: Partial<AgentToolRuntime> = {}, createdBy: string | null = 'creator'): AgentToolRuntime {
  const db = () => fakeDb(createdBy)
  return {
    tenantId: 't', agentId: 'a', actingUserId: null, outputConfig: {} as never, db,
    permissions: permissionsResolver(db, 't', over.actingUserId ?? null, over.ceiling ?? null),
    allowedHosts: [], generatedFiles: [], ...over,
  } as AgentToolRuntime
}

describe('credentialCeiling', () => {
  it('API keys and OAuth tokens have one; sessions and jobs do not', () => {
    const c = credentialCeiling({ authKind: 'api_key', permissions: new Set(['data.view']), resourceScopes: { table_ids: ['t1'], workflow_ids: [] } })
    expect(c).toMatchObject({ tableIds: ['t1'], workflowIds: [] })
    expect(c?.permissions).toContain('data.view')
    expect(credentialCeiling({ authKind: 'oauth', permissions: new Set(['agents.test']) })).not.toBeNull()
    expect(credentialCeiling({ authKind: 'session', permissions: new Set(['data.view']) })).toBeNull()
    expect(credentialCeiling({ authKind: 'job', permissions: null })).toBeNull()
    expect(ceilingFromJson(JSON.parse(JSON.stringify(c)))).toEqual(c)
  })

  it('scopes and permissions bound what a run may touch', () => {
    const c = { permissions: ['data.view'], tableIds: ['t1'], workflowIds: ['w1'] }
    expect(beyondCeiling(c, ['data.view', 'data.manage_rows'])).toEqual(['data.manage_rows'])
    expect(ceilingAllowsTable(c, 't1')).toBe(true)
    expect(ceilingAllowsTable(c, 't2')).toBe(false)
    expect(ceilingAllowsWorkflow(c, 'w2')).toBe(false)
    expect(ceilingAllowsTable(null, 't2')).toBe(true)
  })
})

describe('agent tools under a ceiling', () => {
  it('a tenant key without data.view: reading data is refused even with no acting person', async () => {
    const rt = runtime({ ceiling: { permissions: ['agents.test'], tableIds: [], workflowIds: [] } })
    await expect(requireActingPermission(rt, ['data.view'], { requireUser: false, what: 'Reading data' })).rejects.toMatchObject({ status: 403 })
  })

  it('a table-scoped key: other tables are out of reach', async () => {
    const rt = runtime({ ceiling: { permissions: ['data.view'], tableIds: ['t1'], workflowIds: [] } })
    expect(await agentMayUseTable(rt, 't2', 'read')).toBe(false)
  })

  it('the acting person\'s permissions are capped by the credential', async () => {
    const rt = runtime({ actingUserId: 'bob', ceiling: { permissions: ['data.view'], tableIds: [], workflowIds: [] } })
    const held = await rt.permissions()
    expect(held?.has('data.view')).toBe(true)
    expect(held?.has('data.manage_rows')).toBe(false)
    await expect(requireActingPermission(rt, ['data.manage_rows'], { requireUser: false, what: 'Adding rows' })).rejects.toMatchObject({ status: 403 })
  })

  it('no acting person: the agent creator must still hold the permission (AG-3)', async () => {
    await expect(requireActingPermission(runtime({}, 'creator-weak'), ['data.view'], { requireUser: false, what: 'Reading data' })).rejects.toMatchObject({ status: 403 })
    await expect(requireActingPermission(runtime({}, 'creator'), ['data.view'], { requireUser: false, what: 'Reading data' })).resolves.toBeUndefined()
  })

  it('every on-behalf entry point passes the ceiling', () => {
    const route = readFileSync('app/api/v1/agents/[id]/execute/route.ts', 'utf8')
    expect(route.match(/ceiling: credentialCeiling\(fromApiAuth\(auth\)\)/g)?.length).toBe(2)
    expect(readFileSync('lib/services/agents.ts', 'utf8')).toMatch(/ceiling: credentialCeiling\(ctx\)/)
    expect(readFileSync('lib/jobs/agent-queue.ts', 'utf8')).toMatch(/ceiling: ceilingFromJson\(opts\.ceiling\)/)
  })
})

describe('agent table grants need the saver\'s data permissions (AG-3)', () => {
  const cfg = (grants: unknown[], extra: Record<string, unknown> = {}) => ({ data_access: { mode: 'selected', grants }, ...extra })
  it('new read grants need data.view, writes data.manage_rows; unchanged ones need nothing', () => {
    expect(agentGrantPermissionsNeeded(null, cfg([{ table_id: 't1', read: true, insert: false, update: false, delete: false }]))).toEqual(['data.view'])
    expect(agentGrantPermissionsNeeded(null, cfg([{ table_id: 't1', read: true, insert: true, update: false, delete: false }]))).toEqual(['data.manage_rows', 'data.view'])
    const same = cfg([{ table_id: 't1', read: true, insert: true, update: false, delete: false }])
    expect(agentGrantPermissionsNeeded(same, same)).toEqual([])
  })
})

describe('engine-owned identity variables (AG-2)', () => {
  it('a step\'s change is detected and undone', () => {
    const vars: Record<string, unknown> = { workflow_initiator_user_id: 'alice', workflow_owner_id: 'owner', x: 1 }
    const snap = snapshotInitiatorVariables(vars)
    vars.workflow_initiator_user_id = 'mallory'
    vars.workflow_started_by = 'mallory'
    vars.x = 2
    expect(restoreInitiatorVariables(vars, snap).sort()).toEqual(['workflow_initiator_user_id', 'workflow_started_by'])
    expect(vars).toEqual({ workflow_initiator_user_id: 'alice', workflow_owner_id: 'owner', x: 2 })
  })

  it('every step runs inside the guard, and Set Variable refuses the names up front', () => {
    const src = readFileSync('lib/workflow-engine.ts', 'utf8')
    const sealed = src.slice(src.indexOf('async function runSealedAction('), src.indexOf('export function snapshotInitiatorVariables'))
    expect(sealed).toMatch(/snapshotInitiatorVariables\(ctx\.variables\)[\s\S]*runNodeAction\(node, ctx\)[\s\S]*restoreInitiatorVariables/)
    expect(src).toMatch(/Set Variable: "\$\{name\}" is set by the engine/)
    expect(INITIATOR_VARIABLES).toContain('workflow_initiator_user_id')
  })
})
