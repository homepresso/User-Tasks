/**
 * Flat objects and levels (R2, P3): opt-in `config.shape: 'flat'` returns one
 * key per picked column; existing objects stay nested; reference sources
 * read their rows at the chosen level (or the level their outputs declare)
 * instead of guessing. Additive REST / MCP options; config round-trips.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/egress-guard', () => ({ assertSafeEgressUrl: async () => {}, EgressBlockedError: class extends Error {}, egressFetch: (...args: Parameters<typeof fetch>) => fetch(...args) }))
vi.mock('@/lib/integrations/attach-auth', () => ({ applyAuthHeaders: async () => {} }))


import { defaultObjectColumns, flattenObjectRow, normalizeObjectConfig, objectConfigIssues, objectReferenceShape, referenceOutputsLevel, tableObjectFields } from '@/lib/objects/model'
import { referenceRows, runObject } from '@/lib/objects/run'
import * as objects from '@/lib/services/objects'
import { objectCreateBody, objectUpdateBody } from '@/lib/api-schemas/integrations'
import type { ServiceContext } from '@/lib/services/context'
import { createMemorySupabase } from './fixtures/supabase-memory'

/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */

const T = 'tenant-a'
const CUSTOMERS = 'tbl-customers'
const ORDERS = 'tbl-orders'

const customerCols = [{ key: 'customer_id', name: 'Customer ID', type: 'text' }, { key: 'name', name: 'Name', type: 'text' }]
const orderCols = [{ key: 'order_no', name: 'Order No', type: 'text' }, { key: 'customer_id', name: 'Customer ID', type: 'text' }, { key: 'total', name: 'Total', type: 'number' }]

function seed() {
  return createMemorySupabase({
    integrations: [{ id: 'int-http', tenant_id: T, name: 'CRM', type: 'rest_api', config: { base_url: 'https://crm.example.com' } }],
    custom_tables: [
      { id: CUSTOMERS, tenant_id: T, name: 'Customers', columns: customerCols },
      { id: ORDERS, tenant_id: T, name: 'Orders', columns: orderCols },
      { id: 'tbl-b', tenant_id: 'tenant-b', name: 'Foreign', columns: customerCols },
    ],
    custom_table_rows: [
      { id: 'c1', tenant_id: T, table_id: CUSTOMERS, data: { customer_id: 'C-1', name: 'Acme Corp' }, created_at: '2026-01-03' },
      { id: 'c2', tenant_id: T, table_id: CUSTOMERS, data: { customer_id: 'C-2', name: 'Globex' }, created_at: '2026-01-02' },
      // A legacy row keyed by the column's display name.
      { id: 'c3', tenant_id: T, table_id: CUSTOMERS, data: { 'Customer ID': 'C-3', Name: 'Initech' }, created_at: '2026-01-01' },
      { id: 'o1', tenant_id: T, table_id: ORDERS, data: { order_no: 'O-100', customer_id: 'C-1', total: 250 }, created_at: '2026-02-01' },
      { id: 'o2', tenant_id: T, table_id: ORDERS, data: { order_no: 'O-101', customer_id: 'C-1', total: 99.5 }, created_at: '2026-02-02' },
      { id: 'o3', tenant_id: T, table_id: ORDERS, data: { order_no: 'O-102', customer_id: 'C-2', total: 1200 }, created_at: '2026-02-03' },
      { id: 'o4', tenant_id: T, table_id: ORDERS, data: { order_no: 'O-103', customer_id: 'C-9', total: 15 }, created_at: '2026-02-04' },
      // Another workspace's row stored under the same table id never joins.
      { id: 'ox', tenant_id: 'tenant-b', table_id: ORDERS, data: { order_no: 'X', customer_id: 'C-1', total: 1 }, created_at: '2026-02-05' },
    ],
    integration_references: [
      {
        id: 'ref-crm', tenant_id: T, integration_id: 'int-http', name: 'CRM accounts',
        request_config: { method: 'GET', path_template: '/accounts' },
        inputs: [{ name: 'region', type: 'string', location: 'query' }],
        outputs: [{ name: 'Account', path: 'data[].account_id' }, { name: 'Tier', path: 'data[].tier' }],
        integration: { id: 'int-http', tenant_id: T, name: 'CRM', type: 'rest_api', config: { base_url: 'https://crm.example.com' } },
      },
    ],
    integration_objects: [],
    integration_object_sources: [],
    integration_call_logs: [],
  })
}
type Db = ReturnType<typeof seed>

function ctx(db: Db, permissions: string[] | null = null, extra: Partial<ServiceContext> = {}): ServiceContext {
  return { db: db as any, supabase: db as any, tenantId: T, actorId: 'user-1', permissions: permissions ? new Set(permissions) : null, authKind: 'session', source: 'ui', ...extra }
}

const customerOrders = [
  { sourceType: 'table', tableId: CUSTOMERS, alias: 'customers', isPrimary: true },
  { sourceType: 'table', tableId: ORDERS, alias: 'orders', isPrimary: false, joinType: 'left', joinOnLocal: 'customer_id', joinOnForeign: 'customer_id', joinToAlias: 'customers' },
]


const noReferences = async () => { throw new Error('no reference calls expected') }
afterEach(() => vi.unstubAllGlobals())

const ordersFields = tableObjectFields(orderCols)
const customersFields = tableObjectFields(customerCols)

describe('flat model', () => {
  it('default columns: every primary field, joined fields minus the join key, clashes prefixed', () => {
    const cols = defaultObjectColumns(customerOrders as any, { customers: customersFields, orders: ordersFields })
    expect(cols.map((c) => `${c.alias}.${c.field}=${c.name}`)).toEqual([
      'customers.id=id', 'customers.customer_id=customer_id', 'customers.name=name', 'customers.created_at=created_at',
      'orders.id=orders_id', 'orders.order_no=order_no', 'orders.total=total', 'orders.created_at=orders_created_at',
    ])
  })

  it('flattens a nested row, null for a missing source', () => {
    const cols = [{ alias: 'customers', field: 'name', name: 'customer' }, { alias: 'orders', field: 'total', name: 'total' }]
    expect(flattenObjectRow({ customers: { name: 'Acme' }, orders: null }, cols)).toEqual({ customer: 'Acme', total: null })
  })

  it('config issues and normalisation', () => {
    const srcs = [{ alias: 'customers', sourceType: 'table' as const }, { alias: 'crm', sourceType: 'reference' as const }]
    expect(objectConfigIssues({ shape: 'flat', columns: [{ alias: 'nope', field: 'x', name: 'x' }] }, srcs)[0].message).toMatch(/no source called "nope"/)
    expect(objectConfigIssues({ shape: 'flat', columns: [{ alias: 'customers', field: 'a', name: 'n' }, { alias: 'customers', field: 'b', name: 'n' }] }, srcs)[0].message).toMatch(/Two columns are called "n"/)
    expect(objectConfigIssues({ columns: [{ alias: 'customers', field: 'a', name: 'a' }] }, srcs)[0].message).toMatch(/set shape to "flat"/)
    expect(objectConfigIssues({ levels: { customers: 'x' } }, srcs)[0].message).toMatch(/data table/)
    expect(objectConfigIssues({ levels: { crm: 'data.__proto__' } }, srcs)[0].message).toMatch(/not a valid path/)
    expect(objectConfigIssues({ shape: 'flat', levels: { crm: 'data.items' } }, srcs)).toEqual([])
    expect(normalizeObjectConfig({})).toEqual({})
    expect(normalizeObjectConfig({ shape: 'nested', columns: [{ alias: 'a', field: 'b' }], extra: 1 })).toEqual({ shape: 'nested' })
  })

  it('reference shape: flat outputs are the column names; nested unchanged without config', () => {
    const lookup = { tables: new Map([[CUSTOMERS, { columns: customerCols }], [ORDERS, { columns: orderCols }]]), references: new Map() }
    const nested = objectReferenceShape('o1', customerOrders as any, lookup)
    expect(nested.outputs.map((o) => o.path)).toContain('first.customers.name')
    const flat = objectReferenceShape('o1', customerOrders as any, lookup, { shape: 'flat', columns: [{ alias: 'customers', field: 'name', name: 'customer' }, { alias: 'orders', field: 'total', name: 'total' }] })
    expect(flat.outputs.map((o) => [o.name, o.path, o.type])).toEqual([['rows', 'rows', 'array'], ['count', 'count', 'number'], ['customer', 'first.customer', 'text'], ['total', 'first.total', 'number']])
  })

  it('levels: outputs declare one; an explicit level reads there', () => {
    expect(referenceOutputsLevel([{ path: 'data[].a' }, { path: 'data[0].b' }])).toBe('data')
    expect(referenceOutputsLevel([{ path: 'a[].x' }, { path: 'b[].y' }])).toBeNull()
    expect(referenceOutputsLevel([{ path: 'name' }])).toBeNull()
    const body = { data: { result: { items: [{ id: 1 }, { id: 2 }] } } }
    expect(referenceRows(body)).toHaveLength(1)
    expect(referenceRows(body, 'data.result.items')).toEqual([{ id: 1 }, { id: 2 }])
  })
})

describe('runObject with a config', () => {
  it('flat rows, the sources still reported', async () => {
    const db = seed()
    const result = await runObject({ db, tenantId: T, sources: customerOrders, runReference: noReferences, config: { shape: 'flat', columns: [{ alias: 'customers', field: 'name', name: 'customer' }, { alias: 'orders', field: 'order_no', name: 'order' }] } })
    expect(result.shape).toBe('flat')
    expect(result.rows).toEqual([{ customer: 'Acme Corp', order: 'O-101' }, { customer: 'Acme Corp', order: 'O-100' }, { customer: 'Globex', order: 'O-102' }, { customer: 'Initech', order: null }])
    expect(result.sources.map((s) => s.alias)).toEqual(['customers', 'orders'])
  })

  it('flat without columns: every field, join key once', async () => {
    const result = await runObject({ db: seed(), tenantId: T, sources: customerOrders, runReference: noReferences, config: { shape: 'flat' } })
    expect(Object.keys(result.rows[0])).toEqual(['id', 'customer_id', 'name', 'created_at', 'orders_id', 'order_no', 'total', 'orders_created_at'])
  })

  it('a reference source at its chosen level', async () => {
    const runReference = async () => ({ status: 200, data: { meta: {}, data: { result: { items: [{ account_id: 'C-1', tier: 'gold' }] } } } })
    const sources = [{ sourceType: 'reference', referenceId: 'ref-crm', alias: 'crm', isPrimary: true }]
    const guessed = await runObject({ db: seed(), tenantId: T, sources, runReference })
    expect(guessed.rows).toHaveLength(1)
    expect((guessed.rows[0] as any).crm.tier).toBeUndefined()
    const leveled = await runObject({ db: seed(), tenantId: T, sources, runReference, config: { levels: { crm: 'data.result.items' } } })
    expect((leveled.rows[0] as any).crm).toEqual({ account_id: 'C-1', tier: 'gold' })
  })
})

describe('service: shape, columns and levels', () => {
  it('create without shape stays nested (config { version: 2 }); flat stores columns and builds flat outputs', async () => {
    const db = seed()
    const nested = await objects.createObject(ctx(db), { name: 'Nested', sources: customerOrders })
    expect(db.tables.integration_objects.find((o: any) => o.id === nested.object.id)!.config).toEqual({ version: 2 })
    const flat = await objects.createObject(ctx(db), { name: 'Flat', sources: customerOrders, shape: 'flat', columns: [{ alias: 'customers', field: 'name', name: 'customer' }] })
    expect(db.tables.integration_objects.find((o: any) => o.id === flat.object.id)!.config).toEqual({ version: 2, shape: 'flat', columns: [{ alias: 'customers', field: 'name', name: 'customer' }] })
    const ref = db.tables.integration_references.find((r: any) => r.id === flat.generated_reference.id)!
    expect(ref.outputs.map((o: any) => o.path)).toEqual(['rows', 'count', 'first.customer'])
    const tested = await objects.testObject(ctx(db), flat.object.id, {})
    expect(tested.rows[0]).toEqual({ customer: 'Acme Corp' })
  })

  it('update switches shape deliberately (outputs rebuilt, same reference id); omitted keeps it', async () => {
    const db = seed()
    const created = await objects.createObject(ctx(db), { name: 'Orders', sources: customerOrders })
    const flat = await objects.updateObject(ctx(db), created.object.id, { shape: 'flat' })
    expect(flat.changed).toBe(true)
    expect(flat.config).toEqual({ version: 2, shape: 'flat' })
    const own = db.tables.integration_references.find((r: any) => r.id === created.generated_reference.id)!
    expect(own.outputs.map((o: any) => o.path)).toContain('first.order_no')
    expect((await objects.updateObject(ctx(db), created.object.id, { name: 'Orders' })).changed).toBe(false)
    const back = await objects.updateObject(ctx(db), created.object.id, { shape: 'nested' })
    expect(back.config).toEqual({ version: 2, shape: 'nested' })
  })

  it('rejects bad columns; test a draft shape without saving', async () => {
    const db = seed()
    await expect(objects.createObject(ctx(db), { name: 'x', sources: customerOrders, shape: 'flat', columns: [{ alias: 'zzz', field: 'a', name: 'a' }] }))
      .rejects.toMatchObject({ status: 400 })
    const created = await objects.createObject(ctx(db), { name: 'Draft', sources: customerOrders })
    const draft = await objects.testObject(ctx(db), created.object.id, { shape: 'flat', columns: [{ alias: 'orders', field: 'total', name: 'total' }] })
    expect(draft.rows[0]).toEqual({ total: 99.5 })
    expect(db.tables.integration_objects.find((o: any) => o.id === created.object.id)!.config).toEqual({ version: 2 })
  })

  it('REST bodies accept shape / columns / levels (additive)', () => {
    expect(objectCreateBody.parse({ name: 'x', sources: [{ alias: 'a', source_type: 'table', table_id: 't', is_primary: true }], shape: 'flat', columns: [{ alias: 'a', field: 'b' }], levels: { r: 'data.items' } })).toMatchObject({ shape: 'flat' })
    expect(objectUpdateBody.parse({ name: 'x' })).toEqual({ name: 'x' })
    expect(() => objectCreateBody.parse({ name: 'x', sources: [{ alias: 'a' }], shape: 'wide' })).toThrow()
  })
})

describe('builder helpers', () => {
  it('aliases from names; join suggestions', async () => {
    const { aliasFromName, suggestJoinFields } = await import('@/lib/objects/model')
    expect(aliasFromName('Customer Orders', [])).toBe('customer_orders')
    expect(aliasFromName('Customers', ['customers'])).toBe('customers_2')
    expect(aliasFromName('2026 sales', [])).toBe('s_2026_sales')
    const f = (...keys: string[]) => keys.map((key) => ({ key, label: key, type: 'string' }))
    expect(suggestJoinFields(f('id', 'order_no', 'customer_id'), f('id', 'customer_id', 'name'), 'customers')).toEqual({ local: 'customer_id', foreign: 'customer_id' })
    expect(suggestJoinFields(f('id', 'customer_id'), f('id', 'name'), 'customers')).toEqual({ local: 'customer_id', foreign: 'id' })
    expect(suggestJoinFields(f('id', 'total'), f('id', 'order_id'), 'lines', 'orders')).toEqual({ local: 'id', foreign: 'order_id' })
    expect(suggestJoinFields(f('id'), f('id'), 'x')).toBeNull()
  })
})

describe('declared output levels: R2 objects only (legacy objects keep the guess)', () => {
  // ref-crm declares data[].account_id / data[].tier → level "data"; the guess tries "rows" first.
  const body = { rows: [{ rel: 'self' }], data: [{ account_id: 'C-1', tier: 'gold' }] }
  const sources = [{ sourceType: 'reference', referenceId: 'ref-crm', alias: 'crm', isPrimary: true }]
  const runReference = async () => ({ status: 200, data: body })
  it('a legacy object (no version, no levels) keeps the old guess', async () => {
    const legacy = await runObject({ db: seed(), tenantId: T, sources, runReference, config: {} })
    expect(legacy.rows).toEqual([{ crm: { rel: 'self' } }])
  })
  it('an R2 object (version 2) or one with levels reads the declared level', async () => {
    const r2 = await runObject({ db: seed(), tenantId: T, sources, runReference, config: { version: 2 } })
    expect(r2.rows).toEqual([{ crm: { account_id: 'C-1', tier: 'gold' } }])
    const withLevels = await runObject({ db: seed(), tenantId: T, sources, runReference, config: { levels: { other: 'x' } } })
    expect(withLevels.rows).toEqual([{ crm: { account_id: 'C-1', tier: 'gold' } }])
  })
  it('a saved legacy object stays legacy on a rename, and becomes R2 when saved with shape', async () => {
    const db = seed()
    const created = await objects.createObject(ctx(db), { name: 'CRM', sources })
    const row = db.tables.integration_objects.find((o: any) => o.id === created.object.id)!
    row.config = {}
    await objects.updateObject(ctx(db), created.object.id, { name: 'CRM 2' })
    expect(row.config).toEqual({})
    await objects.updateObject(ctx(db), created.object.id, { shape: 'nested' })
    expect(db.tables.integration_objects.find((o: any) => o.id === created.object.id)!.config).toEqual({ version: 2, shape: 'nested' })
  })
})

describe('builder payloads (smoke-test fixes)', () => {
  it('null columns / levels (the builder sends them) are no config issue', async () => {
    const { objectConfigIssues, referenceRowFields } = await import('@/lib/objects/model')
    expect(objectConfigIssues({ shape: 'flat', columns: null, levels: null }, [{ alias: 'a', sourceType: 'table' }])).toEqual([])
    // A custom list reference keeping paging fields: total_count is not a row field.
    expect(referenceRowFields([{ name: 'id', path: 'rows[].id' }, { name: 'total_count', path: 'total_count' }]).map((f) => f.key)).toEqual(['id'])
    expect(referenceRowFields([{ name: 'name', path: 'name' }]).map((f) => f.key)).toEqual(['name'])
  })
})
