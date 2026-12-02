/**
 * Dead Button fields (lib/forms/button-wiring.ts): the List entry pattern is
 * auto-wired only when unambiguous, everything else is reported; a layout
 * with rules but no rows keeps its rules on save (lib/forms/layout.ts); the
 * regression fixture is the Agent-built "Expense claim" form whose
 * "Add expense" button did nothing.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- tool payloads are JSON */
import { describe, expect, it } from 'vitest'
import { buttonHandled, describeAutoWired, unwiredButtons, wireListButtons } from '@/lib/forms/button-wiring'
import { layoutFormRules } from '@/lib/forms/form-rules'
import { normalizeFormDefinition } from '@/lib/forms/definition'
import { normalizeFormLayout } from '@/lib/forms/layout'
import { validateFormContent } from '@/lib/services/forms'
import { runFieldButton, type FieldButtonHost } from '@/lib/forms/field-buttons'
import { EXPENSE_CLAIM_FIELDS } from './fixtures/expense-claim-form'

const list = (key: string, columns: string[]) => ({ key, label: key, type: 'list', list: { columns: columns.map((c) => ({ key: c, label: c, type: 'text' })) } })
const text = (key: string) => ({ key, label: key, type: 'text' })
const button = (key: string, label = 'Add') => ({ key, label, type: 'button', button: { actions: [], style: 'primary' } })

describe('expense claim regression', () => {
  it('auto-wires "Add expense" with an add_list_row rule into lines', () => {
    const r = wireListButtons(EXPENSE_CLAIM_FIELDS, null)
    expect(r.unwired).toEqual([])
    expect(r.auto_wired).toHaveLength(1)
    expect(r.auto_wired[0]).toMatchObject({ button: 'add_item', list_field: 'lines' })
    const rules = layoutFormRules(r.layout)
    expect(rules).toHaveLength(1)
    expect(rules[0]).toMatchObject({ event: 'button_click', target: 'add_item' })
    expect(rules[0].then[0]).toMatchObject({
      type: 'add_list_row', list_field: 'lines',
      values: { date: '{{lines_date}}', category: '{{lines_category}}', description: '{{lines_description}}', amount: '{{lines_amount}}' },
      require: ['lines_date', 'lines_category', 'lines_amount'],
    })
    expect(describeAutoWired(r.auto_wired[0])).toContain('add_list_row into "lines"')
  })

  it('keeps the rule through the service validation and the button then adds a row', async () => {
    const r = wireListButtons(EXPENSE_CLAIM_FIELDS, null)
    const { def, stored } = validateFormContent({ fields: EXPENSE_CLAIM_FIELDS, layout: r.layout })
    expect(layoutFormRules(stored.layout)).toHaveLength(1)
    expect(unwiredButtons(stored.fields, stored.layout)).toEqual([])
    // Click: the rule's action adds the row and clears the inputs.
    let values: Record<string, unknown> = { lines_date: '2026-11-20', lines_category: 'Travel', lines_description: 'Taxi', lines_amount: '42.50', lines: [] }
    const byKey = new Map(def.fields.map((f) => [f.key, f]))
    const host: FieldButtonHost = {
      values: () => values, state: () => ({ flags: {}, hidden: [] }), setValues: (p) => { values = { ...values, ...p } }, setState: () => {}, flush: async () => {},
      goTo: () => true, next: () => true, back: () => true, validate: () => true, submit: () => true, saveDraft: () => true, print: () => {}, openLink: () => true,
      message: () => {}, fieldError: () => {},
      editableKeys: new Set(def.fields.map((f) => f.key)), blank: (k) => (byKey.get(k)?.type === 'list' ? [] : null), field: (k) => byKey.get(k),
    }
    const run = await runFieldButton({ actions: layoutFormRules(def.layout)[0].then }, host)
    expect(run.stopped).toBeUndefined()
    expect(values.lines).toEqual([expect.objectContaining({ date: '2026-11-20', category: 'Travel', description: 'Taxi', amount: 42.5 })])
    expect(values).toMatchObject({ lines_date: null, lines_description: null, lines_amount: null })
  })

  it('a rules-only layout is no longer dropped on save', () => {
    const layout = { rules: [{ id: 'r1', event: 'button_click', target: 'add_item', then: [{ type: 'add_list_row', list_field: 'lines', values: { amount: '{{lines_amount}}' } }] }] }
    const def = normalizeFormDefinition({ fields: EXPENSE_CLAIM_FIELDS, layout })
    expect(def.layout?.rows).toHaveLength(EXPENSE_CLAIM_FIELDS.length)
    expect(layoutFormRules(def.layout)).toHaveLength(1)
    const { stored } = validateFormContent({ fields: EXPENSE_CLAIM_FIELDS, layout })
    expect(layoutFormRules(stored.layout)).toHaveLength(1)
    // Nothing but grid keys (or empty extras) is still "no layout".
    expect(normalizeFormLayout({}, ['a'])).toBeNull()
    expect(normalizeFormLayout({ rules: [] }, ['a'])).toBeNull()
    expect(normalizeFormLayout({ mode: 'single' }, ['a'])).toBeNull()
  })
})

describe('wireListButtons', () => {
  it('pairs by prefix: lines_amount → amount; inputs without a column are not mapped', () => {
    const r = wireListButtons([text('lines_amount'), text('lines_note'), text('other'), button('go'), list('lines', ['amount', 'total'])], null)
    expect(r.auto_wired).toHaveLength(1)
    expect((r.auto_wired[0].rule.then[0] as any).values).toEqual({ amount: '{{lines_amount}}' })
  })

  it('leaves a button alone (with an issue) when two lists sit next to it', () => {
    const fields = [text('a_x'), text('b_x'), button('add_row'), list('a', ['x']), list('b', ['x'])]
    const r = wireListButtons(fields, null)
    expect(r.auto_wired).toEqual([])
    expect(r.unwired).toHaveLength(1)
    expect(r.unwired[0].message).toMatch(/Button "add_row" \(Add\) does nothing/)
    expect(r.layout).toBeNull()
  })

  it('pairs each button with its own list by key when there are several', () => {
    const fields = [text('a_x'), button('add_a'), list('a', ['x']), text('b_y'), button('b_add'), list('b', ['y'])]
    const r = wireListButtons(fields, null)
    expect(r.auto_wired.map((w) => [w.button, w.list_field])).toEqual([['add_a', 'a'], ['b_add', 'b']])
    expect(r.unwired).toEqual([])
  })

  it('pairs by position when keys say nothing', () => {
    const fields = [text('a_x'), button('btn1'), list('a', ['x']), text('b_y'), button('btn2'), list('b', ['y'])]
    const r = wireListButtons(fields, null)
    expect(r.auto_wired.map((w) => [w.button, w.list_field])).toEqual([['btn1', 'a'], ['btn2', 'b']])
  })

  it('does not wire two buttons to one list', () => {
    const fields = [text('a_x'), button('add_a', 'Add'), button('add_a_more', 'Add another'), list('a', ['x'])]
    const r = wireListButtons(fields, null)
    expect(r.auto_wired).toEqual([])
    expect(r.unwired).toHaveLength(2)
    expect(r.unwired[0].message).toContain('several buttons')
  })

  it('never wires a Remove / Clear button, and reports it', () => {
    const r = wireListButtons([text('a_x'), button('clear_a', 'Clear list'), list('a', ['x'])], null)
    expect(r.auto_wired).toEqual([])
    expect(r.unwired[0].button).toBe('clear_a')
  })

  it('skips a list another rule already fills', () => {
    const layout = { rules: [{ id: 'r1', event: 'button_click', target: 'add_a', then: [{ type: 'add_list_row', list_field: 'a', values: { x: '{{a_x}}' } }] }] }
    const fields = [text('a_x'), button('add_a'), button('extra', 'Do it'), list('a', ['x'])]
    const r = wireListButtons(fields, layout)
    expect(r.auto_wired).toEqual([])
    expect(r.unwired.map((u) => u.button)).toEqual(['extra'])
  })

  it('reports a button with no list at all', () => {
    const r = wireListButtons([text('name'), button('go', 'Go')], null)
    expect(r.auto_wired).toEqual([])
    expect(r.unwired[0].message).toContain('then: [<actions>]')
  })

  it('handled buttons: own actions, or an enabled button_click rule on them', () => {
    const rules = layoutFormRules({ rules: [{ id: 'r', event: 'button_click', target: 'b', then: [{ type: 'clear_values', targets: ['field:a'] }] }, { id: 'd', disabled: true, event: 'button_click', target: 'c', then: [{ type: 'clear_values', targets: ['field:a'] }] }] })
    expect(buttonHandled({ key: 'b', type: 'button', button: { style: 'primary', actions: [] } }, rules)).toBe(true)
    expect(buttonHandled({ key: 'c', type: 'button', button: { style: 'primary', actions: [] } }, rules)).toBe(false)
    expect(buttonHandled({ key: 'e', type: 'button', button: { style: 'primary', actions: [{ type: 'clear_values', targets: ['field:a'] }] as never } }, rules)).toBe(true)
  })

  it('keeps existing rules and avoids rule id clashes', () => {
    const layout = { rows: [], rules: [{ id: 'r_add_lines', event: 'form_load', then: [{ type: 'clear_values', targets: ['field:lines_amount'] }] }] }
    const r = wireListButtons(EXPENSE_CLAIM_FIELDS, layout)
    const rules = (r.layout as any).rules
    expect(rules).toHaveLength(2)
    expect(rules[0].id).toBe('r_add_lines')
    expect(rules[1].id).not.toBe('r_add_lines')
  })

  it('wire: false only reports (fixable marks the unambiguous ones)', () => {
    const issues = unwiredButtons(EXPENSE_CLAIM_FIELDS, null)
    expect(issues).toHaveLength(1)
    expect(issues[0]).toMatchObject({ button: 'add_item', list_field: 'lines', fixable: true })
  })
})
