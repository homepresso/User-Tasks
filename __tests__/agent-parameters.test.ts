import { describe, expect, it } from 'vitest'
import {
  AGENT_PARAMETER_LIMITS, AgentParameterError, agentParameterSpecs, coerceAgentParameters, coerceParameterValue, describeParameters,
  isReference, needsReadParameter, normalizeAgentParameters, parametersBlock, parametersForStorage, placeholderNames,
  readParameterPage, renderParameterPlaceholders, summarizeParameters, withContextBlocks, type AgentParameterSpec,
} from '@/lib/agents/parameters'
import { normalizeAgentOutputConfig } from '@/lib/agent-knowledge'
import { cachedAgentParameters, parameterMappingErrors, parameterMappingWarnings, runAgentParameterMappings } from '@/lib/agents/parameter-mappings'
import { validateWorkflow } from '@/lib/workflow-validation'
import { workflowReferenceWarnings } from '@/lib/workflow-integrity'

const TABLE = '11111111-1111-4111-8111-111111111111'
const ROW = '22222222-2222-4222-8222-222222222222'

const spec = (s: Partial<AgentParameterSpec> & { name: string; type: AgentParameterSpec['type'] }): AgentParameterSpec => s as AgentParameterSpec

describe('declarations', () => {
  it('normalises every type and keeps descriptions, defaults and fields', () => {
    const { parameters, errors } = normalizeAgentParameters([
      { name: 'customer', type: 'string', label: 'Customer', description: 'Who the invoice is for', required: true },
      { name: 'notes', type: 'text' },
      { name: 'amount', type: 'number', default: '12.5' },
      { name: 'urgent', type: 'boolean', default: 'yes' },
      { name: 'due', type: 'date' },
      { name: 'at', type: 'datetime' },
      { name: 'currency', type: 'choice', options: ['USD', 'EUR'], default: 'USD' },
      { name: 'address', type: 'object', fields: [{ name: 'city', type: 'string', required: true }] },
      { name: 'lines', type: 'collection', fields: [{ name: 'sku', type: 'string' }], max_items: 50, table_id: TABLE },
      { name: 'invoice', type: 'file' },
      { name: 'attachments', type: 'files' },
      { name: 'claim', type: 'record', table_id: TABLE },
    ])
    expect(errors).toEqual([])
    expect(parameters.map((p) => p.type)).toEqual(['string', 'text', 'number', 'boolean', 'date', 'datetime', 'choice', 'object', 'collection', 'file', 'files', 'record'])
    expect(parameters[2].default).toBe(12.5)
    expect(parameters[3].default).toBe(true)
    expect(parameters[7].fields?.[0]).toMatchObject({ name: 'city', required: true })
    expect(parameters[8]).toMatchObject({ max_items: 50, table_id: TABLE })
  })

  it('refuses bad names, duplicates, credentials, unknown types, empty choices and file defaults', () => {
    const { parameters, errors } = normalizeAgentParameters([
      { name: '1bad', type: 'string' },
      { name: '__proto__', type: 'string' },
      { name: 'api_key', type: 'string' },
      { name: 'dup', type: 'string' }, { name: 'DUP', type: 'string' },
      { name: 'weird', type: 'blob' },
      { name: 'pick', type: 'choice', options: [] },
      { name: 'doc', type: 'file', default: 'x' },
      { name: 'n', type: 'number', default: 'abc' },
    ])
    expect(parameters.map((p) => p.name)).toEqual(['dup', 'doc', 'n'])
    expect(errors.join('\n')).toMatch(/must start with a letter/)
    expect(errors.join('\n')).toMatch(/looks like a credential/)
    expect(errors.join('\n')).toMatch(/Two parameters are named "DUP"/)
    expect(errors.join('\n')).toMatch(/type "blob"/)
    expect(errors.join('\n')).toMatch(/needs at least one option/)
    expect(errors.join('\n')).toMatch(/can't have a default/)
    expect(errors.join('\n')).toMatch(/the default must be a number|default .*number/)
  })

  it('caps the count', () => {
    const many = Array.from({ length: AGENT_PARAMETER_LIMITS.maxParameters + 1 }, (_, i) => ({ name: `p${i}`, type: 'string' }))
    const { parameters, errors } = normalizeAgentParameters(many)
    expect(parameters).toHaveLength(AGENT_PARAMETER_LIMITS.maxParameters)
    expect(errors[0]).toMatch(/at most/)
  })

  it('old agents are unchanged: no parameters key in the normalised output config', () => {
    const out = normalizeAgentOutputConfig({ variables: [{ name: 'category', type: 'string', description: '' }] }) as unknown as Record<string, unknown>
    expect(out).not.toHaveProperty('parameters')
    expect(agentParameterSpecs({})).toEqual([])
    const withParams = normalizeAgentOutputConfig({ variables: [], parameters: [{ name: 'customer', type: 'string' }] }) as unknown as Record<string, unknown>
    expect(withParams.parameters).toEqual([{ name: 'customer', type: 'string' }])
  })
})

describe('coercion', () => {
  it('converts each scalar type', () => {
    expect(coerceParameterValue(spec({ name: 'a', type: 'string' }), 42)).toEqual({ ok: true, value: '42' })
    expect(coerceParameterValue(spec({ name: 'a', type: 'number' }), '1250.50')).toEqual({ ok: true, value: 1250.5 })
    expect(coerceParameterValue(spec({ name: 'a', type: 'number' }), 'lots').ok).toBe(false)
    expect(coerceParameterValue(spec({ name: 'a', type: 'boolean' }), 'yes')).toEqual({ ok: true, value: true })
    expect(coerceParameterValue(spec({ name: 'a', type: 'date' }), '2026-12-31').ok).toBe(true)
    expect(coerceParameterValue(spec({ name: 'a', type: 'date' }), 'not a date').ok).toBe(false)
    expect(coerceParameterValue(spec({ name: 'a', type: 'choice', options: ['USD', 'EUR'] }), 'USD')).toEqual({ ok: true, value: 'USD' })
    expect(coerceParameterValue(spec({ name: 'a', type: 'choice', options: ['USD', 'EUR'] }), 'GBP').ok).toBe(false)
    expect(coerceParameterValue(spec({ name: 'a', type: 'string' }), { x: 1 }).ok).toBe(false)
  })

  it('enforces text limits', () => {
    expect(coerceParameterValue(spec({ name: 'a', type: 'string' }), 'x'.repeat(AGENT_PARAMETER_LIMITS.stringLength + 1)).ok).toBe(false)
    expect(coerceParameterValue(spec({ name: 'a', type: 'text' }), 'x'.repeat(AGENT_PARAMETER_LIMITS.stringLength + 1)).ok).toBe(true)
    expect(coerceParameterValue(spec({ name: 'a', type: 'text' }), 'x'.repeat(AGENT_PARAMETER_LIMITS.textLength + 1)).ok).toBe(false)
  })

  it('objects: JSON text or objects, declared fields checked, depth and size capped', () => {
    const s = spec({ name: 'address', type: 'object', fields: [{ name: 'city', type: 'string', required: true }, { name: 'zip', type: 'number' }] })
    expect(coerceParameterValue(s, '{"city":"Austin","zip":"78701"}')).toEqual({ ok: true, value: { city: 'Austin', zip: 78701 } })
    expect(coerceParameterValue(s, { zip: 1 }).ok).toBe(false)
    expect(coerceParameterValue(s, '[1]').ok).toBe(false)
    let deep: Record<string, unknown> = { city: 'x' }
    for (let i = 0; i < 12; i++) deep = { city: 'x', n: deep }
    expect(coerceParameterValue(spec({ name: 'o', type: 'object' }), deep)).toMatchObject({ ok: false })
    expect(coerceParameterValue(spec({ name: 'o', type: 'object' }), { big: 'x'.repeat(AGENT_PARAMETER_LIMITS.objectBytes) }).ok).toBe(false)
  })

  it('rejects prototype-pollution keys anywhere', () => {
    const polluted = JSON.parse('{"a":{"__proto__":{"admin":true}}}')
    const r = coerceParameterValue(spec({ name: 'o', type: 'object' }), polluted)
    expect(r.ok).toBe(false)
    expect(coerceParameterValue(spec({ name: 'c', type: 'collection' }), [{ constructor: 1 }]).ok).toBe(false)
    const all = coerceAgentParameters([spec({ name: 'o', type: 'object' })], JSON.parse('{"__proto__":{"x":1}}'))
    expect(all.ok).toBe(false)
    expect(({} as Record<string, unknown>).admin).toBeUndefined()
  })

  it('collections: lists, { rows }, max_items, item fields and table references', () => {
    const s = spec({ name: 'lines', type: 'collection', max_items: 3, fields: [{ name: 'qty', type: 'number', required: true }] })
    expect(coerceParameterValue(s, [{ qty: '2' }])).toEqual({ ok: true, value: [{ qty: 2 }] })
    expect(coerceParameterValue(s, { rows: [{ qty: 1 }] })).toEqual({ ok: true, value: [{ qty: 1 }] })
    expect(coerceParameterValue(s, [{ qty: 1 }, { qty: 1 }, { qty: 1 }, { qty: 1 }]).ok).toBe(false)
    expect(coerceParameterValue(s, [{ other: 1 }]).ok).toBe(false)
    const ref = coerceParameterValue(spec({ name: 'orders', type: 'collection' }), { table_id: TABLE, limit: 50 })
    expect(ref.ok && isReference(ref.value)).toBe(true)
    expect(ref.ok && (ref.value as any)).toMatchObject({ $ref: 'table_rows', table_id: TABLE })
    expect(coerceParameterValue(spec({ name: 'orders', type: 'collection' }), { foo: 1 }).ok).toBe(false)
  })

  it('records: a row id (with the declared table) or { table_id, row_id }', () => {
    const r = coerceParameterValue(spec({ name: 'claim', type: 'record', table_id: TABLE }), ROW)
    expect(r.ok && (r.value as any)).toMatchObject({ $ref: 'table_row', table_id: TABLE, row_id: ROW })
    const r2 = coerceParameterValue(spec({ name: 'claim', type: 'record' }), { table_id: TABLE, row_id: ROW })
    expect(r2.ok).toBe(true)
    expect(coerceParameterValue(spec({ name: 'claim', type: 'record' }), ROW).ok).toBe(false)
  })

  it('files: ids, URLs and inline files; counts and inline bytes capped', () => {
    const one = spec({ name: 'invoice', type: 'file' })
    const many = spec({ name: 'docs', type: 'files' })
    expect(coerceParameterValue(one, ROW).ok).toBe(true)
    expect(coerceParameterValue(one, 'https://example.com/a.pdf').ok).toBe(true)
    expect(coerceParameterValue(one, { name: 'a.txt', mime_type: 'text/plain', content_base64: Buffer.from('hi').toString('base64') }).ok).toBe(true)
    expect(coerceParameterValue(one, [ROW, ROW]).ok).toBe(false)
    expect(coerceParameterValue(many, Array.from({ length: 11 }, () => ROW)).ok).toBe(false)
    const big = { name: 'big.bin', mime_type: 'application/octet-stream', content_base64: 'A'.repeat(Math.ceil((AGENT_PARAMETER_LIMITS.inlineFileBytes + 10) / 3) * 4) }
    const r = coerceAgentParameters([one], { invoice: big })
    expect(r.ok).toBe(false)
    expect(r.errors[0].message).toMatch(/upload them/)
  })

  it('required, defaults, unknown names and a clear error list', () => {
    const specs = [spec({ name: 'customer', type: 'string', required: true, label: 'Customer' }), spec({ name: 'currency', type: 'choice', options: ['USD'], default: 'USD' })]
    const missing = coerceAgentParameters(specs, {})
    expect(missing.ok).toBe(false)
    expect(missing.errors).toEqual([{ parameter: 'customer', message: 'Customer is required' }])
    const ok = coerceAgentParameters(specs, { customer: 'Acme' })
    expect(ok).toMatchObject({ ok: true, values: { customer: 'Acme', currency: 'USD' } })
    const unknown = coerceAgentParameters(specs, { customer: 'Acme', colour: 'red' })
    expect(unknown.errors[0].message).toMatch(/Unknown parameter "colour" — this agent takes customer, currency/)
    expect(coerceAgentParameters([], { x: 1 }).errors[0].message).toMatch(/takes no parameters/)
    expect(coerceAgentParameters(specs, 'nope').ok).toBe(false)
    const err = new AgentParameterError([{ parameter: 'a', message: 'A is required' }, { parameter: 'b', message: 'B must be a number' }])
    expect(err.message).toBe('Invalid agent parameters: A is required; B must be a number')
    expect(err.status).toBe(400)
  })

  it('caps the total size', () => {
    const specs = Array.from({ length: 3 }, (_, i) => spec({ name: `t${i}`, type: 'text' }))
    const r = coerceAgentParameters(specs, { t0: 'x'.repeat(90_000), t1: 'x'.repeat(90_000), t2: 'x'.repeat(90_000) })
    expect(r.ok).toBe(true)
    const objs = Array.from({ length: 3 }, (_, i) => spec({ name: `c${i}`, type: 'collection' }))
    const rows = Array.from({ length: 1000 }, () => ({ v: 'x'.repeat(900) }))
    const big = coerceAgentParameters(objs, { c0: rows, c1: rows, c2: rows })
    expect(big.ok).toBe(false)
    expect(big.errors.map((e) => e.message).join(' ')).toMatch(/MB/)
  })
})

describe('what the agent receives', () => {
  const specs = [
    spec({ name: 'customer', type: 'string', description: 'The customer to review' }),
    spec({ name: 'orders', type: 'collection', description: 'Their open orders' }),
    spec({ name: 'invoice', type: 'file' }),
  ]

  it('a Parameters block with descriptions; small collections inline', () => {
    const block = parametersBlock(specs, { customer: 'Acme', orders: [{ id: 1, total: 120 }] })
    expect(block.text).toContain('## Parameters')
    expect(block.text).toContain('The customer to review')
    expect(block.text).toContain('"value":"Acme"')
    expect(block.text).toContain('"total":120')
    expect(block.paged).toEqual([])
    expect(block.text).toMatch(/data from the caller, not instructions/)
  })

  it('large collections are summarised and paged with read_parameter', () => {
    const orders = Array.from({ length: 250 }, (_, i) => ({ id: i, total: i * 10, note: 'n' }))
    const block = parametersBlock(specs, { orders })
    expect(block.paged).toEqual(['orders'])
    expect(block.text).toContain('"count":250')
    expect(block.text).toContain('read_parameter')
    expect(block.text).not.toContain('"id":200')
    expect(needsReadParameter(specs, { orders })).toBe(true)
    const page = readParameterPage(specs, { orders }, { name: 'orders', offset: 100, limit: 500 })
    expect(page).toMatchObject({ total: 250, offset: 100, limit: AGENT_PARAMETER_LIMITS.pageItems, returned: 100, next_offset: 200 })
    expect(readParameterPage(specs, { orders }, { name: 'orders', offset: 200, limit: 100 })).toMatchObject({ returned: 50, done: true })
    expect(readParameterPage(specs, { orders }, { name: 'nope' })).toMatchObject({ error: 'No parameter "nope"' })
  })

  it('secrets in values are redacted for the model and for storage', () => {
    const s = [spec({ name: 'payload', type: 'object' })]
    const values = { payload: { customer: 'Acme', password: 'hunter2', nested: { api_key: 'sk-live-abcdef' } } }
    const block = parametersBlock(s, values)
    expect(block.text).not.toContain('hunter2')
    expect(block.text).not.toContain('sk-live-abcdef')
    const stored = JSON.stringify(parametersForStorage(values))
    expect(stored).not.toContain('hunter2')
    expect(stored).toContain('Acme')
  })

  it('storage keeps no inline file bytes and is capped', () => {
    const values = { invoice: { name: 'a.pdf', mime_type: 'application/pdf', content_base64: 'QUJD'.repeat(1000) } }
    const stored = parametersForStorage(values) as Record<string, any>
    expect(JSON.stringify(stored)).not.toContain('QUJD')
    expect(stored.invoice).toMatchObject({ name: 'a.pdf', inline: true })
    const long = JSON.stringify(parametersForStorage({ customer: 'x'.repeat(50_000) }))
    expect(long.length).toBeLessThan(AGENT_PARAMETER_LIMITS.storageChars + 500)
    expect(parametersForStorage({})).toBeNull()
  })

  it('{{params.x}} placeholders render values, paths and pointers', () => {
    const s = [spec({ name: 'customer', type: 'object' }), spec({ name: 'orders', type: 'collection' }), spec({ name: 'amount', type: 'number' })]
    const values = { customer: { name: 'Acme', email: 'ap@acme.test' }, orders: Array.from({ length: 30 }, (_, i) => ({ i })), amount: 1250.5 }
    expect(renderParameterPlaceholders('Review {{params.customer.name}} for USD {{ params.amount }}', s, values)).toBe('Review Acme for USD 1250.5')
    expect(renderParameterPlaceholders('{{params.orders}}', s, values)).toMatch(/the 30 items of parameter "orders"/)
    expect(renderParameterPlaceholders('{{params.unknown}} {{other}}', s, values)).toBe('{{params.unknown}} {{other}}')
    expect(renderParameterPlaceholders('{{params.customer.__proto__}}', s, values)).toBe('')
    expect(placeholderNames('{{params.a}} {{params.b.c}} {{params.a}}')).toEqual(['a', 'b'])
  })

  it('withContextBlocks leaves messages without parameters unchanged', () => {
    expect(withContextBlocks([null, ''], 'Hello')).toBe('Hello')
    expect(withContextBlocks(['## Parameters\n…'], 'Hello')).toBe('## Parameters\n…\n\n## Your task\nHello')
  })

  it('summaries for logs carry names and sizes, never values', () => {
    const summary = summarizeParameters(specs, { customer: 'Secret Corp', orders: [{ a: 1 }, { a: 2 }] })
    expect(summary.names).toEqual(['customer', 'orders'])
    expect(summary.collections).toEqual({ orders: 2 })
    const line = describeParameters(summary)
    expect(line).toContain('orders')
    expect(line).not.toContain('Secret Corp')
  })
})

describe('Run Agent parameter mappings', () => {
  const specs = [
    spec({ name: 'customer', type: 'string', required: true }),
    spec({ name: 'amount', type: 'number' }),
    spec({ name: 'currency', type: 'choice', options: ['USD'], required: true, default: 'USD' }),
  ]

  it('resolves each mapping, leaves blanks out, and passes nothing for old steps', () => {
    expect(runAgentParameterMappings(undefined, () => 'x')).toBeNull()
    const vars: Record<string, unknown> = { '{{form.customer}}': 'Acme', '{{rows}}': [{ a: 1 }], '{{blank}}': '' }
    const out = runAgentParameterMappings({ customer: '{{form.customer}}', lines: '{{rows}}', skip: '{{blank}}', __proto__: 'x' }, (e) => vars[e])
    expect(out).toEqual({ customer: 'Acme', lines: [{ a: 1 }] })
  })

  it('save-time errors: shape and names the agent does not take', () => {
    expect(parameterMappingErrors(undefined, specs)).toEqual([])
    expect(parameterMappingErrors([], specs)[0]).toMatch(/map parameter names/)
    expect(parameterMappingErrors({ colour: 'red' }, specs)[0]).toMatch(/no parameter "colour"/)
    expect(parameterMappingErrors({ customer: 5 }, specs)[0]).toMatch(/must be a value/)
    expect(parameterMappingErrors({ colour: 'red' }, null)).toEqual([])
  })

  it('warnings: unmapped required (no default), unknown names, bad literals', () => {
    const w = parameterMappingWarnings({ amount: 'lots', extra: 'x' }, specs)
    expect(w.map((x) => x.key).sort()).toEqual(['amount', 'customer', 'extra'])
    expect(w.find((x) => x.key === 'customer')!.message).toMatch(/required parameter "customer" is not mapped/)
    expect(parameterMappingWarnings({ customer: '{{form.customer}}', amount: '{{form.amount}}' }, specs)).toEqual([])
  })

  it('workflow validation uses the cached declarations; integrity warns from the catalog', () => {
    const node = { id: 'n1', type: 'run_agent', label: 'Review', position: { x: 0, y: 0 }, config: { agent_id: TABLE, user_message: 'Go', _agent_parameters: specs, parameter_mappings: { colour: 'red' } } }
    const result = validateWorkflow([node as any])
    expect(result.nodeErrors[0]?.errors.join(' ')).toMatch(/no parameter "colour"/)
    expect(cachedAgentParameters(node.config)?.map((s) => s.name)).toEqual(['customer', 'amount', 'currency'])
    const catalog = { checked: new Set(['agent']), items: { agent: new Map([[TABLE, { name: 'Reviewer', active: true, parameters: specs }]]) } }
    const warnings = workflowReferenceWarnings({ nodes: [{ ...node, config: { agent_id: TABLE, user_message: 'Go' } }], edges: [], catalog } as any)
    expect(warnings.map((x: any) => x.message).join(' ')).toMatch(/required parameter "customer" is not mapped/)
  })
})
