/**
 * Concurrent updates of ONE data-table row through the three writers the
 * final reliability review listed after it fixed the engine, the row API and
 * the reference executor (data-table-row-merge-db): the OData PATCH endpoint,
 * the agents' update_data_rows tool and the legacy row server action (row
 * detail drawer). Each read the row's cells, merged in memory and wrote the
 * whole value back, so writers changing different columns at the same moment
 * undid each other (no error). They now use lib/data-table-row-merge.
 *
 * Runs only when EVENT_STREAM_DB_URL is set, with DB_PROVIDER=postgres and
 * DATABASE_URL (the clients below are served by pg-query). Rows are committed
 * and deleted afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import { NextRequest } from 'next/server'
import { activeDbProvider, getServiceDb } from '@/lib/providers/db'

const TENANT = '0a4f0000-0000-4000-8000-0000000000b7'
const USER = '0a4f0000-0000-4000-8000-0000000000b8'
const WRITERS = 12

const serviceDb = () => getServiceDb()

// OData: a valid key for TENANT that may manage rows (the key lookup itself
// is covered elsewhere; this is about the write).
vi.mock('@/lib/api-auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-auth')>()
  return {
    ...actual,
    validateApiKey: vi.fn(async () => ({
      success: true, tenantId: TENANT, supabase: serviceDb(), permissions: ['data.view', 'data.manage_rows'],
      scopes: { workflow_ids: [], table_ids: [] }, keyType: 'tenant', authKind: 'api_key', keyId: 'k', actingUserId: null, createdBy: null,
    })),
  }
})
// Server action: the signed-in user's cookie client and checks.
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => serviceDb()), getCachedUser: vi.fn(async () => ({ id: USER })) }))
vi.mock('@/lib/permissions-server', () => ({ requirePermission: vi.fn(async () => undefined), getUserPermissions: vi.fn(async () => new Set(['data.manage_rows'])) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { PATCH as odataPatch } from '@/app/api/odata/[[...segments]]/route'
import { runDataTool } from '@/lib/agents/tools/data'
import { updateRow as updateRowAction } from '@/app/actions/data-store'
import type { AgentToolRuntime } from '@/lib/agents/tools/runtime'

/* eslint-disable @typescript-eslint/no-explicit-any -- free-form rows */

async function cleanup(db: Client) {
  for (const t of ['workflow_queue', 'custom_table_row_changes', 'custom_table_rows', 'custom_tables']) {
    await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
  }
  await db.query('DELETE FROM public.users WHERE id = $1', [USER]).catch(() => undefined)
  await db.query('DELETE FROM public.tenants WHERE id = $1', [TENANT])
}

describe.skipIf(!process.env.EVENT_STREAM_DB_URL || !process.env.DATABASE_URL || activeDbProvider() !== 'postgres')('concurrent row updates: OData, agent data tool, row server action (real database)', () => {
  const db = new Client({ connectionString: process.env.EVENT_STREAM_DB_URL })
  let tableId: string
  const columns = Array.from({ length: WRITERS }, (_, i) => ({ key: `c${i}`, name: `C${i}`, type: 'text' }))
  const allKeys = ['keep', 'tag', ...columns.map((c) => c.key)].sort()

  async function newRow(tag: string): Promise<string> {
    const { rows: [row] } = await db.query(
      `INSERT INTO public.custom_table_rows (table_id, tenant_id, data) VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [tableId, TENANT, JSON.stringify({ keep: 'me', tag })],
    )
    return row.id
  }
  const dataOf = async (rowId: string) =>
    (await db.query('SELECT data FROM public.custom_table_rows WHERE id = $1', [rowId])).rows[0].data as Record<string, unknown>

  beforeAll(async () => {
    await db.connect()
    await cleanup(db)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'row merge sites', 'row-merge-sites')`, [TENANT])
    await db.query(`INSERT INTO public.users (id, tenant_id, current_tenant_id, email, display_name) VALUES ($1, $2, $2, 'sites@row-merge.test', 'sites')`, [USER, TENANT])
    const { rows: [table] } = await db.query(
      `INSERT INTO public.custom_tables (tenant_id, name, slug, columns) VALUES ($1, 'Merge sites', 'merge-sites', $2::jsonb) RETURNING id`,
      [TENANT, JSON.stringify([{ key: 'keep', name: 'Keep', type: 'text' }, { key: 'tag', name: 'Tag', type: 'text' }, ...columns])],
    )
    tableId = table.id
  }, 60_000)
  afterAll(async () => {
    await cleanup(db)
    await db.end()
  }, 60_000)

  it('OData PATCHes of different properties at the same moment keep every property', async () => {
    const rowId = await newRow('odata')
    const statuses = await Promise.all(columns.map(async (c, i) => {
      const url = `http://localhost/api/odata/merge_sites('${rowId}')`
      const request = new NextRequest(url, { method: 'PATCH', body: JSON.stringify({ [c.key]: `v${i}` }), headers: { 'content-type': 'application/json' } })
      const response = await odataPatch(request, { params: Promise.resolve({ segments: [`merge_sites('${rowId}')`] }) })
      return response.status
    }))
    expect(statuses).toEqual(Array(WRITERS).fill(200))
    const data = await dataOf(rowId)
    expect(Object.keys(data).sort()).toEqual(allKeys)
    columns.forEach((c, i) => expect(data[c.key]).toBe(`v${i}`))
  }, 120_000)

  it('OData: a row key that is not a row id is still 404', async () => {
    const request = new NextRequest(`http://localhost/api/odata/merge_sites('nope')`, { method: 'PATCH', body: '{}', headers: { 'content-type': 'application/json' } })
    const response = await odataPatch(request, { params: Promise.resolve({ segments: [`merge_sites('nope')`] }) })
    expect(response.status).toBe(404)
  })

  it("agents' update_data_rows calls at the same moment keep every column", async () => {
    const rowId = await newRow('agent')
    const runtime: AgentToolRuntime = {
      tenantId: TENANT, agentId: 'a', actingUserId: null,
      outputConfig: { data_access: { mode: 'all', grants: [] } } as any,
      db: serviceDb, permissions: async () => null, allowedHosts: [], generatedFiles: [],
    }
    const results = await Promise.all(columns.map((c, i) => runDataTool(runtime, 'update_data_rows', {
      table_name: 'Merge sites', filter_column: 'tag', filter_value: 'agent', updates: { [c.key]: `v${i}` },
    })))
    expect(results.map((r) => r.updated)).toEqual(Array(WRITERS).fill(1))
    const data = await dataOf(rowId)
    expect(Object.keys(data).sort()).toEqual(allKeys)
  }, 120_000)

  it('row server action saves at the same moment keep every column (each sends the cells it changed)', async () => {
    const rowId = await newRow('action')
    await Promise.all(columns.map((c, i) => updateRowAction(rowId, { [c.key]: `v${i}` })))
    const data = await dataOf(rowId)
    expect(Object.keys(data).sort()).toEqual(allKeys)
    const { rows: [row] } = await db.query('SELECT updated_by FROM public.custom_table_rows WHERE id = $1', [rowId])
    expect(row.updated_by).toBe(USER)
  }, 120_000)
})
