import { describe, expect, it } from 'vitest'
import { formatColumnValue } from '@/lib/apps/field-format'
import { evaluateFunction, fromLocalTime } from '@/lib/expression-functions'
import { columnFormatSchema } from '@/lib/apps/schema'

const at = '2026-12-06T01:30:00Z' // 18:30 in Denver (MST), 14:30 next day in Auckland (NZDT)

describe('per-row time zones', () => {
  it('a datetime column shows each row in its own zone with the zone name', () => {
    const f = columnFormatSchema.parse({ format: 'datetime', time_zone_field: 'timeZone' })
    const denver = formatColumnValue('start', at, f, undefined, { timeZone: 'America/Denver' })!
    const nz = formatColumnValue('start', at, f, undefined, { timeZone: 'Pacific/Auckland' })!
    expect(denver.value).toMatch(/6:30|18:30/)
    expect(denver.value).toMatch(/MST$/)
    expect(nz.value).toMatch(/2:30|14:30/)
    expect(nz.value).toMatch(/(NZDT|GMT\+13)$/)
    expect(denver.title).toContain('America/Denver')
  })
  it('falls back to time_zone when the row has no (valid) zone', () => {
    const f = columnFormatSchema.parse({ format: 'datetime', time_zone_field: 'timeZone', time_zone: 'America/Denver' })
    expect(formatColumnValue('start', at, f, undefined, { timeZone: 'Not/AZone' })!.value).toMatch(/MST$/)
  })
  it('expressions: FORMAT_DATE in a zone, FROM_LOCAL_TIME back to UTC (DST-safe)', () => {
    expect(evaluateFunction(`FORMAT_DATE("${at}", "YYYY-MM-DD HH:mm zzz", "America/Denver")`)).toBe('2026-12-05 18:30 MST')
    expect(evaluateFunction(`FORMAT_DATE("${at}", "HH:mm")`)).toBe('01:30')
    expect(evaluateFunction('FROM_LOCAL_TIME("2026-12-05 18:30", "America/Denver")')).toBe('2026-12-06T01:30:00.000Z')
    expect(fromLocalTime('2026-07-01T09:00', 'America/Denver')!.toISOString()).toBe('2026-07-01T15:00:00.000Z')
    expect(evaluateFunction('FROM_LOCAL_TIME("2026-12-05 18:30", "Nope/Zone")')).toBeNull()
    expect(evaluateFunction('FORMAT_DATE(1765000000000, "YYYY")')).toBe('2025')
  })
})
