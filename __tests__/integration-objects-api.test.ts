/**
 * Objects over REST and MCP: POST /api/v1/objects/{id}/test and the MCP
 * objects_test tool run the object (lib/services/objects.testObject) with
 * the caller's permissions; PATCH edits it; invalid sources come back as a
 * 400 naming the source and field, with every issue in details.
 */
import { describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/api-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-auth')>()
  return { ...actual, validateApiKey: vi.fn() }
})
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import { validateApiKey, type ApiKeySuccessResult } from '@/lib/api-auth'
import { PERMISSION_KEYS } from '@/lib/permissions'
import * as objectTestRoute from '@/app/api/v1/objects/[id]/test/route'
import * as objectRoute from '@/app/api/v1/objects/[id]/route'
import * as objectsRoute from '@/app/api/v1/objects/route'
import { createMcpServer } from '@/lib/mcp/server'
import { createMemorySupabase } from './fixtures/supabase-memory'

/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */

type Memory = ReturnType<typeof createMemorySupabase>
const T = 'tenant-a'

function memory() {
  return createMemorySupabase({
    integrations: [],
    integration_references: [],
    integration_objects: [],
    integration_object_sources: [],
    custom_tables: [
      { id: 'tbl-c', tenant_id: T, name: 'Customers', columns: [{ key: 'customer_id', name: 'Customer ID' }, { key: 'name', name: 'Name' }] },
      { id: 'tbl-o', tenant_id: T, name: 'Orders', columns: [{ key: 'order_no', name: 'Order No' }, { key: 'customer_id', name: 'Customer ID' }] },
    ],
    custom_table_rows: [
      { id: 'c1', tenant_id: T, table_id: 'tbl-c', data: { customer_id: 'C-1', name: 'Acme Corp' }, created_at: '2026-01-02' },
      { id: 'c2', tenant_id: T, table_id: 'tbl-c', data: { customer_id: 'C-2', name: 'Globex' }, created_at: '2026-01-01' },
      { id: 'o1', tenant_id: T, table_id: 'tbl-o', data: { order_no: 'O-1', customer_id: 'C-1' }, created_at: '2026-02-01' },
    ],
  })
}

function authAs(db: Memory, permissions: string[] = [...PERMISSION_KEYS]) {
  vi.mocked(validateApiKey).mockResolvedValue({
    success: true, tenantId: T, keyId: 'key-1', keyType: 'tenant', createdBy: 'u1', actingUserId: null,
    scopes: { workflow_ids: [], table_ids: [] }, permissions,
    supabase: db as unknown as ApiKeySuccessResult['supabase'], authKind: 'api_key', expiresAt: null,
  })
}
function req(path: string, init?: { method?: string; body?: unknown }) {
  return new NextRequest(`https://app.test/api/v1${path}`, {
    method: init?.method ?? 'GET',
    headers: { authorization: 'Bearer ut_test', 'content-type': 'application/json' },
    body: init?.body === undefined ? undefined : JSON.stringify(init.body),
  })
}
const params = (p: Record<string, string>) => ({ params: Promise.resolve(p) })

const sources = [
  { source_type: 'table', table_id: 'tbl-c', alias: 'customers', is_primary: true },
  { source_type: 'table', table_id: 'tbl-o', alias: 'orders', join_type: 'left', join_on_local: 'customer_id', join_on_foreign: 'customer_id', join_to_alias: 'customers' },
]

async function create(db: Memory) {
  authAs(db)
  const res = await objectsRoute.POST(req('/objects', { method: 'POST', body: { name: 'Customer orders', sources } }), params({}))
  expect(res.status).toBe(201)
  return (await res.json()).data.object.id as string
}

describe('POST /api/v1/objects/{id}/test', () => {
  it('runs the object and returns rows, sources and timing', async () => {
    const db = memory()
    const id = await create(db)
    authAs(db, ['integrations.view', 'integrations.test'])
    const res = await objectTestRoute.POST(req(`/objects/${id}/test`, { method: 'POST', body: { inputs: { limit: 10 } } }), params({ id }))
    const json = await res.json()
    expect(res.status, JSON.stringify(json)).toBe(200)
    expect(json.data).toMatchObject({ ok: true, count: 2, truncated: false, errors: [], warnings: [] })
    expect(json.data.rows[0]).toMatchObject({ customers: { name: 'Acme Corp' }, orders: { order_no: 'O-1' } })
    expect(json.data.rows[1]).toMatchObject({ customers: { name: 'Globex' }, orders: null })
    expect(json.data.sources.map((s: any) => [s.alias, s.rows])).toEqual([['customers', 2], ['orders', 1]])
    expect(typeof json.data.timing.total_ms).toBe('number')
  })

  it('tests replacement sources without saving them; refuses without integrations.test', async () => {
    const db = memory()
    const id = await create(db)
    authAs(db)
    const res = await objectTestRoute.POST(req(`/objects/${id}/test`, { method: 'POST', body: { sources: [sources[0]] } }), params({ id }))
    expect((await res.json()).data.sources).toHaveLength(1)
    expect(db.tables.integration_object_sources).toHaveLength(2)
    authAs(db, ['integrations.view'])
    const denied = await objectTestRoute.POST(req(`/objects/${id}/test`, { method: 'POST', body: {} }), params({ id }))
    expect(denied.status).toBe(403)
  })

  it('PATCH with an incomplete join is a 400 that names the source and field', async () => {
    const db = memory()
    const id = await create(db)
    authAs(db)
    const res = await objectRoute.PATCH(req(`/objects/${id}`, { method: 'PATCH', body: { sources: [sources[0], { ...sources[1], join_on_foreign: null }] } }), params({ id }))
    const json = await res.json()
    expect(res.status).toBe(400)
    expect(JSON.stringify(json)).toContain('Source \\"orders\\": choose the field of \\"customers\\" to match')
  })
})

describe('MCP objects_test', () => {
  it('runs the object; needs integrations.test', async () => {
    const db = memory()
    const id = await create(db)
    const server = (permissions: string[]) => createMcpServer({
      tenantId: T, supabase: db as any, actingUserId: 'user-1', keyType: 'tenant',
      scopes: { workflow_ids: [], table_ids: [] }, permissions,
    })
    const result: any = await server([...PERMISSION_KEYS]).callTool('objects_test', { object_id: id, inputs: { filter_column: 'customer_id', filter_value: 'C-2' } })
    expect(result?.isError).not.toBe(true)
    const payload = JSON.parse(result.content[0].text)
    expect(payload).toMatchObject({ ok: true, count: 1, rows: [{ customers: { name: 'Globex' }, orders: null }] })
    const denied: any = await server(['integrations.view']).callTool('objects_test', { object_id: id })
    expect(denied?.isError).toBe(true)
  })
})
