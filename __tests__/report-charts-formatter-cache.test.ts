/**
 * The per-zone Intl formatter caches of lib/report-charts.ts are bounded.
 * Zone names are accepted in any letter case, and the timezone of a report
 * preview comes from the request, so one caller could add formatters to the
 * process without end (2026-11-27 final reliability review).
 */
import { describe, expect, it } from 'vitest'
import { FORMATTER_CACHE_MAX, formatterCacheSizes, validTimeZone, windowStart, zonedParts } from '@/lib/report-charts'

/** The n-th letter-case spelling of a zone name. */
function spelling(name: string, n: number): string {
  let bit = 0
  return [...name].map((ch) => (/[a-z]/i.test(ch) ? ((n >> bit++) & 1 ? ch.toUpperCase() : ch.toLowerCase()) : ch)).join('')
}

describe('report chart formatter caches', () => {
  it('stay bounded however many spellings of a zone are used', () => {
    const now = new Date('2030-06-01T12:00:00Z')
    let accepted = 0
    for (let n = 0; n < FORMATTER_CACHE_MAX * 3; n++) {
      const tz = validTimeZone(spelling('Europe/London', n))
      if (!tz) continue
      accepted++
      zonedParts(now, tz)
      windowStart(7, tz, now)
    }
    // The premise: differently-cased spellings are all valid zones.
    expect(accepted).toBeGreaterThan(FORMATTER_CACHE_MAX)
    const sizes = formatterCacheSizes()
    expect(sizes.parts).toBeLessThanOrEqual(FORMATTER_CACHE_MAX)
    expect(sizes.offsets).toBeLessThanOrEqual(FORMATTER_CACHE_MAX)
  })
})
