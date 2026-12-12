/**
 * A reference at a chosen level never truncates silently (R2, P2): paging
 * fields are kept next to the rows (paging_meta), REST lists can follow the
 * API's next-page link (follow_pages, through the executor's next_link), and
 * the output model / outputs follow.
 */
import { describe, expect, it, vi } from 'vitest'
import { normalizeCustomConfig } from '@/lib/custom-references/normalize'
import { customOutputModel } from '@/lib/custom-references/model'
import { describeShaping, shapeResult } from '@/lib/custom-references/shaping'
import { followPages, runCustomReference } from '@/lib/custom-references/run'

const source = { type: 'operation' as const, inputs: [{ name: 'q' }], params: [] }
const page = (n: number, next: string | null) => ({
  value: [{ id: `${n}a`, name: `Row ${n}a` }, { id: `${n}b`, name: `Row ${n}b` }],
  '@odata.count': 6,
  ...(next ? { '@odata.nextLink': next } : {}),
})

function config(extra: Record<string, unknown> = {}) {
  return normalizeCustomConfig({ kind: 'list', source, inputs: [], rows_path: 'value', columns: [{ path: 'id' }, { path: 'name' }], page_size: 1000, max_rows: 1000, ...extra })
}

describe('paging_meta', () => {
  it('keeps paging fields next to the rows', () => {
    const c = config({ paging_meta: [{ name: 'total_count', path: '@odata.count' }, { name: 'next', path: '@odata.nextLink' }] })
    const shaped = shapeResult(page(1, 'https://api.example.com/x?skip=2'), c, {})
    expect(shaped.data).toEqual({ rows: [{ id: '1a', name: 'Row 1a' }, { id: '1b', name: 'Row 1b' }], total_count: 6, next: 'https://api.example.com/x?skip=2' })
  })

  it('model and outputs: rows[].col plus the paging fields', () => {
    const c = config({ paging_meta: [{ name: 'next', path: '@odata.nextLink' }] })
    const model = customOutputModel(c, null)
    expect(model.response_schema.root.type).toBe('object')
    expect(model.response_schema.root.fields?.map((f) => f.name)).toEqual(['rows', 'next'])
    expect(model.outputs.map((o) => o.path)).toEqual(['rows[].id', 'rows[].name', 'next'])
  })

  it('validates names and paths', () => {
    expect(() => config({ paging_meta: [{ name: 'id', path: 'next' }] })).toThrow(/already part of the output/)
    expect(() => config({ paging_meta: [{ name: 'n', path: 'a..b' }] })).toThrow(/not a valid field path/)
    expect(() => config({ paging_meta: Array.from({ length: 21 }, (_, i) => ({ name: `m${i}`, path: `m${i}` })) })).toThrow(/at most 20/)
    expect(config({ paging_meta: [{ path: 'meta.next_cursor' }] }).paging_meta).toEqual([{ name: 'next_cursor', path: 'meta.next_cursor' }])
  })
})

describe('follow_pages', () => {
  it('is stored for REST lists only, capped', () => {
    expect(config({ follow_pages: { next_path: '@odata.nextLink', max_pages: 999 } }).follow_pages).toEqual({ next_path: '@odata.nextLink', max_pages: 100 })
    expect(normalizeCustomConfig({ kind: 'read', source, inputs: [], rows_path: 'value', columns: [{ path: 'id' }], follow_pages: { next_path: 'next' } }).follow_pages).toBeUndefined()
    expect(describeShaping(config({ follow_pages: { next_path: 'next' } })).api.join(' ')).toMatch(/Follow next-page links/)
  })

  it('reads every page until there is no next link', async () => {
    const c = config({ follow_pages: { next_path: '@odata.nextLink' } })
    const runPage = vi.fn(async (link: string) => ({ status: 200, data: link.endsWith('2') ? page(2, 'https://api.example.com/x?p=3') : page(3, null) }))
    const out = await followPages(c, { status: 200, data: page(1, 'https://api.example.com/x?p=2') }, runPage)
    expect(out.pages).toBe(3)
    expect(out.rows).toHaveLength(6)
    expect(out.stopped).toBe(false)
    expect(runPage).toHaveBeenCalledTimes(2)
  })

  it('stops at max_pages (and says so), at max_rows, on an error and on a repeated link', async () => {
    const loop = async () => ({ status: 200, data: page(9, 'https://api.example.com/x?p=next') })
    const capped = await followPages(config({ follow_pages: { next_path: '@odata.nextLink', max_pages: 2 } }), { status: 200, data: page(1, 'https://api.example.com/x?p=2') }, async (l) => ({ status: 200, data: page(2, `${l}x`) }))
    expect(capped.pages).toBe(2)
    expect(capped.stopped).toBe(true)
    const rows = await followPages(config({ max_rows: 2, follow_pages: { next_path: '@odata.nextLink' } }), { status: 200, data: page(1, 'https://api.example.com/x?p=2') }, loop)
    expect(rows.pages).toBe(1)
    const failed = await followPages(config({ follow_pages: { next_path: '@odata.nextLink' } }), { status: 200, data: page(1, 'https://api.example.com/x?p=2') }, async () => ({ status: 500, data: null }))
    expect(failed.pages).toBe(1)
    const repeated = await followPages(config({ follow_pages: { next_path: '@odata.nextLink', max_pages: 10 } }), { status: 200, data: page(1, 'https://api.example.com/x?p=next') }, loop)
    expect(repeated.pages).toBe(2)
  })

  it('runCustomReference sends next_link for further pages and shapes every row', async () => {
    const calls: Array<Record<string, unknown>> = []
    const ref = { name: 'Users', request_config: { method: 'GET', path_template: '/users', origin: 'custom', custom: { kind: 'list', source, inputs: [], rows_path: 'value', columns: [{ path: 'id' }], page_size: 1000, max_rows: 1000, follow_pages: { next_path: '@odata.nextLink' }, paging_meta: [{ name: 'next', path: '@odata.nextLink' }] } } }
    const result = await runCustomReference({
      ref, integrationConfig: {}, inputValues: {}, loadSettings: async () => ({}),
      runSource: async (sourceRef: any, values) => {
        calls.push({ values, inputs: sourceRef.inputs.map((i: any) => i.name) })
        return { status: 200, data: values.next_link ? page(2, null) : page(1, 'https://api.example.com/users?p=2') }
      },
    })
    expect(result.data).toEqual({ rows: [{ id: '1a' }, { id: '1b' }, { id: '2a' }, { id: '2b' }], next: null })
    expect(calls[1]).toEqual({ values: { next_link: 'https://api.example.com/users?p=2' }, inputs: ['q', 'next_link'] })
    expect((result as any).shaping.stats.pages).toBe(2)
  })
})

describe('paging_meta objects and lists (GAPS 62)', () => {
  const ledger = (summary: unknown) => ({ result: { entries: [{ id: 'e1', name: 'Entry' }], summary, truncated: false, total_entries: 1 } })
  const c = () => normalizeCustomConfig({ kind: 'list', source, inputs: [], rows_path: 'result.entries', columns: [{ path: 'id' }, { path: 'name' }], page_size: 1000, max_rows: 1000,
    paging_meta: [{ name: 'summary', path: 'result.summary' }, { name: 'truncated', path: 'result.truncated' }, { name: 'total_entries', path: 'result.total_entries' }, { name: 'missing', path: 'result.nope' }] })

  it('keeps a small summary object next to the rows', () => {
    const shaped = shapeResult(ledger({ cashIn: 120, cashOut: 30, byKind: [{ kind: 'booking', n: 3 }] }), c(), {})
    expect(shaped.data).toEqual({ rows: [{ id: 'e1', name: 'Entry' }], summary: { cashIn: 120, cashOut: 30, byKind: [{ kind: 'booking', n: 3 }] }, truncated: false, total_entries: 1, missing: null })
    expect(shaped.warnings).toBeUndefined()
  })

  it('a value over the size cap is left empty, with a warning naming it', () => {
    const shaped = shapeResult(ledger({ blob: 'x'.repeat(20_000) }), c(), {})
    expect((shaped.data as Record<string, unknown>).summary).toBeNull()
    expect(shaped.warnings?.[0]).toMatch(/"summary" \(result.summary\) is larger than 16,384/)
  })

  it('never copies prototype keys', () => {
    const summary = JSON.parse('{"ok":1,"__proto__":{"polluted":true},"constructor":{"x":1}}')
    const kept = (shapeResult(ledger(summary), c(), {}).data as Record<string, Record<string, unknown>>).summary
    expect(kept).toEqual({ ok: 1 })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('allows up to 20 fields', () => {
    expect(config({ paging_meta: Array.from({ length: 20 }, (_, i) => ({ name: `m${i}`, path: `m${i}` })) }).paging_meta).toHaveLength(20)
    expect(() => config({ paging_meta: Array.from({ length: 21 }, (_, i) => ({ name: `m${i}`, path: `m${i}` })) })).toThrow(/at most 20/)
  })
})

describe('JSON-safe input tokens in templates', () => {
  it('|json inserts a JSON literal and |json_inner escaped text, so typed text keeps a JSON body valid', async () => {
    const { renderTemplateValue, templateInputNames } = await import('@/lib/custom-references/inputs')
    const values = { subject: 'Hi "Sam"', body: 'Line 1\nLine 2', n: 3, list: ['a', 'b'], none: null }
    const out = renderTemplateValue('{"subject":{{input.subject|json}},"body":"{{input.body|json_inner}}","n":{{input.n|json}},"list":{{ input.list | json }},"none":{{input.none|json}},"gone":{{input.missing|json}}}', values) as string
    expect(JSON.parse(out)).toEqual({ subject: 'Hi "Sam"', body: 'Line 1\nLine 2', n: 3, list: ['a', 'b'], none: null, gone: null })
    expect(renderTemplateValue('{{input.n}}', values)).toBe(3) // a whole token keeps its type
    expect(renderTemplateValue('x {{input.subject}}', values)).toBe('x Hi "Sam"') // unchanged without a filter
    expect(templateInputNames('{{input.subject|json}} {{input.body}}')).toEqual(['subject', 'body'])
  })
})
