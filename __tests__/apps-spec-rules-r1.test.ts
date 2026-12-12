/**
 * R1 for the Agent / MCP path (apps_plan → compileAppSpec): outputs, the
 * Input widget, set_control / read_control and message display compile;
 * output variables are declared with their inferred type; bad controls block.
 */
import { describe, expect, it } from 'vitest'
import { compileAppSpec } from '@/lib/apps/spec'

const T = '11111111-1111-4111-8111-111111111111'
const spec = (widgets: unknown[], rules: unknown[]) => ({ app: { name: 'Desk' }, pages: [{ title: 'Home', widgets, rules }] })

describe('apps_plan with R1 rules', () => {
  it('an API list into columns declares a list variable; controls and a dialog message compile', () => {
    const r = compileAppSpec(spec(
      [{ type: 'input', id: 'who', title: 'Customer', config: { variable: 'who', kind: 'text' } }, { type: 'heading', id: 'hello', config: { text: 'Hi' } }],
      [{ id: 'rule_1', when: { type: 'variable_changed', variable: 'var.who' }, then: [
        { type: 'call_reference', reference_id: T, inputs: {}, output: { var: 'customers', path: 'data.items', columns: { name: 'customer.name' } } },
        { type: 'set_control', widget: 'hello', value: 'Found {{= COUNT(var.customers) }}' },
        { type: 'read_control', widget: 'who', output: { var: 'typed' } },
        { type: 'message', text: 'Done for {{var.who}}', display: 'dialog', title: 'Search' },
      ] }],
    ), null)
    if (!r.ok) throw new Error(r.errors.join('\n'))
    const vars = r.compiled.doc.pages[0].layout.variables ?? []
    expect(vars.map((v) => [v.name, v.type])).toEqual(expect.arrayContaining([['customers', 'list'], ['typed', 'text']]))
    expect(r.compiled.warnings.join('\n')).toMatch(/declares page variable “customers” \(list\)/)
  })

  it('setting a widget that cannot be set blocks the plan with the fix', () => {
    const r = compileAppSpec(spec([{ type: 'chart', id: 'c1', config: {} }], [{ id: 'rule_1', when: { type: 'page_loaded' }, then: [{ type: 'set_control', widget: 'c1', value: 'x' }] }]), null)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join('\n')).toMatch(/“c1” \(chart\) can’t be set — use an Input, Heading or Rich text widget/)
  })
})
