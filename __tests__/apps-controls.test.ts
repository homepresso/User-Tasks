/**
 * R1 controls: the Input widget (bound to a variable), set_control /
 * read_control to move data between controls (Inputs, Heading / Rich text
 * widgets, clicked widgets), checked by ruleProblems and offered to the Agent.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { WIDGET_CONFIG_SCHEMAS, normalisePageLayout } from '@/lib/apps/schema'
import { catalogEntry, newWidget } from '@/lib/apps/widgets'
import { ACTION_TYPES, normaliseRules, ruleProblems, runRules, type EngineEnv, type RuleAction } from '@/lib/apps/rules'
import { listRuleTypes, listWidgetTypes } from '@/lib/services/apps'
import { newAction } from '@/components/apps/rules-builder'

const src = (f: string) => readFileSync(path.resolve(__dirname, '..', f), 'utf8')
const rule = (then: unknown[], when: Record<string, unknown> = { type: 'page_loaded' }) => normaliseRules([{ id: 'r', when, then }])[0]

describe('the Input widget', () => {
  it('has a schema, a catalogue entry and defaults', () => {
    expect(WIDGET_CONFIG_SCHEMAS.input.parse({})).toEqual({ variable: null, kind: 'text', options: [] })
    expect(WIDGET_CONFIG_SCHEMAS.input.safeParse({ variable: 'bad name' }).success).toBe(false)
    const w = newWidget('input', [])
    expect(w).toMatchObject({ id: 'input-1', type: 'input', height: 'auto' })
    expect(catalogEntry('input').group).toBe('actions')
    const layout = normalisePageLayout({ widgets: [{ id: 'name', type: 'input', w: 4, h: 2, config: { variable: 'customer', kind: 'select', options: [{ value: 'a', label: 'A' }] } }] })
    expect(layout.widgets).toHaveLength(1)
    expect(listWidgetTypes().some((t) => t.type === 'input')).toBe(true)
  })

  it('is drawn by its component and sets its variable through the runtime', () => {
    expect(src('components/apps/widgets/widget-view.tsx')).toMatch(/input: InputWidget/)
    expect(src('components/apps/widgets/input-widget.tsx')).toMatch(/runtime\.setVariable\(name/)
  })
})

describe('set_control / read_control', () => {
  const widgets = new Map([['name', { type: 'input' }], ['title', { type: 'heading' }], ['chart', { type: 'chart' }], ['pic', { type: 'image' }]])
  const known = { params: [], vars: ['v'], filters: [], widgets, pages: [] }

  it('are offered (action list, apps_rule_types) with defaults from the page', () => {
    expect(ACTION_TYPES).toEqual(expect.arrayContaining(['set_control', 'read_control']))
    expect((listRuleTypes().actions as Array<{ type: string }>).map((a) => a.type)).toEqual(expect.arrayContaining(['set_control', 'read_control']))
    const ctx = { filters: [], decls: { params: [], variables: [] }, pages: [], widgets: [{ id: 'pic', type: 'image' }, { id: 'title', type: 'heading' }] as never }
    expect(newAction('set_control', ctx)).toEqual({ type: 'set_control', widget: 'title', value: '' })
  })

  it('ruleProblems: unknown widgets, widgets that cannot be set or read', () => {
    const p = ruleProblems([rule([
      { type: 'set_control', widget: 'name', value: '{{event.value}}' },
      { type: 'set_control', widget: 'chart', value: 'x' },
      { type: 'read_control', widget: 'chart', output: { var: 'v' } },
      { type: 'read_control', widget: 'pic' },
      { type: 'set_control', widget: 'gone', value: '{{var.nope}}' },
    ])], known)
    expect(p.map((x) => `${x.path} ${x.level}`)).toEqual(['then.1 error', 'then.3 error', 'then.4 error', 'then.4 warning'])
  })

  it('the engine sets an Input through its variable (variable-changed rules run, nested); other controls go to the page', async () => {
    const vars: Record<string, unknown> = {}
    const client = vi.fn(async (a: RuleAction) => (a.type === 'read_control' ? 'Hello' : null))
    const env: EngineEnv = {
      scope: () => ({ param: {}, var: { ...vars }, sys: {} as never, filter: {} }),
      setVariable: (n, v) => { const previous = vars[n]; vars[n] = v; return { changed: previous !== v, previous } },
      runClient: client, runServer: async () => null,
      controlOf: (id) => (id === 'name' ? { type: 'input', variable: 'customer' } : id === 'title' ? { type: 'heading' } : null),
    }
    const onChange = rule([{ type: 'set_control', widget: 'title', value: 'Hi {{var.customer}}' }], { type: 'variable_changed', variable: 'var.customer' })
    const main = rule([{ type: 'set_control', widget: 'name', value: 'Acme' }, { type: 'read_control', widget: 'title', output: { var: 'greeting' } }])
    onChange.id = 'r2'
    await runRules([main, onChange], { type: 'page_loaded', payload: {} }, env)
    expect(vars.customer).toBe('Acme')
    expect(client.mock.calls.map(([a]) => a.type)).toEqual(['set_control', 'read_control'])
    expect(vars.greeting).toBe('Hello')
  })

  it('the page runtime writes Heading / Rich text text and reads controls', () => {
    const rt = src('components/apps/runtime.tsx')
    expect(rt).toMatch(/case "set_control":/)
    expect(rt).toMatch(/case "read_control": return readControl/)
    expect(rt).toMatch(/controlOf/)
    expect(src('components/apps/widgets/widget-view.tsx')).toMatch(/override !== null\) config = \{ \.\.\.c, html: override\.split/)
  })
})
