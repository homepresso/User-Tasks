/**
 * The Agent and dead Button fields: the form service's button check in tool
 * results (checkFormButtons / buttonCheckResult), build_plan carrying the
 * create tools' auto_wired / issues through to its result, the same form
 * self-check on the single forms_create / forms_update path, the build
 * reference emitting patterns first (never the part cut), the history's
 * truncation marker and the designer Checks finding. No model is called.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- tool payloads are JSON */
import { describe, expect, it, vi } from 'vitest'
import { buttonCheckResult, checkFormButtons } from '@/lib/services/forms'
import { buildPlanTools, formSelfCheck, itemProblems, normalizePlan } from '@/lib/assistants/tools/build-plan'
import { designerTools, draftOnlyArgs, SELF_CHECK_PREFIX } from '@/lib/assistants/tools/designer'
import { buildReference, REFERENCE_BUDGET } from '@/lib/assistants/tools/node-reference'
import { MAX_MESSAGE_CHARS, sanitizeHistory } from '@/lib/assistants/engine'
import { buttonCheckFindings } from '@/lib/forms/button-wiring'
import { layoutFormRules } from '@/lib/forms/form-rules'
import type { AssistantEvent } from '@/lib/assistants/types'
import { EXPENSE_CLAIM_FIELDS } from './fixtures/expense-claim-form'

const DEAD = [{ key: 'name', label: 'Name', type: 'text' }, { key: 'go', label: 'Go', type: 'button', button: { actions: [], style: 'primary' } }]

describe('form service button check', () => {
  it('wires for agents and reports what it added', () => {
    const { layout, check } = checkFormButtons(EXPENSE_CLAIM_FIELDS, null, true)
    expect(layoutFormRules(layout)).toHaveLength(1)
    expect(check?.auto_wired[0]).toContain('Add expense')
    expect(check?.issues).toEqual([])
    expect(buttonCheckResult(check)).toEqual({ auto_wired: check!.auto_wired })
  })

  it('without wiring (REST, people) only reports; an issue comes with the "resolve before you finish" note', () => {
    const plain = checkFormButtons(EXPENSE_CLAIM_FIELDS, null, false)
    expect(plain.layout).toBeNull()
    expect(plain.check?.issues[0]).toMatch(/Button "add_item" \(Add expense\) does nothing/)
    const dead = buttonCheckResult(checkFormButtons(DEAD, null, true).check)
    expect(dead.issues).toHaveLength(1)
    expect(String(dead.note)).toMatch(/Resolve every issue/)
    expect(checkFormButtons([{ key: 'a', label: 'A', type: 'text' }], null, true).check).toBeNull()
  })
})

describe('build_plan', () => {
  const env = (events: AssistantEvent[]) => ({ emit: (e: AssistantEvent) => events.push(e), toolCallId: 'p1' })

  it('carries each create result\'s auto_wired / issues into its warnings, per item, and asks to fix ISSUEs first', async () => {
    const call = vi.fn(async (tool: string, args: any) => ({ created: true, form: { id: `id-${args.name}`, name: args.name }, auto_wired: ['Button "add_item" (Add expense) had no click rule: added …'], issues: args.name === 'B' ? ['Button "go" (Go) does nothing: …'] : undefined }))
    const tools = buildPlanTools({ call, allowedTools: new Set(['forms_create']), draftOnly: draftOnlyArgs })
    const { result } = await tools[0].run({ items: [{ key: 'a', kind: 'form', name: 'A', args: { fields: EXPENSE_CLAIM_FIELDS } }, { key: 'b', kind: 'form', name: 'B', args: { fields: DEAD } }] }, env([])) as any
    expect(result.status).toBe('completed')
    expect(result.warnings).toContain('A: Button "add_item" (Add expense) had no click rule: added …')
    expect(result.warnings).toContain('B: ISSUE — Button "go" (Go) does nothing: …')
    expect(result.note).toMatch(/^First fix every ISSUE/)
  })

  it('checks items before the card: the expense form passes (wired), a dead button is a problem', () => {
    const items = normalizePlan([{ key: 'a', kind: 'form', name: 'Expense claim', args: { fields: EXPENSE_CLAIM_FIELDS } }, { key: 'b', kind: 'form', name: 'Dead', args: { fields: DEAD } }])
    expect(itemProblems(items[0], items)).toEqual([])
    expect(itemProblems(items[1], items).join('\n')).toMatch(/Button "go" \(Go\) does nothing/)
    // Without the wiring the List would also be reported as unfillable.
    expect(formSelfCheck(EXPENSE_CLAIM_FIELDS, null).auto_wired).toHaveLength(1)
  })
})

describe('single forms_create / forms_update path', () => {
  const FORM_ID = '6f1d2c3b-1a2b-4c3d-8e9f-0a1b2c3d4e5f'
  function server(current: any) {
    const handlers = new Map<string, any>()
    return {
      getHandler: (name: string) => {
        if (!handlers.has(name)) handlers.set(name, vi.fn(async () => ({ content: [{ type: 'text', text: JSON.stringify(name === 'forms_get' ? { form: current } : { created: true, form: { id: FORM_ID, name: 'X' } }) }] })))
        return handlers.get(name)
      },
    }
  }

  it('a dead button goes back to the model once (self-check), then the card warns', async () => {
    const tools = designerTools({ server: server(null) as any, permissions: new Set(['forms.view', 'forms.edit']), allTools: true })
    const create = tools.find((t) => t.name === 'forms_create')!
    const args = { name: 'Dead', fields: DEAD }
    await expect(create.confirm!(args)).rejects.toThrow(new RegExp(`${SELF_CHECK_PREFIX}: 1 form issue`))
    const card = await create.confirm!(args)
    expect(card.warnings[0]).toMatch(/1 form issue: Button "go"/)
  })

  it('the expense form passes and the card says which rule is added; the List rule problems are checked too', async () => {
    const tools = designerTools({ server: server(null) as any, permissions: new Set(['forms.view', 'forms.edit']), allTools: true })
    const create = tools.find((t) => t.name === 'forms_create')!
    const card = await create.confirm!({ name: 'Expense claim', fields: EXPENSE_CLAIM_FIELDS })
    expect(card.lines.some((l: string) => l.includes('Button “Add expense”: adds the rule'))).toBe(true)
    // A List nobody can fill (no inputs, no button): formRulesProblems runs here too.
    await expect(create.confirm!({ name: 'L', fields: [{ key: 'lines', label: 'Lines', type: 'list', list: { columns: [{ key: 'a', label: 'A', type: 'text' }] } }] })).rejects.toThrow(/nothing adds rows to this List/)
  })

  it('forms_update with only fields reads the draft layout to check', async () => {
    const current = { id: FORM_ID, name: 'X', fields: DEAD, layout: { rows: [], rules: [{ id: 'r', event: 'button_click', target: 'go', then: [{ type: 'clear_values', fields: ['name'] }] }] } }
    const tools = designerTools({ server: server(current) as any, permissions: new Set(['forms.view', 'forms.edit']), allTools: true })
    const update = tools.find((t) => t.name === 'forms_update')!
    const card = await update.confirm!({ form_id: FORM_ID, fields: DEAD })
    expect(card.warnings.some((w: string) => w.includes('form issue'))).toBe(false)
  })
})

describe('build reference', () => {
  it('patterns come first and are never what is cut; omitted sections are named', () => {
    const big = { description: 'x'.repeat(6000), parameters: { type: 'object', properties: { blob: { type: 'string', description: 'y'.repeat(12_000) } } } }
    const r = buildReference({ patterns: ['solution'], items: ['form', 'data_table', 'workflow', 'report'] }, { itemSchema: () => big })
    expect(Object.keys(r).indexOf('patterns')).toBeLessThan(Object.keys(r).indexOf('items'))
    expect(Object.keys(r).slice(0, 2)).toEqual(['form_vocabulary', 'patterns'])
    expect((r.patterns as any).list_field.layout.rules[0].then[0].type).toBe('add_list_row')
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(REFERENCE_BUDGET)
    expect(String(r.omitted)).toMatch(/call workflow_node_reference again with only items: \["/)
    // Small answers are untouched.
    const small = buildReference({ patterns: ['list_field'], items: ['form'] }, { itemSchema: () => ({ description: 'd', parameters: {} }) })
    expect(small.omitted).toBeUndefined()
    expect((small.items as any).form.description).toBe('d')
  })

  it('the list_field pattern uses USD', () => {
    expect(JSON.stringify(buildReference({ patterns: ['list_field'] }, { itemSchema: () => null }))).not.toContain('NZD')
  })
})

describe('history truncation marker', () => {
  it('an earlier tool result cut to size says so', () => {
    const out = sanitizeHistory([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'forms_get', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'forms_get', content: 'z'.repeat(MAX_MESSAGE_CHARS + 500) },
      { role: 'user', content: 'next' },
    ])
    const tool = out.find((m) => m.role === 'tool')!
    expect(String(tool.content)).toContain('[TRUNCATED: 500 more characters')
    expect(String(tool.content).startsWith('z'.repeat(100))).toBe(true)
  })
})

describe('designer Checks tab', () => {
  it('flags "Button with no action", with the Add row rule as the fix where unambiguous', () => {
    const findings = buttonCheckFindings(EXPENSE_CLAIM_FIELDS, null)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toBe('Button “Add expense” has no action')
    expect(findings[0].rule?.then[0]).toMatchObject({ type: 'add_list_row', list_field: 'lines' })
    const dead = buttonCheckFindings(DEAD, null)
    expect(dead[0].rule).toBeUndefined()
    expect(buttonCheckFindings(EXPENSE_CLAIM_FIELDS, { rules: [findings[0].rule] })).toEqual([])
  })
})

describe('item reference description cut', () => {
  it('a create tool description over 6,000 characters is cut with an explicit marker', async () => {
    const { getMcpToolCatalog } = await import('@/lib/mcp/server')
    const tools = designerTools({ server: { getHandler: () => undefined } as any, permissions: new Set(['workflows.view', 'workflows.create', 'workflows.edit', 'forms.view', 'forms.edit']), allTools: true })
    const ref = tools.find((t) => t.name === 'workflow_node_reference')!
    const full = String(getMcpToolCatalog().tools.find((t: any) => t.name === 'workflows_create')?.description ?? '')
    const { result } = await ref.run({ items: ['workflow'] }, { emit: () => {}, toolCallId: 'x' } as any) as any
    const desc = String(result.items.workflow.description ?? '')
    if (full.length > 6_000) expect(desc).toMatch(/\[TRUNCATED: \d+ more characters of the description/)
    else expect(desc).toBe(full)
  })
})
