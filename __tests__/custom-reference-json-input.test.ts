import { describe, expect, it } from 'vitest'
import { coerceInputValue } from '@/lib/custom-references/inputs'
import { CUSTOM_INPUT_TYPES } from '@/lib/custom-references/types'

describe('custom reference input type json (any JSON value)', () => {
  it('is offered', () => expect(CUSTOM_INPUT_TYPES).toContain('json'))
  it('keeps lists, objects, numbers, booleans and null as they are', () => {
    const where = [{ field: 'status', op: '==', value: 'open' }]
    expect(coerceInputValue('json', where, 'where')).toBe(where)
    expect(coerceInputValue('json', { status: 'open' }, 'where')).toEqual({ status: 'open' })
    expect(coerceInputValue('json', 5, 'n')).toBe(5)
    expect(coerceInputValue('json', false, 'b')).toBe(false)
  })
  it('parses JSON text, keeps other text, refuses broken JSON', () => {
    expect(coerceInputValue('json', '[{"field":"a","op":"==","value":1}]', 'where')).toEqual([{ field: 'a', op: '==', value: 1 }])
    expect(coerceInputValue('json', '{"a":1}', 'where')).toEqual({ a: 1 })
    expect(coerceInputValue('json', '42', 'n')).toBe(42)
    expect(coerceInputValue('json', 'plain words', 's')).toBe('plain words')
    expect(() => coerceInputValue('json', '[1,', 'where')).toThrow(/valid JSON/)
  })
  it('object still refuses a list (use json for either)', () => {
    expect(() => coerceInputValue('object', [1], 'where')).toThrow(/must be an object/)
  })
})
