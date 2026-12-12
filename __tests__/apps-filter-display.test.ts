import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { pageFilterSchema, dateRangeValueSchema } from '@/lib/apps/schema'
import { datePresetLabel, decodeFilterValue, resolveDateRange } from '@/lib/apps/widgets'
import { FilterChipGroup, FilterSegmented } from '@/components/apps/filter-bar'

describe('filter display', () => {
  it('schema: display, all_label, date presets', () => {
    expect(pageFilterSchema.parse({ id: 'kind', kind: 'text', label: 'Kind', options: ['a', 'b'], display: 'chips', all_label: 'Everything' }).display).toBe('chips')
    expect(pageFilterSchema.parse({ id: 'weeks', kind: 'date_range', label: 'Bookings', presets: ['8w', '12w', '26w'], default: { preset: '12w' }, display: 'segmented' }).presets).toEqual(['8w', '12w', '26w'])
    expect(pageFilterSchema.safeParse({ id: 'w', kind: 'date_range', label: 'W', presets: ['0w'] }).success).toBe(false)
    expect(dateRangeValueSchema.safeParse({ preset: '12x' }).success).toBe(false)
    expect(dateRangeValueSchema.safeParse({ preset: '30d' }).success).toBe(true)
  })
  it('relative presets resolve, decode from the URL and have labels', () => {
    const now = new Date('2026-12-03T00:00:00Z')
    expect(resolveDateRange({ preset: '12w' }, now).from?.toISOString()).toBe('2026-09-10T00:00:00.000Z')
    expect(resolveDateRange({ preset: '6m' }, now).from?.toISOString()).toBe('2026-06-03T00:00:00.000Z')
    expect(resolveDateRange({ preset: '30d' }, now).from?.toISOString()).toBe('2026-11-03T00:00:00.000Z')
    expect(decodeFilterValue('date_range', '8w')).toEqual({ preset: '8w' })
    expect(datePresetLabel('12w')).toBe('Last 12 weeks')
    expect(datePresetLabel('1m')).toBe('Last month')
    expect(datePresetLabel('30d')).toBe('Last 30 days')
  })
  it('chips with an All chip (single) and a segmented control', () => {
    const chips = renderToStaticMarkup(createElement(FilterChipGroup, { label: 'Kind', options: ['booking', 'payout'], value: [], onChange: () => {}, single: true, allLabel: 'Everything', labels: { booking: 'Bookings' } }))
    expect(chips).toContain('data-chip-all')
    expect(chips).toContain('Everything')
    expect(chips).toContain('Bookings')
    const seg = renderToStaticMarkup(createElement(FilterSegmented, { label: 'Weeks', options: ['8w', '12w'], value: '12w', onChange: () => {}, allLabel: null }))
    expect(seg).toContain('aria-checked="true" data-segment="12w"'.split(' ')[0])
    expect(seg).toContain('data-segment="8w"')
  })
})
