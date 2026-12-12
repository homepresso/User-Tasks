/** Tone rules that compare two fields of the same row (value_column or {{row.x}} in the value). */
import { describe, expect, it } from 'vitest'
import { conditionRight, toneByRules } from '@/lib/apps/field-format'
import { columnFormatSchema } from '@/lib/apps/schema'
import { formatReadKeys } from '@/lib/services/app-reference-widgets'

const full = [{ when: { match: 'all' as const, conditions: [{ column: 'row.enrolledStudents', operator: 'gte' as const, value_column: 'row.maxStudents' }] }, tone: 'danger' as const }]
const viaToken = [{ when: { match: 'all' as const, conditions: [{ column: 'used', operator: 'gte' as const, value: '{{row.max}}' }] }, tone: 'warning' as const }]

describe('two-column tone rules', () => {
  it('value_column compares with another field (numbers as numbers)', () => {
    expect(toneByRules(full, { enrolledStudents: 10, maxStudents: 10 })).toBe('danger')
    expect(toneByRules(full, { enrolledStudents: 9, maxStudents: 10 })).toBeNull()
    expect(toneByRules(full, { enrolledStudents: '12', maxStudents: '9' })).toBe('danger')
    expect(toneByRules(full, { enrolledStudents: 3 })).toBeNull() // the other side empty: no match
  })
  it('{{row.x}} / {{x}} in the value is filled from the row; literal values unchanged', () => {
    expect(toneByRules(viaToken, { used: 5, max: 5 })).toBe('warning')
    expect(toneByRules(viaToken, { used: 4, max: 5 })).toBeNull()
    expect(conditionRight({ value: 'of {{max}}' }, { max: 3 })).toBe('of 3')
    expect(conditionRight({ value: '5' }, {})).toBe('5')
  })
  it('schema and reference grids read the other column', () => {
    expect(columnFormatSchema.safeParse({ tone_rules: full }).success).toBe(true)
    expect(formatReadKeys({ students: { tone_rules: full }, used: { tone_rules: viaToken } }).all).toEqual(expect.arrayContaining(['enrolledStudents', 'maxStudents', 'used', 'max']))
  })
})
