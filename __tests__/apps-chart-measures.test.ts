import { describe, expect, it } from 'vitest'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { measureSeries } from '@/lib/services/app-widgets'
import { captionInputs, renderCaption } from '@/lib/apps/metric-caption'

const fact = (day: string, data: Record<string, unknown>) => ({ at: `${day}T10:00:00Z`, status: null, workflow: null, form: null, person: null, data })
const rows = [fact('2026-12-01', { web: 3, mobile: 1, total: 4 }), fact('2026-12-01', { web: 2, mobile: '2', total: 4 }), fact('2026-12-02', { web: 5, mobile: 0, total: 5 })]

describe('chart measures', () => {
  it('schema', () => {
    const c = WIDGET_CONFIG_SCHEMAS.chart.parse({ chart: 'stacked_bar', value_fields: [{ field: 'web', label: 'Web' }, { field: 'mobile' }], summary: '{{sum.total}} views', highlight_partial: true })
    expect(c.value_fields).toHaveLength(2)
    expect(Object.keys(WIDGET_CONFIG_SCHEMAS.chart.parse({}))).not.toContain('value_fields')
  })
  it('each field summed per group as a series; value = total', () => {
    const out = measureSeries(rows as never, (r) => r.at.slice(0, 10), [{ field: 'web', label: 'Web' }, { field: 'mobile', label: 'App' }], 'sum', [{ key: '2026-12-01', label: 'Dec 1' }, { key: '2026-12-02', label: 'Dec 2' }])
    expect(out.series).toEqual([{ key: 'web', label: 'Web' }, { key: 'mobile', label: 'App' }])
    expect(out.points).toEqual([{ key: '2026-12-01', label: 'Dec 1', value: 8, values: { web: 5, mobile: 3 } }, { key: '2026-12-02', label: 'Dec 2', value: 5, values: { web: 5, mobile: 0 } }])
  })
  it('summary over the charted rows', () => {
    const c = { caption: '{{sum.total}} views · {{sum.web}} web, {{count}} days' }
    expect(renderCaption(c, captionInputs(c, null, rows.map((r) => r.data)), null)?.text).toBe('13 views · 10 web, 3 days')
  })
})
