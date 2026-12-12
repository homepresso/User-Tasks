/**
 * "New reference" wizard model (R2, P2): request → test → level → columns →
 * a custom reference config the existing normaliser and runtime accept, with
 * defaults that never truncate silently.
 */
import { describe, expect, it } from 'vitest'
import {
  canCreateFromRows, defaultPaging, endpointInputs, levelPaging, levelSummary, pagingMeta, projectRows, suggestReferenceName, wizardCustomConfig, wizardInputs,
  type WizardSource,
} from '@/lib/integrations/new-reference'
import { normalizeCustomConfig } from '@/lib/custom-references/normalize'
import { shapeResult } from '@/lib/custom-references/shaping'

const sample = {
  data: {
    items: [
      { id: 'i1', number: 'INV-1', amount_usd: 120, customer: { name: 'Acme' } },
      { id: 'i2', number: 'INV-2', amount_usd: 80, customer: { name: 'Bolt' } },
    ],
    total: 42,
  },
  next: 'https://api.example.com/invoices?page=2',
  user: { id: 'u1', name: 'Ann' },
}

const source: WizardSource = { kind: 'reference', id: 'ref-1', name: 'List invoices', method: 'GET', inputs: [{ name: 'status', required: true }, { name: 'q' }, { name: 'page' }] }

describe('new reference wizard', () => {
  it('inputs: required ones and the ones given a value; params pass through', () => {
    const { inputs, params } = wizardInputs(source, { status: 'open', q: 'acme' })
    expect(inputs).toEqual([{ name: 'status', type: 'string', mode: 'ask', required: true }, { name: 'q', type: 'string', mode: 'ask', default_value: 'acme' }])
    expect(params).toEqual([{ name: 'status', value: '{{input.status}}' }, { name: 'q', value: '{{input.q}}' }])
    expect(endpointInputs('/users/{{id}}?q={{q}}')).toEqual([{ name: 'id', required: true, location: 'path' }, { name: 'q', required: false, location: 'query' }])
  })

  it('level summary: a list, an object, the whole response', () => {
    expect(levelSummary(sample, 'data.items')).toMatchObject({ kind: 'list', count: 2, text: '2 rows from data.items' })
    expect(levelSummary(sample, 'user')).toMatchObject({ kind: 'read', text: 'one record from user' })
    expect(levelSummary(sample, '')).toMatchObject({ kind: 'read', text: 'the whole response as one record' })
    expect(levelSummary([{ a: 1 }], '').kind).toBe('list')
  })

  it('paging hints next to the level and at the top', () => {
    const p = levelPaging(sample, 'data.items')
    expect(p.total?.path).toBe('data.total')
    expect(p.nextLink?.path).toBe('next')
    expect(defaultPaging(p)).toEqual({ maxRows: 1000, keepMeta: true, follow: true, maxPages: 5 })
    expect(pagingMeta(p, ['total_count'])).toEqual([{ name: 'total_count_2', path: 'data.total' }, { name: 'next_link', path: 'next' }])
  })

  it('a list config the normaliser accepts: level, columns, 1000 rows, paging kept and followed', () => {
    const custom = wizardCustomConfig({
      source, samples: { status: 'open' }, level: 'data.items', kind: 'list',
      columns: [{ path: 'number', name: 'number' }, { path: 'customer.name', name: 'customer', type: 'string' }, { path: 'amount_usd', name: 'amount_usd', type: 'integer' }],
      paging: defaultPaging(levelPaging(sample, 'data.items')), pagingSummary: levelPaging(sample, 'data.items'),
    })
    expect(custom).toMatchObject({ kind: 'list', rows_path: 'data.items', page_size: 1000, max_rows: 1000, follow_pages: { next_path: 'next', max_pages: 5 } })
    const config = normalizeCustomConfig({ ...custom, source: { ...(custom.source as object), inputs: source.inputs } })
    expect(config.columns).toEqual([{ path: 'number' }, { path: 'customer.name', alias: 'customer', type: 'string' }, { path: 'amount_usd', type: 'integer' }])
    expect(shapeResult(sample, config, {}).data).toEqual({
      rows: [{ number: 'INV-1', customer: 'Acme', amount_usd: 120 }, { number: 'INV-2', customer: 'Bolt', amount_usd: 80 }],
      total_count: 42, next_link: 'https://api.example.com/invoices?page=2',
    })
  })

  it('an object level → a read reference (one record)', () => {
    const custom = wizardCustomConfig({ source, samples: { status: 'x' }, level: 'user', kind: 'read', columns: [{ path: 'name', name: 'name' }], paging: defaultPaging(levelPaging(sample, 'user')), pagingSummary: levelPaging(sample, 'user') })
    expect(custom).toMatchObject({ kind: 'read', rows_path: 'user', read: { not_found: 'null' } })
    expect(custom).not.toHaveProperty('page_size')
    const config = normalizeCustomConfig({ ...custom, source: { ...(custom.source as object), inputs: source.inputs } })
    expect(shapeResult(sample, config, {}).data).toEqual({ name: 'Ann' })
  })

  it('preview rows, names and when "Create reference from these rows" is offered', () => {
    expect(projectRows(sample, 'data.items', [{ path: 'customer.name', name: 'customer' }])).toEqual([{ customer: 'Acme' }, { customer: 'Bolt' }])
    expect(suggestReferenceName('List invoices', 'data.items')).toBe('List invoices (items)')
    expect(suggestReferenceName('Get items', 'data.items')).toBe('Get items')
    expect(canCreateFromRows({ request_config: { method: 'GET' } }, sample)).toBe(true)
    expect(canCreateFromRows({ request_config: { method: 'GET', origin: 'custom' } }, sample)).toBe(false)
    expect(canCreateFromRows({ request_config: { method: 'POST' } }, sample)).toBe(false)
    expect(canCreateFromRows({ request_config: { _executor: 'object', object_id: 'o' } }, sample)).toBe(false)
    expect(canCreateFromRows({ request_config: {} }, 'text')).toBe(false)
  })
})

describe('new reference wizard: Read (single-record) operations', () => {
  it('path parameters from {id}; query / header parameters as declared inputs (sample only for the test)', async () => {
    const { normalizeEndpointPath, declaredInput } = await import('@/lib/integrations/new-reference')
    expect(normalizeEndpointPath('/vendors/{id}')).toBe('/vendors/{{id}}')
    expect(normalizeEndpointPath('/vendors/{{id}}/x/{ sub }')).toBe('/vendors/{{id}}/x/{{sub}}')
    expect(endpointInputs('/vendors/{id}')).toEqual([{ name: 'id', required: true, location: 'path' }])
    expect(declaredInput({ name: 'bad name' })).toBeNull()
    const email = declaredInput({ name: 'email', type: 'string', location: 'query', required: true })!
    const tenant = declaredInput({ name: 'x_tenant', location: 'header' })!
    const src: WizardSource = { kind: 'endpoint', method: 'GET', path_template: '/vendors/{id}', inputs: [...endpointInputs('/vendors/{id}'), email, tenant] }
    const { inputs, params } = wizardInputs(src, { id: 'V-1001', email: 'ap@contoso.example', x_tenant: 'acme' })
    expect(inputs).toEqual([
      { name: 'id', type: 'string', mode: 'ask', required: true },
      { name: 'email', type: 'string', mode: 'ask', required: true },
      { name: 'x_tenant', type: 'string', mode: 'ask' },
    ])
    expect(params.map((p) => p.name)).toEqual(['id', 'email', 'x_tenant'])
    const custom = wizardCustomConfig({ source: src, samples: {}, level: '', kind: 'read', columns: [{ path: 'name', name: 'name' }], paging: defaultPaging(levelPaging({}, '')), pagingSummary: levelPaging({}, '') })
    expect(custom.source).toMatchObject({ from: 'endpoint', path_template: '/vendors/{{id}}', inputs: [{ name: 'email', type: 'string', required: true, location: 'query' }, { name: 'x_tenant', type: 'string', required: false, location: 'header' }] })
  })

  it('a read reference: the whole record, fields as outputs, read risk', async () => {
    const { customOutputModel } = await import('@/lib/custom-references/model')
    const { staticReferenceReadVerdict } = await import('@/lib/integrations/read-only-reference')
    const vendor = { id: 'V-1001', name: 'Contoso', risk: { rating: 'low' } }
    const src: WizardSource = { kind: 'endpoint', method: 'GET', path_template: '/vendors/{{id}}', inputs: endpointInputs('/vendors/{{id}}') }
    expect(levelSummary(vendor, '')).toMatchObject({ kind: 'read' })
    const custom = wizardCustomConfig({ source: src, samples: { id: 'V-1001' }, level: '', kind: 'read', columns: [{ path: 'name', name: 'vendor_name' }, { path: 'risk.rating', name: 'risk' }], paging: defaultPaging(levelPaging(vendor, '')), pagingSummary: levelPaging(vendor, '') })
    const config = normalizeCustomConfig({ ...custom, source: { ...(custom.source as object), inputs: src.inputs } })
    expect(shapeResult(vendor, config, { id: 'V-1001' }).data).toEqual({ vendor_name: 'Contoso', risk: 'low' })
    expect(customOutputModel(config, null).outputs.map((o) => [o.name, o.path])).toEqual([['vendor_name', 'vendor_name'], ['risk', 'risk']])
    expect(staticReferenceReadVerdict({ request_config: { method: 'GET', path_template: '/vendors/{{id}}', origin: 'custom', custom: config } }, 'rest_api')).toBe('read')
  })

  it('"first item": a record inside a one-item array', async () => {
    const { firstItemDefault, recordAt } = await import('@/lib/integrations/new-reference')
    const body = { results: [{ id: 'u1', email: 'ann@example.com' }] }
    expect(firstItemDefault(body, 'results')).toBe(true)
    expect(firstItemDefault(sample, 'data.items')).toBe(false)
    expect(recordAt(body, 'results', true)).toEqual({ id: 'u1', email: 'ann@example.com' })
    expect(projectRows(body, 'results', [{ path: 'email', name: 'email' }], 50, true)).toEqual([{ email: 'ann@example.com' }])
    const src: WizardSource = { kind: 'endpoint', method: 'GET', path_template: '/users', inputs: [] }
    const custom = wizardCustomConfig({ source: src, samples: {}, level: 'results', kind: 'read', columns: [{ path: 'email', name: 'email' }], paging: defaultPaging(levelPaging(body, 'results')), pagingSummary: levelPaging(body, 'results') })
    const config = normalizeCustomConfig({ ...custom, source: { ...(custom.source as object), inputs: [] } })
    expect(shapeResult(body, config, {}).data).toEqual({ email: 'ann@example.com' })
    expect(shapeResult({ results: [] }, config, {}).data).toBeNull()
  })
})
