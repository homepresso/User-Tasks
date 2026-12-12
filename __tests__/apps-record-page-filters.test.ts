/**
 * Record pages and the values that open them (Dec 2026 live bug: Northwind People "user" page showed
 * "The API behind this widget isn't available right now" and platform-wide KPI totals).
 *
 *  - A button that opens another page passes values filled from THIS page when it is clicked —
 *    {{var.bk.studentId}}, {{filter.host}}, {{filter:var.x}}, {{sys.user.id}} — never the template
 *    itself: the opened page resolved it against its own scope (no such variable there), so its hidden
 *    record filter was empty and every widget asked without the record.
 *  - A widget that needs a value it does not have yet (a required reference input bound to an empty
 *    filter / an unpublished variable, or a hidden record filter with no value) waits: the reference is
 *    not called, and the result is a "waiting" marker the browser draws as loading, never an error.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- mocked rows and responses */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const executeReference = vi.fn(async (_opts: any) => ({ status: 200, data: { _id: 'u1', name: 'Ada' } }))
vi.mock('@/lib/reference-executor', () => ({ executeReference: (opts: any) => executeReference(opts) }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))
let refRow: any = null
vi.mock('@/lib/services/_shared', async (orig) => ({
  ...(await orig()),
  serviceRoleClient: async () => recorder(refRow ? [refRow] : []).client,
}))

import type { ServiceContext } from '@/lib/services/context'
import { buttonActions, defaultActions, fillFilterTemplates } from '@/lib/apps/events'
import { isWaiting, unresolvedRequiredInputs, unsetHiddenFilters } from '@/lib/apps/reference-source'
import { _resetReferenceCache, readReferenceSource } from '@/lib/services/app-reference-source'
import type { AppScope } from '@/lib/apps/variables'

const ME = '0a000000-0000-4000-8000-000000000001'
const REF = '0f000000-0000-4000-8000-0000000000c1'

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
const ctx: ServiceContext = { db: recorder().client, supabase: recorder().client, tenantId: 'tenant-a', actorId: ME, permissions: new Set(['integrations.view']), authKind: 'session', source: 'ui' } as ServiceContext
const extra = (filters: Record<string, any>) => ({ filters, widgetKey: 'app:user:user_profile', preview: false })

const scope = (o: Partial<AppScope> = {}): AppScope => ({
  param: {}, var: { bk: { studentId: 'stu-1', classId: 'cls-9' }, cust_id: 'cust-7' }, filter: { host: 'host-3', booking: 'bk-1' },
  sys: { user: { id: ME, email: 'me@example.com', name: 'Me' } } as never, ...o,
})

describe('buttons that open a record page pass the record, not a template', () => {
  const open = (filters: Record<string, string>, s?: AppScope | null, current: Record<string, unknown> = {}) =>
    buttonActions({ type: 'button_click', widget: 'booking_actions', index: 1, label: 'Student profile', action: { kind: 'open_page', app: 'northwind-people', page_slug: 'user', filters } as never, mode: null }, current, s)

  it('fills {{var.x.y}}, {{filter.x}}, {{filter:var.x}}, {{sys.…}} from the clicked page', () => {
    expect(open({ user: '{{var.bk.studentId}}' }, scope())[0]).toMatchObject({ kind: 'open_target', target: { t: 'page', slug: 'user', app: 'northwind-people', filters: { user: 'stu-1' } } })
    expect(open({ user: '{{var.cust_id}}' }, scope())[0]).toMatchObject({ target: { filters: { user: 'cust-7' } } })
    expect(open({ user: '{{filter.host}}' }, scope())[0]).toMatchObject({ target: { filters: { user: 'host-3' } } })
    expect(open({ class: '{{filter:var.bk.classId}}' }, scope())[0]).toMatchObject({ target: { filters: { class: 'cls-9' } } })
    expect(open({ by: '{{sys.user.id}}', ref: 'bk-{{var.bk.studentId}}' }, scope())[0]).toMatchObject({ target: { filters: { by: ME, ref: 'bk-stu-1' } } })
    // The legacy colon form still reads the widget's filter values (which win over the scope's).
    expect(open({ region: '{{filter:region}}' }, scope(), { region: 'emea' })[0]).toMatchObject({ target: { filters: { region: 'emea' } } })
  })

  it('never passes a template on: unresolved or empty values are left out', () => {
    // No scope (a widget outside a page runtime): the template cannot be filled, so it is not sent.
    expect(open({ user: '{{var.bk.studentId}}' }, null)[0]).toEqual(expect.objectContaining({ target: { t: 'page', slug: 'user', app: 'northwind-people' } }))
    expect(fillFilterTemplates({ user: '{{var.bk.studentId}}', host: '{{filter.host}}' }, {})).toBeUndefined()
    // A variable not published yet: empty, left out.
    expect(fillFilterTemplates({ user: '{{var.missing.id}}' }, {}, scope())).toBeUndefined()
    for (const v of Object.values(fillFilterTemplates({ a: '{{var.bk.studentId}}', b: '{{filter.host}}', c: 'x{{var.nope}}' }, {}, scope()) ?? {})) expect(v).not.toContain('{{')
  })

  it('the page dispatcher hands the scope to the button (defaultActions)', () => {
    const e = { type: 'button_click', widget: 'w', index: 0, label: 'Open', action: { kind: 'open_page', page_slug: 'user', filters: { user: '{{var.bk.studentId}}' } }, mode: null } as never
    expect(defaultActions(e, { filters: {}, scope: scope() })[0]).toMatchObject({ target: { filters: { user: 'stu-1' } } })
  })
})

describe('widgets wait for the values they need', () => {
  beforeEach(() => {
    _resetReferenceCache(); executeReference.mockClear()
    refRow = { id: REF, name: 'Northwind · User', inputs: [{ name: 'user_id', type: 'string', required: true }, { name: 'fields', type: 'string' }, { name: 'limit', type: 'number', required: true }], request_config: { risk: 'read' }, integration_id: null }
  })
  const c = (inputs: Record<string, any>) => ({ reference_id: REF, results_path: '', reference_inputs: inputs })

  it('a required input bound to an empty filter or an unpublished variable: no call, a waiting marker', async () => {
    for (const [inputs, filters] of [
      [{ user_id: '{{filter:user}}' }, {}],
      [{ user_id: '{{filter:user}}' }, { user: null }],
      [{ user_id: '{{filter:var.user_id}}' }, { 'var.user_id': null }],
      [{ user_id: { filter: 'user' } }, { user: '' }],
    ] as const) {
      const read = await readReferenceSource(ctx, c(inputs), extra(filters))
      expect(isWaiting(read)).toBe(true)
      expect((read as any).waiting).toEqual(['user_id'])
    }
    expect(executeReference).not.toHaveBeenCalled()
  })

  it('with the value the reference runs; optional inputs and page-size defaults never make it wait', async () => {
    const read = await readReferenceSource(ctx, c({ user_id: '{{filter:user}}', fields: '{{filter:fields}}' }), extra({ user: 'u1' })) as any
    expect(isWaiting(read)).toBe(false)
    expect(read.single).toMatchObject({ _id: 'u1' })
    expect(executeReference.mock.calls[0][0]).toMatchObject({ inputValues: { user_id: 'u1' } })
  })

  it('which required inputs are unresolved (mapped by the widget, no default)', () => {
    const declared = [{ name: 'user_id', required: true }, { name: 'org', required: true, default_value: 'x' }, { name: 'limit', required: true }, { name: 'q' }, { name: 'unmapped', required: true }]
    expect(unresolvedRequiredInputs(declared, { user_id: '{{filter:user}}', org: '{{filter:org}}', limit: '{{page.size}}', q: '{{filter:q}}' }, {})).toEqual(['user_id'])
    expect(unresolvedRequiredInputs(declared, { user_id: '{{filter:user}}' }, { user_id: 'u1' })).toEqual([])
  })

  it('a hidden record filter with no value: every widget whose reference reads it waits (inputs, where lists, paths, memory clauses)', () => {
    const filters = [{ id: 'user', hidden: true }, { id: 'q' }]
    const where = { reference_id: REF, reference_inputs: { collection: 'bookings', where: { build: [{ field: 'studentId', op: '==' as const, from: { filter: 'user' } }, { field: 'status', op: '==' as const, value: 'completed' }] } } }
    expect(unsetHiddenFilters(where, filters, { user: null })).toEqual(['user'])
    expect(unsetHiddenFilters({ reference_id: REF, reference_inputs: { document_path: 'promoCodes/{{filter:user}}' } }, filters, {})).toEqual(['user'])
    expect(unsetHiddenFilters({ reference_id: REF, reference_inputs: { collection: 'x' }, reference_where: [{ field: 'a', from: { filter: 'user' } }] as never }, filters, {})).toEqual(['user'])
    // Set, not hidden, or not read: no wait.
    expect(unsetHiddenFilters(where, filters, { user: 'u1' })).toEqual([])
    expect(unsetHiddenFilters({ reference_id: REF, reference_inputs: { q: '{{filter:q}}' } }, filters, {})).toEqual([])
    expect(unsetHiddenFilters({ reference_id: REF, reference_inputs: { collection: 'users' } }, filters, {})).toEqual([])
    expect(unsetHiddenFilters({ reference_inputs: { a: '{{filter:user}}' } }, filters, {})).toEqual([])
  })
})
