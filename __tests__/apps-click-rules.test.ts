/**
 * F6: widget settings "On click" → Open a form (the clicked value passed) /
 * Open a page / Run a workflow writes an ordinary page rule the Rules
 * dialog shows and edits; it validates and runs like any rule.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { clickKindOf, clickRuleFor, clickRulesOf, defaultClickParams, defaultWorkflowInputs } from '@/lib/apps/click-rules'
import { appRuleSchema, ruleMatches, ruleProblems } from '@/lib/apps/rules'

const FORM = '0f000000-0000-4000-8000-0000000000f1'
const WF = '22222222-2222-4222-8222-222222222222'
const grid = { id: 'customers', type: 'data_grid', title: 'Customers' }

describe('On click → a rule', () => {
  it('knows each widget\'s click', () => {
    expect(clickKindOf('data_grid')).toBe('row_click')
    expect(clickKindOf('card_view')).toBe('card_click')
    expect(clickKindOf('chart')).toBe('segment_click')
    expect(clickKindOf('heading')).toBeNull()
  })

  it('Open a form: a valid page rule on this widget, opening in a panel with the parameters', () => {
    const rule = clickRuleFor(grid, { kind: 'form', form_id: FORM, params: { customer_id: { from: 'event', key: 'value' } } }, ['rule_1'])
    expect(appRuleSchema.safeParse(rule).success).toBe(true)
    expect(rule).toMatchObject({ id: 'rule_2', name: 'Customers clicked → open a form', when: { type: 'row_click', widget: 'customers' } })
    expect(rule.then[0]).toMatchObject({ type: 'open_target', target: { kind: 'form', form_id: FORM, params: { customer_id: { from: 'event', key: 'value' } } }, open_mode: { mode: 'panel_right' } })
    expect(ruleMatches(rule, { type: 'row_click', widget: 'customers', payload: {} })).toBe(true)
    expect(ruleProblems([rule], { params: [], vars: [], filters: [], widgets: new Map([['customers', { type: 'data_grid' }]]), pages: [] })).toEqual([])
  })

  it('Open a page and Run a workflow', () => {
    const page = clickRuleFor({ id: 'c', type: 'chart' }, { kind: 'page', page_slug: 'details' }, [], 'Details')
    expect(page).toMatchObject({ name: 'c clicked → open Details', when: { type: 'segment_click', widget: 'c' } })
    expect(page.then[0]).toMatchObject({ type: 'open_target', target: { kind: 'page', page_slug: 'details' } })
    const wf = clickRuleFor(grid, { kind: 'workflow', workflow_id: WF }, [])
    expect(appRuleSchema.safeParse(wf).success).toBe(true)
    expect(wf.then.map((a) => a.type)).toEqual(['start_workflow', 'message'])
    expect(wf.then[0]).toMatchObject({ inputs: { value: '{{event.value}}', label: '{{event.label}}', row_id: '{{event.row.id}}' } })
    expect(defaultWorkflowInputs('gauge')).toEqual({ value: '{{event.value}}', label: '{{event.label}}' })
  })

  it('lists the rules a widget\'s click runs', () => {
    const a = clickRuleFor(grid, { kind: 'page', page_slug: 'x' }, [])
    const other = { ...a, id: 'rule_9', when: { type: 'page_loaded' as const } }
    expect(clickRulesOf([a, other], 'customers').map((r) => r.id)).toEqual([a.id])
  })

  it('prefills form parameters from the click: matching columns, then the clicked value', () => {
    const keys = ['id', 'row.id', 'value', 'label', 'row.email']
    expect(defaultClickParams([{ name: 'email' }, { name: 'customer_id', required: true }], keys)).toEqual({ email: { from: 'event', key: 'row.email' }, customer_id: { from: 'event', key: 'value' } })
    expect(defaultClickParams([{ name: 'ref' }], keys)).toEqual({ ref: { from: 'event', key: 'value' } })
    expect(defaultClickParams([{ name: 'label' }], keys)).toEqual({ label: { from: 'event', key: 'label' } })
    expect(defaultClickParams([], keys)).toEqual({})
  })

  it('the builder shows On click under the widget settings and opens Rules on the rule', () => {
    const view = readFileSync(path.resolve(__dirname, '../components/apps/app-page-view.tsx'), 'utf8')
    expect(view).toMatch(/<ClickRulesEditor[^>]*onRulesChange=\{setRules\}/)
    expect(view).toMatch(/focusRule=\{focusRule\}/)
  })
})
