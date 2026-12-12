import { afterEach, describe, expect, it, vi } from 'vitest'
// The shared reference executor resolves the provider host through the egress guard.
vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))
import { __testing } from '@/lib/workflow-engine'
import { resolveExpression } from '@/lib/expression-resolver'
import { buildPickExpression, rootsForNode } from '@/lib/workflow-data-picker'
import { outputPathFor } from '@/lib/response-schema'

/**
 * Contract: existing output_mappings keep working unchanged, node-level
 * custom_outputs ("Add as output" in the data picker) read paths relative to
 * the response, and the expressions the picker inserts resolve against the
 * real run variables.
 */

const body = {
  total: 2,
  data: [
    { id: 1, name: 'Ada', email: 'ada@example.com', address: { city: 'Wellington' } },
    { id: 2, name: 'Grace', email: 'grace@example.com', address: { city: 'Auckland' } },
  ],
}

const reference = {
  id: 'ref-1',
  tenant_id: 'tenant-1',
  name: 'Get customers',
  request_config: { method: 'GET', path_template: '/customers', response_schema: { version: 1, source: 'sample', root: { type: 'object' } } },
  inputs: [],
  outputs: [
    { name: 'first_name', path: 'data[0].name', type: 'string' },
    { name: 'total', path: 'total', type: 'number' },
    { name: 'customers', path: 'data', type: 'array' },
    { name: 'col_email', path: '[].email', type: 'string' },
  ],
  integration: { id: 'int-1', tenant_id: 'tenant-1', name: 'CRM', config: { base_url: 'https://crm.example.com', auth_type: 'none' } },
}

type Ctx = Parameters<typeof __testing.executeNode>[3]
type Node = Parameters<typeof __testing.executeNode>[0]

function makeCtx(ref: unknown = reference) {
  const chain: Record<string, unknown> = { select: () => chain, eq: () => chain, single: async () => ({ data: structuredClone(ref), error: null }) }
  return {
    supabase: { from: () => chain },
    tenantId: 'tenant-1',
    variables: {} as Record<string, unknown>,
    liveBindings: {},
    nodeResults: {} as Record<string, { status: string; output?: unknown }>,
    executedNodes: new Set<string>(),
    executionTrace: [],
    logs: [],
  } as unknown as Ctx & { variables: Record<string, unknown> }
}

afterEach(() => { vi.unstubAllGlobals() })

describe('call_reference outputs', () => {
  it('legacy output_mappings, custom_outputs and picker expressions all resolve', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })))
    const node = {
      id: 'n1', type: 'call_reference', label: 'Get Customers', position: { x: 0, y: 0 },
      config: {
        reference_id: 'ref-1',
        output_mappings: {
          first_name: { enabled: true, variableName: 'ref_first_name' },
          total: { enabled: true, variableName: 'ref_total' },
          customers: { enabled: false, variableName: 'ref_customers' },
          col_email: { enabled: true, variableName: 'ref_col' },
        },
        custom_outputs: [{ name: 'second_city', path: 'data[1].address.city' }, { name: 'everything', path: '' }],
      },
    } as unknown as Node
    const ctx = makeCtx()
    await __testing.executeNode(node, [node], [], ctx)

    expect(ctx.variables.ref_first_name).toBe('Ada')
    expect(ctx.variables.ref_total).toBe(2)
    expect(ctx.variables).not.toHaveProperty('ref_customers')
    expect(ctx.variables).not.toHaveProperty('ref_col') // column descriptors stay metadata-only
    expect(ctx.variables.second_city).toBe('Auckland')
    expect(ctx.variables.everything).toEqual(body)
    expect(ctx.variables.get_customers_response).toEqual(body)

    const vars = { variables: ctx.variables }
    expect(resolveExpression(buildPickExpression('get_customers_response.data[].name', { type: 'string' }, { kind: 'first' }), vars)).toBe('Ada')
    expect(resolveExpression(buildPickExpression('get_customers_response.data[].email', { type: 'string' }, { kind: 'pluck' }), vars)).toEqual(['ada@example.com', 'grace@example.com'])
    expect(resolveExpression(buildPickExpression('get_customers_response.data[].email', { type: 'string' }, { kind: 'find', field: 'id', value: '2' }), vars)).toBe('grace@example.com')
  })
})

// A connector catalogue reference (Firebase Read Document): outputs name the
// response's top-level fields and have no path.
const readDocumentBody = {
  exists: true, id: 't1', path: 'tickets/t1',
  data: { subject: 'Refund', status: 'open', customer: { email: 'a@example.com' } },
  createTime: '2026-12-01T10:00:00Z', updateTime: '2026-12-01T11:00:00Z',
  row: { _id: 't1', _path: 'tickets/t1', subject: 'Refund', status: 'open', 'customer.email': 'a@example.com' },
}
const readDocumentRef = {
  ...reference,
  id: 'ref-fb', name: 'Firebase: Read Document',
  request_config: { method: 'GET', path_template: '/doc', connector_template: { key: 'read_document', hash: 'x' } },
  outputs: ['exists', 'id', 'path', 'data', 'createTime', 'updateTime', 'row', 'everything'].map((name) => ({ name, path: '', type: name === 'data' || name === 'row' ? 'object' : 'string' })),
}

describe('call_reference outputs without a path (connector catalogues)', () => {
  it('Read Document: data is the document fields and row the flat row, not the whole result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(readDocumentBody), { status: 200, headers: { 'content-type': 'application/json' } })))
    const mapping = (name: string) => ({ enabled: true, variableName: `doc_${name}` })
    const node = {
      id: 'n2', type: 'call_reference', label: 'Read Ticket', position: { x: 0, y: 0 },
      config: { reference_id: 'ref-fb', output_mappings: { data: mapping('data'), row: mapping('row'), exists: mapping('exists'), id: mapping('id'), everything: mapping('everything') } },
    } as unknown as Node
    const ctx = makeCtx(readDocumentRef)
    await __testing.executeNode(node, [node], [], ctx)
    expect(ctx.variables.doc_data).toEqual(readDocumentBody.data)
    expect(ctx.variables.doc_row).toEqual(readDocumentBody.row)
    expect(ctx.variables.doc_exists).toBe(true)
    expect(ctx.variables.doc_id).toBe('t1')
    // An unpathed output the response does not have is null — never the whole response.
    expect(ctx.variables.doc_everything).toBeNull()
    expect(ctx.variables.read_ticket_response).toEqual(readDocumentBody)
  })

  it('a single unpathed output is still the whole response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [1, 2], total: 2 }), { status: 200, headers: { 'content-type': 'application/json' } })))
    const ref = { ...reference, id: 'ref-one', outputs: [{ name: 'data', path: '', type: 'object' }] }
    const node = { id: 'n3', type: 'call_reference', label: 'One', position: { x: 0, y: 0 }, config: { reference_id: 'ref-one', output_mappings: { data: { enabled: true, variableName: 'whole' } } } } as unknown as Node
    const ctx = makeCtx(ref)
    await __testing.executeNode(node, [node], [], ctx)
    expect(ctx.variables.whole).toEqual({ data: [1, 2], total: 2 })
    expect(outputPathFor(ref.outputs, ref.outputs[0])).toBe('')
    expect(outputPathFor(readDocumentRef.outputs, readDocumentRef.outputs[3])).toBe('data')
  })

  it('the data picker models the mapped data output as the document fields', () => {
    const node = {
      id: 'n2', type: 'call_reference', label: 'Read Ticket',
      config: {
        reference_id: 'ref-fb', output_mappings: { data: { enabled: true, variableName: 'doc_data' } },
        _ref_outputs: readDocumentRef.outputs.filter((o) => o.name !== 'everything'),
        _ref_response_schema: { version: 1, source: 'sample', root: { type: 'object', fields: [{ name: 'exists', type: 'boolean' }, { name: 'data', type: 'object', fields: [{ name: 'subject', type: 'string' }] }] } },
      },
    }
    const root = rootsForNode(node as any).find((r: any) => r.path === 'doc_data') as any
    expect(root.schema).toMatchObject({ type: 'object', fields: [{ name: 'subject', type: 'string' }] })
  })
})
