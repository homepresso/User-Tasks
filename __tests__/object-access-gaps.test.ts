/**
 * Object grants on the remaining paths: a custom agent's reference tools
 * (Execute on the integration, for the acting person or else the agent's
 * creator) and the AI cost views (a restricted agent's spend still counts,
 * without its name).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- query builder fake */
import { describe, expect, it, vi } from 'vitest'

const executeReference = vi.fn(async () => ({ ok: true, data: { pay: 1 } }))
vi.mock('@/lib/reference-executor', () => ({ executeReference }))

import { executeAgentTool } from '@/lib/agents/tools'
import { workspaceCostView } from '@/lib/agents/usage'
import type { AgentToolRuntime } from '@/lib/agents/tools/runtime'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const OTHER_T = '22222222-2222-4222-8222-222222222222'
const ALICE = '33333333-3333-4333-8333-333333333333'
const BOB = '33333333-3333-4333-8333-333333333334'
const INT = '44444444-4444-4444-8444-444444444444'
const REF = '55555555-5555-4555-8555-555555555555'
const AGENT = '66666666-6666-4666-8666-666666666666'
const OPEN_AGENT = '66666666-6666-4666-8666-666666666667'
const TEAM = '77777777-7777-4777-8777-777777777777'

type Row = Record<string, unknown>

function fakeDb(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      const filters: Array<(r: Row) => boolean> = []
      const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      const q: any = {
        select: () => q, order: () => q, limit: () => q, gte: () => q,
        eq: (col: string, v: unknown) => { filters.push((r) => r[col] === v); return q },
        in: (col: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[col])); return q },
        maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
        single: () => Promise.resolve(rows()[0] ? { data: rows()[0], error: null } : { data: null, error: { message: 'none' } }),
        then: (resolve: (v: unknown) => void) => resolve({ data: rows(), error: null }),
      }
      return q
    },
  }
}

const base = {
  integration_references: [{ id: REF, tenant_id: T, integration_id: INT }],
  agents: [{ id: AGENT, tenant_id: T, name: 'Payroll agent', model: 'm', created_by: ALICE }, { id: OPEN_AGENT, tenant_id: T, name: 'Helpdesk agent', model: 'm', created_by: BOB }],
  user_memberships: [{ tenant_id: T, user_id: ALICE, is_active: true }, { tenant_id: T, user_id: BOB, is_active: true }],
  user_teams: [{ user_id: BOB, team_id: TEAM }],
  teams: [{ id: TEAM, tenant_id: T }],
}
const grant = (extra: Row) => ({ tenant_id: T, object_type: 'integration', object_id: INT, user_id: null, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: true, ...extra })

function runtime(db: unknown, actingUserId: string | null, perms: string[] = ['integrations.view']): AgentToolRuntime {
  return { db: () => db, tenantId: T, agentId: AGENT, actingUserId, permissions: async () => (actingUserId ? new Set(perms) : null), traceId: 't' } as unknown as AgentToolRuntime
}

const tool = { type: 'reference', name: 'get_pay', referenceId: REF } as any

describe('custom agent reference tools', () => {
  it('no grants on the integration: unchanged', async () => {
    executeReference.mockClear()
    expect(await executeAgentTool(tool, {}, runtime(fakeDb(base), BOB), { facts: {}, attachments: [] } as any)).toEqual({ ok: true, data: { pay: 1 } })
  })

  it('restricted: the acting person needs Execute (directly or by team); else not found', async () => {
    const viewOnly = fakeDb({ ...base, object_permissions: [grant({ user_id: BOB, can_execute: false })] })
    expect(await executeAgentTool(tool, {}, runtime(viewOnly, BOB), { facts: {}, attachments: [] } as any)).toEqual({ error: 'Reference not found' })
    const byTeam = fakeDb({ ...base, object_permissions: [grant({ team_id: TEAM })] })
    expect(await executeAgentTool(tool, {}, runtime(byTeam, BOB), { facts: {}, attachments: [] } as any)).toEqual({ ok: true, data: { pay: 1 } })
    const other = fakeDb({ ...base, object_permissions: [grant({ user_id: ALICE })] })
    expect(await executeAgentTool(tool, {}, runtime(other, BOB), { facts: {}, attachments: [] } as any)).toEqual({ error: 'Reference not found' })
    // Owners / admins (Manage roles) keep access.
    expect(await executeAgentTool(tool, {}, runtime(other, BOB, ['team.change_roles']), { facts: {}, attachments: [] } as any)).toEqual({ ok: true, data: { pay: 1 } })
  })

  it('no acting person: the agent creator vouches; a grant in another workspace never counts', async () => {
    const forAlice = fakeDb({ ...base, object_permissions: [grant({ user_id: ALICE })] })
    expect(await executeAgentTool(tool, {}, runtime(forAlice, null), { facts: {}, attachments: [] } as any)).toEqual({ ok: true, data: { pay: 1 } })
    const forBob = fakeDb({ ...base, object_permissions: [grant({ user_id: BOB }), grant({ user_id: ALICE, tenant_id: OTHER_T })] })
    expect(await executeAgentTool(tool, {}, runtime(forBob, null), { facts: {}, attachments: [] } as any)).toEqual({ error: 'Reference not found' })
  })
})

describe('AI cost views', () => {
  const runs = [
    { tenant_id: T, agent_id: AGENT, started_at: new Date().toISOString(), total_tokens: 100, status: 'completed', cost_amount: 1, cost_currency: 'USD', cost_status: 'priced' },
    { tenant_id: T, agent_id: OPEN_AGENT, started_at: new Date().toISOString(), total_tokens: 50, status: 'completed', cost_amount: 0.5, cost_currency: 'USD', cost_status: 'priced' },
  ]
  const ctx = (tables: Record<string, Row[]>, perms: string[]) => {
    const db = fakeDb({ ...base, agent_runs: runs, ...tables })
    return { db, supabase: db, tenantId: T, actorId: BOB, permissions: new Set(perms), authKind: 'session', source: 'ui' } as unknown as ServiceContext
  }

  it('a restricted agent keeps its spend in the totals but not its name or id', async () => {
    const restricted = [{ tenant_id: T, object_type: 'agent', object_id: AGENT, user_id: ALICE, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: true }]
    const outsider = await workspaceCostView(ctx({ object_permissions: restricted }, ['agents.view']))
    const names = outsider.agents.map((a: any) => a.name).sort()
    expect(names).toEqual(['Helpdesk agent', 'Restricted agent'])
    expect(outsider.agents.map((a: any) => a.agent_id)).not.toContain(AGENT)
    const admin = await workspaceCostView(ctx({ object_permissions: restricted }, ['agents.view', 'team.change_roles']))
    expect(admin.agents.map((a: any) => a.name).sort()).toEqual(['Helpdesk agent', 'Payroll agent'])
  })
})

describe('Data table server actions (per-user check, no session context)', async () => {
  const { requireUsableTableForUser, trimTablesForUser } = await import('@/lib/services/data-table-access')
  const TBL = '88888888-8888-4888-8888-888888888888'
  const OPEN = '88888888-8888-4888-8888-888888888889'
  const tables = (grants: Row[], extra: Record<string, Row[]> = {}) => fakeDb({
    ...base,
    custom_tables: [{ id: TBL, tenant_id: T }, { id: OPEN, tenant_id: T }],
    object_permissions: grants,
    ...extra,
  })
  const g = (extra: Row) => ({ tenant_id: T, object_type: 'data_table', object_id: TBL, user_id: null, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false, ...extra })

  it('outside the grant: not found and trimmed; granted (person / team) allowed per capability; admins bypass', async () => {
    const db = tables([g({ user_id: ALICE, can_edit: true })])
    await expect(requireUsableTableForUser(db, db, BOB, TBL, 'edit')).rejects.toMatchObject({ code: 'not_found' })
    await expect(requireUsableTableForUser(db, db, ALICE, TBL, 'edit')).resolves.toBeUndefined()
    await expect(requireUsableTableForUser(db, db, BOB, OPEN, 'edit')).resolves.toBeUndefined()
    expect(await trimTablesForUser(db, BOB, [{ id: TBL, tenant_id: T }, { id: OPEN, tenant_id: T }], 'delete')).toEqual([{ id: OPEN, tenant_id: T }])
    const viewOnlyTeam = tables([g({ team_id: TEAM })])
    await expect(requireUsableTableForUser(viewOnlyTeam, viewOnlyTeam, BOB, TBL, 'view')).resolves.toBeUndefined()
    await expect(requireUsableTableForUser(viewOnlyTeam, viewOnlyTeam, BOB, TBL, 'edit')).rejects.toMatchObject({ code: 'not_found' })
    const admin = tables([g({ user_id: ALICE })], { user_roles: [{ tenant_id: T, user_id: BOB, role_id: 'r', role: { permissions: ['team.change_roles'] } }] })
    await expect(requireUsableTableForUser(admin, admin, BOB, TBL, 'delete')).resolves.toBeUndefined()
  })

  it('a grant in another workspace never counts; a row without a workspace is refused', async () => {
    const db = tables([g({ user_id: ALICE }), g({ user_id: BOB, tenant_id: OTHER_T })])
    await expect(requireUsableTableForUser(db, db, BOB, TBL)).rejects.toMatchObject({ code: 'not_found' })
    expect(await trimTablesForUser(db, BOB, [{ id: OPEN, tenant_id: null }])).toEqual([])
  })
})
