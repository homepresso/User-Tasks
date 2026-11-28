import { describe, expect, it } from 'vitest'

import { createMcpServer, type McpContext } from '@/lib/mcp/server'

/**
 * data_rows_search without table_id runs on the MCP's SERVICE-ROLE client
 * (no RLS). It must only ever return rows of the credential's workspace:
 * public.search_custom_table_rows has no workspace predicate (it relies on
 * RLS), so called with the service role it searched every workspace.
 *
 * The mock behaves like the service role: search_custom_table_rows returns
 * matching rows of every tenant; search_custom_table_rows_in_tenant honours
 * p_tenant_id; table reads honour .eq('tenant_id', …).
 */

const ROWS = [
  { id: 'r-own', table_id: 'tbl-own', tenant_id: 't1', data: { name: 'Invoice ACME 1' }, table_name: 'Own invoices' },
  { id: 'r-foreign', table_id: 'tbl-foreign', tenant_id: 't2', data: { name: 'Invoice ACME secret' }, table_name: 'Other workspace' },
]

function serviceRoleMock(options: { inTenantMissing?: boolean } = {}) {
  const calls: Array<{ fn: string; args: any }> = []
  const matches = (q: string) => ROWS.filter((r) => JSON.stringify(r.data).toLowerCase().includes(q.toLowerCase()))
  const strip = (r: any) => ({ id: r.id, table_id: r.table_id, data: r.data, table_name: r.table_name })
  return {
    calls,
    rpc: async (fn: string, args: any) => {
      calls.push({ fn, args })
      if (fn === 'search_custom_table_rows') return { data: matches(args.q).map(strip), error: null }
      if (fn === 'search_custom_table_rows_in_tenant') {
        if (options.inTenantMissing) return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }
        return { data: matches(args.q).filter((r) => r.tenant_id === args.p_tenant_id).map(strip), error: null }
      }
      return { data: null, error: { code: 'PGRST202', message: `unknown rpc ${fn}` } }
    },
    from: (table: string) => {
      const filters: Record<string, unknown> = {}
      const builder: any = {
        select() { return builder },
        eq(col: string, value: unknown) { filters[col] = value; return builder },
        in() { return builder },
        order() { return builder },
        limit() { return builder },
        then(resolve: any) {
          const rows = table === 'custom_table_rows'
            ? ROWS.filter((r) => filters.tenant_id === undefined || r.tenant_id === filters.tenant_id).map((r) => ({ ...r, table: { name: r.table_name } }))
            : []
          resolve({ data: rows, error: null })
        },
      }
      return builder
    },
  }
}

function ctxFor(supabase: any): McpContext {
  return {
    tenantId: 't1',
    supabase,
    actingUserId: 'u1',
    keyType: 'user',
    permissions: ['data.view'],
    scopes: { workflow_ids: [], table_ids: [] },
  } as unknown as McpContext
}

async function search(supabase: any) {
  const server = createMcpServer(ctxFor(supabase))
  const result: any = await server.callTool('data_rows_search', { query: 'acme' })
  expect(result.isError).toBeFalsy()
  return JSON.parse(result.content[0].text) as { results: Array<{ row_id: string }> }
}

describe('MCP data_rows_search stays inside the workspace', () => {
  it('never returns another workspace\'s rows', async () => {
    const supabase = serviceRoleMock()
    const body = await search(supabase)
    const ids = body.results.map((r) => r.row_id)
    expect(ids).toContain('r-own')
    expect(ids).not.toContain('r-foreign')
    expect(supabase.calls.map((c) => c.fn)).not.toContain('search_custom_table_rows')
    expect(supabase.calls.find((c) => c.fn === 'search_custom_table_rows_in_tenant')?.args.p_tenant_id).toBe('t1')
  })

  it('falls back to a workspace-filtered scan before the migration is applied', async () => {
    const supabase = serviceRoleMock({ inTenantMissing: true })
    const body = await search(supabase)
    expect(body.results.map((r) => r.row_id)).toEqual(['r-own'])
  })
})
