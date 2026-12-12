import { describe, expect, it } from 'vitest'
import { formatColumnValue } from '@/lib/apps/field-format'
import { columnFormatSchema, pageFilterSchema } from '@/lib/apps/schema'

describe('display labels for values', () => {
  it('badge values show their labels (by raw value, case-insensitive) and keep their tone', () => {
    const f = columnFormatSchema.parse({ format: 'badge', labels: { under_review: 'Under review', walk_in: 'Walk-in' }, tones: { under_review: 'warning' } })
    expect(formatColumnValue('s', 'under_review', f)).toMatchObject({ value: 'Under review', tone: 'warning' })
    expect(formatColumnValue('s', 'WALK_IN', f)!.value).toBe('Walk-in')
    expect(formatColumnValue('s', 'paid', f)!.value).toBe('paid')
  })
  it('a Yes / No preset with icons; labels per true / false', () => {
    const plain = columnFormatSchema.parse({ format: 'boolean' })
    expect(formatColumnValue('b', true, plain)).toMatchObject({ value: 'Yes', tone: 'success', icon: 'Check' })
    expect(formatColumnValue('b', 'false', plain)).toMatchObject({ value: 'No', tone: 'neutral', icon: 'X' })
    const named = columnFormatSchema.parse({ format: 'boolean', labels: { true: 'Verified', false: 'Not yet' } })
    expect(formatColumnValue('b', true, named)!.value).toBe('Verified')
    expect(formatColumnValue('b', 0, named)!.value).toBe('Not yet')
  })
  it('plain columns with labels map values too', () => {
    expect(formatColumnValue('src', 'walk_in', columnFormatSchema.parse({ labels: { walk_in: 'Walk-in' } }))!.value).toBe('Walk-in')
    expect(formatColumnValue('src', 'app', columnFormatSchema.parse({}))).toBeNull()
  })
  it('page filter options carry labels; the value stays the same', () => {
    const f = pageFilterSchema.parse({ id: 'consent', kind: 'text', label: 'Email consent', options: ['true', 'false'], option_labels: { true: 'Yes', false: 'No' } })
    expect(f.option_labels).toEqual({ true: 'Yes', false: 'No' })
  })
})
