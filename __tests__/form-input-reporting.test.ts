/**
 * The form service reports what it would otherwise silently rewrite
 * (review F2): unknown field types, duplicate keys, unknown rule events /
 * actions and unknown condition operators are refused; aliases (select →
 * choice, ">=" → gte…) are stored as the real names with a warning. The
 * Agent's own patterns round-trip through the real validateFormContent.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- JSON inputs */
import { describe, expect, it } from 'vitest'
import { checkFormButtons, validateFormContent, withContentWarnings, buttonCheckResult } from '@/lib/services/forms'
import { fieldInputProblems, normalizeTaskFields, resolveFieldType } from '@/lib/task-field-schema'
import { formRuleInputProblems, formRuleVocabulary, layoutFormRules } from '@/lib/forms/form-rules'
import { resolveConditionOperator } from '@/lib/forms/data-table'
import { draftOnlyArgs } from '@/lib/assistants/tools/designer'
import { SOLUTION_PATTERNS } from '@/lib/assistants/tools/node-reference'
import { assistantInstructions } from '@/lib/assistants/prompts'

const ok = (fields: unknown[], layout?: unknown) => validateFormContent({ fields, layout }, { tenantId: 't' })

describe('field types', () => {
  it('aliases are stored as the real type, with options kept and a warning', () => {
    const r = ok([
      { key: 'category', label: 'Category', type: 'select', options: ['Travel', 'Meals'], required: true },
      { key: 'how', label: 'How', type: 'radio', options: ['A', 'B'] },
      { key: 'urgent', label: 'Urgent', type: 'checkbox' },
      { key: 'receipt', label: 'Receipt', type: 'file', required: true },
      { key: 'owner', label: 'Owner', type: 'person' },
    ])
    const byKey = Object.fromEntries((r.stored.fields as any[]).map((f) => [f.key, f]))
    expect(byKey.category).toMatchObject({ type: 'choice', options: ['Travel', 'Meals'], required: true })
    expect(byKey.how).toMatchObject({ type: 'choice', display: 'radio' })
    expect(byKey.urgent.type).toBe('boolean')
    expect(byKey.receipt).toMatchObject({ type: 'attachments', required: true })
    expect(byKey.owner.type).toBe('user')
    expect(r.warnings).toHaveLength(5)
    expect(r.warnings[0]).toBe('field "category": type "select" is stored as "choice" — use "choice"')
  })

  it('an unknown type is refused (it used to become text and lose its settings)', () => {
    expect(() => ok([{ key: 'x', label: 'X', type: 'slider_widget' }])).toThrow(/unknown type "slider_widget" — one of text, textarea/)
    expect(resolveFieldType('nope')).toBeNull()
  })

  it('duplicate keys are refused (the second used to be dropped)', () => {
    expect(() => ok([{ key: 'amount', label: 'Amount', type: 'number' }, { key: 'amount', label: 'Amount (dup)', type: 'currency' }])).toThrow(/the key "amount" is used by another field/)
  })

  it('normalizeTaskFields maps aliases too (forms on workflow steps)', () => {
    expect(normalizeTaskFields([{ key: 'a', label: 'A', type: 'select', options: ['x'] }])[0]).toMatchObject({ type: 'choice', options: ['x'] })
    expect(fieldInputProblems([{ key: 'a', label: 'A', type: 'text' }])).toEqual({ errors: [], warnings: [] })
  })
})

describe('rules', () => {
  const fields = [{ key: 'amount', label: 'Amount', type: 'number' }, { key: 'go', label: 'Go', type: 'button', button: { actions: [] } }, { key: 'items', label: 'Items', type: 'list', list: { columns: [{ key: 'qty', label: 'Qty', type: 'number' }] } }]

  it('unknown events, unknown actions and unknown operators are refused, all listed', () => {
    const layout = { rules: [
      { name: 'bad event', event: 'click', target: 'go', then: [{ type: 'clear_values', fields: ['amount'] }] },
      { name: 'bad action', event: 'button_click', target: 'go', then: [{ type: 'add_row', list_field: 'items' }] },
      { name: 'bad op', event: 'value_change', target: 'amount', if: { match: 'all', conditions: [{ column: 'amount', operator: 'bigger', value: '3' }] }, then: [{ type: 'clear_values', fields: ['amount'] }] },
    ] }
    try { ok(fields, layout); expect.unreachable() } catch (e: any) {
      expect(e.message).toMatch(/^3 problems/)
      expect(e.message).toContain('rule "bad event": unknown event "click"')
      expect(e.message).toContain('rule "bad action": unknown action type "add_row"')
      expect(e.message).toContain('rule "bad op": unknown condition operator "bigger"')
    }
  })

  it('a rule-only action on a button says where it belongs', () => {
    const r = formRuleInputProblems(null, [{ key: 'go', type: 'button', button: { actions: [{ type: 'add_list_row', list_field: 'items' }] } }])
    expect(r.errors[0]).toMatch(/only works in a rule/)
  })

  it('operator aliases are stored as the real operator, with a warning', () => {
    const layout = { rules: [{ id: 'r', event: 'value_change', target: 'amount', if: { match: 'all', conditions: [{ column: 'amount', operator: '>=', value: '3' }] }, then: [{ type: 'clear_values', fields: ['amount'] }] }] }
    const r = ok(fields, layout)
    expect((layoutFormRules(r.stored.layout)[0].if!.conditions[0] as any).operator).toBe('gte')
    expect(r.warnings).toEqual(['rule "r": operator ">=" is stored as "gte" — use "gte"'])
    expect(resolveConditionOperator('less_than_or_equal')).toBe('lte')
  })

  it('warnings reach the write result next to the button check', () => {
    const check = withContentWarnings(checkFormButtons(fields, null, false).check, ['w1'])
    expect(buttonCheckResult(check).warnings).toEqual(['w1'])
  })
})

describe('the Agent\'s patterns round-trip through the real service', () => {
  it('every pattern form keeps its fields, types and rules', () => {
    const forms = Object.entries(SOLUTION_PATTERNS).flatMap(([name, p]: [string, any]) => [p, p?.args, p?.form].filter((x) => x && Array.isArray(x.fields)).map((x) => ({ name, ...x })))
    expect(forms.length).toBeGreaterThan(3)
    for (const f of forms) {
      if (JSON.stringify(f.fields).includes('{{ref:')) continue // plan references are substituted at build time
      const args = draftOnlyArgs('forms_create', { name: f.name, fields: f.fields, layout: f.layout })
      const { stored, warnings } = validateFormContent(args as any, { tenantId: 't' })
      expect((stored.fields as any[]).map((x) => [x.key, x.type]), f.name).toEqual(f.fields.map((x: any) => [x.key, x.type]))
      expect(layoutFormRules(stored.layout).length, f.name).toBe((f.layout?.rules ?? []).length)
      expect(warnings, f.name).toEqual([])
    }
  })

  it('the instructions name real field types only', () => {
    const text = assistantInstructions('designer')
    expect(text).not.toMatch(/select \/ radio with its options, checkbox, file/)
    expect(text).toContain('boolean for a checkbox, attachments for a file')
  })
})

describe('vocabulary', () => {
  it('comes from the real enums', () => {
    const v = formRuleVocabulary()
    expect(v.events).toContain('button_click')
    expect(v.actions).toContain('add_list_row')
    expect(v.button_actions).not.toContain('add_list_row')
    expect(v.operators).toEqual(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'in', 'is_set', 'is_not_set'])
  })
})

describe('the Agent\'s form reference and the MCP help carry the vocabulary', () => {
  it('workflow_node_reference items ["form"] and form patterns include it, generated from the enums', async () => {
    const { buildReference } = await import('@/lib/assistants/tools/node-reference')
    const { TASK_FIELD_TYPES } = await import('@/lib/task-field-schema')
    const r: any = buildReference({ items: ['form'] }, { itemSchema: () => ({ description: 'd', parameters: {} }) })
    expect(r.form_vocabulary.field_types).toEqual(TASK_FIELD_TYPES)
    expect(r.form_vocabulary.events).toEqual(formRuleVocabulary().events)
    expect(r.form_vocabulary.operators).toContain('lte')
    const p: any = buildReference({ patterns: ['list_field'] }, { itemSchema: () => null })
    expect(p.form_vocabulary.actions).toContain('add_list_row')
    const wf: any = buildReference({ types: ['user_task'] }, { itemSchema: () => null })
    expect(wf.form_vocabulary).toBeUndefined()
  })

  it('forms_create layout help lists every event, action and operator', async () => {
    const { createMcpServer, getMcpToolCatalog } = await import('@/lib/mcp/server')
    createMcpServer({ tenantId: 't', supabase: {}, actingUserId: 'u', keyType: 'tenant', scopes: { workflow_ids: [], table_ids: [] } } as any)
    const tool: any = getMcpToolCatalog().tools.find((t: any) => t.name === 'forms_create')
    const layoutHelp = JSON.stringify(tool.inputSchema)
    const v = formRuleVocabulary()
    for (const word of [...v.events, ...v.actions, ...v.operators]) expect(layoutHelp).toContain(word)
  })
})
