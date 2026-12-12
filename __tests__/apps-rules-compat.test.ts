/**
 * R1 rollback safety: the rule parser reads the new keys (output, message
 * display / title, set_control / read_control) before anything writes them,
 * old rules keep reading the same, and rules that can't be read are reported
 * — never silently dropped.
 */
import { describe, expect, it, vi } from 'vitest'
import { appRuleSchema, describeUnreadable, normaliseRules, readRules } from '@/lib/apps/rules'
import { normalisePageLayout, unreadablePageRules } from '@/lib/apps/schema'

const T = '11111111-1111-4111-8111-111111111111'

describe('the parser accepts the R1 keys', () => {
  it('output on any action, incl. API reference calls', () => {
    const r = appRuleSchema.safeParse({
      id: 'r1', when: { type: 'page_loaded' }, then: [
        { type: 'call_reference', reference_id: T, inputs: {}, output: { var: 'customers', path: 'data.items', columns: { name: 'customer.name', total: 'amount' }, mode: 'append' } },
        { type: 'table_lookup', table_id: T, limit: 1, output: { var: 'row' } },
        { type: 'message', text: 'Hi', output: null },
      ],
    })
    expect(r.success).toBe(true)
  })

  it('rejects bad output paths and column names', () => {
    expect(appRuleSchema.safeParse({ id: 'r', when: { type: 'page_loaded' }, then: [{ type: 'copy', text: 'x', output: { var: 'v', path: 'a b' } }] }).success).toBe(false)
    expect(appRuleSchema.safeParse({ id: 'r', when: { type: 'page_loaded' }, then: [{ type: 'copy', text: 'x', output: { var: 'v', columns: { 'bad name': 'a' } } }] }).success).toBe(false)
    expect(appRuleSchema.safeParse({ id: 'r', when: { type: 'page_loaded' }, then: [{ type: 'copy', text: 'x', output: { var: 'v', extra: 1 } }] }).success).toBe(false)
  })

  it('message display and title; set_control and read_control', () => {
    const r = appRuleSchema.safeParse({
      id: 'r2', when: { type: 'page_loaded' }, then: [
        { type: 'message', text: 'Saved {{var.n}}', tone: 'success', display: 'banner', title: 'Done' },
        { type: 'message', text: 'Sure?', display: 'dialog' },
        { type: 'set_control', widget: 'name-input', value: '{{event.row.name}}' },
        { type: 'read_control', widget: 'name-input', output: { var: 'name' } },
      ],
    })
    expect(r.success).toBe(true)
    expect(appRuleSchema.safeParse({ id: 'r', when: { type: 'page_loaded' }, then: [{ type: 'message', text: 'x', display: 'popup' }] }).success).toBe(false)
  })

  it('old rules read exactly as before (result_var, message without display)', () => {
    const raw = { id: 'old', when: { type: 'row_click' }, then: [{ type: 'table_lookup', table_id: T, row_id: '{{event.row.id}}', result_var: 'customer' }, { type: 'message', text: 'ok' }] }
    const [rule] = normaliseRules([raw])
    expect(rule.then[0]).toMatchObject({ result_var: 'customer' })
    expect(rule.then[0]).not.toHaveProperty('output')
    expect(rule.then[1]).toEqual({ type: 'message', text: 'ok', tone: 'info' })
  })
})

describe('unreadable rules are reported, not silently dropped', () => {
  const future = { id: 'r9', name: 'From the future', when: { type: 'page_loaded' }, then: [{ type: 'copy', text: 'x', shiny: true }] }

  it('readRules lists what it could not read, with why', () => {
    const { rules, unreadable } = readRules([{ id: 'ok', when: { type: 'page_loaded' } }, future, { id: 'ok', when: { type: 'page_loaded' } }, 'junk'])
    expect(rules.map((r) => r.id)).toEqual(['ok'])
    expect(unreadable).toHaveLength(3)
    expect(unreadable[0]).toMatchObject({ index: 1, id: 'r9', name: 'From the future' })
    expect(unreadable[0].reason).toMatch(/shiny/)
    expect(unreadable[1].reason).toMatch(/more than once/)
    expect(describeUnreadable(unreadable)[0]).toMatch(/^r9 \(From the future\): /)
    expect(describeUnreadable(unreadable)[2]).toMatch(/^Rule 4: /)
  })

  it('normaliseRules hands them to the caller (or logs them)', () => {
    const seen = vi.fn()
    expect(normaliseRules([future], seen)).toEqual([])
    expect(seen).toHaveBeenCalledWith([expect.objectContaining({ id: 'r9' })])
    expect(readRules(undefined).unreadable).toEqual([])
    expect(readRules('x').unreadable).toHaveLength(1)
  })

  it('page layouts report their unreadable rules', () => {
    const seen = vi.fn()
    const layout = normalisePageLayout({ widgets: [], rules: [future] }, { onUnreadableRules: seen })
    expect(layout.rules).toBeUndefined()
    expect(seen).toHaveBeenCalledOnce()
    expect(unreadablePageRules({ widgets: [], rules: [future] })).toHaveLength(1)
    expect(unreadablePageRules({ widgets: [] })).toEqual([])
  })
})
