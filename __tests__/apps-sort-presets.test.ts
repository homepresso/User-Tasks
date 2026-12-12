import { describe, expect, it } from 'vitest'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { presetSort, sortByKeys } from '@/lib/apps/sort-presets'

const presets = { sort_filter: 'sort', sort_presets: [
  { value: 'views', label: 'Most viewed', sort: [{ field: 'views', dir: 'desc' as const }] },
  { value: 'unbooked', label: 'Seen but never booked', sort: [{ field: 'seats', dir: 'asc' as const }, { field: 'views', dir: 'desc' as const }] },
  { value: 'recent', sort: [{ field: 'last', dir: 'desc' as const, nulls: 'last' as const }] },
] }
const rows = [{ id: 'a', views: 5, seats: 2, last: '2026-11-01' }, { id: 'b', views: 20, seats: 0, last: null }, { id: 'c', views: 9, seats: 0, last: '2026-12-01' }, { id: 'd', views: 9, seats: '1', last: '' }]

describe('sort presets', () => {
  it('schema on data_grid and card_view', () => {
    expect(WIDGET_CONFIG_SCHEMAS.data_grid.parse(presets).sort_presets).toHaveLength(3)
    expect(WIDGET_CONFIG_SCHEMAS.card_view.parse(presets).sort_filter).toBe('sort')
    expect(WIDGET_CONFIG_SCHEMAS.data_grid.safeParse({ sort_presets: [{ value: 'x', sort: [] }] }).success).toBe(false)
  })
  it('the filter picks the preset (else the first)', () => {
    expect(presetSort(presets, { sort: 'unbooked' })?.length).toBe(2)
    expect(presetSort(presets, {})?.[0].field).toBe('views')
    expect(presetSort({}, { sort: 'x' })).toBeNull()
  })
  it('compound keys, numbers as numbers, nulls last, stable', () => {
    expect(sortByKeys(rows, presetSort(presets, { sort: 'unbooked' })!).map((r) => r.id)).toEqual(['b', 'c', 'd', 'a'])
    expect(sortByKeys(rows, presetSort(presets, { sort: 'recent' })!).map((r) => r.id)).toEqual(['c', 'a', 'b', 'd'])
    expect(sortByKeys(rows, [{ field: 'last', nulls: 'first' }]).map((r) => r.id)).toEqual(['b', 'd', 'a', 'c'])
  })
})
