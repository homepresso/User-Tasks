/**
 * workflows_preflight / workflows_validate (and the service warnings behind
 * create / update / publish) are grant-checked: a restricted data table,
 * agent or reference of a restricted integration is never named, its
 * columns are never echoed, and it is never offered as a candidate; people
 * and roles (emails) need View members.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest'
import { fakeDb } from './helpers/integrity-fake-db'
import { workflowWiringWarnings } from '@/lib/services/workflow-wiring'
import { registerWorkflowTools } from '@/lib/mcp/tools/workflows'
import type { McpContext } from '@/lib/mcp/server'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const ME = '33333333-3333-4333-8333-333333333333'
const ALICE = '33333333-3333-4333-8333-333333333334'
const SECRET_TABLE = '22222222-2222-4222-8222-222222222222'
const OPEN_TABLE = '22222222-2222-4222-8222-222222222223'
const SECRET_AGENT = '66666666-6666-4666-8666-666666666666'
const INT = '44444444-4444-4444-8444-444444444444'
const REF = '55555555-5555-4555-8555-555555555555'
const GHOST = '99999999-9999-4999-8999-999999999999'

const grant = (type: string, id: string) => ({ tenant_id: T, object_type: type, object_id: id, user_id: ALICE, role_id: null, team_id: null, can_view: true, can_edit: true, can_delete: false, can_execute: true })

const tables = () => ({
  custom_tables: [
    { id: SECRET_TABLE, tenant_id: T, name: 'Salaries', columns: [{ key: 'salary_band', type: 'text' }] },
    { id: OPEN_TABLE, tenant_id: T, name: 'Claims', columns: [{ key: 'amount', type: 'number' }] },
  ],
  agents: [{ id: SECRET_AGENT, tenant_id: T, name: 'HR screening agent', is_active: true }],
  integration_references: [{ id: REF, tenant_id: T, name: 'Payroll lookup', integration_id: INT }],
  user_memberships: [{ user_id: ALICE, tenant_id: T, is_active: true, manager_user_id: null, users: { display_name: 'Alice', email: 'alice@example.com' } }],
  roles: [{ id: 'r1', tenant_id: T, name: 'Payroll admin', slug: 'payroll' }],
  object_permissions: [grant('data_table', SECRET_TABLE), grant('agent', SECRET_AGENT), grant('integration', INT)],
  user_roles: [],
  user_teams: [],
  teams: [],
})

const nodes = [
  { id: 't', type: 'manual', label: 'Start', config: {} },
  { id: 'ins', type: 'update_data_table', label: 'Write', config: { table_id: SECRET_TABLE, operation: 'insert', column_values: { nope: '1' } } },
  { id: 'ag', type: 'run_agent', label: 'Screen', config: { agent_id: SECRET_AGENT } },
  { id: 'ref', type: 'call_reference', label: 'Lookup', config: { reference_id: REF } },
  { id: 'miss', type: 'update_data_table', label: 'Missing', config: { table_id: GHOST, operation: 'insert', column_values: {} } },
]
const edges = [{ source: 't', target: 'ins' }, { source: 'ins', target: 'ag' }, { source: 'ag', target: 'ref' }, { source: 'ref', target: 'miss' }]

const SECRETS = /Salaries|salary_band|HR screening|Payroll lookup|alice@example\.com|Payroll admin/

function tools(perms: string[] | undefined) {
  const db = fakeDb(tables())
  const handlers = new Map<string, (args: any) => Promise<any>>()
  const server = { tool: (name: string, _d: unknown, _s: unknown, h: (args: any) => Promise<any>) => { handlers.set(name, h) } }
  const ctx: McpContext = { tenantId: T, supabase: db, actingUserId: ME, keyType: 'user', permissions: perms }
  registerWorkflowTools(server as any, ctx)
  return handlers
}

const text = (res: any) => JSON.stringify(res)

describe('workflow dependency checks follow object grants', () => {
  it('service warnings: a restricted table is neither named, nor its columns listed, nor reported missing', async () => {
    const db = fakeDb(tables())
    const outsider = { db, supabase: db, tenantId: T, actorId: ME, permissions: new Set(['workflows.view']), authKind: 'mcp', source: 'mcp' } as unknown as ServiceContext
    const trimmed = await workflowWiringWarnings(db, T, { nodes, edges, trigger_type: 'manual' }, { access: outsider })
    expect(JSON.stringify(trimmed)).not.toMatch(SECRETS)
    expect(trimmed.some((w) => w.node_id === 'ins')).toBe(false)
    // A table that really does not exist is still reported.
    expect(trimmed.some((w) => w.node_id === 'miss' && w.severity === 'error')).toBe(true)
    // Without a caller (internal callers) the full catalog is used.
    const full = await workflowWiringWarnings(fakeDb(tables()), T, { nodes, edges, trigger_type: 'manual' })
    expect(JSON.stringify(full)).toMatch(/Salaries/)
  })

  it('workflows_validate: no restricted names or columns for a person without grants', async () => {
    const res = await tools(['workflows.view']).get('workflows_validate')!({ nodes: JSON.stringify(nodes), edges: JSON.stringify(edges), trigger_type: 'manual' })
    expect(text(res)).not.toMatch(SECRETS)
  })

  it('workflows_validate: owners / admins (Manage roles) still see everything', async () => {
    const res = await tools(['workflows.view', 'team.change_roles']).get('workflows_validate')!({ nodes: JSON.stringify(nodes), edges: JSON.stringify(edges), trigger_type: 'manual' })
    expect(text(res)).toMatch(/Salaries/)
  })

  it('workflows_preflight: candidates never include restricted objects, people or roles without View members', async () => {
    const missing = [
      { id: 't', type: 'manual', label: 'Start', config: {} },
      { id: 'a', type: 'update_data_table', label: 'A', config: { table_id: 'Sal', operation: 'insert' } },
      { id: 'b', type: 'run_agent', label: 'B', config: { agent_id: 'HR' } },
      { id: 'c', type: 'call_reference', label: 'C', config: { reference_id: 'Pay' } },
      { id: 'd', type: 'user_task', label: 'D', config: { assignee_id: 'alice', role_id: 'payroll' } },
    ]
    const preflight = tools(['workflows.view']).get('workflows_preflight')!
    const res = await preflight({ nodes: JSON.stringify(missing), edges: '[]', trigger_type: 'manual' })
    expect(text(res)).not.toMatch(SECRETS)
    // The unrestricted table is still suggested.
    const res2 = await preflight({ nodes: JSON.stringify([missing[0], { id: 'a', type: 'update_data_table', label: 'A', config: { table_id: 'Claims', operation: 'insert' } }]), edges: '[]', trigger_type: 'manual' })
    expect(text(res2)).toMatch(/Claims/)
    // With View members, people are offered (members of this workspace only).
    const withDirectory = tools(['workflows.view', 'team.view_members']).get('workflows_preflight')!
    const res3 = await withDirectory({ nodes: JSON.stringify([missing[0], missing[4]]), edges: '[]', trigger_type: 'manual' })
    expect(text(res3)).toMatch(/alice@example\.com/)
  })
})
