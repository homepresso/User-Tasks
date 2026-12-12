/**
 * A report's Refresh (POST /api/v1/reports/preview?fresh=1, the viewer's
 * header button and each widget's ⋮ → Refresh):
 *  - every refresh runs the report again (nothing between the request and
 *    the report engine caches an answer) and the response is never stored;
 *  - permissions are unchanged: the same session permissions and object
 *    grants reach the engine, and a signed-out caller is still refused.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- loose mocks */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

const state = { user: { id: 'u-1' } as { id: string } | null, perms: new Set(['reports.view', 'tasks.view_own']) }
const profile = { current_tenant_id: 't-1', tenant_id: 't-1', timezone: null }
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: profile, error: null }) }) }) }),
    rpc: async (name: string) => ({ data: name === 'get_current_tenant_id' ? profile.current_tenant_id : null, error: null }),
  }),
  getCachedUser: async () => state.user,
}))
vi.mock('@/lib/api-auth', () => ({ validateApiKey: async () => ({ success: false }), requireApiPermission: () => null }))
vi.mock('@/lib/permissions-server', () => ({ getUserPermissions: async () => state.perms }))
const access = { deniedTableIds: new Set(['restricted-table']), deniedIntegrationIds: new Set() }
vi.mock('@/lib/report-object-access', () => ({ reportSourceAccess: async () => access, sessionReportContext: (x: unknown) => x }))
let runs = 0
const preview = vi.fn(async () => ({ data: [{ n: ++runs }], total: 1, available_columns: [], joins: [] }))
vi.mock('@/lib/mcp/tools/reports', () => ({ executeReportPreview: (...a: any[]) => (preview as any)(...a) }))
const charts = vi.fn(async (_s: any, _t: string, c: any) => c.charts.map((x: any) => ({ id: x.id, value: runs })))
vi.mock('@/lib/report-charts-server', () => ({ executeReportCharts: (...a: any[]) => (charts as any)(...a) }))

import { POST } from '@/app/api/v1/reports/preview/route'

const config = { data_source: 'tasks', columns: ['status'], charts: [{ id: 'open', title: 'Open', type: 'number', measure: { fn: 'count' } }] }
const post = (fresh: boolean, body: unknown = config) => POST(new NextRequest(`https://app.test/api/v1/reports/preview?timezone=UTC${fresh ? '&fresh=1' : ''}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}))

beforeEach(() => {
  runs = 0
  preview.mockClear()
  charts.mockClear()
  state.user = { id: 'u-1' }
  state.perms = new Set(['reports.view', 'tasks.view_own'])
})

describe('report refresh', () => {
  it('runs the report again on every refresh and is never stored', async () => {
    const a = await post(true)
    const b = await post(true)
    expect(preview).toHaveBeenCalledTimes(2)
    expect(charts).toHaveBeenCalledTimes(2)
    const [ja, jb] = [await a.json(), await b.json()]
    expect(ja.data[0].n).not.toBe(jb.data[0].n)
    expect(ja).toMatchObject({ fresh: true })
    expect(typeof ja.generated_at).toBe('string')
    for (const res of [a, b, await post(false)]) expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('a widget refresh runs just that chart', async () => {
    await post(true, { ...config, charts: [config.charts[0]], row_limit: 1 })
    expect(charts.mock.calls[0][2].charts.map((c: any) => c.id)).toEqual(['open'])
  })

  it('keeps the permissions and object grants of a normal run', async () => {
    await post(false)
    await post(true)
    const [normal, fresh] = preview.mock.calls as any[]
    expect(fresh[1]).toBe(normal[1]) // tenant
    expect(new Set(fresh[4])).toEqual(new Set(normal[4]))
    expect(new Set(fresh[4])).toEqual(state.perms)
    expect(fresh[5].access).toBe(access)
    expect(fresh[5].actorId).toBe('u-1')
  })

  it('still refuses a signed-out caller', async () => {
    state.user = null
    const res = await post(true)
    expect(res.status).toBe(401)
    expect(preview).not.toHaveBeenCalled()
  })
})
