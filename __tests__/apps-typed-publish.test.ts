import { describe, expect, it } from 'vitest'
import { publishedValue } from '@/lib/services/app-reference-widgets'
import { evaluateExpression, resolveTemplate, systemVariables, type AppScope } from '@/lib/apps/variables'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { evaluateLabelExpression } from '@/lib/forms/label-field'

const policy = { name: 'Standard', tiers: [{ hours: 48, refund: 100 }, { hours: 24, refund: 50 }], topics: ['Refunds', 'Classes'], active: true }

describe('typed publish from record details', () => {
  it('a path as text (as before), or a value / list / record kept as it is', () => {
    expect(publishedValue(policy, 'topics')).toBe('Refunds, Classes')
    expect(publishedValue(policy, { path: 'topics', as: 'list' })).toEqual(['Refunds', 'Classes'])
    expect(publishedValue(policy, { path: 'tiers', as: 'list' })).toEqual(policy.tiers)
    expect(publishedValue(policy, { path: '.', as: 'record' })).toMatchObject({ name: 'Standard', active: true })
    expect(publishedValue(policy, { path: 'active', as: 'value' })).toBe(true)
    expect(WIDGET_CONFIG_SCHEMAS.record_details.safeParse({ source: 'reference', publish: { p: { path: '.', as: 'record' }, name: 'name' } }).success).toBe(true)
  })
})

describe('app expressions can give a record or a list of rows', () => {
  const scope: AppScope = { param: {}, var: { policy, tiers: policy.tiers }, filter: {}, sys: systemVariables({ user: { id: 'u1', name: 'Ada' }, now: new Date() }) }
  it('FIND_WHERE without a return field gives the row; FILTER_WHERE gives rows', () => {
    expect(evaluateExpression('FIND_WHERE(var.tiers, "hours", 24)', scope).value).toEqual({ hours: 24, refund: 50 })
    expect(resolveTemplate('{{=FILTER_WHERE(var.tiers, "refund", 100)}}', scope)).toEqual([{ hours: 48, refund: 100 }])
  })
  it('labels still refuse a whole row', () => {
    expect(evaluateLabelExpression('FIND_WHERE(tiers, "hours", 24)', { tiers: policy.tiers }).error).toMatch(/whole row/)
  })
})
