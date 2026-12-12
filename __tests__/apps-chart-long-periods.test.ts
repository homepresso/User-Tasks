/** Charts over long periods: up to 60 groups, and a reference read keeps up to its row limit (max_rows, within the workspace ceiling). */
import { describe, expect, it } from 'vitest'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { REFERENCE_ROW_CAP, REFERENCE_ROW_CAP_MAX, rowCapOf } from '@/lib/services/app-reference-source'
import { TIME_BUCKET_CAP, groupFacts, timeBucketCount, timeKey } from '@/lib/services/app-widgets'

describe('long-period charts', () => {
  it('max_groups up to 60; max_rows up to the largest ceiling (200,000)', () => {
    expect(WIDGET_CONFIG_SCHEMAS.chart.safeParse({ max_groups: 60 }).success).toBe(true)
    expect(WIDGET_CONFIG_SCHEMAS.chart.safeParse({ max_groups: 61 }).success).toBe(false)
    expect(WIDGET_CONFIG_SCHEMAS.chart.safeParse({ source: 'reference', max_rows: 5001 }).success).toBe(true)
    expect(WIDGET_CONFIG_SCHEMAS.chart.safeParse({ source: 'reference', max_rows: REFERENCE_ROW_CAP_MAX }).success).toBe(true)
    expect(WIDGET_CONFIG_SCHEMAS.chart.safeParse({ source: 'reference', max_rows: REFERENCE_ROW_CAP_MAX + 1 }).success).toBe(false)
  })
  it('the read cap: the caller’s, else max_rows (within the reference’s limit and the ceiling), else the reference’s limit, else 1,000', () => {
    expect(rowCapOf({})).toBe(REFERENCE_ROW_CAP)
    expect(rowCapOf({ max_rows: 3000 })).toBe(3000)
    expect(rowCapOf({ max_rows: 99999 })).toBe(50_000)
    expect(rowCapOf({ max_rows: 99999 }, undefined, { ceiling: 120_000 })).toBe(99999)
    expect(rowCapOf({ max_rows: 3000 }, 1)).toBe(1)
    // A custom reference's own limit: the default, and the most a widget may keep.
    expect(rowCapOf({}, undefined, { referenceLimit: 10_000 })).toBe(10_000)
    expect(rowCapOf({ max_rows: 5000 }, undefined, { referenceLimit: 10_000 })).toBe(5000)
    expect(rowCapOf({ max_rows: 20_000 }, undefined, { referenceLimit: 10_000 })).toBe(10_000)
    expect(rowCapOf({}, undefined, { referenceLimit: 1000 })).toBe(1000)
  })
  it('time charts keep up to TIME_BUCKET_CAP buckets (newest): 90 daily points all show', () => {
    const day = (n: number) => ({ at: new Date(Date.UTC(2026, 0, 1) + n * 86400000).toISOString(), status: null, workflow: null, form: null, person: null, data: {} })
    expect(groupFacts(Array.from({ length: 90 }, (_, i) => day(i)) as never, { by: 'time', interval: 'day', how: 'count', maxGroups: 24 })).toHaveLength(90)
    const many = Array.from({ length: 400 }, (_, i) => day(i))
    const pts = groupFacts(many as never, { by: 'time', interval: 'day', how: 'count', maxGroups: 24 })
    expect(pts).toHaveLength(TIME_BUCKET_CAP)
    expect(pts[pts.length - 1].key).toBe(timeKey(many[399].at, 'day'))
    expect(timeBucketCount(many as never, 'day')).toBe(400)
    const rows = Array.from({ length: 70 }, (_, i) => ({ at: new Date(Date.UTC(2026, 0, 5) + i * 7 * 86400000).toISOString(), status: null, workflow: null, form: null, person: null, data: {} }))
    expect(groupFacts(rows.slice(-26) as never, { by: 'time', interval: 'week', how: 'count', maxGroups: 24 })).toHaveLength(26)
  })
})
