/**
 * App widgets over API references (G5): reference inputs (tokens, filter
 * bindings, where lists built from filters, paging tokens), the shared read
 * path's governance (integration access / allow_viewers, previews, read-only
 * references, integration Execute grants), the data grid (client and server
 * paging), list / record / details / conversation / metric / chart shapes,
 * formats, the spec (shorthand, on_click, the worked example), derived
 * button rules and save checks.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- mocked rows and responses */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ROWS = Array.from({ length: 30 }, (_, i) => ({ _id: `t${i}`, subject: `Ticket ${i}`, status: i % 3 === 0 ? 'open' : 'resolved', priority: i % 2 ? 'high' : 'low', amount: i, createdAt: `2026-11-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`, secret: { nested: 'x' } }))
let response: any = { status: 200, data: { rows: ROWS, count: ROWS.length, next_cursor: null } }
const executeReference = vi.fn(async () => response)
vi.mock('@/lib/reference-executor', () => ({ executeReference: (...a: unknown[]) => (executeReference as any)(...a) }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
let refRow: any = null
vi.mock('@/lib/services/_shared', async (orig) => ({
  ...(await orig()),
  serviceRoleClient: async () => recorder(refRow ? [refRow] : []).client,
  audit: vi.fn(async () => {}),
}))
let denyIntegration = false
vi.mock('@/lib/services/object-access', async (orig) => ({
  ...(await orig()),
  requireObjectAccess: async () => { if (denyIntegration) throw new Error('no grant') },
}))

import type { ServiceContext } from '@/lib/services/context'
import { buildWhere, normaliseReferenceInputs, pagesOnServer, readsReference, referenceBindingKeys, resolveReferenceInputs, widgetReference } from '@/lib/apps/reference-source'
import { _resetReferenceCache, readReferenceSource } from '@/lib/services/app-reference-source'
import { attachmentsOf, columnLabel, defaultColumns, referenceConversation, referenceDetails, referenceGrid, referenceList, referenceNumber, refineRecords, sideOf } from '@/lib/services/app-reference-widgets'
import { widgetData } from '@/lib/services/app-widgets'
import { checkCardReferences } from '@/lib/services/apps'
import { WIDGET_CONFIG_SCHEMAS, normalisePageLayout } from '@/lib/apps/schema'
import { badgeTone, formatCardField, timeOf } from '@/lib/apps/field-format'
import { APP_REFERENCE_EXAMPLE, compileAppSpec } from '@/lib/apps/spec'
import { derivedButtonRules, startsDirectly } from '@/lib/apps/button-rules'
import { buttonActions } from '@/lib/apps/events'
import { widgetBindings } from '@/lib/apps/governance'
import { bindingKeys } from '@/lib/apps/variables'

const ME = '0a000000-0000-4000-8000-000000000001'
const REF = '0f000000-0000-4000-8000-0000000000c1'
const INT = '0e000000-0000-4000-8000-0000000000e1'

function recorder(rows: any[] = []) {
  const from = () => {
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (resolve: any) => resolve({ data: rows, count: rows.length, error: null })
        if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve({ data: rows[0] ?? null, error: null })
        return () => chain
      },
    })
    return chain
  }
  return { client: { from } as any }
}
const ctx = (perms: string[]): ServiceContext => ({ db: recorder().client, supabase: recorder().client, tenantId: 'tenant-a', actorId: ME, permissions: new Set(perms), authKind: 'session', source: 'ui' })
const extra = (o: { params?: any; filters?: any; preview?: boolean } = {}) => ({ params: o.params ?? {}, filters: o.filters ?? {}, widgetKey: 'app:page:w', preview: !!o.preview, role: 'viewer' as const })
const QUERY_INPUTS = [{ name: 'collection' }, { name: 'where' }, { name: 'order_by' }, { name: 'page_size' }, { name: 'start_after' }, { name: 'limit' }]

beforeEach(() => {
  _resetReferenceCache(); executeReference.mockClear(); denyIntegration = false
  response = { status: 200, data: { rows: ROWS, count: ROWS.length, next_cursor: null } }
  refRow = { id: REF, name: 'Query Collection', inputs: QUERY_INPUTS, request_config: { risk: 'read', connector_template: { key: 'query_collection' } }, integration_id: null }
})

describe('reference inputs', () => {
  const now = new Date('2026-12-02T12:00:00Z')
  it('tokens, filter bindings (date range start / end), declared inputs only, empty token values left out', () => {
    const out = resolveReferenceInputs({
      collection: 'support_tickets', who: '{{me_email}}', q: '{{filter:q}}', user: '{{filter:var.user_id}}', from: { filter: 'period', part: 'from' }, to: { filter: 'period', part: 'to', as: 'date' }, empty: '{{filter:none}}', undeclared: 'x',
    }, ['collection', 'who', 'q', 'user', 'from', 'to', 'empty'], { userId: ME, email: 'me@example.com', filters: { q: 'refund', 'var.user_id': 'u1', period: { from: '2026-11-01', to: '2026-11-30' } }, now })
    expect(out).toEqual({ collection: 'support_tickets', who: 'me@example.com', q: 'refund', user: 'u1', from: '2026-11-01T00:00:00.000Z', to: '2026-11-30' })
  })
  it('where lists: clauses from filters, dropped when empty, lists split, dates as Firestore timestamps', () => {
    const build = [
      { field: 'status', op: 'in' as const, from: { filter: 'status' } },
      { field: 'createdAt', op: '>=' as const, from: { filter: 'period', part: 'from' as const } },
      { field: 'priority', op: '==' as const, from: { filter: 'priority' } },
      { field: 'deleted', op: '==' as const, value: 'false', as: 'boolean' as const },
    ]
    const where = buildWhere(build, { userId: null, email: null, filters: { status: 'open,in_progress', period: { preset: '7d' }, priority: null }, now })
    expect(where).toEqual([
      { field: 'status', op: 'in', value: ['open', 'in_progress'] },
      { field: 'createdAt', op: '>=', value: { $timestamp: '2026-11-25T12:00:00.000Z' } },
      { field: 'deleted', op: '==', value: false },
    ])
    expect(buildWhere([{ field: 'status', op: '==', from: { filter: 'status' } }], { userId: null, email: null, filters: {} })).toBeNull()
    const sent = resolveReferenceInputs({ where: { build } }, ['where'], { userId: null, email: null, filters: { status: 'open' }, now })
    expect(JSON.parse(sent.where)).toEqual([{ field: 'status', op: 'in', value: ['open'] }, { field: 'deleted', op: '==', value: false }])
    expect(resolveReferenceInputs({ where: { build: [{ field: 'a', op: '==', from: { filter: 'x' } }] } }, ['where'], { userId: null, email: null, filters: {} })).toEqual({})
  })
  it('paging tokens; shorthand normalised; binding keys found for the runtime', () => {
    const page = { size: 25, offset: 50, number: 2, cursor: '["2026-11-30"]', sort: 'createdAt', dir: 'desc' as const, q: 'ab' }
    expect(resolveReferenceInputs({ page_size: '{{page.size}}', start_after: '{{page.cursor}}', order_by: '{{page.sort}}', prefix: '{{page.q}}' }, ['page_size', 'start_after', 'order_by', 'prefix'], { userId: null, email: null, filters: {}, page }))
      .toEqual({ page_size: '25', start_after: '["2026-11-30"]', order_by: 'createdAt desc', prefix: 'ab' })
    expect(pagesOnServer({ page_size: '{{page.size}}' })).toBe(true)
    expect(pagesOnServer({ limit: '100' })).toBe(false)
    const norm = normaliseReferenceInputs({ document_path: 'support_tickets/{{filter.ticket}}', user: '{{var.user_id}}', a: { var: 'x' }, n: 5, where: { build: [{ field: 'f', op: '==', from: { var: 'user_id' } }] } }) as any
    expect(norm).toEqual({ document_path: 'support_tickets/{{filter:ticket}}', user: '{{filter:var.user_id}}', a: { filter: 'var.x' }, n: '5', where: { build: [{ field: 'f', op: '==', from: { filter: 'var.user_id' } }] } })
    expect(referenceBindingKeys(norm).sort()).toEqual(['ticket', 'var.user_id', 'var.x'])
    expect(bindingKeys({ reference_inputs: norm }).sort()).toEqual(['var.user_id', 'var.x'])
  })
})

describe('the read path: governance', () => {
  const c = (o: any = {}) => ({ reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets' }, ...o })
  it('integration access, or allow_viewers; previews always need View integrations', async () => {
    await expect(readReferenceSource(ctx([]), c(), extra())).rejects.toThrow(/integration access/)
    await expect(readReferenceSource(ctx([]), c({ allow_viewers: true }), extra({ preview: true }))).rejects.toThrow(/View integrations/)
    const read = await readReferenceSource(ctx([]), c({ allow_viewers: true }), extra()) as any
    expect(read.records).toHaveLength(30)
    expect((executeReference.mock.calls[0] as any[])[0]).toMatchObject({ readOnly: true, referenceId: REF, expectedTenantId: 'tenant-a', inputValues: { collection: 'support_tickets' } })
  })
  it('the viewer is the actor; identity inputs only from fixed values or {{me_*}}; a Cloud Functions reference caches per viewer', async () => {
    const mapping = { collection: 'x', as_uid: '{{filter:uid}}', as_user: 'signed_in', who: '{{me_id}}', bound: { filter: 'uid' } }
    refRow = { ...refRow, inputs: [{ name: 'collection' }, { name: 'as_uid' }, { name: 'as_user' }, { name: 'who' }, { name: 'bound' }] }
    await readReferenceSource(ctx(['integrations.view']), c({ reference_inputs: mapping }), extra({ filters: { uid: 'admin-uid' } }))
    const opts = (executeReference.mock.calls[0] as any[])[0]
    expect(opts.actor).toEqual({ userId: ME })
    expect([...opts.inputTrust.fixed].sort()).toEqual(['as_user', 'collection', 'who'])
    // Firebase Cloud Functions references: the answer depends on who is viewing, so the cache key includes the viewer.
    _resetReferenceCache(); executeReference.mockClear()
    refRow = { ...refRow, request_config: { risk: 'read', path_template: '/_firebase/fn_call_read' } }
    const other = { ...ctx(['integrations.view']), actorId: '0a000000-0000-4000-8000-000000000002' } as ServiceContext
    await readReferenceSource(ctx(['integrations.view']), c(), extra())
    await readReferenceSource(other, c(), extra())
    await readReferenceSource(ctx(['integrations.view']), c(), extra())
    expect(executeReference).toHaveBeenCalledTimes(2)
  })
  it('a reference that changes data never runs (write / destructive risk, custom write kinds)', async () => {
    for (const risk of ['write', 'destructive']) {
      _resetReferenceCache()
      refRow = { ...refRow, request_config: { risk } }
      await expect(readReferenceSource(ctx(['integrations.view']), c(), extra())).rejects.toThrow(risk === 'write' ? /changes data/ : /destructive/)
    }
    expect(executeReference).not.toHaveBeenCalled()
  })
  it('an integration restricted by object grants runs only with an Execute grant (allow_viewers does not lift it)', async () => {
    refRow = { ...refRow, integration_id: INT }
    denyIntegration = true
    await expect(readReferenceSource(ctx(['integrations.view']), c({ allow_viewers: true }), extra())).rejects.toThrow(/restricted/)
    denyIntegration = false
    await expect(readReferenceSource(ctx(['integrations.view']), c(), extra())).resolves.toBeTruthy()
  })
  it('responses cached for cache_ttl_s per widget and inputs; 0 always calls', async () => {
    const v = ctx(['integrations.view'])
    await readReferenceSource(v, c(), extra())
    const again = await readReferenceSource(v, c(), extra()) as any
    expect(again.cached).toBe(true)
    expect(executeReference).toHaveBeenCalledTimes(1)
    await readReferenceSource(v, c({ cache_ttl_s: 0 }), extra({ filters: { x: '1' } }))
    await readReferenceSource(v, c({ cache_ttl_s: 0 }), extra({ filters: { x: '1' } }))
    expect(executeReference).toHaveBeenCalledTimes(3)
  })
})

describe('data grid over a reference', () => {
  const grid = (o: any = {}) => WIDGET_CONFIG_SCHEMAS.data_grid.parse({ source: 'reference', reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets' }, page_size: 10, ...o })
  it('client-side: columns (default: scalar fields, no internals), labels, search on chosen fields, sort, paging; read-only', async () => {
    const out = await widgetData(ctx(['integrations.view']), 'data_grid', grid({ columns: ['subject', 'status', 'createdAt'], formats: { subject: { label: 'Subject line', width: 300 } }, search_fields: ['subject'] }), extra({ params: { q: 'Ticket 1', sort: 'amount', dir: 'desc', page: 0 } })) as any
    expect(out).toMatchObject({ type: 'data_grid', source: 'reference', editable: false, can_delete: false })
    expect(out.columns.map((x: any) => [x.key, x.label, x.type])).toEqual([['subject', 'Subject line', 'text'], ['status', 'Status', 'text'], ['createdAt', 'Created at', 'datetime']])
    expect(out.columns[0].width).toBe(300)
    expect(out.total).toBe(11) // Ticket 1, 10–19
    expect(out.rows[0].data.subject).toBe('Ticket 19')
    expect(out.rows[0].id).toBe('t19')
    expect(defaultColumns(ROWS)).toEqual(['subject', 'status', 'priority', 'amount', 'createdAt'])
    expect(columnLabel('user.firstName')).toBe('First name')
  })
  it('server-side paging when inputs use {{page.*}}: page tokens and the cursor reach the API; next_cursor comes back', async () => {
    response = { status: 200, data: { rows: ROWS.slice(0, 10), next_cursor: ['2026-11-10T10:00:00Z'] } }
    const g = grid({ reference_inputs: { collection: 'support_tickets', page_size: '{{page.size}}', start_after: '{{page.cursor}}', order_by: '{{page.sort}}' } })
    const out = await widgetData(ctx(['integrations.view']), 'data_grid', g, extra({ params: { page: 1, cursor: '["2026-11-20"]', sort: 'createdAt', dir: 'desc' } })) as any
    expect((executeReference.mock.calls[0] as any[])[0].inputValues).toEqual({ collection: 'support_tickets', page_size: '10', start_after: '["2026-11-20"]', order_by: 'createdAt desc' })
    expect(out).toMatchObject({ paging: 'cursor', next_cursor: '["2026-11-10T10:00:00Z"]', has_more: true, page: 1, total: 20 })
  })
  it('a capped response says so; table_view kind reference reads the same way', async () => {
    response = { status: 200, data: { rows: Array.from({ length: 1200 }, (_, i) => ({ _id: String(i), n: i })) } }
    const out = await widgetData(ctx(['integrations.view']), 'data_grid', grid(), extra()) as any
    expect(out.truncated).toBe(true)
    expect(out.note).toMatch(/first 1,000 rows/)
    const tv = await widgetData(ctx(['integrations.view']), 'table_view', WIDGET_CONFIG_SCHEMAS.table_view.parse({ kind: 'reference', reference_id: REF, results_path: 'rows', limit: 5 }), extra({ filters: { x: 'other' } })) as any
    expect(tv).toMatchObject({ type: 'data_grid', source: 'reference', page_size: 5 })
    expect(refineRecords(ROWS, { q: '', sort: 'subject', dir: 'asc', page: 0, size: 2 }).list.map((r) => r.subject)).toEqual(['Ticket 0', 'Ticket 1'])
  })
})

describe('list, record, details, conversation, numbers, charts', () => {
  it('filtered list and record card', async () => {
    const list = await referenceList(ctx(['integrations.view']), { reference_id: REF, results_path: 'rows', title_column: 'subject', subtitle_column: 'status', limit: 3 }, extra()) as any
    expect(list.items[0]).toMatchObject({ id: 't0', title: 'Ticket 0', subtitle: 'open', value: 't0' })
    response = { status: 200, data: { exists: true, id: 't1', data: { subject: 'Hello', status: 'open', userId: 'u9', createdAt: '2026-11-01T10:00:00Z' } } }
    _resetReferenceCache()
    const card = await widgetData(ctx(['integrations.view']), 'record_card', WIDGET_CONFIG_SCHEMAS.record_card.parse({ source: 'reference', reference_id: REF, results_path: 'data', fields: ['subject', 'status'] }), extra()) as any
    expect(card).toMatchObject({ type: 'record_card', source: 'reference', row: { data: { subject: 'Hello', status: 'open' } } })
  })
  it('record details: sections, heading / badge, published fields; a missing document is "not found"', async () => {
    response = { status: 200, data: { exists: true, id: 't1', data: { subject: 'Hello', status: 'open', userId: 'u9', userEmail: 'a@b.co' } } }
    const out = await referenceDetails(ctx(['integrations.view']), WIDGET_CONFIG_SCHEMAS.record_details.parse({ reference_id: REF, results_path: 'data', title_field: 'subject', badge_field: 'status', publish: { user_id: 'userId' }, sections: [{ title: 'Contact', fields: [{ key: 'userEmail', format: 'email', copy: true }] }] }) as any, extra()) as any
    expect(out).toMatchObject({ found: true, title: 'Hello', badge: 'open', published: { user_id: 'u9' }, sections: [{ title: 'Contact', fields: [{ key: 'userEmail', label: 'User email', value: 'a@b.co' }] }] })
    response = { status: 200, data: { exists: false, id: 'zz', path: 'support_tickets/zz' } }
    _resetReferenceCache()
    const missing = await referenceDetails(ctx(['integrations.view']), { reference_id: REF } as any, extra()) as any
    expect(missing.found).toBe(false)
  })
  it('conversation: HTML bodies as plain text, sides by role, safe attachments, oldest first', async () => {
    response = { status: 200, data: { data: { messages: [
      { id: 'm2', senderName: 'Ana', senderType: 'support', createdAt: '2026-11-02T10:00:00Z', body: '<p>Hi <b>there</b></p><script>x()</script>', attachments: [{ url: 'https://files.example/a.pdf', name: 'a.pdf' }, 'javascript:alert(1)'] },
      { id: 'm1', senderName: 'Bob', senderType: 'customer', createdAt: '2026-11-01T10:00:00Z', body: 'Help' },
    ] } } }
    const out = await referenceConversation(ctx(['integrations.view']), { reference_id: REF, results_path: 'data.messages', order: 'desc', sides: { customer: 'left' } }, extra()) as any
    expect(out.items.map((m: any) => [m.id, m.side])).toEqual([['m1', 'left'], ['m2', 'right']])
    expect(out.items[1].body).toBe('Hi there')
    expect(out.items[1].attachments).toEqual([{ name: 'a.pdf', url: 'https://files.example/a.pdf' }])
    expect(sideOf('Agent', undefined)).toBe('right')
    expect(attachmentsOf(['/files/x.png'])).toEqual([{ name: 'x.png', url: '/files/x.png' }])
  })
  it('metric / kpi: a field of a one-record response (Count Documents → count), row counts, sums', async () => {
    expect(referenceNumber({ records: [], single: { count: 42, values: { total: 7 } } }, 'value', 'count')).toBe(42)
    expect(referenceNumber({ records: [], single: { count: 42, values: { total: 7 } } }, 'value', 'values.total')).toBe(7)
    expect(referenceNumber({ records: ROWS, single: null }, 'count', null)).toBe(30)
    expect(referenceNumber({ records: ROWS, single: null }, 'sum', 'amount')).toBe(435)
    response = { status: 200, data: { count: 12, values: { count: 12 } } }
    const m = await widgetData(ctx(['integrations.view']), 'metric', WIDGET_CONFIG_SCHEMAS.metric.parse({ source: 'reference', reference_id: REF, aggregate: 'value', field: 'count' }), extra()) as any
    expect(m).toMatchObject({ type: 'metric', value: 12 })
    const k = await widgetData(ctx(['integrations.view']), 'kpi', WIDGET_CONFIG_SCHEMAS.kpi.parse({ source: 'reference', reference_id: REF, aggregate: 'value', field: 'count' }), extra({ filters: { a: 'b' } })) as any
    expect(k).toMatchObject({ type: 'kpi', value: 12, points: [] })
  })
  it('chart: rows grouped by a field (count and sum)', async () => {
    const out = await widgetData(ctx(['integrations.view']), 'chart', WIDGET_CONFIG_SCHEMAS.chart.parse({ source: 'reference', reference_id: REF, results_path: 'rows', group_by: 'field', field: 'status' }), extra()) as any
    expect(out.points.map((p: any) => [p.key, p.value])).toEqual([['resolved', 20], ['open', 10]])
    expect(out.value_label).toBe('Rows')
    _resetReferenceCache()
    const sum = await widgetData(ctx(['integrations.view']), 'chart', WIDGET_CONFIG_SCHEMAS.chart.parse({ source: 'reference', reference_id: REF, results_path: 'rows', group_by: 'field', field: 'priority', aggregate: 'sum', value_field: 'amount' }), extra()) as any
    expect(sum.points.find((p: any) => p.key === 'high').value).toBe(225)
  })
})

describe('formats', () => {
  it('badges (designer tones, then status words), relative / date-time with the full time, Firestore timestamps', () => {
    expect(badgeTone('Resolved')).toBe('success')
    expect(badgeTone('in_progress', { In_Progress: 'warning' })).toBe('warning')
    expect(badgeTone('mystery')).toBe('neutral')
    expect(formatCardField({ key: 'p', format: 'badge', icons: { high: 'Flag' } }, 'high')).toMatchObject({ value: 'high', tone: 'warning', icon: 'Flag' })
    const rel = formatCardField({ key: 't', format: 'relative' }, new Date(Date.now() - 3 * 3_600_000).toISOString())
    expect(rel.value).toBe('3 h ago')
    expect(rel.title).toBeTruthy()
    expect(formatCardField({ key: 't', format: 'datetime', time_zone: 'UTC' }, '2026-11-01T10:05:00Z').value).toBe('1 Nov 2026, 10:05')
    expect(timeOf({ _seconds: 1_700_000_000 })?.toISOString()).toBe('2023-11-14T22:13:20.000Z')
  })
})

describe('governance and save checks', () => {
  it('every reference widget binds its reference (allow_viewers carried); save checks cover them all', async () => {
    const w = { id: 'g', type: 'data_grid', w: 12, h: 9, config: WIDGET_CONFIG_SCHEMAS.data_grid.parse({ source: 'reference', reference_id: REF, allow_viewers: true }) } as any
    expect(readsReference('data_grid', w.config)).toBe(true)
    expect(readsReference('table_view', { kind: 'reference' })).toBe(true)
    expect(widgetReference(w)).toMatchObject({ reference_id: REF, allow_viewers: true })
    expect(widgetBindings(w).objects).toEqual([expect.objectContaining({ kind: 'reference', id: REF, viewersAllowed: true })])
    const page = (cfg: any) => normalisePageLayout({ widgets: [{ id: 'k', type: 'kpi', w: 3, h: 3, config: WIDGET_CONFIG_SCHEMAS.kpi.parse({ source: 'reference', reference_id: REF, ...cfg }) }] })
    const c0 = ctx(['apps.manage'])
    await expect(checkCardReferences(c0, 'app', null, page({}))).rejects.toThrow(/View integrations/)
    await expect(checkCardReferences(ctx(['integrations.view']), 'app', null, page({ allow_viewers: true }))).rejects.toThrow(/Manage references/)
    await expect(checkCardReferences(ctx(['integrations.view', 'integrations.manage_references']), 'app', null, page({ allow_viewers: true }))).resolves.toBeUndefined()
  })
})

describe('spec and buttons', () => {
  const uuidFor = (s: string) => `0${(Math.abs([...s].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7)) % 1e7).toString().padStart(7, '0')}-0000-4000-8000-000000000000`
  const real = (v: unknown): unknown => (typeof v === 'string' ? (/^<.*id>$/.test(v) ? uuidFor(v) : v) : Array.isArray(v) ? v.map(real) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, real(x)])) : v)
  it('the worked example compiles: shorthand normalised, on_click writes the click rule with row values as filters', () => {
    const r = compileAppSpec(real(APP_REFERENCE_EXAMPLE), null)
    if (!r.ok) throw new Error(r.errors.join('\n'))
    const tickets = r.compiled.doc.pages.find((p) => p.slug === 'tickets')!
    const grid = tickets.layout.widgets.find((w) => w.id === 'tickets')!
    expect((grid.config as any).reference_inputs.where.build[0]).toEqual({ field: 'status', op: 'in', from: { filter: 'status' } })
    const rule = (tickets.layout.rules ?? []).find((x) => x.id === 'click-tickets')!
    expect(rule.when).toMatchObject({ type: 'row_click', widget: 'tickets' })
    expect(rule.then[0]).toMatchObject({ type: 'open_target', target: { kind: 'page', page_slug: 'ticket', filters: { ticket: '{{event.row._id}}' } } })
    const ticket = r.compiled.doc.pages.find((p) => p.slug === 'ticket')!
    const details = ticket.layout.widgets.find((w) => w.type === 'record_details' && (w.config as any).publish)!
    expect((details.config as any).reference_inputs.document_path).toBe('support_tickets/{{filter:ticket}}')
    const customer = ticket.layout.widgets.filter((w) => w.type === 'record_details')[1]
    expect((customer.config as any).reference_inputs.document_path).toBe('users/{{filter:var.user_id}}')
    expect(tickets.filters[0]).toMatchObject({ id: 'status', multiple: true, default: 'open,in_progress' })
  })
  it('a bad on_click is reported in plain language', () => {
    const r = compileAppSpec({ app: { name: 'X' }, pages: [{ title: 'Home', widgets: [{ id: 'g', type: 'data_grid', config: { source: 'reference', reference_id: REF }, on_click: { go: 'x' } }] }] }, null)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join('\n')).toMatch(/on_click: use \{ open_page/)
  })
  it('a button starting a workflow with inputs / a prompt implies a rule (prompt → start → message → refresh); the default action steps aside', () => {
    const action = { kind: 'start_workflow', workflow_id: REF, inputs: { ticket_id: '{{filter.ticket}}', reply_text: '{{prompt.reply_text}}' }, prompt: { title: 'Reply', fields: [{ name: 'reply_text', label: 'Reply', kind: 'textarea', required: true }] }, success_message: 'Sent' }
    const layout = normalisePageLayout({ widgets: [{ id: 'acts', type: 'actions', w: 12, h: 2, config: { buttons: [{ label: 'Open', action: { kind: 'open_page', page_slug: 'home' } }, { label: 'Reply', action }] } }] })
    const rules = derivedButtonRules(layout)
    expect(rules).toHaveLength(1)
    expect(rules[0]).toMatchObject({ id: 'btn-acts-1', when: { type: 'button_click', widget: 'acts', button: 1 } })
    expect(rules[0].then.map((a) => a.type)).toEqual(['prompt', 'start_workflow', 'message', 'refresh'])
    expect(startsDirectly({ kind: 'start_workflow', workflow_id: REF })).toBe(false)
    expect(buttonActions({ type: 'button_click', widget: 'acts', index: 1, label: 'Reply', action: action as any, mode: null })).toEqual([])
  })
})

describe('in-memory filters on the read path (reference_where, apply: memory, index fallback)', () => {
  const c = (o: any = {}) => ({ reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets' }, ...o })
  it('reference_where filters the returned rows by page filters (cached response reused across filter values)', async () => {
    const cfg = c({ reference_where: [{ field: 'status', op: '==', from: { filter: 'status' } }] })
    const open = await readReferenceSource(ctx(['integrations.view']), cfg, extra({ filters: { status: 'open' } })) as any
    expect(open.records.every((r: any) => r.status === 'open')).toBe(true)
    expect(open.records).toHaveLength(10)
    const any = await readReferenceSource(ctx(['integrations.view']), cfg, extra({ filters: {} })) as any
    expect(any.records).toHaveLength(30)
    expect(executeReference).toHaveBeenCalledTimes(1)
  })
  it('apply: memory clauses are not sent; a missing-index failure retries with every clause in memory and notes it', async () => {
    const where = { build: [{ field: 'status', op: '==', from: { filter: 'status' } }, { field: 'priority', op: '==', from: { filter: 'priority' }, apply: 'memory' }] }
    await readReferenceSource(ctx(['integrations.view']), c({ reference_inputs: { collection: 'support_tickets', where } }), extra({ filters: { status: 'open', priority: 'high' } }))
    expect(JSON.parse((executeReference.mock.calls[0] as any[])[0].inputValues.where)).toEqual([{ field: 'status', op: '==', value: 'open' }])
    _resetReferenceCache(); executeReference.mockClear()
    executeReference.mockImplementationOnce(async () => ({ status: 400, error_message: 'FAILED_PRECONDITION (HTTP 400): The query requires an index.', data: null }) as any)
    const read = await readReferenceSource(ctx(['integrations.view']), c({ reference_inputs: { collection: 'support_tickets', where } }), extra({ filters: { status: 'open', priority: 'high' } })) as any
    expect(executeReference).toHaveBeenCalledTimes(2)
    expect((executeReference.mock.calls[1] as any[])[0].inputValues.where).toBeUndefined()
    expect(read.records.length).toBeGreaterThan(0)
    expect(read.records.every((r: any) => r.status === 'open' && r.priority === 'high')).toBe(true)
    expect(read.notice).toMatch(/needs an index/)
  })
})

describe('grid lookup and computed columns', () => {
  it('joins another read by key, works out computed columns, and they sort', async () => {
    const cfg: any = {
      reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets' }, columns: ['_id', 'subject'], page_size: 5,
      lookups: [{ column: 'same_amount', label: 'Amount (joined)', reference_id: REF, reference_inputs: { collection: 'other' }, results_path: 'rows', key_field: '_id', match_field: '_id', field: 'amount' }],
      computed: [{ column: 'double', expression: '{{=same_amount * 2}}' }],
    }
    const grid = await referenceGrid(ctx(['integrations.view']), cfg, { ...extra(), params: { sort: 'double', dir: 'desc' } }) as any
    expect(grid.columns.map((c: any) => c.key)).toEqual(['_id', 'subject', 'same_amount', 'double'])
    expect(grid.columns[2].label).toBe('Amount (joined)')
    expect(grid.rows[0].data).toMatchObject({ _id: 't29', same_amount: 29, double: 58 })
    expect(executeReference).toHaveBeenCalledTimes(2)
  })
  it('per-key lookups read once per key shown', async () => {
    const { lookupDeps } = await import('@/lib/services/app-reference-lookups')
    lookupDeps.concurrency = 1 // vitest's mocked dynamic import is not safe under concurrent first loads
    const cfg: any = {
      reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets' }, columns: ['_id'], page_size: 3,
      lookups: [{ column: 'n', reference_id: REF, reference_inputs: { collection: 'x/{{key}}' }, results_path: 'rows', key_field: 'priority', aggregate: 'count' }],
    }
    const grid = await referenceGrid(ctx(['integrations.view']), cfg, extra()) as any
    expect(grid.rows.map((r: any) => r.data.n)).toEqual([30, 30, 30])
    const collections = executeReference.mock.calls.map((c: any) => c[0].inputValues.collection)
    expect(collections.filter((x: string) => x.startsWith('x/')).sort()).toEqual(['x/high', 'x/low'])
  })
})

describe('conversation: opening message from the record, my side from a value', () => {
  const thread = () => ({ status: 200, data: { data: {
    subject: 'Refund', description: '<p>My class was cancelled</p>', userName: 'Bob', createdAt: '2026-11-01T09:00:00Z',
    messages: [
      { id: 'm1', senderId: 'admin-1', senderName: 'Andy', createdAt: '2026-11-01T10:00:00Z', body: 'On it' },
      { id: 'm2', senderId: 'admin-2', senderName: 'Kim', createdAt: '2026-11-01T11:00:00Z', body: 'Done' },
    ],
  } } })
  it('lead: the record\'s description is the first bubble (path defaults to the record holding the messages)', async () => {
    response = thread()
    const out = await referenceConversation(ctx(['integrations.view']), { reference_id: REF, results_path: 'data.messages', lead: { body_field: 'description', sender_field: 'userName', time_field: 'createdAt', role: 'customer' } } as any, extra()) as any
    expect(out.items[0]).toMatchObject({ id: '__lead', sender: 'Bob', body: 'My class was cancelled', side: 'left' })
    expect(out.items.map((m: any) => m.id)).toEqual(['__lead', 'm1', 'm2'])
  })
  it('self_value follows a page filter: that sender is on the right', async () => {
    response = thread()
    const cfg: any = { reference_id: REF, results_path: 'data.messages', self_field: 'senderId', self_value: '{{filter.owner}}' }
    const a = await referenceConversation(ctx(['integrations.view']), cfg, extra({ filters: { owner: 'admin-2' } })) as any
    expect(a.items.map((m: any) => m.side)).toEqual(['left', 'right'])
    _resetReferenceCache()
    const b = await referenceConversation(ctx(['integrations.view']), cfg, extra({ filters: { owner: 'admin-1' } })) as any
    expect(b.items.map((m: any) => m.side)).toEqual(['right', 'left'])
  })
})

describe('ratio metrics', () => {
  it('Σ a ÷ Σ b over the same rows, percent ×100, division by zero empty', async () => {
    const { ratioValue } = await import('@/lib/services/app-reference-widgets')
    expect(ratioValue(30, 120, 'percent')).toBe(25)
    expect(ratioValue(1, 4, 'number')).toBe(0.25)
    expect(ratioValue(5, 0, 'percent')).toBeNull()
    response = { status: 200, data: { rows: [{ readCount: 10, recipientCount: 40 }, { readCount: 20, recipientCount: 80 }] } }
    const m = await widgetData(ctx(['integrations.view']), 'metric', WIDGET_CONFIG_SCHEMAS.metric.parse({ source: 'reference', reference_id: REF, results_path: 'rows', aggregate: 'sum', field: 'readCount', format: 'percent', ratio_of: { aggregate: 'sum', field: 'recipientCount' } }), extra()) as any
    expect(m.value).toBe(25)
    expect(m.unit).toBe('')
  })
})

describe('grid export', () => {
  it('a reference grid in export mode returns every row, not one page', async () => {
    const cfg: any = { reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets' }, columns: ['_id'], page_size: 5, export: true }
    const page = await referenceGrid(ctx(['integrations.view']), cfg, extra()) as any
    expect(page.rows).toHaveLength(5)
    expect(page.export).toBe(true)
    const all = await referenceGrid(ctx(['integrations.view']), cfg, { ...extra(), params: { export: true } }) as any
    expect(all.rows).toHaveLength(30)
  })
  it('a server-paged reference grid follows its cursor for an export', async () => {
    let n = 0
    executeReference.mockImplementation(async () => { n++; return { status: 200, data: { rows: ROWS.slice((n - 1) * 25, n * 25), next_cursor: n < 2 ? `c${n}` : null } } as any })
    const cfg: any = { reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets', page_size: '{{page.size}}', start_after: '{{page.cursor}}' }, columns: ['_id'], page_size: 25 }
    const all = await referenceGrid(ctx(['integrations.view']), cfg, { ...extra(), params: { export: true } }) as any
    expect(all.rows).toHaveLength(30)
    expect(n).toBe(2)
    executeReference.mockImplementation(async () => response)
  })
  it('CSV: BOM, quoting, and no formula injection', async () => {
    const { gridCsv } = await import('@/lib/services/app-widget-actions')
    const csv = gridCsv(['Name', 'Note'], [['Ada', '=HYPERLINK("x")'], ['B, C', 'line\nbreak']])
    expect(csv.startsWith('﻿')).toBe(true)
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`)
    expect(csv).toContain('"B, C"')
  })
})

describe('filters on lookup / computed columns (applied after they are resolved)', () => {
  it('a page filter on a computed column keeps the matching rows and pages correctly', async () => {
    const cfg: any = {
      reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets' }, columns: ['_id'], page_size: 5,
      computed: [{ column: 'band', expression: '{{=IF(amount >= 20, "high", "low")}}' }],
      reference_where: [{ field: 'band', op: '==', from: { filter: 'band' } }, { field: 'status', op: '==', from: { filter: 'status' } }],
    }
    const high = await referenceGrid(ctx(['integrations.view']), cfg, { ...extra({ filters: { band: 'high' } }) }) as any
    expect(high.total).toBe(10)
    expect(high.rows.every((r: any) => r.data.band === 'high')).toBe(true)
    const both = await referenceGrid(ctx(['integrations.view']), cfg, { ...extra({ filters: { band: 'high', status: 'open' } }) }) as any
    expect(both.rows.every((r: any) => r.data.band === 'high' && r.data.status === 'open')).toBe(true)
    expect(both.total).toBe(3)
  })
  it('a filter on a lookup column (read once) and on a per-key lookup column both work', async () => {
    const once: any = {
      reference_id: REF, results_path: 'rows', reference_inputs: { collection: 'support_tickets' }, columns: ['_id'], page_size: 5,
      lookups: [{ column: 'joined', reference_id: REF, reference_inputs: { collection: 'other' }, results_path: 'rows', key_field: '_id', match_field: '_id', field: 'priority' }],
      reference_where: [{ field: 'joined', op: '==', from: { filter: 'p' } }],
    }
    const a = await referenceGrid(ctx(['integrations.view']), once, extra({ filters: { p: 'high' } })) as any
    expect(a.total).toBe(15)
    const { lookupDeps } = await import('@/lib/services/app-reference-lookups')
    lookupDeps.concurrency = 1
    const perKey: any = { ...once, lookups: [{ column: 'joined', reference_id: REF, reference_inputs: { collection: 'x/{{key}}' }, results_path: 'rows', key_field: 'priority', aggregate: 'count' }], reference_where: [{ field: 'joined', op: '>', value: 0, as: 'number' }] }
    const b = await referenceGrid(ctx(['integrations.view']), perKey, extra()) as any
    expect(b.total).toBe(30)
    expect(b.rows.every((r: any) => r.data.joined === 30)).toBe(true)
  })
})

describe('built where clauses applied in memory on a computed column', () => {
  it('are held back from the read and applied after the column exists', async () => {
    const cfg: any = {
      reference_id: REF, results_path: 'rows', columns: ['_id'], page_size: 50,
      reference_inputs: { collection: 'support_tickets', where: { build: [{ field: 'band', op: '==', from: { filter: 'band' }, apply: 'memory' }] } },
      computed: [{ column: 'band', expression: '{{=IF(amount >= 20, "high", "low")}}' }],
    }
    const g = await referenceGrid(ctx(['integrations.view']), cfg, extra({ filters: { band: 'low' } })) as any
    expect(g.total).toBe(20)
    expect(g.rows.every((r: any) => r.data.band === 'low')).toBe(true)
  })
})
