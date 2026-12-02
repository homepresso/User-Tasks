/**
 * Decision tables refuse rules that could never match (review F7): unknown
 * operators, conditions on undeclared inputs; the workflow / data-filter
 * vocabularies (lte, <=, gt, eq…) are stored as the engine's names. Every
 * operator the service accepts actually evaluates.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON inputs */
import { describe, expect, it } from 'vitest'
import { DECISION_OPERATORS, DECISION_OPERATOR_ALIASES, evaluateDecisionTable, resolveDecisionOperator } from '@/lib/decision-table-engine'
import { createDecisionTable, decisionRuleProblems, updateDecisionTable } from '@/lib/services/decision-tables'

const INPUTS = [{ id: 'i1', key: 'total', label: 'Total', type: 'number' as const }, { id: 'i2', key: 'name', label: 'Name', type: 'text' as const }]
/** A value of `total` / `name` that satisfies `<op> 1000` / `<op> "acme"`. */
const SAMPLE: Record<string, { key: 'total' | 'name'; value: string; input: unknown }> = {
  equals: { key: 'total', value: '1000', input: 1000 },
  not_equals: { key: 'total', value: '1000', input: 5 },
  contains: { key: 'name', value: 'cm', input: 'acme' },
  not_contains: { key: 'name', value: 'zz', input: 'acme' },
  starts_with: { key: 'name', value: 'ac', input: 'acme' },
  ends_with: { key: 'name', value: 'me', input: 'acme' },
  greater_than: { key: 'total', value: '1000', input: 1500 },
  greater_than_or_equal: { key: 'total', value: '1000', input: 1000 },
  less_than: { key: 'total', value: '1000', input: 500 },
  less_than_or_equal: { key: 'total', value: '1000', input: 1000 },
  is_empty: { key: 'name', value: '', input: '' },
  is_not_empty: { key: 'name', value: '', input: 'acme' },
}

describe('decision table operators', () => {
  it('every accepted operator (and alias) evaluates — none silently never matches', () => {
    const accepted = [...DECISION_OPERATORS, ...Object.keys(DECISION_OPERATOR_ALIASES)]
    for (const raw of accepted) {
      const op = resolveDecisionOperator(raw)
      expect(op, raw).not.toBeNull()
      const s = SAMPLE[op!]
      const rules = [{ id: 'r', enabled: true, conditions: [{ id: 'c', inputKey: s.key, operator: op!, value: s.value }], outputs: { level: 'ok' } }]
      expect(evaluateDecisionTable(INPUTS, rules as any, { [s.key]: s.input }).matched, raw).toBe(true)
    }
    expect(resolveDecisionOperator('lte')).toBe('less_than_or_equal')
    expect(resolveDecisionOperator('<=')).toBe('less_than_or_equal')
    expect(resolveDecisionOperator('between')).toBeNull()
  })

  it('rule problems: unknown operator, undeclared input, missing input, undeclared comparison input', () => {
    const problems = decisionRuleProblems([
      { label: 'A', conditions: [{ inputKey: 'total', operator: 'between', value: '1' }] },
      { label: 'B', conditions: [{ inputKey: 'amount', operator: 'lt', value: '1' }] },
      { label: 'C', conditions: [{ inputKey: '', operator: 'eq', value: '1' }] },
      { label: 'D', conditions: [{ inputKey: 'total', operator: 'gt', valueInputKey: 'limit' }] },
      { label: 'E', conditions: [{ inputKey: 'total', operator: '<=', value: '1' }] },
    ], INPUTS)
    expect(problems).toEqual([
      expect.stringContaining('rule "A": unknown operator "between"'),
      expect.stringContaining('rule "B": inputKey "amount" is not an input of this table'),
      'rule "C": a condition has no inputKey',
      'rule "D": valueInputKey "limit" is not an input of this table',
    ])
  })
})

describe('service', () => {
  const insertSpy: any[] = []
  const db = {
    from: () => ({
      insert: (values: any) => { insertSpy.push(values); return { select: () => ({ single: async () => ({ data: { id: 'dt1', ...values }, error: null }) }) } },
      select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'dt1', name: 'T', inputs: INPUTS, outputs: [], rules: [] }, error: null }) }) }) }),
    }),
  }
  const ctx: any = { supabase: db, db, tenantId: 't', actorId: 'u', permissions: null }

  it('create refuses a rule that could never match, before anything is written', async () => {
    await expect(createDecisionTable(ctx, { name: 'T', inputs: INPUTS, outputs: [{ key: 'level' }], rules: [{ conditions: [{ inputKey: 'amount', operator: 'lte', value: '1000' }] }] })).rejects.toThrow(/inputKey "amount" is not an input/)
    expect(insertSpy).toHaveLength(0)
  })

  it('update refuses an unknown operator; aliases are stored as the engine\'s names', async () => {
    await expect(updateDecisionTable(ctx, 'dt1', { rules: [{ conditions: [{ inputKey: 'total', operator: 'between', value: '1' }] }] })).rejects.toThrow(/unknown operator "between"/)
    // Removing an input the stored rules use is refused too.
    const withRules = { ...ctx, supabase: { from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'dt1', name: 'T', inputs: INPUTS, outputs: [], rules: [{ conditions: [{ inputKey: 'name', operator: 'equals', value: 'x' }] }] }, error: null }) }) }) }) }) } }
    await expect(updateDecisionTable(withRules, 'dt1', { inputs: [INPUTS[0]] })).rejects.toThrow(/inputKey "name" is not an input/)
  })
})

describe('build_plan', () => {
  it('a decision table item whose rule can never match comes back to the model before the card', async () => {
    const { itemProblems, normalizePlan } = await import('@/lib/assistants/tools/build-plan')
    const items = normalizePlan([{ key: 'dt', kind: 'decision_table', name: 'Thresholds', args: { inputs: [{ key: 'total', type: 'number' }], outputs: [{ key: 'level' }], rules: [{ conditions: [{ inputKey: 'total', operator: 'between', value: '1' }], outputs: { level: 'x' } }] } }])
    expect(itemProblems(items[0], items).join(' ')).toMatch(/unknown operator "between"/)
  })
})
