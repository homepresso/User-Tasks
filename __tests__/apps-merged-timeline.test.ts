import { describe, expect, it, vi } from 'vitest'

const reads = vi.hoisted(() => ({ byRef: {} as Record<string, unknown> }))
vi.mock('@/lib/services/app-reference-source', async (orig) => ({ ...(await orig<object>()), readReferenceSource: vi.fn(async (_ctx: unknown, c: { reference_id: string }) => reads.byRef[c.reference_id]) }))

import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { referenceConversation, rowTemplate } from '@/lib/services/app-reference-widgets'
import { widgetBindings } from '@/lib/apps/governance'

const B = '0f000000-0000-4000-8000-0000000000b1'
const T = '0f000000-0000-4000-8000-0000000000b2'
const sources = [
  { reference_id: B, label: 'Bookings', time_field: 'bookedAt', title: '{{=IF(EQ(status, "cancelled"), "Cancelled ", "Booked ")}}{{className}}', icon: 'CalendarDays', on_click: { open_page: 'booking', app: 'classes', filters: { booking: '{{item._id}}' } } },
  { reference_id: T, label: 'Tickets', time_field: 'createdAt', title: 'Opened a support ticket', icon_field: 'status', icons: { open: 'LifeBuoy' } },
]

describe('merged activity timeline', () => {
  it('schema', () => {
    expect(WIDGET_CONFIG_SCHEMAS.conversation.parse({ mode: 'timeline', sources }).sources).toHaveLength(2)
  })
  it('reads every source, maps templates and merges newest first; a failing source becomes a note', async () => {
    reads.byRef = {
      [B]: { records: [{ _id: 'b1', status: 'cancelled', className: 'Pottery', bookedAt: '2026-12-01T10:00:00Z' }, { _id: 'b2', status: 'booked', className: 'Yoga', bookedAt: '2026-11-20T10:00:00Z' }], single: null, truncated: false, name: 'B', cached: false, next_cursor: null },
      [T]: { records: [{ id: 't1', status: 'open', createdAt: '2026-11-25T10:00:00Z' }], single: null, truncated: false, name: 'T', cached: false, next_cursor: null },
    }
    const out = await referenceConversation({} as never, { mode: 'timeline', sources, limit: 20 } as never, { params: {}, filters: {}, widgetKey: 'w', preview: false } as never) as { merged: boolean; items: Array<{ title: string; icon: string | null; link?: unknown; sender: string }> }
    expect(out.merged).toBe(true)
    expect(out.items.map((i) => i.title)).toEqual(['Cancelled Pottery', 'Opened a support ticket', 'Booked Yoga'])
    expect(out.items[0].link).toEqual({ page: 'booking', app: 'classes', filters: { booking: 'b1' } })
    expect(out.items[1].icon).toBe('LifeBuoy')
    reads.byRef[T] = { type: 'empty', reason: 'No access' }
    const partial = await referenceConversation({} as never, { mode: 'timeline', sources } as never, { params: {}, filters: {}, widgetKey: 'w', preview: false } as never) as { items: unknown[]; note?: string }
    expect(partial.items).toHaveLength(2)
    expect(partial.note).toContain('Tickets: No access')
  })
  it('each source is bound for governance (optional: the widget stays)', () => {
    const objs = widgetBindings({ id: 'tl', type: 'conversation', w: 6, h: 6, config: { mode: 'timeline', sources } } as never).objects.filter((o) => o.kind === 'reference')
    expect(objs.map((o) => [o.id, o.optional])).toEqual([[B, true], [T, true]])
  })
  it('row templates', () => {
    expect(rowTemplate('{{a}} and {{item.b}}', { a: 'x', b: 'y' })).toBe('x and y')
  })
})
