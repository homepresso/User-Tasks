/**
 * R1: every action may store its output — a part of it (path), the columns
 * of a list (rows of picked columns, or a record), replace or append — with
 * result_var still read as output { var }. Server actions arrive projected.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  inferVariableType, mapRuleOutput, normaliseRules, outputOf, projectServerResult, renameVariableInRules, ruleProblems, runRules, setActionOutput, undeclaredWrites,
  type AppRule, type EngineEnv, type RuleAction,
} from '@/lib/apps/rules'
import { projectResult, pickColumns } from '@/lib/forms/action-outputs'
import { MAX_MEMORY_VALUE_BYTES, MAX_VALUE_BYTES, withinBudget } from '@/lib/apps/variables'
import { columnNameFor, samplePaths } from '@/components/apps/rules-builder'

const T = '11111111-1111-4111-8111-111111111111'
const rule = (then: unknown[], extra: Record<string, unknown> = {}): AppRule => normaliseRules([{ id: 'r', when: { type: 'page_loaded' }, then, ...extra }])[0]
const api = { data: { items: [{ customer: { name: 'Acme', tier: 'gold' }, amount: 12, secret: 'x' }, { customer: { name: 'Bolt' }, amount: 3, secret: 'y' }] } }

describe('outputOf / setActionOutput', () => {
  it('reads output, else result_var', () => {
    expect(outputOf({ result_var: 'a' })).toEqual({ var: 'a' })
    expect(outputOf({ result_var: 'a', output: { var: 'b', path: 'x' } })).toEqual({ var: 'b', path: 'x' })
    expect(outputOf({})).toBeNull()
  })

  it('writes the new shape; a plain store keeps result_var for older readers; null clears both', () => {
    const a = { type: 'table_lookup', table_id: T, limit: 1, result_var: 'old' } as RuleAction
    expect(setActionOutput(a, { var: 'v' })).toMatchObject({ output: { var: 'v' }, result_var: 'v' })
    const shaped = setActionOutput(a, { var: 'v', path: 'data', columns: { n: 'name' }, mode: 'append' })
    expect(shaped).toMatchObject({ output: { var: 'v', path: 'data', columns: { n: 'name' }, mode: 'append' } })
    expect(shaped).not.toHaveProperty('result_var')
    expect(setActionOutput(a, { var: 'v', path: null, columns: {}, mode: 'replace' }).output).toEqual({ var: 'v' })
    const cleared = setActionOutput(a, null)
    expect(cleared).not.toHaveProperty('output')
    expect(cleared).not.toHaveProperty('result_var')
  })
})

describe('mapRuleOutput (reusing lib/forms/action-outputs)', () => {
  it('path, then columns: a list → rows of the picked columns', () => {
    expect(mapRuleOutput(api, { var: 'v', path: 'data.items', columns: { name: 'customer.name', total: 'amount' } })).toEqual([{ name: 'Acme', total: 12 }, { name: 'Bolt', total: 3 }])
  })
  it('one object → a record of the columns; no columns → the part as it is', () => {
    expect(mapRuleOutput(api, { var: 'v', path: 'data.items[0]', columns: { name: 'customer.name' } })).toEqual({ name: 'Acme' })
    expect(mapRuleOutput(api, { var: 'v', path: 'data.items[1].customer' })).toEqual({ name: 'Bolt' })
    expect(mapRuleOutput(api, { var: 'v', path: 'nope' })).toBeNull()
  })
  it('append adds to the current rows; projected skips path / columns', () => {
    expect(mapRuleOutput([{ a: 1 }], { var: 'v', mode: 'append' }, { current: [{ a: 0 }] })).toEqual([{ a: 0 }, { a: 1 }])
    expect(mapRuleOutput({ a: 1 }, { var: 'v', mode: 'append' }, { current: null })).toEqual([{ a: 1 }])
    expect(mapRuleOutput({ n: 1 }, { var: 'v', path: 'zzz' }, { projected: true })).toEqual({ n: 1 })
  })
  it('never walks into __proto__; column helpers', () => {
    expect(pickColumns({ a: { b: 1 } }, { x: 'a.b', y: '__proto__.polluted' })).toEqual({ x: 1 })
    expect(projectResult([1, 2], null, { x: 'a' })).toEqual([{}, {}])
  })
  it('projectServerResult uses the saved output only when it projects', () => {
    expect(projectServerResult({ output: { var: 'v', path: 'data.items[0].amount' } }, api)).toBe(12)
    expect(projectServerResult({ result_var: 'v' }, api)).toBe(api)
  })
})

describe('the engine stores outputs', () => {
  const env = (vars: Record<string, unknown>, client: unknown, server: unknown) => {
    const setVariable = vi.fn((name: string, value: unknown) => { const previous = vars[name]; vars[name] = value; return { changed: true, previous } })
    const e: EngineEnv = { scope: () => ({ param: {}, var: { ...vars }, sys: {} as never, filter: {} }), setVariable, runClient: async () => client, runServer: async () => server }
    return { e, setVariable }
  }
  it('browser actions map in the engine; server ones arrive projected; append reads the current value', async () => {
    const vars: Record<string, unknown> = { rows: [{ name: 'Old' }] }
    const { e, setVariable } = env(vars, { form_id: 'f', params: { a: '1' } }, [{ name: 'New' }])
    await runRules([rule([
      { type: 'open_target', target: { kind: 'url', url: 'https://x' }, output: { var: 'opened', path: 'params.a' } },
      { type: 'call_reference', reference_id: T, inputs: {}, output: { var: 'rows', columns: { name: 'customer.name' }, mode: 'append' } },
      { type: 'table_lookup', table_id: T, limit: 1, result_var: 'legacy' },
    ])], { type: 'page_loaded', payload: {} }, e)
    expect(setVariable).toHaveBeenCalledWith('opened', '1')
    expect(setVariable).toHaveBeenCalledWith('rows', [{ name: 'Old' }, { name: 'New' }])
    expect(setVariable).toHaveBeenCalledWith('legacy', [{ name: 'New' }])
  })
  it('in-memory variables take up to 64 KB; URL ones stay at 8 KB', () => {
    const big = 'x'.repeat(20_000)
    expect(withinBudget(big)).toBe(false)
    expect(withinBudget(big, MAX_MEMORY_VALUE_BYTES)).toBe(true)
    expect(MAX_VALUE_BYTES).toBe(8 * 1024)
  })
})

describe('checks, types, renames', () => {
  const known = { params: [], vars: ['rows', 'name'], varTypes: new Map([['rows', 'list' as const], ['name', 'text' as const]]), filters: [], widgets: new Map(), pages: [] }
  it('ruleProblems: undeclared output, append to a non-list, a path on an action with no data', () => {
    const p = ruleProblems([rule([
      { type: 'table_lookup', table_id: T, limit: 2, output: { var: 'missing' } },
      { type: 'table_lookup', table_id: T, limit: 2, output: { var: 'name', mode: 'append' } },
      { type: 'message', text: 'x', output: { var: 'rows', path: 'a' } },
      { type: 'table_lookup', table_id: T, limit: 2, output: { var: 'rows', mode: 'append', columns: { a: 'b' } } },
    ])], known)
    expect(p.map((x) => [x.path, x.level])).toEqual([['then.0', 'warning'], ['then.1', 'error'], ['then.2', 'warning']])
  })
  it('type inference follows the output shape', () => {
    expect(inferVariableType({ type: 'call_reference', output: { var: 'v', columns: { a: 'b' } } })).toBe('list')
    expect(inferVariableType({ type: 'table_lookup', limit: 1, output: { var: 'v', columns: { a: 'b' } } })).toBe('record')
    expect(inferVariableType({ type: 'table_lookup', limit: 1, output: { var: 'v', mode: 'append' } })).toBe('list')
    expect(undeclaredWrites([rule([{ type: 'call_reference', reference_id: T, inputs: {}, output: { var: 'custs', columns: { a: 'b' } } }])], [])).toEqual([expect.objectContaining({ name: 'custs', type: 'list' })])
  })
  it('renaming a variable renames output.var', () => {
    const [r] = renameVariableInRules([rule([{ type: 'table_lookup', table_id: T, limit: 1, output: { var: 'rows', path: 'var' } }])], 'rows', 'items')
    expect((r.then[0] as { output: { var: string; path: string } }).output).toEqual({ var: 'items', path: 'var' })
  })
})

describe('designer helpers', () => {
  it('samplePaths: parts to keep, columns inside the chosen list', () => {
    const p = samplePaths(api, 'data.items')
    expect(p.parts.map((x) => x.path)).toContain('data.items')
    expect(p.columns.map((x) => x.path)).toEqual(expect.arrayContaining(['customer.name', 'amount']))
  })
  it('columnNameFor: the last segment, unique', () => {
    expect(columnNameFor('customer.name', [])).toBe('name')
    expect(columnNameFor('customer.name', ['name'])).toBe('customer_name')
    expect(columnNameFor('items[0].id', [])).toBe('id')
  })
})
