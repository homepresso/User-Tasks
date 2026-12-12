/**
 * Object grants — security trimming of search, pickers, counts and the
 * in-app Agent's designer binding (lib/services/object-access):
 *  - global search / the command palette (both lib/services/search
 *    globalSearch, through app/actions/search) and the data-row search;
 *  - app builder pickers (lib/services/app-search, the Agent's apps_search);
 *  - tagged-object lists and their totals (lib/services/tags);
 *  - composite objects built over restricted sources (lib/services/objects);
 *  - binding restricted tables / references / agents into a workflow
 *    (lib/services/object-bindings: create, update, publish — the UI, REST,
 *    MCP and the Agent's designer tools).
 * A person outside the grant is trimmed / denied; a granted person, role or
 * team and an owner / admin (Manage roles) see everything; objects without
 * grants behave as before; grants of another workspace never count.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */
import { describe, expect, it } from 'vitest'
import { createFakeSupabase } from './helpers/fake-supabase'
import { globalSearch, grantObjectOfHit, searchDataTableRows, trimHitsByGrants } from '@/lib/services/search'
import { searchForBuilder } from '@/lib/services/app-search'
import { listTagObjects } from '@/lib/services/tags'
import { listObjects } from '@/lib/services/objects'
import { assertObjectsBindable, workflowObjectBindings } from '@/lib/services/object-bindings'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const OTHER_T = '22222222-2222-4222-8222-222222222222'
const OUTSIDER = '33333333-3333-4333-8333-333333333331'
const GRANTED = '33333333-3333-4333-8333-333333333332'
const ROLE_MEMBER = '33333333-3333-4333-8333-333333333333'
const TEAM_MEMBER = '33333333-3333-4333-8333-333333333334'
const ROLE = '66666666-6666-4666-8666-666666666666'
const TEAM = '77777777-7777-4777-8777-777777777777'
const PAYROLL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OPEN_TABLE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const SALARY_REPORT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const HR_AGENT = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
const BANK = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'
const BANK_REF = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1'
const OPEN_INT = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd2'
const OBJ_RESTRICTED = 'ffffffff-ffff-4fff-8fff-fffffffffff1'
const OBJ_OPEN = 'ffffffff-ffff-4fff-8fff-fffffffffff2'

const grant = (type: string, id: string, who: Record<string, string>, extra: Record<string, boolean> = {}) => ({
  id: `${type}-${id}-${Object.values(who)[0]}`, tenant_id: T, object_type: type, object_id: id, user_id: null, role_id: null, team_id: null,
  can_view: true, can_edit: false, can_delete: false, can_execute: false, ...who, ...extra,
})

function seed(extraGrants: any[] = []) {
  return withRows(createFakeSupabase({
    custom_tables: [
      { id: PAYROLL, tenant_id: T, name: 'Payroll', description: null, tags: ['finance'], columns: [] },
      { id: OPEN_TABLE, tenant_id: T, name: 'Payroll FAQ', description: null, tags: ['finance'], columns: [] },
    ],
    reports: [{ id: SALARY_REPORT, tenant_id: T, name: 'Payroll salaries', is_shared: true, created_by: GRANTED, tags: ['finance'] }],
    agents: [{ id: HR_AGENT, tenant_id: T, name: 'Payroll helper', is_active: true }],
    integrations: [
      { id: BANK, tenant_id: T, name: 'Payroll bank', type: 'rest_api', is_active: true },
      { id: OPEN_INT, tenant_id: T, name: 'Payroll weather', type: 'rest_api', is_active: true },
    ],
    integration_references: [{ id: BANK_REF, tenant_id: T, name: 'Payroll payout', integration_id: BANK }],
    tenant_connectors: [], mcp_servers: [],
    integration_objects: [{ id: OBJ_RESTRICTED, tenant_id: T, name: 'Pay join', created_at: '2026-01-02' }, { id: OBJ_OPEN, tenant_id: T, name: 'FAQ join', created_at: '2026-01-01' }],
    integration_object_sources: [
      { object_id: OBJ_RESTRICTED, source_type: 'table', table_id: PAYROLL, sort_order: 0 },
      { object_id: OBJ_RESTRICTED, source_type: 'reference', reference_id: BANK_REF, sort_order: 1 },
      { object_id: OBJ_OPEN, source_type: 'table', table_id: OPEN_TABLE, sort_order: 0 },
    ],
    user_roles: [{ tenant_id: T, user_id: ROLE_MEMBER, role_id: ROLE }, { tenant_id: OTHER_T, user_id: OUTSIDER, role_id: ROLE }],
    user_teams: [{ user_id: TEAM_MEMBER, team_id: TEAM }],
    teams: [{ id: TEAM, tenant_id: T }],
    object_permissions: [
      // Payroll table, the salary report, the HR agent and the bank: Finance only (person, role, team).
      ...['data_table', 'report', 'agent', 'integration'].flatMap((type) => {
        const id = type === 'data_table' ? PAYROLL : type === 'report' ? SALARY_REPORT : type === 'agent' ? HR_AGENT : BANK
        return [grant(type, id, { user_id: GRANTED }, { can_execute: true }), grant(type, id, { role_id: ROLE }, { can_execute: true }), grant(type, id, { team_id: TEAM }, { can_execute: true })]
      }),
      // Another workspace's grant on the "open" table never restricts it here.
      { ...grant('data_table', OPEN_TABLE, { user_id: GRANTED }), tenant_id: OTHER_T },
      ...extraGrants,
    ],
  }))
}

/** No row matches unless a test says otherwise (search_custom_table_rows). */
function withRows<F extends ReturnType<typeof createFakeSupabase>>(fake: F): F {
  fake.rpcs.search_custom_table_rows = () => ({ data: [] })
  return fake
}

const PERMS = ['data.view', 'reports.view', 'agents.view', 'integrations.view', 'apps.manage', 'settings.view', 'workflows.edit', 'workflows.create']

function ctxFor(db: any, actorId: string | null, extra: string[] = []): ServiceContext {
  return { supabase: db, db, tenantId: T, actorId, permissions: new Set([...PERMS, ...extra]), authKind: 'mcp', source: 'mcp' } as unknown as ServiceContext
}

const ids = (results: Awaited<ReturnType<typeof globalSearch>>) => results.sections.flatMap((s) => s.hits.map((h) => `${h.kind}:${h.id}`)).sort()

describe('global search and the command palette', () => {
  it('a person outside the grants finds only unrestricted objects', async () => {
    const fake = seed()
    const found = ids(await globalSearch(ctxFor(fake.client, OUTSIDER), 'payroll'))
    expect(found).toContain(`table:${OPEN_TABLE}`)
    expect(found).toContain(`integration:${OPEN_INT}`)
    for (const hidden of [`table:${PAYROLL}`, `report:${SALARY_REPORT}`, `agent:${HR_AGENT}`, `integration:${BANK}`, `reference:${BANK_REF}`]) expect(found).not.toContain(hidden)
  })

  it('a granted person, role member, team member and an admin find them all', async () => {
    for (const [who, extra] of [[GRANTED, []], [ROLE_MEMBER, []], [TEAM_MEMBER, []], [OUTSIDER, ['team.change_roles']]] as Array<[string, string[]]>) {
      const found = ids(await globalSearch(ctxFor(seed().client, who, extra), 'payroll'))
      for (const visible of [`table:${PAYROLL}`, `table:${OPEN_TABLE}`, `report:${SALARY_REPORT}`, `agent:${HR_AGENT}`, `integration:${BANK}`, `reference:${BANK_REF}`]) {
        expect(found, `${who} ${visible}`).toContain(visible)
      }
    }
  })

  it('without grants nothing changes (no extra query beyond one per type)', async () => {
    const fake = withRows(createFakeSupabase({ custom_tables: [{ id: PAYROLL, tenant_id: T, name: 'Payroll' }], reports: [], agents: [], integrations: [], integration_references: [], tenant_connectors: [], mcp_servers: [], object_permissions: [] }))
    expect(ids(await globalSearch(ctxFor(fake.client, OUTSIDER), 'payroll'))).toEqual([`table:${PAYROLL}`])
    expect(fake.count('user_roles')).toBe(0)
  })

  it('data rows of a restricted table are trimmed (search box and the rows search)', async () => {
    const fake = seed()
    fake.rpcs.search_custom_table_rows = () => ({ data: [
      { id: 'r1', table_id: PAYROLL, table_name: 'Payroll', data: { name: 'payroll alice' } },
      { id: 'r2', table_id: OPEN_TABLE, table_name: 'Payroll FAQ', data: { name: 'payroll faq' } },
    ] })
    expect((await searchDataTableRows(ctxFor(fake.client, OUTSIDER), 'payroll')).map((r) => r.id)).toEqual(['r2'])
    expect((await searchDataTableRows(ctxFor(fake.client, GRANTED), 'payroll')).map((r) => r.id)).toEqual(['r1', 'r2'])
    const found = ids(await globalSearch(ctxFor(fake.client, OUTSIDER), 'payroll'))
    expect(found).toContain('row:r2')
    expect(found).not.toContain('row:r1')
  })

  it('hits map onto the object grants decide (rows → table, references → integration)', async () => {
    expect(grantObjectOfHit({ kind: 'row', id: 'r1' }, { table_id: PAYROLL })).toEqual({ type: 'data_table', id: PAYROLL })
    expect(grantObjectOfHit({ kind: 'reference', id: BANK_REF }, { integration_id: BANK })).toEqual({ type: 'integration', id: BANK })
    // Workflows and forms map too (only a Personal builder's scope trims them); tasks never.
    expect(grantObjectOfHit({ kind: 'workflow', id: 'w' }, {})).toEqual({ type: 'workflow', id: 'w' })
    expect(grantObjectOfHit({ kind: 'task', id: 't' }, {})).toBeNull()
    const hits = [{ kind: 'table', id: PAYROLL, title: 'P', href: '' }, { kind: 'task', id: 't', title: 'T', href: '' }] as any[]
    expect((await trimHitsByGrants(ctxFor(seed().client, OUTSIDER), hits, new Map())).map((h) => h.id)).toEqual(['t'])
  })
})

describe('app builder pickers (apps_search)', () => {
  it('restricted tables, reports, agents and references are left out in the query', async () => {
    for (const [kind, hidden] of [['table', PAYROLL], ['report', SALARY_REPORT], ['agent', HR_AGENT], ['reference', BANK_REF]] as const) {
      const out = await searchForBuilder(ctxFor(seed().client, OUTSIDER), { kind, q: 'payroll' } as any)
      expect(out.items.map((i) => i.id), kind).not.toContain(hidden)
      const granted = await searchForBuilder(ctxFor(seed().client, TEAM_MEMBER), { kind, q: 'payroll' } as any)
      expect(granted.items.map((i) => i.id), kind).toContain(hidden)
    }
    const open = await searchForBuilder(ctxFor(seed().client, OUTSIDER), { kind: 'table', q: 'payroll' } as any)
    expect(open.items.map((i) => i.id)).toEqual([OPEN_TABLE])
    const cols = await searchForBuilder(ctxFor(seed().client, OUTSIDER), { kind: 'column', table: PAYROLL } as any)
    expect(cols.items).toEqual([])
  })
})

describe('tagged objects (Settings → Tags) and composite objects', () => {
  it('tag lists and totals skip restricted objects', async () => {
    const fake = seed()
    fake.rpcs.tag_objects = () => ({ data: [{ id: PAYROLL, name: 'Payroll', total: 2 }, { id: OPEN_TABLE, name: 'Payroll FAQ', total: 2 }] })
    const out = await listTagObjects(ctxFor(fake.client, OUTSIDER), { name: 'finance', type: 'data_tables' })
    expect(out.items.map((i) => i.id)).toEqual([OPEN_TABLE])
    expect(out.total).toBe(1)
    const granted = await listTagObjects(ctxFor(fake.client, GRANTED), { name: 'finance', type: 'data_tables' })
    expect(granted.total).toBe(2)
  })

  it('composite objects over a restricted table or integration are trimmed', async () => {
    const out = await listObjects(ctxFor(seed().client, OUTSIDER), { limit: 50, offset: 0 } as any)
    expect(out.objects.map((o: any) => o.id)).toEqual([OBJ_OPEN])
    const admin = await listObjects(ctxFor(seed().client, OUTSIDER, ['team.change_roles']), { limit: 50, offset: 0 } as any)
    expect(admin.objects.map((o: any) => o.id).sort()).toEqual([OBJ_RESTRICTED, OBJ_OPEN].sort())
  })
})

describe('binding restricted objects into a workflow (designer, Agent, REST, MCP)', () => {
  const nodes = (config: Record<string, unknown>) => [{ id: 'n1', type: 'update_data_table', label: 'Save pay', config }]

  it('finds table, reference, integration and agent ids in step config', () => {
    const found = workflowObjectBindings([
      { id: 'a', type: 'update_data_table', config: { tableId: PAYROLL } },
      { id: 'b', type: 'call_reference', config: { referenceId: BANK_REF, nested: { agent_id: HR_AGENT } } },
      { id: 'c', type: 'x', config: { table_id: '{{vars.t}}' } },
    ])
    expect(found.map((b) => `${b.kind}:${b.id}`)).toEqual([`data_table:${PAYROLL}`, `reference:${BANK_REF}`, `agent:${HR_AGENT}`])
  })

  it('outside the grant: refused; granted person / role / team and admins: allowed; open objects: allowed', async () => {
    const restricted = [...nodes({ tableId: PAYROLL }), { id: 'n2', type: 'call_reference', label: 'Pay out', config: { referenceId: BANK_REF } }, { id: 'n3', type: 'run_agent', config: { agent_id: HR_AGENT } }]
    await expect(assertObjectsBindable(ctxFor(seed().client, OUTSIDER), restricted)).rejects.toMatchObject({ code: 'forbidden' })
    for (const [who, extra] of [[GRANTED, []], [ROLE_MEMBER, []], [TEAM_MEMBER, []], [OUTSIDER, ['team.change_roles']]] as Array<[string, string[]]>) {
      await expect(assertObjectsBindable(ctxFor(seed().client, who, extra), restricted)).resolves.toBeUndefined()
    }
    await expect(assertObjectsBindable(ctxFor(seed().client, OUTSIDER), nodes({ tableId: OPEN_TABLE }))).resolves.toBeUndefined()
  })

  it('a View-only grant does not allow binding an agent or a reference (Execute needed)', async () => {
    const fake = createFakeSupabase({
      integration_references: [{ id: BANK_REF, tenant_id: T, integration_id: BANK }],
      object_permissions: [grant('agent', HR_AGENT, { user_id: GRANTED }), grant('integration', BANK, { user_id: GRANTED })],
    })
    await expect(assertObjectsBindable(ctxFor(fake.client, GRANTED), [{ id: 'n', type: 'run_agent', config: { agent_id: HR_AGENT } }])).rejects.toThrow(/restricted/)
    await expect(assertObjectsBindable(ctxFor(fake.client, GRANTED), [{ id: 'n', type: 'call_reference', config: { referenceId: BANK_REF } }])).rejects.toThrow(/API reference/)
  })

  it('a draft save re-checks only bindings it adds', async () => {
    const before = nodes({ tableId: PAYROLL })
    await expect(assertObjectsBindable(ctxFor(seed().client, OUTSIDER), [...before, { id: 'x', type: 'log', config: {} }], before)).resolves.toBeUndefined()
    await expect(assertObjectsBindable(ctxFor(seed().client, OUTSIDER), before, [])).rejects.toMatchObject({ code: 'forbidden' })
  })
})
