import { describe, expect, it } from 'vitest'
import { allClausesInMemory, filterInMemory, isMissingIndexError, matchesClause, splitMemoryClauses } from '@/lib/apps/memory-where'
import { referenceClauseSchema } from '@/lib/apps/schema'
import { specConfig } from '@/lib/apps/spec'

const rows = [
  { id: 'a', kind: 'payout', status: 'paid', amount: 120, createdAt: '2026-11-03T10:00:00Z', tags: ['vip'] },
  { id: 'b', kind: 'refund', status: 'Pending', amount: 30, createdAt: { _seconds: Date.parse('2026-11-20T00:00:00Z') / 1000, _nanoseconds: 0 }, tags: [] },
  { id: 'c', kind: 'payout', status: 'paid', amount: 75, createdAt: Date.parse('2026-12-01T09:00:00Z'), tags: ['new'] },
]
const ctx = (filters: Record<string, unknown>) => ({ userId: 'u', email: null, filters: filters as never, now: new Date('2026-12-02T12:00:00Z') })

describe('reference rows filtered in memory', () => {
  it('binds clauses to page filters; empty filters drop their clause', () => {
    const where = [{ field: 'kind', op: '==', from: { filter: 'kind' } }, { field: 'status', op: 'in', from: { filter: 'status' } }] as never
    expect(filterInMemory(rows, where, ctx({ kind: 'payout' })).map((r) => r.id)).toEqual(['a', 'c'])
    expect(filterInMemory(rows, where, ctx({ kind: 'payout', status: 'paid,pending' })).map((r) => r.id)).toEqual(['a', 'c'])
    expect(filterInMemory(rows, where, ctx({ status: 'pending' })).map((r) => r.id)).toEqual(['b'])
    expect(filterInMemory(rows, where, ctx({})).map((r) => r.id)).toEqual(['a', 'b', 'c'])
  })

  it('date ranges compare ISO text, Firestore timestamps and epoch milliseconds as dates', () => {
    const where = [{ field: 'createdAt', op: '>=', from: { filter: 'period', part: 'from' } }, { field: 'createdAt', op: '<=', from: { filter: 'period', part: 'to' } }] as never
    expect(filterInMemory(rows, where, ctx({ period: { from: '2026-11-15', to: '2026-12-31' } })).map((r) => r.id)).toEqual(['b', 'c'])
    expect(filterInMemory(rows, where, ctx({ period: { from: '2026-11-01', to: '2026-11-10' } })).map((r) => r.id)).toEqual(['a'])
  })

  it('numbers, arrays and not-equal', () => {
    expect(matchesClause(rows[0], { field: 'amount', op: '>', value: 100 })).toBe(true)
    expect(matchesClause(rows[2], { field: 'amount', op: '>', value: '100' })).toBe(false)
    expect(matchesClause(rows[0], { field: 'tags', op: 'array-contains', value: 'vip' })).toBe(true)
    expect(matchesClause(rows[1], { field: 'status', op: '!=', value: 'paid' })).toBe(true)
    expect(matchesClause(rows[1], { field: 'missing', op: '==', value: 'x' })).toBe(false)
  })

  it('splits apply: "memory" clauses out of built where lists; the index retry moves all of them', () => {
    const inputs = { where: { build: [{ field: 'status', op: '==', from: { filter: 'status' } }, { field: 'createdAt', op: '>=', from: { filter: 'period', part: 'from' }, apply: 'memory' }] }, limit: '50' } as never
    const split = splitMemoryClauses(inputs, [{ field: 'kind', op: '==', value: 'payout' }] as never)
    expect((split.inputs.where as { build: unknown[] }).build).toHaveLength(1)
    expect(split.inputs.limit).toBe('50')
    expect(split.memory.map((c) => c.field)).toEqual(['kind', 'createdAt'])
    const all = allClausesInMemory(inputs, [])
    expect(all.inputs.where).toBeUndefined()
    expect(all.moved).toBe(2)
    expect(isMissingIndexError('FAILED_PRECONDITION: The query requires an index. You can create it here: https://console.firebase.google.com/…')).toBe(true)
    expect(isMissingIndexError('PERMISSION_DENIED')).toBe(false)
  })

  it('schema and spec shorthand', () => {
    expect(referenceClauseSchema.parse({ field: 'a', op: '==', value: 'x', apply: 'memory' }).apply).toBe('memory')
    const c = specConfig({ source: 'reference', reference_where: [{ field: 'kind', op: '==', from: { var: 'kind' } }] })
    expect(c.reference_where).toEqual([{ field: 'kind', op: '==', from: { filter: 'var.kind' } }])
  })
})
