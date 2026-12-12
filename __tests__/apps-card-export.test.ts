/** card_view export (config.export): every card shown, as CSV / Excel, audited; row_detail opens the drawer on click. */
import { describe, expect, it, vi } from 'vitest'

const page = vi.hoisted(() => ({ widgets: [] as any[] }))
vi.mock('@/lib/services/apps', async (orig) => ({ ...(await orig<object>()), getPresentedPage: vi.fn(async () => ({ id: 'p', layout: { widgets: page.widgets } })) }))
vi.mock('@/lib/services/app-widgets', async (orig) => ({ ...(await orig<object>()), getWidgetData: vi.fn(async (_ctx: unknown, input: any) => ({ type: 'card_view', total: 2, truncated: false, export_params: input.params, cards: [
  { id: 'g1', title: 'GC-1', subtitle: 'Ana', badge: 'Active', fields: [{ label: 'Balance', value: '$10.00' }], footer: null },
  { id: 'g2', title: '=SUM(A1)', subtitle: 'Bo', badge: 'Void', fields: [{ label: 'Balance', value: '$0.00' }], footer: null },
] })) }))
vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig<object>()), audit: vi.fn(async () => {}) }))

import { exportCardRows } from '@/lib/services/app-widget-actions'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { CARD_EXPORT_MAX } from '@/lib/services/app-card-sources'

const cfg = (patch: Record<string, unknown> = {}) => WIDGET_CONFIG_SCHEMAS.card_view.parse({ template: { title: 'code', subtitle: 'buyer', badge: 'status', fields: [{ key: 'balance', label: 'Balance', format: 'currency' }] }, export: true, ...patch } as never)
const ctx = { authKind: 'session', actorId: 'u', tenantId: 't' } as any

describe('card view export', () => {
  it('CSV of every card: id, title, subtitle, badge, fields as shown; formulas neutralised', async () => {
    page.widgets = [{ id: 'cards', type: 'card_view', title: 'Gift cards', config: cfg() }]
    const out = await exportCardRows(ctx, { app: 'a', page: 'p', widget_id: 'cards', format: 'csv' })
    const text = Buffer.from(out.base64, 'base64').toString('utf8')
    expect(text.replace(/^\uFEFF/, '').split(/\r?\n/)[0]).toBe('Id,Title,Subtitle,Badge,Balance')
    expect(text).toMatch(/g1,GC-1,Ana,Active,\$10\.00/)
    expect(text).not.toMatch(/^g2,=SUM/m)
    expect(out).toMatchObject({ filename: 'Gift cards.csv', rows: 2 })
  })
  it('refused when the widget does not offer export', async () => {
    page.widgets = [{ id: 'cards', type: 'card_view', config: cfg({ export: false }) }]
    await expect(exportCardRows(ctx, { app: 'a', page: 'p', widget_id: 'cards', format: 'csv' })).rejects.toThrow(/doesn’t offer export/)
  })
  it('limits and flags', () => {
    expect(CARD_EXPORT_MAX).toBe(5000)
    expect(cfg({ row_detail: true }).row_detail).toBe(true)
  })
})
