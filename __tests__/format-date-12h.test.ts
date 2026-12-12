/** FORMAT_DATE: D (no padding), h / hh (12-hour clock), a / A (am / pm), [literal] text; existing tokens unchanged. */
import { describe, expect, it } from 'vitest'
import { evaluateFunction } from '@/lib/expression-functions'

const f = (date: string, fmt: string, zone?: string) => evaluateFunction(`FORMAT_DATE(d, fmt${zone ? ', zone' : ''})`, { d: date, fmt, zone })

describe('FORMAT_DATE 12-hour tokens', () => {
  it('the Ledger line: "3 Dec 2026, 4:05 pm"', () => {
    expect(f('2026-12-03T23:05:00Z', 'D MMM YYYY, h:mm a', 'America/Denver')).toBe('3 Dec 2026, 4:05 pm')
    expect(f('2026-12-03T00:05:00Z', 'h:mm A')).toBe('12:05 AM')
    expect(f('2026-12-03T12:00:00Z', 'hh:mm a')).toBe('12:00 pm')
    expect(f('2026-12-03T09:07:00Z', 'hh:mm')).toBe('09:07')
  })
  it('existing formats and zone names are unchanged; [brackets] keep text', () => {
    expect(f('2026-12-05T01:30:00Z', 'ddd DD MMM HH:mm zzz', 'America/Denver')).toBe('Fri 04 Dec 18:30 MST')
    expect(f('2026-12-05T01:30:00Z', 'YYYY-MM-DD')).toBe('2026-12-05')
    expect(f('2026-01-10T03:00:00Z', 'D MMM HH:mm zzz', 'Australia/Sydney')).toMatch(/^10 Jan 14:00 (AEDT|GMT\+11)$/)
    expect(f('2026-12-03T23:05:00Z', '[Day] D [at] h a')).toBe('Day 3 at 11 pm')
  })
})
