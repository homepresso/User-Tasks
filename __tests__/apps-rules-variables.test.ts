/**
 * B5: `then.0: Unknown variable "var1"` — rules never get a made-up
 * variable, variables can be created inline (type inferred), renames reach
 * the rules, app rules are checked against app variables only, and
 * apps_plan (compileAppSpec) declares variables rules store into, with a
 * plan warning, and checks the rules it writes.
 */
import { describe, expect, it } from 'vitest'
import { inferVariableType, normaliseRules, renameVariableInRules, ruleProblems, undeclaredWrites, type AppRule } from '@/lib/apps/rules'
import { compileAppSpec } from '@/lib/apps/spec'
import { applyRenames, effectiveRenames, newAction, rulesScopeDecls, trackRename } from '@/components/apps/rules-builder'

const rule = (raw: Record<string, unknown>): AppRule => normaliseRules([{ id: 'rule_1', when: { type: 'page_loaded' }, ...raw }])[0]

describe('no made-up variables', () => {
  const ctx = { filters: [], pages: [], decls: { params: [], variables: [] } }
  it('"Set variable(s)" uses the given / first declared variable, never "var1"', () => {
    expect(newAction('set_variable', ctx as any, 'customer')).toEqual({ type: 'set_variable', values: [{ name: 'customer', value: '' }] })
    expect(newAction('set_variable', { ...ctx, decls: { params: [], variables: [{ name: 'total', type: 'number', url: false }] } } as any)).toMatchObject({ values: [{ name: 'total' }] })
    expect(JSON.stringify(newAction('set_variable', ctx as any))).not.toContain('var1')
  })
})

describe('type inference for a new variable', () => {
  it('follows what stores into it', () => {
    expect(inferVariableType({ type: 'table_lookup', limit: 1 })).toBe('record')
    expect(inferVariableType({ type: 'table_lookup', limit: 5 })).toBe('list')
    expect(inferVariableType({ type: 'call_reference' })).toBe('record')
    expect(inferVariableType({ type: 'confirm' })).toBe('boolean')
    expect(inferVariableType({ type: 'set_variable' })).toBe('text')
  })

  it('undeclaredWrites lists set_variable targets and results that are not declared', () => {
    const r = rule({ then: [
      { type: 'set_variable', values: [{ name: 'picked', value: '{{event.value}}' }, { name: 'known', value: '1' }] },
      { type: 'table_lookup', table_id: '11111111-1111-4111-8111-111111111111', limit: 3, result_var: 'rows' },
    ] })
    expect(undeclaredWrites([r], ['known'])).toEqual([
      { name: 'picked', type: 'text', rule: 'rule_1', path: 'then.0' },
      { name: 'rows', type: 'list', rule: 'rule_1', path: 'then.1' },
    ])
  })
})

describe('renames reach the rules', () => {
  const r = rule({
    when: { type: 'variable_changed', variable: 'var.cust' },
    if: { match: 'all', conditions: [{ column: 'var.cust', operator: 'is_set' }] },
    then: [
      { type: 'set_variable', values: [{ name: 'cust', value: '{{var.cust}}-{{var.customer}}' }] },
      { type: 'message', text: 'Hi {{= var.cust.name }}' },
      { type: 'call_reference', reference_id: '11111111-1111-4111-8111-111111111111', inputs: {}, result_var: 'cust' },
      { type: 'open_target', target: { kind: 'form', form_id: '11111111-1111-4111-8111-111111111111', params: { c: { from: 'variable', name: 'cust' } } } },
    ],
  })

  it('renameVariableInRules rewrites targets, results, the trigger, value sources and templates (not similar names)', () => {
    const [out] = renameVariableInRules([r], 'cust', 'client')
    const text = JSON.stringify(out)
    expect(text).not.toMatch(/var\.cust\b(?!omer)/)
    expect(out.when.variable).toBe('var.client')
    expect((out.then[0] as any).values[0]).toEqual({ name: 'client', value: '{{var.client}}-{{var.customer}}' })
    expect((out.then[1] as any).text).toBe('Hi {{= var.client.name }}')
    expect((out.then[2] as any).result_var).toBe('client')
    expect((out.then[3] as any).target.params.c).toEqual({ from: 'variable', name: 'client' })
    expect((out.if as any).conditions[0].column).toBe('var.client')
    // The renamed rule is clean against the renamed declarations.
    expect(ruleProblems([out], { params: [], vars: ['client', 'customer'], filters: [], widgets: new Map(), pages: [] }).filter((p) => /Unknown/.test(p.message))).toEqual([])
  })

  it('tracks a rename typed key by key, and swaps safely', () => {
    let ren: Record<string, string> = {}
    for (const [from, to] of [['cust', 'c'], ['c', 'cl'], ['cl', 'client']]) ren = trackRename(ren, ['cust'], from, to)
    expect(ren).toEqual({ cust: 'client' })
    expect(effectiveRenames(ren, [{ name: 'client' }])).toEqual([['cust', 'client']])
    // Removed afterwards: nothing to rename.
    expect(effectiveRenames(ren, [])).toEqual([])
    const a = rule({ then: [{ type: 'set_variable', values: [{ name: 'x', value: '{{var.y}}' }] }] })
    const [swapped] = applyRenames([a], [['x', 'y'], ['y', 'x']])
    expect((swapped.then[0] as any).values[0]).toEqual({ name: 'y', value: '{{var.x}}' })
  })
})

describe('scope-correct checks', () => {
  it('app rules see app variables only; page rules see both', () => {
    const app = { params: [], variables: [{ name: 'appVar', type: 'text' as const, url: false }] }
    const page = { params: [], variables: [{ name: 'pageVar', type: 'text' as const, url: false }] }
    expect(rulesScopeDecls('app', app, page).variables.map((v) => v.name)).toEqual(['appVar'])
    expect(rulesScopeDecls('page', app, page).variables.map((v) => v.name)).toEqual(['appVar', 'pageVar'])
    const r = rule({ then: [{ type: 'set_variable', values: [{ name: 'pageVar', value: '1' }] }] })
    const check = (scope: 'app' | 'page') => ruleProblems([r], { params: [], vars: rulesScopeDecls(scope, app, page).variables.map((v) => v.name), filters: [], widgets: new Map(), pages: [] })
    expect(check('app').some((p) => p.level === 'error' && /pageVar/.test(p.message))).toBe(true)
    expect(check('page').some((p) => p.level === 'error')).toBe(false)
  })
})

describe('apps_plan declares what rules store into', () => {
  const spec = (pageRules: unknown[], appRules?: unknown[]) => ({
    app: { name: 'Claims', ...(appRules ? { rules: appRules } : {}) },
    pages: [{ title: 'Home', widgets: [{ type: 'text', title: 'Hello', config: { html: '<p>Hi {{var.picked}}</p>' } }], rules: pageRules }],
  })

  it('a page rule storing into an undeclared variable: the page declares it (type inferred) and the plan says so — no B5 problem', () => {
    const r = compileAppSpec(spec([{ id: 'rule_1', when: { type: 'page_loaded' }, then: [
      { type: 'set_variable', values: [{ name: 'picked', value: 'x' }] },
      { type: 'table_lookup', table_id: '11111111-1111-4111-8111-111111111111', limit: 1, result_var: 'claim' },
    ] }]), null)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const vars = r.compiled.doc.pages[0].layout.variables ?? []
    expect(vars.map((v) => [v.name, v.type])).toEqual([['picked', 'text'], ['claim', 'record']])
    expect(r.compiled.warnings.join('\n')).toMatch(/declares page variable “picked” \(text\)/)
    expect(r.compiled.warnings.join('\n')).toMatch(/declares page variable “claim” \(record\)/)
    expect(r.compiled.warnings.join('\n')).not.toMatch(/Unknown variable/)
  })

  it('an app rule declares an app variable', () => {
    const r = compileAppSpec(spec([], [{ id: 'app_1', when: { type: 'page_loaded' }, then: [{ type: 'set_variable', values: [{ name: 'region', value: 'EU' }] }] }]), null)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.compiled.app?.variables ?? []).map((v: any) => v.name)).toEqual(['region'])
    expect(r.compiled.warnings.join('\n')).toMatch(/Declares app variable “region”/)
  })

  it('rule errors the builder would show block the plan (a page that is not in the app)', () => {
    const r = compileAppSpec(spec([{ id: 'rule_1', when: { type: 'page_loaded' }, then: [{ type: 'navigate', page_slug: 'nowhere', params: {} }] }]), null)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join('\n')).toMatch(/rule “rule_1” › then\.0: The page “nowhere” is not in this app/)
  })

  it('an unknown {{var.x}} read is a warning with the fix', () => {
    const r = compileAppSpec(spec([{ id: 'rule_1', when: { type: 'page_loaded' }, then: [{ type: 'message', text: 'Hi {{var.ghost}}' }] }]), null)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.compiled.warnings.join('\n')).toMatch(/Unknown variable “ghost”.*declare it/)
  })
})
