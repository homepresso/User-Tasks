/**
 * Configurable row limits of API reference reads (lib/custom-references/row-limits.ts):
 * the reference's Row limit (custom max_rows, default 1,000) within the workspace ceiling
 * (references.max_rows_ceiling, default 50,000); a widget / report limit may only lower it;
 * paging (link or native cursor) until the limit; the read size cap
 * (references.max_read_bytes); truncated flags and notes; the read cache for large reads;
 * existing references unchanged at 1,000.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- mocked rows and responses */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
const refs = new Map<string, any>()
vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig()), serviceRoleClient: async () => fakeDb(), audit: vi.fn(async () => {}) }))
vi.mock('@/lib/services/object-access', async (orig) => ({ ...(await orig()), requireObjectAccess: async () => {} }))

import { DEFAULT_ROW_LIMIT, DEFAULT_ROW_LIMIT_CEILING, effectiveRowLimit, referenceRowLimit, rowLimitNote, rowLimitSettings, storedRowLimit, ROW_LIMIT_HARD_MAX } from '@/lib/custom-references/row-limits'
import { normalizeCustomConfig } from '@/lib/custom-references/normalize'
import { capRowsToBytes, followPages, runCustomReference } from '@/lib/custom-references/run'
import { describeShaping } from '@/lib/custom-references/shaping'
import { getLimitDef } from '@/lib/limits/registry'
import { limitValue } from '@/lib/limits/state'
import { _readCacheStats, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES } from '@/lib/services/reference-read-cache'
import { _resetReferenceCache, readReferenceSource, referenceDeps, widgetOwnLimit } from '@/lib/services/app-reference-source'
import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { runInRequestScope } from '@/lib/request-scope'
import type { ServiceContext } from '@/lib/services/context'

function fakeDb() {
  const from = () => {
    let id: string | null = null
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'eq') return (col: string, v: string) => { if (col === 'id') id = v; return chain }
        if (prop === 'maybeSingle' || prop === 'single') return async () => ({ data: (id && refs.get(id)) ?? null, error: null })
        if (prop === 'then') return (resolve: any) => resolve({ data: [], error: null })
        return () => chain
      },
    })
    return chain
  }
  return { from } as any
}

const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `r${from + i}`, n: from + i }))
const source = { type: 'operation' as const, inputs: [{ name: 'limit' }, { name: 'start_after' }], params: [{ name: 'limit', value: '{{input.limit}}' }, { name: 'start_after', value: '{{input.start_after}}' }] }
const custom = (extra: Record<string, unknown> = {}) => ({ kind: 'list', source, inputs: [{ name: 'limit', type: 'number', mode: 'ask', default_value: 1000 }, { name: 'start_after', type: 'json', mode: 'ask' }], rows_path: 'rows', columns: [{ path: 'id' }, { path: 'n' }], ...extra })
const refOf = (extra: Record<string, unknown> = {}) => ({ name: 'Views', request_config: { method: 'POST', path_template: '/q', origin: 'custom', custom: custom(extra) } })
const LIMITS = { ceiling: DEFAULT_ROW_LIMIT_CEILING, maxBytes: 64 * 1024 * 1024 }

/** A Firestore-like source: `total` documents, `limit` per call, next_cursor = [last n] while more remain. */
function firestore(total: number) {
  const calls: Array<Record<string, any>> = []
  const runSource = async (_ref: any, values: Record<string, any>) => {
    calls.push(values)
    const cursor = typeof values.start_after === 'string' && values.start_after.startsWith('[') ? JSON.parse(values.start_after) : values.start_after
    const start = Array.isArray(cursor) ? Number(cursor[0]) + 1 : 0
    const limit = Math.min(Number(values.limit) || 1000, 5000)
    const page = rows(Math.max(0, Math.min(limit, total - start)), start)
    const more = start + page.length < total
    return { status: 200, data: { rows: page, count: page.length, next_cursor: more ? [start + page.length - 1] : null } }
  }
  return { calls, runSource }
}

const run = (ref: any, runSource: any, extra: Record<string, unknown> = {}) =>
  runCustomReference({ ref, integrationConfig: {}, inputValues: (extra.inputValues as any) ?? {}, loadSettings: async () => ({}), runSource, limits: (extra.limits as any) ?? LIMITS, maxRows: extra.maxRows as any, now: extra.now as any }) as Promise<any>

describe('limit resolution: reference vs widget vs ceiling', () => {
  it('reference limit: max_rows (default 1,000) within the ceiling', () => {
    expect(DEFAULT_ROW_LIMIT).toBe(1000)
    expect(referenceRowLimit(undefined)).toBe(1000)
    expect(referenceRowLimit(null)).toBe(1000)
    expect(referenceRowLimit(25_000)).toBe(25_000)
    expect(referenceRowLimit(90_000)).toBe(50_000)
    expect(referenceRowLimit(90_000, 100_000)).toBe(90_000)
    expect(referenceRowLimit(0)).toBe(1000)
    expect(referenceRowLimit('abc')).toBe(1000)
  })
  it('a caller (widget / report) may only lower it', () => {
    expect(effectiveRowLimit({ reference: 10_000 })).toBe(10_000)
    expect(effectiveRowLimit({ reference: 10_000, requested: 2000 })).toBe(2000)
    expect(effectiveRowLimit({ reference: 10_000, requested: 40_000 })).toBe(10_000)
    expect(effectiveRowLimit({ reference: undefined, requested: 5000 })).toBe(1000)
    expect(effectiveRowLimit({ reference: 50_000, requested: 50_000, ceiling: 20_000 })).toBe(20_000)
  })
  it('stored limits are whole numbers up to the largest ceiling', () => {
    expect(storedRowLimit(12.7)).toBe(12)
    expect(storedRowLimit(-1)).toBeNull()
    expect(storedRowLimit(10_000_000)).toBe(ROW_LIMIT_HARD_MAX)
  })
  it('notes say which limit to raise', () => {
    expect(rowLimitNote(1000)).toBe('Showing the first 1,000 rows: raise the row limit on the reference to include the rest')
    expect(rowLimitNote(500, 'widget')).toMatch(/this widget's row limit/)
    expect(rowLimitNote(500, 'report')).toMatch(/report's source row limit/)
  })
})

describe('workspace ceiling and read size (limits registry)', () => {
  it('registered with defaults, bounds, risk and ceiling text; per workspace', () => {
    const ceiling = getLimitDef('references.max_rows_ceiling')!
    expect(ceiling).toMatchObject({ default: 50_000, min: 1000, max: ROW_LIMIT_HARD_MAX, unit: 'rows', workspace: true })
    expect(ceiling.risk.length).toBeGreaterThan(10)
    expect(ceiling.ceiling.length).toBeGreaterThan(10)
    const bytes = getLimitDef('references.max_read_bytes')!
    expect(bytes).toMatchObject({ default: 64 * 1024 * 1024, unit: 'bytes', workspace: true })
    expect(rowLimitSettings(null)).toEqual({ ceiling: 50_000, maxBytes: 64 * 1024 * 1024 })
  })
  it('an admin can change the ceiling within its bounds (environment / instance setting)', () => {
    expect(limitValue('references.max_rows_ceiling', { env: { LIMIT_REFERENCES_MAX_ROWS_CEILING: '20000' }, settings: new Map() })).toBe(20_000)
    expect(limitValue('references.max_rows_ceiling', { env: {}, settings: new Map([['limits.references.max_rows_ceiling', 9_999_999]]) })).toBe(ROW_LIMIT_HARD_MAX)
    expect(limitValue('references.max_rows_ceiling', { env: {}, settings: new Map(), overrides: new Map([['references.max_rows_ceiling', 5000]]) })).toBe(5000)
  })
})

describe('the reference config', () => {
  it('keeps a row limit above 1,000 (up to the largest ceiling) and page sizes up to it', () => {
    const c = normalizeCustomConfig(custom({ page_size: 25_000, max_rows: 25_000 }))
    expect([c.page_size, c.max_rows]).toEqual([25_000, 25_000])
    expect(normalizeCustomConfig(custom({ max_rows: 10_000_000 })).max_rows).toBe(ROW_LIMIT_HARD_MAX)
  })
  it('cursor paging: the cursor goes back as one of the operation parameters', () => {
    const c = normalizeCustomConfig(custom({ follow_pages: { next_path: 'next_cursor', cursor_param: 'start_after', max_pages: 30 } }))
    expect(c.follow_pages).toEqual({ next_path: 'next_cursor', cursor_param: 'start_after', max_pages: 30 })
    expect(() => normalizeCustomConfig(custom({ follow_pages: { next_path: 'next_cursor', cursor_param: 'nope' } }))).toThrow(/no parameter "nope"/)
    expect(describeShaping(c).api.join(' ')).toMatch(/Follow pages: next_cursor → start_after/)
  })
})

describe('reads at the limit', () => {
  it('existing references are unchanged: 1,000 rows by default, truncated when more were left', async () => {
    const fs = firestore(1500)
    const out = await run(refOf({ page_size: 1000, max_rows: 1000 }), fs.runSource, { inputValues: { limit: 5000 } })
    expect(out.data.rows ?? out.data).toHaveLength(1000)
    expect(out.shaping.stats).toMatchObject({ truncated: true, limit: 1000, returned: 1000, fetched: 1000 })
    expect(fs.calls).toHaveLength(1)
    // No max_rows at all: the default limit, one page of page_size (100 by default) as before.
    const plain = await run(refOf(), firestore(1500).runSource, { inputValues: { limit: 5000 } })
    expect(plain.data).toHaveLength(100)
  })
  it('a raised row limit returns everything below it, not truncated', async () => {
    const out = await run(refOf({ page_size: 5000, max_rows: 5000 }), firestore(1500).runSource, { inputValues: { limit: 5000 } })
    expect(out.data).toHaveLength(1500)
    expect(out.shaping.stats).toMatchObject({ truncated: false, limit: 5000 })
  })
  it('the ceiling wins over a stored limit', async () => {
    const out = await run(refOf({ page_size: 50_000, max_rows: 50_000 }), firestore(4000).runSource, { inputValues: { limit: 5000 }, limits: { ceiling: 2000, maxBytes: LIMITS.maxBytes } })
    expect(out.data).toHaveLength(2000)
    expect(out.shaping.stats).toMatchObject({ truncated: true, limit: 2000 })
  })
  it('a caller limit lowers it (never raises it)', async () => {
    const lower = await run(refOf({ page_size: 5000, max_rows: 5000 }), firestore(4000).runSource, { inputValues: { limit: 5000 }, maxRows: 300 })
    expect(lower.data).toHaveLength(300)
    const higher = await run(refOf({ page_size: 1000, max_rows: 1000 }), firestore(4000).runSource, { inputValues: { limit: 5000 }, maxRows: 3000 })
    expect(higher.data).toHaveLength(1000)
  })
})

describe('paging until the limit (native cursor)', () => {
  const paged = (max: number, extra: Record<string, unknown> = {}) => refOf({ page_size: max, max_rows: max, follow_pages: { next_path: 'next_cursor', cursor_param: 'start_after', max_pages: 50 }, paging_meta: [{ name: 'next_cursor', path: 'next_cursor' }], ...extra })

  it('follows Firestore cursors (start_after ← next_cursor) until the row limit; more left → truncated', async () => {
    const fs = firestore(12_000)
    const out = await run(paged(10_000), fs.runSource, { inputValues: { limit: 4000 } })
    expect(fs.calls.map((c) => c.start_after ?? null)).toEqual([null, '[3999]', '[7999]'])
    expect(out.data.rows).toHaveLength(10_000)
    expect(out.data.rows[9999]).toEqual({ id: 'r9999', n: 9999 })
    expect(out.shaping.stats).toMatchObject({ truncated: true, limit: 10_000, pages: 3 })
    // The limit reached with a next page still unread: more_pages.
    const more = await run(paged(8000), firestore(12_000).runSource, { inputValues: { limit: 4000 } })
    expect(more.data.rows).toHaveLength(8000)
    expect(more.shaping.stats).toMatchObject({ truncated: true, pages: 2, more_pages: true, stopped_by: 'rows' })
  })
  it('stops when the source has no more: complete, not truncated (even exactly at the limit)', async () => {
    const all = await run(paged(10_000), firestore(6500).runSource, { inputValues: { limit: 4000 } })
    expect(all.data.rows).toHaveLength(6500)
    expect(all.shaping.stats).toMatchObject({ truncated: false, pages: 2 })
    const exact = await run(paged(8000), firestore(8000).runSource, { inputValues: { limit: 4000 } })
    expect(exact.data.rows).toHaveLength(8000)
    expect(exact.shaping.stats.truncated).toBe(false)
  })
  it('the page budget, the time budget and a failed page stop it (truncated)', async () => {
    const pages = await run(paged(10_000, { follow_pages: { next_path: 'next_cursor', cursor_param: 'start_after', max_pages: 2 } }), firestore(12_000).runSource, { inputValues: { limit: 1000 } })
    expect(pages.data.rows).toHaveLength(2000)
    expect(pages.shaping.stats).toMatchObject({ truncated: true, stopped_by: 'pages' })
    let t = 0
    const slow = firestore(12_000)
    const timed = await run(paged(10_000), async (r: any, v: any) => { t += 30_000; return slow.runSource(r, v) }, { inputValues: { limit: 1000 }, now: () => t })
    expect(timed.shaping.stats).toMatchObject({ truncated: true, stopped_by: 'time' })
    const fs = firestore(12_000)
    const failed = await run(paged(10_000), async (r: any, v: any) => (v.start_after ? { status: 500, data: null } : fs.runSource(r, v)), { inputValues: { limit: 1000 } })
    expect(failed.data.rows).toHaveLength(1000)
    expect(failed.shaping.stats).toMatchObject({ truncated: true, stopped_by: 'error' })
  })
  it('link paging still works (next_link), with the higher limit', async () => {
    const link = (n: number, next: string | null) => ({ value: rows(500, n * 500), ...(next ? { next } : {}) })
    const out = await followPages(normalizeCustomConfig({ kind: 'list', source: { type: 'operation', inputs: [], params: [] }, inputs: [], rows_path: 'value', columns: [{ path: 'id' }], max_rows: 1200, follow_pages: { next_path: 'next', max_pages: 10 } }),
      { status: 200, data: link(0, 'https://x/2') }, async (l: string) => ({ status: 200, data: link(Number(l.slice(-1)) - 1, `https://x/${Number(l.slice(-1)) + 1}`) }))
    expect(out.pages).toBe(3)
    expect(out.stopped).toBe(true)
    expect(out.reason).toBe('rows')
  })
})

describe('read size cap (references.max_read_bytes)', () => {
  it('capRowsToBytes keeps the rows that fit', () => {
    const list = rows(1000)
    expect(capRowsToBytes(list, 10 * 1024 * 1024)).toHaveLength(1000)
    const kept = capRowsToBytes(list, 2000)
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.length).toBeLessThan(200)
  })
  it('a paged read stops when its rows reach the cap (truncated, stopped_by bytes)', async () => {
    const ref = refOf({ page_size: 20_000, max_rows: 20_000, follow_pages: { next_path: 'next_cursor', cursor_param: 'start_after', max_pages: 50 } })
    const out = await run(ref, firestore(20_000).runSource, { inputValues: { limit: 1000 }, limits: { ceiling: 50_000, maxBytes: 100_000 } })
    expect(out.data.length).toBeLessThan(5000)
    expect(out.shaping.stats).toMatchObject({ truncated: true, stopped_by: 'bytes' })
  })
  it('one large response keeps the rows that fit', async () => {
    const out = await run(refOf({ page_size: 5000, max_rows: 5000 }), firestore(5000).runSource, { inputValues: { limit: 5000 }, limits: { ceiling: 50_000, maxBytes: 50_000 } })
    expect(out.data.length).toBeLessThan(5000)
    expect(out.shaping.stats).toMatchObject({ truncated: true, stopped_by: 'bytes' })
  })
})

describe('widgets: the reference’s limit, the widget’s own, notes and the read cache', () => {
  const ME = '0a000000-0000-4000-8000-000000000001'
  const REF = '0f000000-0000-4000-8000-0000000000d1'
  const PLAIN = '0f000000-0000-4000-8000-0000000000d2'
  const ctx = (): ServiceContext => ({ db: fakeDb(), supabase: fakeDb(), tenantId: 'tenant-rl', actorId: ME, permissions: new Set(['integrations.view']), authKind: 'session', source: 'ui' } as any)
  const extra = (widgetKey: string) => ({ params: {}, filters: {}, widgetKey, preview: false })
  let total = 3000
  const execute = vi.fn(async (opts: any): Promise<any> => {
    if (opts.referenceId === PLAIN) return { status: 200, data: { rows: rows(1500) } }
    const limit = Math.min(opts.maxRows ?? 2000, 2000)
    const got = rows(Math.min(limit, total))
    return { status: 200, data: { rows: got }, shaping: { stats: { truncated: total > got.length, limit, returned: got.length } } }
  })
  beforeEach(() => {
    _resetReferenceCache(); execute.mockClear(); total = 3000
    referenceDeps.execute = execute as never
    referenceDeps.now = () => Date.now()
    refs.set(REF, { id: REF, name: 'Class views', inputs: [], integration_id: null, request_config: { origin: 'custom', custom: { kind: 'list', max_rows: 2000, page_size: 2000 } } })
    refs.set(PLAIN, { id: PLAIN, name: 'Plain', inputs: [], integration_id: null, request_config: { method: 'GET', path_template: '/x' } })
  })

  it('a widget keeps the reference’s limit by default and says when the reference stopped at it', async () => {
    const read: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows' }, extra('w1')))
    expect(read.records).toHaveLength(2000)
    expect(read.truncated).toBe(true)
    expect(read.truncated_note).toBe('Showing the first 2,000 rows: raise the row limit on the reference to include the rest')
    expect(execute.mock.calls[0][0].maxRows).toBeUndefined()
  })
  it('not truncated when the source held fewer rows than the limit', async () => {
    total = 900
    const read: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows' }, extra('w2')))
    expect(read.records).toHaveLength(900)
    expect(read.truncated).toBe(false)
    expect(read.truncated_note).toBeUndefined()
  })
  it('a widget’s lower limit is sent to the reference (its own cache entry); a higher one is held to the reference’s', async () => {
    const low: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows', max_rows: 500 }, extra('w3')))
    expect(low.records).toHaveLength(500)
    expect(execute.mock.calls.at(-1)![0].maxRows).toBe(500)
    const high: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows', max_rows: 40_000 }, extra('w4')))
    expect(high.records).toHaveLength(2000)
    expect(high.row_limit).toBe(2000)
    expect(execute).toHaveBeenCalledTimes(2)
  })
  it('a caller cap (a server-paged grid’s page) is sent too, so a reference that follows pages reads one page there', async () => {
    const page: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows' }, extra('w10'), { cap: 25 }))
    expect(page.records).toHaveLength(25)
    expect(execute.mock.calls.at(-1)![0].maxRows).toBe(25)
  })
  it('a reference without a row limit of its own: 1,000 by default, the widget’s max_rows above it (note: raise the widget’s)', async () => {
    const def: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: PLAIN, results_path: 'rows' }, extra('w5')))
    expect(def.records).toHaveLength(1000)
    expect(def.truncated_note).toMatch(/this widget's row limit/)
    const more: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: PLAIN, results_path: 'rows', max_rows: 5000 }, extra('w6')))
    expect(more.records).toHaveLength(1500)
    expect(more.truncated).toBe(false)
  })
  it('a widget’s own max_rows ("latest N") that the read stopped at: intentional, no note', async () => {
    const latest: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows', max_rows: 20 }, extra('w11')))
    expect(latest.records).toHaveLength(20)
    expect(execute.mock.calls.at(-1)![0].maxRows).toBe(20)
    expect(latest.truncated).toBe(false)
    expect(latest.truncated_note).toBeUndefined()
    // Equal to the reference's limit: the widget's limit holds, still no note.
    const equal: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows', max_rows: 2000 }, extra('w12')))
    expect(equal.records).toHaveLength(2000)
    expect(equal.truncated_note).toBeUndefined()
    // A plain reference cut in the widget at its own max_rows: no note either.
    const plain: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: PLAIN, results_path: 'rows', max_rows: 10 }, extra('w13')))
    expect(plain.records).toHaveLength(10)
    expect(plain.truncated).toBe(false)
    expect(plain.truncated_note).toBeUndefined()
  })
  it('the note stays when the reference’s limit or a caller cap cut the read, not the widget’s own max_rows', async () => {
    // Widget asks for more than the reference allows: the reference's limit cut it.
    const high: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows', max_rows: 40_000 }, extra('w14')))
    expect(high.truncated).toBe(true)
    expect(high.truncated_note).toMatch(/row limit on the reference/)
    // A caller cap (a server-paged grid's page) below the widget's own max_rows: not the widget's limit.
    const page: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows', max_rows: 100 }, extra('w15'), { cap: 25 }))
    expect(page.truncated).toBe(true)
    // A timeline whose own limit (the caller cap) equals the widget's max_rows: intentional.
    const timeline: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows', max_rows: 40 }, extra('w17'), { cap: 40 }))
    expect(timeline.records).toHaveLength(40)
    expect(timeline.truncated_note).toBeUndefined()
    // Fewer rows than the widget's max_rows: complete, not truncated.
    total = 5
    const few: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows', max_rows: 20 }, extra('w16')))
    expect(few.records).toHaveLength(5)
    expect(few.truncated).toBe(false)
  })
  it('the workspace ceiling below the widget’s max_rows keeps the note', () => {
    expect(widgetOwnLimit({ max_rows: 60_000 }, 50_000)).toBe(false)
    expect(widgetOwnLimit({ max_rows: 40 }, 40)).toBe(true)
    expect(widgetOwnLimit({ max_rows: 40 }, 25)).toBe(false)
    expect(widgetOwnLimit({}, 1000)).toBe(false)
  })
  it('widget config accepts a row limit up to the largest ceiling', () => {
    expect(WIDGET_CONFIG_SCHEMAS.chart.safeParse({ source: 'reference', max_rows: 50_000 }).success).toBe(true)
    expect(WIDGET_CONFIG_SCHEMAS.data_grid.safeParse({ source: 'reference', max_rows: 25_000 }).success).toBe(true)
  })
  it('read cache: a large read within the entry cap is kept and shared; one over it is not kept', async () => {
    expect(MAX_ENTRY_BYTES).toBe(16 * 1024 * 1024)
    expect(MAX_ENTRY_BYTES).toBeLessThanOrEqual(Math.floor(MAX_TOTAL_BYTES / 3))
    await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows' }, extra('w7')))
    await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows' }, extra('w8')))
    expect(execute).toHaveBeenCalledTimes(1)
    expect(_readCacheStats().entries).toBe(1)
    // An answer bigger than the entry cap: shared while in flight, never kept.
    _resetReferenceCache(); execute.mockClear()
    const huge = 'x'.repeat(MAX_ENTRY_BYTES + 1024)
    execute.mockImplementationOnce(async () => ({ status: 200, data: { rows: [{ id: 'big', blob: huge }] }, shaping: { stats: { truncated: false, limit: 2000, returned: 1 } } }))
    const big: any = await runInRequestScope(() => readReferenceSource(ctx(), { reference_id: REF, results_path: 'rows' }, extra('w9')))
    expect(big.records).toHaveLength(1)
    expect(_readCacheStats().entries).toBe(0)
  })
})
