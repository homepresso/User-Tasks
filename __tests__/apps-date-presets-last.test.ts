/** last_month / last_year presets (calendar periods) and the custom range option on date range filters. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DATE_PRESET_LABELS, resolveDateRange } from '@/lib/apps/widgets'
import { pageFilterSchema } from '@/lib/apps/schema'
import { CustomRangeFields, DateRangePill, defaultCustomRange } from '@/components/apps/filter-bar'

const now = new Date('2026-03-15T12:00:00Z')

describe('calendar presets', () => {
  it('last_month and last_year are the previous calendar periods', () => {
    expect(resolveDateRange({ preset: 'last_month' }, now)).toEqual({ from: new Date('2026-02-01T00:00:00Z'), to: new Date('2026-03-01T00:00:00Z') })
    expect(resolveDateRange({ preset: 'last_month' }, new Date('2026-01-10T00:00:00Z'))).toEqual({ from: new Date('2025-12-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') })
    expect(resolveDateRange({ preset: 'last_year' }, now)).toEqual({ from: new Date('2025-01-01T00:00:00Z'), to: new Date('2026-01-01T00:00:00Z') })
    expect(DATE_PRESET_LABELS.last_month).toBe('Last month')
  })
  it('a filter takes the presets and custom_range', () => {
    const f = pageFilterSchema.parse({ id: 'period', kind: 'date_range', label: 'Period', presets: ['7d', '30d', 'this_month', 'last_month', 'this_year', 'all'], display: 'segmented', custom_range: true })
    expect(f.custom_range).toBe(true)
  })
  it('custom range: from / to dates; the dropdown offers it', () => {
    expect(defaultCustomRange(now)).toEqual({ from: '2026-02-14', to: '2026-03-15' })
    const html = renderToStaticMarkup(createElement(CustomRangeFields, { label: 'Period', value: { from: '2026-02-01', to: '2026-02-28' }, onChange: () => {} }))
    expect(html).toMatch(/type="date"[^>]*aria-label="Period: from"[^>]*value="2026-02-01"/)
    expect(html).toMatch(/aria-label="Period: to"/)
    const pill = renderToStaticMarkup(createElement(DateRangePill, { label: 'Period', value: { from: '2026-02-01', to: '2026-02-28' }, onChange: () => {}, customRange: true }))
    expect(pill).toMatch(/data-custom-range/)
  })
})
