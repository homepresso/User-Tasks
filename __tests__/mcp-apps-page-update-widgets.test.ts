import { beforeEach, describe, expect, it, vi } from 'vitest'

const { getPage, updatePage } = vi.hoisted(() => ({ getPage: vi.fn(), updatePage: vi.fn() }))
vi.mock('@/lib/services/apps', async (orig) => ({ ...(await orig<object>()), getPage, updatePage }))

import { createMcpServer } from '@/lib/mcp/server'

const server = createMcpServer({ tenantId: 't1', supabase: {}, actingUserId: 'u1', keyType: 'tenant', permissions: ['apps.manage'], scopes: { workflow_ids: [], table_ids: [] } } as never)
const call = (args: Record<string, unknown>) => server.getHandler('apps_page_update')!(args)

describe('apps_page_update widgets shorthand (GAPS 60)', () => {
  beforeEach(() => {
    getPage.mockReset(); updatePage.mockReset()
    getPage.mockResolvedValue({ id: 'p1', layout: { widgets: [{ id: 'old', type: 'text' }], rules: [{ id: 'r1' }], params: [{ name: 'user' }] } })
    updatePage.mockImplementation(async (_ctx, _a, _p, input) => ({ id: 'p1', ...input }))
  })

  it('replaces layout.widgets and keeps the page\'s rules and params', async () => {
    const widgets = [{ id: 'new', type: 'text', w: 12, h: 2, config: {} }]
    const r = await call({ app_id: 'a1', page_id: 'p1', widgets, title: 'Users' })
    expect(r.isError).toBeFalsy()
    expect(updatePage).toHaveBeenCalledWith(expect.anything(), 'a1', 'p1', { title: 'Users', layout: { widgets, rules: [{ id: 'r1' }], params: [{ name: 'user' }] } })
  })

  it('layout alone is passed through unchanged (replaced as a whole)', async () => {
    const layout = { widgets: [] }
    await call({ app_id: 'a1', page_id: 'p1', layout })
    expect(getPage).not.toHaveBeenCalled()
    expect(updatePage).toHaveBeenCalledWith(expect.anything(), 'a1', 'p1', { layout })
  })

  it('refuses layout and widgets together', async () => {
    const r = await call({ app_id: 'a1', page_id: 'p1', layout: { widgets: [] }, widgets: [] })
    expect(r.isError).toBe(true)
    expect(updatePage).not.toHaveBeenCalled()
  })
})
