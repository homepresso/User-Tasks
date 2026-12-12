/** Hidden computed / lookup columns: not visible columns, still in the row data (second lines, tones, sort, search, row actions). */
import { describe, expect, it, vi } from 'vitest'

const read = vi.hoisted(() => ({ value: null as unknown }))
vi.mock('@/lib/services/app-reference-source', async (orig) => ({ ...(await orig<object>()), readReferenceSource: vi.fn(async () => read.value) }))

import { referenceGrid } from '@/lib/services/app-reference-widgets'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'

const extra = (params: Record<string, unknown> = {}) => ({ params, filters: {}, widgetKey: 'w', preview: false }) as never

describe('hidden helper columns', () => {
  it('stay out of columns but are sent with each row, searched and sorted', async () => {
    read.value = { records: [{ id: 'a', title: 'Pottery', locationName: 'Studio', location: 'Main St' }, { id: 'b', title: 'Yoga', locationName: 'Park', location: 'Elm' }], truncated: false, name: 'Classes', cached: false, next_cursor: null }
    const c = WIDGET_CONFIG_SCHEMAS.data_grid.parse({ source: 'reference', reference_id: '0f000000-0000-4000-8000-0000000000aa', columns: ['title'], computed: [{ column: 'venue', expression: '{{locationName}} · {{location}}', hidden: true }, { column: 'shown', expression: '{{title}}!' }], formats: { title: { secondary: 'venue' } } } as never) as never
    const out = await referenceGrid({} as never, c, extra()) as any
    expect(out.columns.map((x: any) => x.key)).toEqual(['title', 'shown'])
    expect(out.grid_columns.map((x: any) => x.key)).not.toContain('venue')
    expect(out.rows[0].data.venue).toBe('Studio · Main St')
    const searched = await referenceGrid({} as never, c, extra({ q: 'elm' })) as any
    expect(searched.rows.map((r: any) => r.id)).toEqual(['b'])
    const sorted = await referenceGrid({} as never, c, extra({ sort: 'venue', dir: 'asc' })) as any
    expect(sorted.rows.map((r: any) => r.id)).toEqual(['b', 'a'])
  })
  it('listed in columns, a hidden column shows; old specs unchanged', async () => {
    const c = WIDGET_CONFIG_SCHEMAS.data_grid.parse({ source: 'reference', reference_id: '0f000000-0000-4000-8000-0000000000aa', columns: ['title', 'venue'], computed: [{ column: 'venue', expression: '{{locationName}}', hidden: true }] } as never) as never
    const out = await referenceGrid({} as never, c, extra()) as any
    expect(out.columns.map((x: any) => x.key)).toEqual(['title', 'venue'])
  })
})
