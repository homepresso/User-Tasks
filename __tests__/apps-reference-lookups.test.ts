import { describe, expect, it } from 'vitest'
import { aggregateOf, computeColumns, joinRows, listLookups, perKeyLookups } from '@/lib/services/app-reference-lookups'
import { referenceLookupSchema, computedColumnSchema } from '@/lib/apps/schema'

const earnings = [{ hostId: 'h1', balance: 120 }, { hostId: 'h2', balance: 40 }, { hostId: 'h9', balance: 5 }]
const users = [{ id: 'h1', displayName: 'Ada', payoutDetails: { verified: true } }, { id: 'h2', displayName: 'Bo' }]
const bookings = [{ hostId: 'h1', amount: 20 }, { hostId: 'h1', amount: 30 }, { hostId: 'h2', amount: 10 }]

describe('lookup columns', () => {
  it('joins a field of the matched row by key (list mode), null when no match', () => {
    const rows = joinRows(earnings, users, { column: 'host_name', reference_id: 'r', key_field: 'hostId', field: 'displayName' })
    expect(rows.map((r) => r.host_name)).toEqual(['Ada', 'Bo', null])
    const bank = joinRows(earnings, users, { column: 'bank', reference_id: 'r', key_field: 'hostId', field: 'payoutDetails.verified', match_field: 'id' })
    expect(bank.map((r) => r.bank)).toEqual([true, null, null])
  })
  it('per-row related counts and sums (aggregate)', () => {
    expect(joinRows(earnings, bookings, { column: 'n', reference_id: 'r', key_field: 'hostId', match_field: 'hostId', aggregate: 'count' }).map((r) => r.n)).toEqual([2, 1, 0])
    expect(joinRows(earnings, bookings, { column: 's', reference_id: 'r', key_field: 'hostId', match_field: 'hostId', aggregate: 'sum', field: 'amount' }).map((r) => r.s)).toEqual([50, 10, 0])
    expect(aggregateOf(bookings, { aggregate: 'avg', field: 'amount' })).toBe(20)
    expect(aggregateOf([], { aggregate: 'max', field: 'amount' })).toBeNull()
  })
  it('splits read-once and per-key lookups by {{key}} in an input', () => {
    const l = [{ column: 'a', reference_id: 'r', key_field: 'k' }, { column: 'b', reference_id: 'r', key_field: 'k', reference_inputs: { document_path: 'users/{{key}}' } }]
    expect(listLookups(l).map((x) => x.column)).toEqual(['a'])
    expect(perKeyLookups(l).map((x) => x.column)).toEqual(['b'])
  })
})

describe('computed columns', () => {
  it('expressions over the row (and earlier computed / lookup columns); division by zero is empty', () => {
    const rows = computeColumns([{ bookings: 3, views: 60, first: 'Ada', last: 'L' }, { bookings: 1, views: 0, first: 'Bo', last: 'M' }], [
      { column: 'conversion', expression: '{{=ROUND(bookings / views * 100, 1)}}' },
      { column: 'name', expression: '{{first}} {{last}}' },
      { column: 'pct', expression: '{{=conversion + 0}}' },
      { column: 'ratio', expression: '{{=bookings / views}}' },
    ])
    // ROUND of an empty value is 0; a bare division by zero is empty.
    expect(rows.map((r) => [r.conversion, r.name, r.pct, r.ratio])).toEqual([[5, 'Ada L', 5, 0.05], [0, 'Bo M', 0, null]])
  })
  it('schemas', () => {
    expect(referenceLookupSchema.parse({ column: 'host_name', reference_id: '0f000000-0000-4000-8000-0000000000c1', key_field: 'hostId', field: 'displayName' }).column).toBe('host_name')
    expect(() => computedColumnSchema.parse({ column: 'x', expression: '' })).toThrow()
  })
})
