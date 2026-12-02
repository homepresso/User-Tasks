/**
 * Governance workflow steps (Add User to Role / Remove from Role, retention
 * changes) — security review 2026-11-29 finding 2: a Manager without
 * team.change_roles could publish and run a workflow that made them Owner.
 *
 * Publish: refused unless the publisher holds the step's permission.
 * Run: the publisher (and an Agent / test starter) must still hold it and
 * every permission of the role; the Owner role never changes by workflow.
 */
import { describe, expect, it } from 'vitest'
import { __testing } from '@/lib/workflow-engine'
import { assertGovernancePublishable, governancePublishBlock, governanceSteps } from '@/lib/services/workflow-governance'
import { governanceWarnings } from '@/lib/assistants/tools/workflow-run'
import { initiatorVariables } from '@/lib/workflow-initiator'

process.env.WORKFLOW_SIGNING_SECRET ??= 'governance-test-signing-secret-0123456789'

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'tenant-1'
const OWNER = 'u-owner', MANAGER = 'u-manager', ADMIN = 'u-admin', TARGET = 'u-target'
const MANAGER_PERMS = ['workflows.view', 'workflows.create', 'workflows.edit', 'workflows.activate', 'tasks.view_all']
const ADMIN_PERMS = [...MANAGER_PERMS, 'team.change_roles', 'team.view_members', 'settings.edit']

function world(opts: { publishedBy: string | null; startedBy: string | null; via: string; versionId?: string | null }) {
  const tables: Record<string, any[]> = {
    roles: [
      { id: 'r-owner', tenant_id: T, name: 'Owner', slug: 'owner', is_system: true, permissions: [...ADMIN_PERMS, 'billing.manage'] },
      { id: 'r-admin', tenant_id: T, name: 'Admin', slug: 'admin', is_system: true, permissions: ADMIN_PERMS },
      { id: 'r-manager', tenant_id: T, name: 'Manager', slug: 'manager', is_system: true, permissions: MANAGER_PERMS },
      { id: 'r-billing', tenant_id: T, name: 'Billing', slug: 'billing', is_system: false, permissions: ['tasks.view_all', 'billing.manage'] },
      { id: 'r-approver', tenant_id: T, name: 'Approver', slug: 'approver', is_system: false, permissions: ['tasks.view_all'] },
    ],
    user_roles: [
      { id: 'ur1', tenant_id: T, user_id: OWNER, role_id: 'r-owner' },
      { id: 'ur2', tenant_id: T, user_id: MANAGER, role_id: 'r-manager' },
      { id: 'ur3', tenant_id: T, user_id: ADMIN, role_id: 'r-admin' },
    ],
    user_memberships: [OWNER, MANAGER, ADMIN, TARGET].map((user_id) => ({ tenant_id: T, user_id, is_active: true })),
    users: [OWNER, MANAGER, ADMIN, TARGET].map((id) => ({ id, tenant_id: T, display_name: id, email: `${id}@example.com` })),
    workflow_runs: [{ id: 'run-1', tenant_id: T, started_by: opts.startedBy, started_via: opts.via, version_id: opts.versionId === undefined ? 'v-1' : opts.versionId }],
    workflow_versions: [{ id: 'v-1', tenant_id: T, published_by: opts.publishedBy }],
    permission_audit_log: [],
    audit_log: [],
  }
  const inserted: any[] = []
  const deleted: any[] = []
  const from = (table: string) => {
    let rows = [...(tables[table] ?? [])]
    let embedRoles = false
    const b: any = {
      select: (cols?: string) => { embedRoles = typeof cols === 'string' && cols.includes('role:roles'); return b },
      eq: (k: string, v: any) => { rows = rows.filter((r) => r[k] === undefined || r[k] === v); return b },
      in: (k: string, vs: any[]) => { rows = rows.filter((r) => vs.includes(r[k])); return b },
      order: () => b, limit: () => b,
      out: () => rows.map((r) => (embedRoles ? { ...r, role: tables.roles.find((x) => x.id === r.role_id) ?? null } : r)),
      maybeSingle: async () => ({ data: b.out()[0] ?? null, error: null }),
      single: async () => { const d = b.out()[0]; return d ? { data: d, error: null } : { data: null, error: { message: 'not found' } } },
      insert: (row: any) => { inserted.push({ table, row }); const r: any = Promise.resolve({ data: null, error: null }); r.select = () => ({ single: async () => ({ data: { id: 'x' }, error: null }) }); return r },
      delete: () => { deleted.push({ table }); return b },
      update: () => b,
      then: (res: any) => Promise.resolve({ data: b.out(), error: null }).then(res),
    }
    return b
  }
  return { db: { from, rpc: async () => ({ data: null, error: null }) } as any, inserted, deleted }
}

function ctxFor(db: any, isTest = false, variables: Record<string, any> = {}) {
  return {
    supabase: db, tenantId: T, taskId: undefined, runId: 'run-1', workflowId: 'wf-1', isTest,
    variables, liveBindings: {}, nodeResults: {} as Record<string, any>, executedNodes: new Set<string>(),
    executionTrace: [], logs: [] as any[], onEvent: () => {},
  } as any
}

const addNode = (role: string) => ({ id: 'g1', type: 'add_user_to_role', label: 'Make admin', position: { x: 0, y: 0 }, config: { user_id: TARGET, role_name: role } }) as any

async function runStep(w: ReturnType<typeof world>, node: any, isTest = false, variables: Record<string, any> = {}) {
  const ctx = ctxFor(w.db, isTest, variables)
  try { await __testing.executeNode(node, [node], [], ctx) } catch (error) { return { ctx, error: error as Error } }
  return { ctx, error: ctx.nodeResults[node.id]?.status === 'failed' || ctx.nodeResults[node.id]?.error ? new Error(String(ctx.nodeResults[node.id]?.error ?? 'failed')) : null }
}

const roleInserts = (w: ReturnType<typeof world>) => w.inserted.filter((i) => i.table === 'user_roles')

describe('governance steps at run time', () => {
  it('refuses a step published by someone without team.change_roles (the Manager → Owner exploit)', async () => {
    const w = world({ publishedBy: MANAGER, startedBy: MANAGER, via: 'agent' })
    const { error } = await runStep(w, addNode('Owner'))
    expect(error?.message).toMatch(/Owner role/)
    expect(roleInserts(w)).toEqual([])
    const w2 = world({ publishedBy: MANAGER, startedBy: MANAGER, via: 'ui' })
    const r2 = await runStep(w2, addNode('Approver'))
    expect(r2.error?.message).toMatch(/team\.change_roles/)
    expect(roleInserts(w2)).toEqual([])
  })

  it('never grants the Owner role, even when an owner published it', async () => {
    const w = world({ publishedBy: OWNER, startedBy: TARGET, via: 'form' })
    const { error } = await runStep(w, addNode('Owner'))
    expect(error?.message).toMatch(/Owner role can't be granted or removed/)
    expect(roleInserts(w)).toEqual([])
  })

  it('refuses a role with permissions the publisher lacks', async () => {
    const w = world({ publishedBy: ADMIN, startedBy: TARGET, via: 'form' })
    const { error } = await runStep(w, addNode('Billing'))
    expect(error?.message).toMatch(/has permissions the person who published this workflow doesn't hold \(billing\.manage\)/)
    expect(roleInserts(w)).toEqual([])
  })

  it('refuses an Agent-started run of an admin-published workflow when the person lacks the permission', async () => {
    const w = world({ publishedBy: ADMIN, startedBy: MANAGER, via: 'agent' })
    const { error } = await runStep(w, addNode('Approver'))
    expect(error?.message).toMatch(/the person the Agent is acting for/)
    expect(roleInserts(w)).toEqual([])
  })

  it('refuses a test run by someone without the permission', async () => {
    const w = world({ publishedBy: null, startedBy: MANAGER, via: 'test', versionId: null })
    const { error } = await runStep(w, addNode('Approver'), true)
    expect(error?.message).toMatch(/the person testing/)
    expect(roleInserts(w)).toEqual([])
  })

  it('still grants a lesser role in a workflow an admin published (an approved access request)', async () => {
    const w = world({ publishedBy: ADMIN, startedBy: TARGET, via: 'form' })
    const { error } = await runStep(w, addNode('Approver'))
    expect(error).toBeNull()
    expect(roleInserts(w)).toEqual([{ table: 'user_roles', row: { tenant_id: T, user_id: TARGET, role_id: 'r-approver' } }])
  })

  it('a sub-workflow of an Agent-started run checks the person the Agent acted for (finding 6)', async () => {
    const subVars = (rootVia: 'agent' | 'form') => initiatorVariables({ userId: MANAGER, via: 'subworkflow', rootVia }, ADMIN, { tenantId: T, runId: 'run-1' })
    const w = world({ publishedBy: ADMIN, startedBy: MANAGER, via: 'subworkflow' })
    const { error } = await runStep(w, addNode('Approver'), false, subVars('agent'))
    expect(error?.message).toMatch(/the person the Agent is acting for/)
    expect(roleInserts(w)).toEqual([])
    const w2 = world({ publishedBy: ADMIN, startedBy: MANAGER, via: 'subworkflow' })
    const ok = await runStep(w2, addNode('Approver'), false, subVars('form'))
    expect(ok.error).toBeNull()
    expect(roleInserts(w2)).toHaveLength(1)
  })

  it('a run a data-table event started from an Agent run checks the person the Agent acted for', async () => {
    const vars = initiatorVariables({ userId: MANAGER, via: 'data_table', rootVia: 'agent' }, ADMIN, { tenantId: T, runId: 'run-1' })
    const w = world({ publishedBy: ADMIN, startedBy: MANAGER, via: 'data_table' })
    const { error } = await runStep(w, addNode('Approver'), false, vars)
    expect(error?.message).toMatch(/the person the Agent is acting for/)
    expect(roleInserts(w)).toEqual([])
  })

  it('refuses retention changes published by someone without settings.edit', async () => {
    const w = world({ publishedBy: MANAGER, startedBy: MANAGER, via: 'ui' })
    const node = { id: 'ret', type: 'retention_policies', label: 'Purge policy', position: { x: 0, y: 0 }, config: { operation: 'delete_policy', retention_policy_id: 'p1' } } as any
    const { error } = await runStep(w, node)
    expect(error?.message).toMatch(/settings\.edit/)
    expect(w.deleted).toEqual([])
  })
})

describe('governance steps at publish time', () => {
  const nodes = [{ id: 't', type: 'manual_trigger' }, addNode('Owner'), { id: 'r', type: 'retention_policies', label: 'List', config: { operation: 'list_policies' } }]

  it('finds role steps and retention changes, not retention reads', () => {
    expect(governanceSteps(nodes).map((s) => [s.type, s.permission])).toEqual([['add_user_to_role', 'team.change_roles']])
    expect(governanceSteps([{ id: 'r', type: 'retention_policies', config: { operation: 'assign_policy' } }]).map((s) => s.permission)).toEqual(['settings.edit'])
  })

  it('refuses publishing for a Manager, allows an Admin and internal jobs', () => {
    expect(governancePublishBlock(new Set(MANAGER_PERMS), nodes)).toMatch(/team\.change_roles/)
    expect(governancePublishBlock(new Set(ADMIN_PERMS), nodes)).toBeNull()
    expect(governancePublishBlock(null, nodes)).toBeNull()
    const ctx = { supabase: {} as any, tenantId: T, actorId: MANAGER, permissions: new Set(MANAGER_PERMS), authKind: 'session', source: 'ui' } as any
    expect(() => assertGovernancePublishable(ctx, nodes)).toThrow(/Ask an admin to publish it/)
    expect(() => assertGovernancePublishable({ ...ctx, permissions: new Set(ADMIN_PERMS) }, nodes)).not.toThrow()
  })

  it('the Agent run card marks governance steps', () => {
    expect(governanceWarnings(nodes)[0]).toMatch(/Changes access in this workspace: “Make admin”/)
    expect(governanceWarnings([{ id: 'a', type: 'user_task' }])).toEqual([])
  })
})
