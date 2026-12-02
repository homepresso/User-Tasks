/**
 * Object grants on data tables, enforced on every path (lib/services/object-access):
 * a person outside the grant is denied (404 — restricted tables are trimmed,
 * not revealed) and left out of lists; a person granted directly, through a
 * role or a team, and an owner / admin (Manage roles) are allowed; tables
 * without grants behave as before; another workspace's tables stay denied.
 *
 * Paths: the data-table services (which the REST routes call — asserted
 * below), the MCP tools (the in-app Agent calls them with the person's
 * permissions), OData, the dashboard reads, a custom agent's data tools.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fakes */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/api-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-auth')>()
  return { ...actual, validateApiKey: vi.fn() }
})
vi.mock('@/lib/data-table-workflow-triggers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data-table-workflow-triggers')>()),
  enqueueDataTableEventWorkflows: vi.fn(async () => {}), enqueueDataTableEvents: vi.fn(async () => {}), invalidateDataTableTriggerCache: vi.fn(),
}))
vi.mock('@/lib/deletion-queue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/deletion-queue')>()),
  enqueueDeletionJob: vi.fn(async () => {}), kickDeletionProcessor: vi.fn(),
}))

import { createFakeSupabase } from './helpers/fake-supabase'
import { validateApiKey, type ApiKeySuccessResult } from '@/lib/api-auth'
import type { ServiceContext } from '@/lib/services/context'
import * as dataTables from '@/lib/services/data-tables'
import { bulkQueueDeletion } from '@/lib/services/bulk-delete'
import { McpToolServer } from '@/lib/mcp/server'
import { registerDataTools } from '@/lib/mcp/tools/data'
import { reads as dataReads } from '@/lib/services/ui-reads/data'
import { agentMayUseTable } from '@/lib/agents/tools/data'
import { getODataCollectionName } from '@/lib/odata'
import { GET as ODATA_GET, POST as ODATA_POST } from '@/app/api/odata/[[...segments]]/route'

const T = '10000000-0000-4000-8000-000000000001'
const OTHER = '10000000-0000-4000-8000-000000000002'
const OUT = '20000000-0000-4000-8000-000000000001' // outsider
const GU = '20000000-0000-4000-8000-000000000002' // granted directly (View + Edit)
const RU = '20000000-0000-4000-8000-000000000003' // granted through a role (View)
const TU = '20000000-0000-4000-8000-000000000004' // granted through a team (View + Edit)
const OWN = '20000000-0000-4000-8000-000000000005' // owner / admin (Manage roles)
const ROLE = '30000000-0000-4000-8000-000000000001'
const TEAM = '30000000-0000-4000-8000-000000000002'
const RESTRICTED = '40000000-0000-4000-8000-000000000001'
const OPEN = '40000000-0000-4000-8000-000000000002'
const FOREIGN = '40000000-0000-4000-8000-000000000003'
const ROW_R = '50000000-0000-4000-8000-000000000001'
const ROW_O = '50000000-0000-4000-8000-000000000002'
const ROW_F = '50000000-0000-4000-8000-000000000003'
const AGENT = '60000000-0000-4000-8000-000000000001'

const COLUMNS = [{ key: 'item', name: 'Item', type: 'text' }, { key: 'amount', name: 'Amount', type: 'number' }]
const DATA_PERMS = ['data.view', 'data.manage_rows', 'data.edit_schema', 'data.delete', 'data.create']

function seed() {
  return createFakeSupabase({
    custom_tables: [
      { id: RESTRICTED, tenant_id: T, name: 'Payroll', slug: 'payroll', description: null, columns: COLUMNS, created_at: '2026-01-01', updated_at: '2026-01-02' },
      { id: OPEN, tenant_id: T, name: 'Expenses', slug: 'expenses', description: null, columns: COLUMNS, created_at: '2026-01-01', updated_at: '2026-01-01' },
      { id: FOREIGN, tenant_id: OTHER, name: 'Elsewhere', slug: 'elsewhere', description: null, columns: COLUMNS, created_at: '2026-01-01', updated_at: '2026-01-01' },
    ],
    custom_table_rows: [
      { id: ROW_R, tenant_id: T, table_id: RESTRICTED, data: { item: 'Salary run', amount: 1000 }, created_at: '2026-01-01', updated_at: '2026-01-01' },
      { id: ROW_O, tenant_id: T, table_id: OPEN, data: { item: 'Salary snacks', amount: 12 }, created_at: '2026-01-01', updated_at: '2026-01-01' },
      { id: ROW_F, tenant_id: OTHER, table_id: FOREIGN, data: { item: 'Salary other', amount: 5 }, created_at: '2026-01-01', updated_at: '2026-01-01' },
    ],
    object_permissions: [
      { id: 'g1', tenant_id: T, object_type: 'data_table', object_id: RESTRICTED, user_id: GU, role_id: null, team_id: null, can_view: true, can_edit: true, can_delete: false, can_execute: false },
      { id: 'g2', tenant_id: T, object_type: 'data_table', object_id: RESTRICTED, user_id: null, role_id: ROLE, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false },
      { id: 'g3', tenant_id: T, object_type: 'data_table', object_id: RESTRICTED, user_id: null, role_id: null, team_id: TEAM, can_view: true, can_edit: true, can_delete: false, can_execute: false },
    ],
    user_roles: [{ tenant_id: T, user_id: RU, role_id: ROLE, role: { permissions: DATA_PERMS } }],
    user_teams: [{ user_id: TU, team_id: TEAM }],
    teams: [{ id: TEAM, tenant_id: T }],
    user_memberships: [OUT, GU, RU, TU, OWN].map((user_id) => ({ tenant_id: T, user_id, is_active: true })),
    agents: [{ id: AGENT, tenant_id: T, created_by: OUT }],
  })
}

let fake = seed()
beforeEach(() => { fake = seed() })

function ctx(userId: string | null, over: Partial<ServiceContext> = {}): ServiceContext {
  const perms = userId === OWN ? [...DATA_PERMS, 'team.change_roles'] : DATA_PERMS
  return { db: fake.client, supabase: fake.client, tenantId: T, actorId: userId, permissions: new Set(perms), authKind: 'api_key', source: 'api', keyType: 'user', ...over } as unknown as ServiceContext
}

const ALLOWED_READERS: Array<[string, string]> = [['granted user', GU], ['role member', RU], ['team member', TU], ['owner / admin', OWN]]

describe('data-table services (REST /api/v1/data-tables*, server actions, jobs)', () => {
  it('lists: the outsider does not see the restricted table (nor count it); granted people and owners do', async () => {
    const out = await dataTables.listDataTables(ctx(OUT), {}, { limit: null, offset: 0 })
    expect(out.data_tables.map((t: any) => t.id)).toEqual([OPEN])
    expect(out.total).toBe(1)
    for (const [who, id] of ALLOWED_READERS) {
      const list = await dataTables.listDataTables(ctx(id), {}, { limit: null, offset: 0 })
      expect(list.data_tables.map((t: any) => t.id).sort(), who).toEqual([OPEN, RESTRICTED].sort())
    }
  })

  it('get / rows read: 404 for the outsider; allowed for granted people and owners', async () => {
    await expect(dataTables.getDataTable(ctx(OUT), RESTRICTED)).rejects.toMatchObject({ code: 'not_found' })
    await expect(dataTables.queryRows(ctx(OUT), RESTRICTED, {}, { limit: 10, offset: 0 })).rejects.toMatchObject({ code: 'not_found' })
    await expect(dataTables.getRow(ctx(OUT), RESTRICTED, ROW_R)).rejects.toMatchObject({ code: 'not_found' })
    for (const [who, id] of ALLOWED_READERS) {
      expect((await dataTables.getDataTable(ctx(id), RESTRICTED)).id, who).toBe(RESTRICTED)
      expect((await dataTables.getRow(ctx(id), RESTRICTED, ROW_R)).id, who).toBe(ROW_R)
    }
  })

  it('rows write needs an Edit grant: role (View only) is refused 403, user / team / owner write', async () => {
    await expect(dataTables.upsertRows(ctx(OUT), RESTRICTED, [{ data: { item: 'x' } }])).rejects.toMatchObject({ code: 'not_found' })
    await expect(dataTables.upsertRows(ctx(RU), RESTRICTED, [{ data: { item: 'x' } }])).rejects.toMatchObject({ code: 'forbidden' })
    await expect(dataTables.updateRow(ctx(RU), RESTRICTED, ROW_R, { item: 'y' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(dataTables.deleteRows(ctx(RU), RESTRICTED, [ROW_R])).rejects.toMatchObject({ code: 'forbidden' })
    for (const id of [GU, TU, OWN]) {
      const [written] = await dataTables.upsertRows(ctx(id), RESTRICTED, [{ data: { item: `by ${id}` } }])
      expect(written.row_id).toBeTruthy()
    }
  })

  it('schema change needs Edit, deleting the table needs Delete (only the owner here)', async () => {
    await expect(dataTables.updateDataTable(ctx(RU), RESTRICTED, { description: 'x' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(dataTables.deleteDataTable(ctx(GU), RESTRICTED)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(dataTables.deleteDataTable(ctx(OUT), RESTRICTED)).rejects.toMatchObject({ code: 'not_found' })
    await expect(dataTables.deleteDataTable(ctx(OWN), RESTRICTED)).resolves.toBeTruthy()
  })

  it('bulk delete skips restricted tables / rows without the grant (counted as missing)', async () => {
    expect(await bulkQueueDeletion(ctx(GU), 'data_table', [RESTRICTED, OPEN])).toMatchObject({ queued: 1, missing: 1 })
    expect(await bulkQueueDeletion(ctx(RU), 'data_row', [ROW_R, ROW_O])).toMatchObject({ queued: 1, missing: 1 })
    expect(await bulkQueueDeletion(ctx(OWN), 'data_table', [RESTRICTED])).toMatchObject({ queued: 1, missing: 0 })
  })

  it('no grants: unchanged for everyone with the role permission', async () => {
    expect((await dataTables.getDataTable(ctx(OUT), OPEN)).id).toBe(OPEN)
    const [written] = await dataTables.upsertRows(ctx(OUT), OPEN, [{ data: { item: 'ok' } }])
    expect(written.row_id).toBeTruthy()
  })

  it('cross-workspace stays denied, even for the owner', async () => {
    await expect(dataTables.getDataTable(ctx(OWN), FOREIGN)).rejects.toMatchObject({ code: 'not_found' })
    await expect(dataTables.queryRows(ctx(GU), FOREIGN, {}, { limit: 10, offset: 0 })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('tenant-wide keys: a restricted table only through an explicit allowlist', async () => {
    const key = { actorId: null, keyType: 'tenant' as const }
    await expect(dataTables.getDataTable(ctx(null, key), RESTRICTED)).rejects.toMatchObject({ code: 'not_found' })
    expect((await dataTables.getDataTable(ctx(null, { ...key, resourceScopes: { workflow_ids: [], table_ids: [RESTRICTED] } }), RESTRICTED)).id).toBe(RESTRICTED)
  })

  it('the REST routes go through these services (so the checks above apply to /api/v1)', () => {
    const route = (p: string) => readFileSync(path.join(process.cwd(), 'app/api/v1/data-tables', p, 'route.ts'), 'utf8')
    expect(route('.')).toMatch(/listDataTables/)
    expect(route('[id]')).toMatch(/getDataTable[\s\S]*deleteDataTable|deleteDataTable[\s\S]*getDataTable/)
    expect(route('[id]/rows')).toMatch(/queryRows[\s\S]*upsertRows|upsertRows[\s\S]*queryRows/)
    expect(route('[id]/rows/[rowId]')).toMatch(/getRow/)
  })
})

describe('MCP tools (and the in-app Agent, which calls them for the signed-in person)', () => {
  function tools(userId: string | null) {
    const server = new McpToolServer(undefined, undefined)
    const perms = userId === OWN ? [...DATA_PERMS, 'team.change_roles'] : DATA_PERMS
    registerDataTools(server, { tenantId: T, supabase: fake.client, actingUserId: userId, keyType: 'user', permissions: perms, scopes: { workflow_ids: [], table_ids: [] } })
    return async (name: string, args: Record<string, unknown>) => {
      const res = await server.getHandler(name)!(args)
      const text = res.content[0].text as string
      return { error: res.isError ? text : null, data: res.isError ? null : JSON.parse(text) }
    }
  }

  it('data_tables_list trims; data_tables_get / data_rows_query / data_rows_upsert deny the outsider', async () => {
    const out = tools(OUT)
    expect((await out('data_tables_list', {})).data.tables.map((t: any) => t.id)).toEqual([OPEN])
    expect((await out('data_tables_get', { table_id: RESTRICTED })).error).toMatch(/not found/i)
    expect((await out('data_tables_get', { table_id: 'Payroll' })).error).toBeTruthy()
    expect((await out('data_rows_query', { table_id: RESTRICTED })).error).toMatch(/not found/i)
    expect((await out('data_rows_upsert', { table_id: RESTRICTED, data: { item: 'x' } })).error).toMatch(/not found/i)
    for (const [who, id] of ALLOWED_READERS) {
      const t = tools(id)
      expect((await t('data_tables_list', {})).data.tables.map((x: any) => x.id).sort(), who).toEqual([OPEN, RESTRICTED].sort())
      expect((await t('data_tables_get', { table_id: RESTRICTED })).data.id, who).toBe(RESTRICTED)
    }
    expect((await tools(RU)('data_rows_upsert', { table_id: RESTRICTED, data: { item: 'x' } })).error).toMatch(/Edit grant|restricted/i)
    expect((await tools(TU)('data_rows_upsert', { table_id: RESTRICTED, data: { item: 'x' } })).error).toBeNull()
  })

  it('data_rows_search leaves out rows of restricted tables', async () => {
    fake.rpcs.search_custom_table_rows_in_tenant = ({ p_tenant_id }) => ({ data: fake.tables.custom_table_rows.filter((r) => r.tenant_id === p_tenant_id) })
    const out = await tools(OUT)('data_rows_search', { query: 'salary' })
    expect(out.data.results.map((r: any) => r.row_id)).toEqual([ROW_O])
    expect((await tools(OUT)('data_rows_search', { query: 'salary', table_id: RESTRICTED })).error).toMatch(/not found/i)
    const granted = await tools(GU)('data_rows_search', { query: 'salary' })
    expect(granted.data.results.map((r: any) => r.row_id).sort()).toEqual([ROW_O, ROW_R].sort())
  })
})

describe('OData feed', () => {
  const mockedValidate = vi.mocked(validateApiKey)
  function auth(userId: string | null, extra: Partial<ApiKeySuccessResult> = {}): ApiKeySuccessResult {
    return {
      success: true, tenantId: T, keyId: 'key-1', keyType: userId ? 'user' : 'tenant', createdBy: null, actingUserId: userId,
      scopes: { workflow_ids: [], table_ids: [] }, permissions: userId === OWN ? [...DATA_PERMS, 'team.change_roles'] : DATA_PERMS,
      supabase: fake.client as unknown as ApiKeySuccessResult['supabase'], authKind: 'api_key', ...extra,
    }
  }
  const route = (segments: string[]) => ({ params: Promise.resolve({ segments }) })
  const req = (p: string, method = 'GET', body?: unknown) => new NextRequest(`https://app.test/api/odata${p}`, { method, headers: { authorization: 'Bearer x', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const payroll = getODataCollectionName({ id: RESTRICTED, name: 'Payroll', slug: 'payroll' } as any)

  it('service document and $metadata leave out the restricted table for the outsider', async () => {
    mockedValidate.mockResolvedValue(auth(OUT))
    const doc = await (await ODATA_GET(req('/'), route([]))).json()
    expect(JSON.stringify(doc)).not.toContain(payroll)
    const xml = await (await ODATA_GET(req('/$metadata'), route(['$metadata']))).text()
    expect(xml).not.toContain(payroll)
    mockedValidate.mockResolvedValue(auth(GU))
    expect(JSON.stringify(await (await ODATA_GET(req('/'), route([]))).json())).toContain(payroll)
  })

  it('entity reads 404 for the outsider, work for granted / owner; writes need Edit', async () => {
    mockedValidate.mockResolvedValue(auth(OUT))
    expect((await ODATA_GET(req(`/${payroll}`), route([payroll]))).status).toBe(404)
    for (const id of [GU, RU, TU, OWN]) {
      mockedValidate.mockResolvedValue(auth(id))
      expect((await ODATA_GET(req(`/${payroll}`), route([payroll]))).status, id).toBe(200)
    }
    mockedValidate.mockResolvedValue(auth(RU))
    expect((await ODATA_POST(req(`/${payroll}`, 'POST', { item: 'x' }), route([payroll]))).status).toBe(403)
    mockedValidate.mockResolvedValue(auth(null))
    expect((await ODATA_GET(req(`/${payroll}`), route([payroll]))).status).toBe(404)
  })
})

describe('dashboard reads (session)', () => {
  function session(userId: string): ServiceContext {
    return { ...ctx(userId), authKind: 'session', source: 'ui', keyType: undefined } as ServiceContext
  }

  it('data.tables / data.lookupTables trim; data.table / data.rows / data.lookupOptions return nothing for the outsider', async () => {
    // The session client is RLS-bound to the workspace: the fake has no RLS, so keep the workspace's tables only.
    fake.tables.custom_tables = fake.tables.custom_tables.filter((t) => t.tenant_id === T)
    fake.tables.custom_table_rows = fake.tables.custom_table_rows.filter((t) => t.tenant_id === T)
    const out = session(OUT)
    expect(((await dataReads['data.tables'].run(out, undefined)) as any[]).map((t) => t.id)).toEqual([OPEN])
    expect(((await dataReads['data.lookupTables'].run(out, undefined)) as any[]).map((t) => t.id)).toEqual([OPEN])
    expect(await dataReads['data.table'].run(out, { id: RESTRICTED })).toBeNull()
    expect(await dataReads['data.rows'].run(out, { tableId: RESTRICTED })).toEqual([])
    expect(await dataReads['data.rowData'].run(out, { id: ROW_R })).toBeNull()
    expect(await dataReads['data.lookupOptions'].run(out, { sourceTableId: RESTRICTED, sourceColumn: 'item' })).toEqual([])
    await expect(dataReads['data.rowPage'].run(out, { tableId: RESTRICTED, limit: 10, offset: 0 })).rejects.toMatchObject({ code: 'not_found' })
    for (const [who, id] of ALLOWED_READERS) {
      expect(((await dataReads['data.tables'].run(session(id), undefined)) as any[]).length, who).toBe(2)
      expect(((await dataReads['data.rows'].run(session(id), { tableId: RESTRICTED })) as any[]).length, who).toBe(1)
    }
  })
})

describe('custom agents (runtime data tools)', () => {
  const runtime = (actingUserId: string | null) => ({
    tenantId: T, agentId: AGENT, actingUserId, db: () => fake.client,
    permissions: async () => (actingUserId ? new Set(actingUserId === OWN ? [...DATA_PERMS, 'team.change_roles'] : DATA_PERMS) : null),
  }) as any

  it('with an acting person: their grants', async () => {
    expect(await agentMayUseTable(runtime(OUT), RESTRICTED, 'read')).toBe(false)
    expect(await agentMayUseTable(runtime(RU), RESTRICTED, 'read')).toBe(true)
    expect(await agentMayUseTable(runtime(RU), RESTRICTED, 'update')).toBe(false)
    expect(await agentMayUseTable(runtime(TU), RESTRICTED, 'insert')).toBe(true)
    expect(await agentMayUseTable(runtime(OWN), RESTRICTED, 'delete')).toBe(true)
    expect(await agentMayUseTable(runtime(OUT), OPEN, 'delete')).toBe(true)
  })

  it('without one: the agent creator vouches', async () => {
    expect(await agentMayUseTable(runtime(null), RESTRICTED, 'read')).toBe(false)
    fake.tables.agents[0].created_by = GU
    expect(await agentMayUseTable(runtime(null), RESTRICTED, 'update')).toBe(true)
  })
})
