import { describe, expect, it } from 'vitest'
import { buildStructuredQuery, orderByText, orderClauses } from '@/lib/connectors/firebase/firestore'
import { plainQueryOf } from '@/lib/connectors/firebase/ops/firestore'

const orders = (order_by: unknown) => buildStructuredQuery({ collection: 'x', order_by: order_by as any }).structuredQuery.orderBy

describe('Firestore order_by forms', () => {
  const desc = [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }]
  it('accepts one {field, direction} object (was "[object Object]" and 0 rows)', () => {
    expect(orders({ field: 'createdAt', direction: 'desc' })).toEqual(desc)
  })
  it('accepts text, a list, a {field: dir} map and JSON text through the inputs', () => {
    expect(orders('createdAt desc')).toEqual(desc)
    expect(orders([{ field: 'createdAt', direction: 'desc' }])).toEqual(desc)
    expect(orders({ createdAt: 'desc' })).toEqual(desc)
    expect(orders(['status', 'createdAt desc'])).toHaveLength(2)
    expect(plainQueryOf({ collection: 'x', order_by: '{"field":"createdAt","direction":"desc"}' }).order_by).toEqual({ field: 'createdAt', direction: 'desc' })
    expect(orderClauses(plainQueryOf({ collection: 'x', order_by: '{"field":"createdAt","direction":"desc"}' }).order_by)).toEqual([{ field: 'createdAt', direction: 'desc' }])
  })
  it('refuses shapes it cannot read instead of silently matching nothing', () => {
    expect(() => orders({ foo: 1 })).toThrow(/order_by is/)
    expect(() => orders({ field: 'a', direction: 'sideways' })).toThrow(/use asc or desc/)
  })
  it('REST list orderBy text', () => {
    expect(orderByText({ field: 'createdAt', direction: 'desc' })).toBe('createdAt desc')
    expect(orderByText('a, b desc')).toBe('a, b desc')
  })
})
