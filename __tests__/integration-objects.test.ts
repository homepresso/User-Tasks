/**
 * Composite objects (Integrations → Objects): the source model and its
 * validation (lib/objects/model), the join runtime (lib/objects/run), the
 * object's own reference through the reference executor, and the service's
 * edit / test / generate paths (lib/services/objects) on an in-memory
 * PostgREST stand-in. The same flows against the real schema and RLS:
 * integration-objects-db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/egress-guard', () => ({ assertSafeEgressUrl: async () => {}, EgressBlockedError: class extends Error {}, egressFetch: (...args: Parameters<typeof fetch>) => fetch(...args) }))
vi.mock('@/lib/integrations/attach-auth', () => ({ applyAuthHeaders: async () => {} }))

import { writeAudit } from '@/lib/audit-log'
import {
  isObjectQueryReference, itemFieldPath, objectReferenceShape, objectSourceIssues, orderObjectSources, referenceObjectFields, tableObjectFields,
} from '@/lib/objects/model'
import { joinKey, referenceRows, runObject } from '@/lib/objects/run'
import { executeReference } from '@/lib/reference-executor'
import * as objects from '@/lib/services/objects'
import { buildManifestExport } from '@/lib/portability/export'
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

describe('source model and validation', () => {
  it('accepts a primary and a joined source in either spelling', () => {
    expect(objectSourceIssues(customerOrders)).toEqual([])
    expect(objectSourceIssues([
      { source_type: 'table', table_id: CUSTOMERS, alias: 'c', is_primary: true },
      { source_type: 'table', table_id: ORDERS, alias: 'o', join_type: 'inner', join_on_local: 'customer_id', join_on_foreign: 'customer_id', join_to_alias: 'c' },
    ])).toEqual([])
  })

  it('names every problem in plain words, per source and field', () => {
    const issues = objectSourceIssues([
      { sourceType: 'table', alias: 't1', isPrimary: true },
      { sourceType: 'table', tableId: ORDERS, alias: 't2', isPrimary: false, joinType: 'left' },
    ])
    expect(issues).toEqual([
      { index: 0, field: 'source', message: 'Source "t1": choose a data table' },
      { index: 1, field: 'joinToAlias', message: 'Source "t2": choose the source it joins to' },
      { index: 1, field: 'joinOnLocal', message: 'Source "t2": choose its field to match on' },
      { index: 1, field: 'joinOnForeign', message: 'Source "t2": choose the field of "the source above" to match' },
    ])
    expect(objectSourceIssues([])[0].message).toBe('Add at least one source (a data table or a reference)')
    expect(objectSourceIssues([{ sourceType: 'table', tableId: 'x', alias: 'a' }]).map((i) => i.message)).toEqual(['Mark one source as the primary'])
    expect(objectSourceIssues([{ sourceType: 'table', tableId: 'x', alias: 'a.b', isPrimary: true }])[0]).toMatchObject({ field: 'alias' })
    expect(objectSourceIssues([
      { sourceType: 'table', tableId: 'x', alias: 'a', isPrimary: true },
      { sourceType: 'table', tableId: 'y', alias: 'a', joinToAlias: 'a', joinOnLocal: 'k', joinOnForeign: 'k' },
    ]).map((i) => i.message)).toContain('Two sources are called "a": aliases must be unique')
  })

  it('a source may only join to one above it (the primary always counts as above)', () => {
    const later = [
      { sourceType: 'table', tableId: 'x', alias: 'a', isPrimary: true },
      { sourceType: 'table', tableId: 'y', alias: 'b', joinToAlias: 'c', joinOnLocal: 'k', joinOnForeign: 'k' },
      { sourceType: 'table', tableId: 'z', alias: 'c', joinToAlias: 'a', joinOnLocal: 'k', joinOnForeign: 'k' },
    ]
    expect(objectSourceIssues(later).map((i) => i.message)).toEqual(['Source "b": it can only join to a source above it ("c" comes later)'])
    // A primary listed second still runs first.
    const primaryLast = [
      { sourceType: 'table', tableId: 'y', alias: 'b', joinToAlias: 'a', joinOnLocal: 'k', joinOnForeign: 'k' },
      { sourceType: 'table', tableId: 'x', alias: 'a', isPrimary: true },
    ]
    expect(objectSourceIssues(primaryLast)).toEqual([])
    expect(orderObjectSources(primaryLast).map((s) => s.alias)).toEqual(['a', 'b'])
    // Cross joins need no fields.
    expect(objectSourceIssues([{ sourceType: 'table', tableId: 'x', alias: 'a', isPrimary: true }, { sourceType: 'table', tableId: 'y', alias: 'b', joinType: 'cross', joinToAlias: 'a' }])).toEqual([])
  })

  it('fields: table columns by key plus id / created_at; reference outputs as item paths', () => {
    expect(tableObjectFields(customerCols).map((f) => f.key)).toEqual(['id', 'customer_id', 'name', 'created_at'])
    expect(itemFieldPath('data[].email')).toBe('email')
    expect(itemFieldPath('items[0].owner.name')).toBe('owner.name')
    expect(itemFieldPath('email')).toBe('email')
    expect(referenceObjectFields([{ name: 'Account', path: 'data[].account_id' }, { name: 'x', path: '' }]).map((f) => f.key)).toEqual(['account_id', 'x'])
  })

  it("the object's own reference: limit / offset / filter inputs, rows / count / first.* outputs, the reference sources' inputs", () => {
    const shape = objectReferenceShape('obj-1', orderObjectSources([...customerOrders, { sourceType: 'reference', referenceId: 'ref-crm', alias: 'crm', joinToAlias: 'customers', joinOnLocal: 'account_id', joinOnForeign: 'customer_id' }]), {
      tables: new Map([[CUSTOMERS, { columns: customerCols }], [ORDERS, { columns: orderCols }]]),
      references: new Map([['ref-crm', { inputs: [{ name: 'region', type: 'string' }], outputs: [{ name: 'Tier', path: 'data[].tier' }] }]]),
    })
    expect(shape.request_config).toEqual({ _executor: 'object', method: 'GET', operation: 'query', object_id: 'obj-1' })
    expect(shape.inputs.map((i) => i.name)).toEqual(['limit', 'offset', 'filter_column', 'filter_value', 'crm.region'])
    expect(shape.outputs.map((o) => o.path)).toEqual(expect.arrayContaining(['rows', 'count', 'first.customers.name', 'first.orders.total', 'first.crm.tier']))
    expect(isObjectQueryReference({ request_config: shape.request_config }, 'obj-1')).toBe(true)
    // Legacy own references (operation list, no table) count; CRUD / passthrough references don't.
    expect(isObjectQueryReference({ request_config: { _executor: 'object', operation: 'list', object_id: 'obj-1' } })).toBe(true)
    expect(isObjectQueryReference({ request_config: { _executor: 'object', operation: 'list', object_id: 'obj-1', table_id: 't' } })).toBe(false)
    expect(isObjectQueryReference({ request_config: { _executor: 'object', operation: 'reference', object_id: 'obj-1', source_reference_id: 'r' } })).toBe(false)
  })
})

describe('runObject: joins', () => {
  let db: Db
  beforeEach(() => { db = seed() })
  const run = (sources: unknown[], inputs: Record<string, unknown> = {}, runReference: any = noReferences) =>
    runObject({ db, tenantId: T, sources, inputs, runReference })
  const pairs = (rows: any[]) => rows.map((r) => `${r.customers?.name ?? '-'}:${r.orders?.order_no ?? '-'}`)

  it('left join keeps every primary row, one row per match, nested by alias', async () => {
    const result = await run(customerOrders)
    expect(result.errors).toEqual([])
    expect(pairs(result.rows)).toEqual(['Acme Corp:O-101', 'Acme Corp:O-100', 'Globex:O-102', 'Initech:-'])
    expect(result.rows[0]).toEqual({
      customers: { id: 'c1', customer_id: 'C-1', name: 'Acme Corp', created_at: '2026-01-03' },
      orders: { id: 'o2', order_no: 'O-101', customer_id: 'C-1', total: 99.5, created_at: '2026-02-02' },
    })
    // Legacy name-keyed cells read through the column's key.
    expect(result.rows[3].customers).toMatchObject({ customer_id: 'C-3', name: 'Initech' })
    expect(result.sources.map((s) => [s.alias, s.rows])).toEqual([['customers', 3], ['orders', 3]])
    expect(result.count).toBe(4)
    expect(result.truncated).toBe(false)
  })

  it('inner, right, full and cross joins', async () => {
    const withType = (joinType: string) => [customerOrders[0], { ...customerOrders[1], joinType }]
    expect(pairs((await run(withType('inner'))).rows)).toEqual(['Acme Corp:O-101', 'Acme Corp:O-100', 'Globex:O-102'])
    expect(pairs((await run(withType('right'))).rows)).toEqual(['Acme Corp:O-101', 'Acme Corp:O-100', 'Globex:O-102', '-:O-103'])
    expect(pairs((await run(withType('full'))).rows)).toEqual(['Acme Corp:O-101', 'Acme Corp:O-100', 'Globex:O-102', 'Initech:-', '-:O-103'])
    expect((await run([customerOrders[0], { sourceType: 'table', tableId: ORDERS, alias: 'orders', joinType: 'cross', joinToAlias: 'customers' }])).count).toBe(12)
  })

  it('limit / offset and filter_column apply to the primary rows', async () => {
    expect(pairs((await run(customerOrders, { limit: 1 })).rows)).toEqual(['Acme Corp:O-101', 'Acme Corp:O-100'])
    const page = await run(customerOrders, { limit: 1, offset: 1 })
    expect(pairs(page.rows)).toEqual(['Globex:O-102'])
    expect(page.warnings).toEqual(['customers: showing 1 rows from row 2; more rows match (raise limit or use offset)'])
    expect(pairs((await run(customerOrders, { filter_column: 'customer_id', filter_value: 'C-2' })).rows)).toEqual(['Globex:O-102'])
    const bad = await run(customerOrders, { filter_column: 'nope', filter_value: 'x' })
    expect(bad.errors[0]).toMatchObject({ alias: 'customers' })
    expect(bad.errors[0].message).toContain('filter_column "nope" is not a field of Customers')
  })

  it('reference sources: their result rows join like a table, with the inputs given for their alias', async () => {
    const calls: any[] = []
    const runReference = async (id: string, values: Record<string, unknown>) => {
      calls.push({ id, values })
      return { status: 200, data: { data: [{ account_id: 'C-1', tier: 'gold' }, { account_id: 'C-2', tier: 'silver' }] } }
    }
    const result = await run([
      customerOrders[0],
      { sourceType: 'reference', referenceId: 'ref-crm', alias: 'crm', joinType: 'inner', joinOnLocal: 'account_id', joinOnForeign: 'customer_id', joinToAlias: 'customers' },
    ], { crm: { region: 'EU' }, 'crm.page': 2 }, runReference)
    expect(calls).toEqual([{ id: 'ref-crm', values: { region: 'EU', page: 2 } }])
    expect(result.rows.map((r: any) => `${r.customers.name}:${r.crm.tier}`)).toEqual(['Acme Corp:gold', 'Globex:silver'])
    expect(result.sources[1]).toMatchObject({ alias: 'crm', name: 'CRM accounts', rows: 2, fields: ['account_id', 'tier'] })
  })

  it('a failing joined source is reported and joins nothing; a failing primary returns no rows', async () => {
    const failing = async () => ({ status: 503, data: null, error_message: 'Service unavailable' })
    const joined = await run([customerOrders[0], { sourceType: 'reference', referenceId: 'ref-crm', alias: 'crm', joinOnLocal: 'a', joinOnForeign: 'customer_id', joinToAlias: 'customers' }], {}, failing)
    expect(joined.errors).toEqual([{ alias: 'crm', message: 'The reference returned 503: Service unavailable' }])
    expect(joined.rows.map((r: any) => r.crm)).toEqual([null, null, null])
    const primary = await run([{ sourceType: 'reference', referenceId: 'ref-crm', alias: 'crm', isPrimary: true }], {}, failing)
    expect(primary).toMatchObject({ rows: [], count: 0, errors: [{ alias: 'crm' }] })
    const missing = await run([{ sourceType: 'table', tableId: 'tbl-gone', alias: 't', isPrimary: true }])
    expect(missing.errors[0].message).toBe('Data table not found (it may have been deleted)')
  })

  it('never reads another workspace\'s table', async () => {
    const result = await run([{ sourceType: 'table', tableId: 'tbl-b', alias: 't', isPrimary: true }])
    expect(result.errors[0].message).toContain('Data table not found')
  })

  it('helpers: join keys and reference rows', () => {
    expect(joinKey(1)).toBe(joinKey('1'))
    expect(joinKey('')).toBeNull()
    expect(joinKey(null)).toBeNull()
    expect(referenceRows([{ a: 1 }, 2])).toEqual([{ a: 1 }, { value: 2 }])
    expect(referenceRows({ data: { items: [{ a: 1 }] } })).toEqual([{ a: 1 }])
    expect(referenceRows({ accounts: [{ a: 1 }], total: 1 })).toEqual([{ a: 1 }])
    expect(referenceRows({ a: 1 })).toEqual([{ a: 1 }])
    expect(referenceRows(null)).toEqual([])
  })
})

describe('the object\'s own reference through the reference executor', () => {
  it('runs the object and returns { rows, count, first } (it used to fail: "Object reference missing _executor flag")', async () => {
    const db = seed()
    const created = await objects.createObject(ctx(db), { name: 'Customer orders', sources: customerOrders })
    const ref = db.tables.integration_references.find((r: any) => r.id === created.generated_reference.id)!
    // The memory client doesn't embed: attach the integration as PostgREST would.
    ref.integration = db.tables.integrations.find((i: any) => i.id === ref.integration_id)
    expect(ref.integration).toMatchObject({ name: '__objects__' })
    const result = await executeReference({ supabase: db as any, referenceId: ref.id, inputValues: { filter_column: 'name', filter_value: 'Acme Corp' }, expectedTenantId: T })
    expect(result.status).toBe(200)
    expect(result.data.count).toBe(2)
    expect(result.data.first).toMatchObject({ customers: { name: 'Acme Corp' }, orders: { order_no: 'O-101' } })
    expect(result.data.rows.map((r: any) => r.orders.order_no)).toEqual(['O-101', 'O-100'])
  })

  it('a reference source runs through the executor again; a passthrough runs its linked reference', async () => {
    const db = seed()
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      requests.push(String(url))
      return new Response(JSON.stringify({ data: [{ account_id: 'C-2', tier: 'silver' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const created = await objects.createObject(ctx(db), {
      name: 'Accounts',
      sources: [customerOrders[0], { sourceType: 'reference', referenceId: 'ref-crm', alias: 'crm', joinType: 'inner', joinOnLocal: 'account_id', joinOnForeign: 'customer_id', joinToAlias: 'customers' }],
    })
    const embed = () => { for (const r of db.tables.integration_references) r.integration ??= db.tables.integrations.find((i: any) => i.id === r.integration_id) }
    embed()
    const result = await executeReference({ supabase: db as any, referenceId: created.generated_reference.id, inputValues: { 'crm.region': 'EU' }, expectedTenantId: T })
    expect(requests).toEqual(['https://crm.example.com/accounts?region=EU'])
    expect(result.data.rows).toEqual([{ customers: expect.objectContaining({ name: 'Globex' }), crm: { account_id: 'C-2', tier: 'silver' } }])

    await objects.generateObjectReferences(ctx(db), created.object.id)
    embed()
    const passthrough = db.tables.integration_references.find((r: any) => r.name === 'Accounts: CRM accounts')!
    expect(passthrough.request_config).toEqual({ _executor: 'object', object_id: created.object.id, method: 'GET', operation: 'reference', source_reference_id: 'ref-crm' })
    const viaObject = await executeReference({ supabase: db as any, referenceId: passthrough.id, inputValues: { region: 'US' }, expectedTenantId: T })
    expect(requests[1]).toBe('https://crm.example.com/accounts?region=US')
    expect(viaObject.data).toEqual({ data: [{ account_id: 'C-2', tier: 'silver' }] })
  })

  it('a source error fails the call (workflows see it)', async () => {
    const db = seed()
    const created = await objects.createObject(ctx(db), { name: 'Broken', sources: customerOrders })
    db.tables.custom_tables = db.tables.custom_tables.filter((t: any) => t.id !== ORDERS)
    for (const r of db.tables.integration_references) r.integration ??= db.tables.integrations.find((i: any) => i.id === r.integration_id)
    await expect(executeReference({ supabase: db as any, referenceId: created.generated_reference.id, inputValues: {}, expectedTenantId: T }))
      .rejects.toThrow('Object source "orders": Data table not found (it may have been deleted)')
  })
})

describe('service: create, edit, test, generate', () => {
  let db: Db
  beforeEach(() => { db = seed(); vi.mocked(writeAudit).mockClear() })

  it('create stores the sources primary-first and a callable own reference', async () => {
    const created = await objects.createObject(ctx(db), { name: '  Customer orders ', description: '', sources: [customerOrders[1], customerOrders[0]] })
    expect(created.object.name).toBe('Customer orders')
    expect(db.tables.integration_object_sources.map((s: any) => [s.alias, s.sort_order, s.is_primary])).toEqual([['customers', 0, true], ['orders', 1, false]])
    const ref = db.tables.integration_references.find((r: any) => r.id === created.generated_reference.id)!
    expect(ref).toMatchObject({ name: 'Object: Customer orders', request_config: { _executor: 'object', operation: 'query', object_id: created.object.id } })
    expect(ref.inputs.map((i: any) => i.name)).toEqual(['limit', 'offset', 'filter_column', 'filter_value'])
  })

  it('create rejects invalid sources with a readable message and every issue in details', async () => {
    const error: any = await objects.createObject(ctx(db), { name: 'x', sources: [customerOrders[0], { ...customerOrders[1], joinOnForeign: undefined }] }).catch((e) => e)
    expect(error).toMatchObject({ status: 400, message: 'Source "orders": choose the field of "customers" to match' })
    expect(error.details.issues).toHaveLength(1)
    await expect(objects.createObject(ctx(db), { name: 'x', sources: [{ sourceType: 'table', tableId: 'tbl-b', alias: 'a', isPrimary: true }] }))
      .rejects.toMatchObject({ status: 400, message: 'Data table not found: tbl-b' })
    expect(db.tables.integration_objects).toHaveLength(0)
  })

  it("an object's reference cannot be another object's source", async () => {
    const first = await objects.createObject(ctx(db), { name: 'First', sources: [customerOrders[0]] })
    await expect(objects.createObject(ctx(db), { name: 'Second', sources: [{ sourceType: 'reference', referenceId: first.generated_reference.id, alias: 'r', isPrimary: true }] }))
      .rejects.toMatchObject({ status: 400, message: '"Object: First" belongs to an object: use its sources directly (objects cannot be nested)' })
  })

  it('edit: rename, describe and replace the sources; only the own reference is rebuilt, generated ones are renamed with the object', async () => {
    const created = await objects.createObject(ctx(db), { name: 'Orders view', sources: [customerOrders[0]] })
    await objects.generateObjectReferences(ctx(db), created.object.id)
    const crudBefore = db.tables.integration_references.filter((r: any) => r.request_config.table_id)
    expect(crudBefore.map((r: any) => r.name)).toContain('Orders view: List All')

    const updated = await objects.updateObject(ctx(db), created.object.id, { name: 'Customer orders', description: 'Customers with orders', sources: customerOrders })
    expect(updated).toMatchObject({ changed: true, name: 'Customer orders', description: 'Customers with orders' })
    expect(updated.sources.map((s: any) => s.alias)).toEqual(['customers', 'orders'])
    const own = db.tables.integration_references.find((r: any) => r.id === created.generated_reference.id)!
    expect(own.name).toBe('Object: Customer orders')
    expect(own.outputs.map((o: any) => o.path)).toContain('first.orders.total')
    const crudAfter = db.tables.integration_references.filter((r: any) => r.request_config.table_id)
    // Renamed with the object; their own inputs / outputs untouched (they used to be overwritten with the object's).
    expect(crudAfter.map((r: any) => r.name)).toContain('Customer orders: List All')
    expect(crudAfter.find((r: any) => r.request_config.operation === 'insert')!.outputs).toEqual([expect.objectContaining({ name: 'id' })])
    expect(vi.mocked(writeAudit)).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'update', metadata: expect.objectContaining({ kind: 'object', fields: ['name', 'description', 'sources'] }) }))

    // Sending getObject back unchanged changes nothing.
    const again = await objects.updateObject(ctx(db), created.object.id, { name: updated.name, description: updated.description, sources: updated.sources })
    expect(again.changed).toBe(false)
  })

  it('edit recreates a deleted own reference and refuses invalid sources without touching the stored ones', async () => {
    const created = await objects.createObject(ctx(db), { name: 'O', sources: customerOrders })
    db.tables.integration_references = db.tables.integration_references.filter((r: any) => r.id !== created.generated_reference.id)
    const fixed = await objects.updateObject(ctx(db), created.object.id, { description: 'Back' })
    expect(fixed.changed).toBe(true)
    expect(fixed.references.map((r: any) => r.name)).toEqual(['Object: O'])
    await expect(objects.updateObject(ctx(db), created.object.id, { sources: [customerOrders[1]] })).rejects.toMatchObject({ status: 400 })
    expect(db.tables.integration_object_sources).toHaveLength(2)
  })

  it('test runs a saved object or unsaved sources and reports rows, sources, timing', async () => {
    const created = await objects.createObject(ctx(db), { name: 'O', sources: [customerOrders[0]] })
    const saved = await objects.testObject(ctx(db, ['integrations.test']), created.object.id, { inputs: { limit: 2 } })
    expect(saved).toMatchObject({ ok: true, count: 2, errors: [], sources: [{ alias: 'customers', rows: 2 }] })
    expect(typeof saved.timing.total_ms).toBe('number')
    // The builder's draft: the edited sources, nothing saved.
    const draft = await objects.testObject(ctx(db, ['integrations.edit']), created.object.id, { sources: customerOrders })
    expect(draft.count).toBe(4)
    expect(db.tables.integration_object_sources).toHaveLength(1)
    const invalid = await objects.testObject(ctx(db), null, { sources: [customerOrders[1]] }).catch((e) => e)
    expect(invalid).toMatchObject({ status: 400, message: 'Mark one source as the primary' })
  })

  it('test needs integrations.test or integrations.edit; edit needs integrations.edit; another workspace\'s object is not found', async () => {
    const created = await objects.createObject(ctx(db), { name: 'O', sources: [customerOrders[0]] })
    await expect(objects.testObject(ctx(db, ['integrations.view']), created.object.id)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(objects.updateObject(ctx(db, ['integrations.view', 'integrations.test']), created.object.id, { name: 'x' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(objects.testObject(ctx(db, null, { tenantId: 'tenant-b' }), created.object.id)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('generate references twice refreshes the same references instead of adding copies', async () => {
    const created = await objects.createObject(ctx(db), { name: 'O', sources: [customerOrders[0]] })
    const first = await objects.generateObjectReferences(ctx(db), created.object.id)
    expect(first).toMatchObject({ created: 5, updated: 0 })
    const second = await objects.generateObjectReferences(ctx(db), created.object.id)
    expect(second).toMatchObject({ created: 0, updated: 5 })
    expect(db.tables.integration_references.filter((r: any) => r.request_config?.object_id === created.object.id)).toHaveLength(6)
  })

  it("export names the object's own reference, not a generated one that sorts first", async () => {
    const created = await objects.createObject(ctx(db), { name: 'O', sources: [customerOrders[0]] })
    await objects.generateObjectReferences(ctx(db), created.object.id)
    const integrationId = db.tables.integrations.find((i: any) => i.name === objects.OBJECTS_INTEGRATION_NAME)!.id
    const manifest = await buildManifestExport(db as any, T, { integration: [integrationId] })
    expect(manifest.objects).toEqual([expect.objectContaining({ id: created.object.id, generated_reference_id: created.generated_reference.id, generated_reference_name: 'Object: O' })])
  })
})
