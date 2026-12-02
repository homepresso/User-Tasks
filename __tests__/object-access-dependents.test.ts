/**
 * Object grants on where-used answers: a restricted data table, report or
 * API reference (its integration) the viewer may not see is never NAMED —
 * neither name nor id — in
 *  - a workflow's dependency map (ui read automations.dependencies: the
 *    designer's "linked assets" panel and the delete warning);
 *  - the column-removal warnings (lib/services/dependents: MCP
 *    data_tables_usages / data_tables_update_schema, and the in-app Agent's
 *    confirmation card, which reads data_tables_usages);
 * it is counted instead ("1 restricted item"). A granted person, an owner /
 * admin and objects without grants see the names as before.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */
import { describe, expect, it } from 'vitest'
import { createFakeSupabase } from './helpers/fake-supabase'
import { runUiRead } from '@/lib/services/ui-reads'
import { describeDependents, tableColumnDependents, trimDependents } from '@/lib/services/dependents'
import { removalChecks } from '@/lib/assistants/tools/removal-checks'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const OUTSIDER = '33333333-3333-4333-8333-333333333331'
const GRANTED = '33333333-3333-4333-8333-333333333332'
const CLAIMS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa0'
const PAYROLL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OPEN_TABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const SALARY_REPORT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const OPEN_REPORT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const BANK = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const BANK_REF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
const WF = 'ffffffff-ffff-4fff-8fff-fffffffffff1'

const grant = (type: string, id: string) => ({ id: `${type}-${id}`, tenant_id: T, object_type: type, object_id: id, user_id: GRANTED, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: true })

function seed() {
  return createFakeSupabase({
    workflows: [{ id: WF, tenant_id: T, name: 'Payroll run', nodes: [
      { id: 'a', type: 'update_data_table', label: 'Record pay', config: { tableId: PAYROLL, column_values: { amount: '1' } } },
      { id: 'b', type: 'update_data_table', label: 'Log FAQ', config: { tableId: OPEN_TABLE } },
      { id: 'c', type: 'call_reference', label: 'Pay out', config: { referenceId: BANK_REF } },
    ] }],
    workflow_runs: [], tasks: [], workflow_webhooks: [], forms: [],
    custom_tables: [
      { id: CLAIMS, tenant_id: T, name: 'Claims', columns: [{ key: 'amount', name: 'Amount' }] },
      { id: PAYROLL, tenant_id: T, name: 'Payroll', columns: [{ key: 'claim', name: 'Claim', type: 'lookup', lookup: { sourceTableId: CLAIMS, sourceColumn: 'amount' } }] },
      { id: OPEN_TABLE, tenant_id: T, name: 'FAQ', columns: [{ key: 'claim', name: 'Claim', type: 'lookup', lookup: { sourceTableId: CLAIMS, sourceColumn: 'amount' } }] },
    ],
    reports: [
      { id: SALARY_REPORT, tenant_id: T, name: 'Salaries by grade', config: { data_source: `custom_table_${CLAIMS}`, columns: ['data_amount'] } },
      { id: OPEN_REPORT, tenant_id: T, name: 'Claims overview', config: { data_source: `custom_table_${CLAIMS}`, columns: ['data_amount'] } },
    ],
    integrations: [{ id: BANK, tenant_id: T, name: 'Bank' }],
    integration_references: [{ id: BANK_REF, tenant_id: T, name: 'Salary payout', integration_id: BANK }],
    user_roles: [], user_teams: [], teams: [],
    object_permissions: [grant('data_table', PAYROLL), grant('report', SALARY_REPORT), grant('integration', BANK)],
  })
}

const ctxFor = (db: any, actorId: string, extra: string[] = []): ServiceContext =>
  ({ supabase: db, db, tenantId: T, actorId, permissions: new Set(['workflows.view', 'data.view', 'reports.view', 'integrations.view', ...extra]), authKind: 'mcp', source: 'mcp' }) as unknown as ServiceContext

describe("a workflow's dependency map (automations.dependencies)", () => {
  const deps = async (actor: string, extra: string[] = []) => {
    const res = await runUiRead(ctxFor(seed().client, actor, extra), { name: 'automations.dependencies', args: { workflowId: WF } })
    expect(res.ok).toBe(true)
    return (res as any).data
  }

  it('a person outside the grants sees a count, not the restricted table or reference', async () => {
    const d = await deps(OUTSIDER)
    expect(d.customTables).toEqual([{ id: OPEN_TABLE, name: 'FAQ' }])
    expect(d.references).toEqual([])
    expect(d.restricted).toBe(2)
    expect(JSON.stringify(d)).not.toMatch(/Payroll|Salary payout|aaaaaaa1|eeeeeee1/)
  })

  it('a granted person and an owner / admin see every name', async () => {
    for (const [who, extra] of [[GRANTED, []], [OUTSIDER, ['team.change_roles']]] as Array<[string, string[]]>) {
      const d = await deps(who, extra)
      expect(d.customTables.map((t: any) => t.name).sort()).toEqual(['FAQ', 'Payroll'])
      expect(d.references).toEqual([{ id: BANK_REF, name: 'Salary payout' }])
      expect(d.restricted).toBe(0)
    }
  })
})

describe('column-removal warnings (lib/services/dependents)', () => {
  it('restricted reports and lookup tables are counted, never named', async () => {
    const fake = seed()
    const all = await tableColumnDependents(fake.client, T, CLAIMS, ['amount'])
    const { dependents, restricted } = await trimDependents(ctxFor(fake.client, OUTSIDER), all)
    expect(restricted).toBe(2)
    expect(dependents.map((d) => d.name).sort()).toEqual(['Claims overview', 'FAQ'])
    const lines = describeDependents(dependents, 20, restricted)
    expect(lines.at(-1)).toBe("2 restricted items you don't have access to")
    expect(lines.join('\n')).not.toMatch(/Payroll|Salaries/)
  })

  it('a granted person sees them all', async () => {
    const fake = seed()
    const all = await tableColumnDependents(fake.client, T, CLAIMS, ['amount'])
    expect((await trimDependents(ctxFor(fake.client, GRANTED), all)).restricted).toBe(0)
  })

  it("the Agent's confirmation card says how many restricted items break, without naming them", async () => {
    const read = async () => ({ dependents: [], restricted_dependents: 1 })
    const { warnings } = await removalChecks('data_tables_update_schema', { table_id: CLAIMS, columns: [] }, { columns: [{ key: 'amount' }] }, read)
    expect(warnings).toEqual([expect.stringContaining("1 restricted item you don't have access to")])
  })
})
