/**
 * App widgets over API references, sharing reads (lib/services/app-reference-source.ts with
 * lib/services/reference-read-cache.ts): two widgets asking the same question make one call; the
 * answer is never shared across workspaces, nor across viewers when the reference acts as the
 * signed-in person; every access check still runs for every read, before the cache; references that
 * change data never run (so are never cached or shared); an explicit refresh calls again; lookups
 * read side by side and give exactly the answers of reading one at a time.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- mocked rows and responses */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
const refs = new Map<string, any>()
vi.mock('@/lib/services/_shared', async (orig) => ({
  ...(await orig()),
  serviceRoleClient: async () => fakeDb(),
  audit: vi.fn(async () => {}),
}))
let denyIntegration = false
let rowLoads = 0
let grantChecks = 0
vi.mock('@/lib/services/object-access', async (orig) => ({
  ...(await orig()),
  requireObjectAccess: async () => { grantChecks++; if (denyIntegration) throw new Error('no grant') },
}))

import type { ServiceContext } from '@/lib/services/context'
import { _resetReferenceCache, readReferenceSource, referenceDeps } from '@/lib/services/app-reference-source'
import { applyLookups, lookupDeps } from '@/lib/services/app-reference-lookups'
import { referenceGrid } from '@/lib/services/app-reference-widgets'
import { runInRequestScope } from '@/lib/request-scope'

function fakeDb() {
  const from = () => {
    let id: string | null = null
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'eq') return (col: string, v: string) => { if (col === 'id') id = v; return chain }
        if (prop === 'maybeSingle' || prop === 'single') return async () => { rowLoads++; return { data: (id && refs.get(id)) ?? null, error: null } }
        if (prop === 'then') return (resolve: any) => resolve({ data: [], error: null })
        return () => chain
      },
    })
    return chain
  }
  return { from } as any
}

const ME = '0a000000-0000-4000-8000-000000000001'
const OTHER = '0a000000-0000-4000-8000-000000000002'
const REF = '0f000000-0000-4000-8000-0000000000c1'
const FN = '0f000000-0000-4000-8000-0000000000c2'
const USERS = '0f000000-0000-4000-8000-0000000000c3'
const BOOKINGS = '0f000000-0000-4000-8000-0000000000c4'
const INT = '0e000000-0000-4000-8000-0000000000e1'

const ctx = (o: Partial<ServiceContext> = {}): ServiceContext => ({ db: fakeDb(), supabase: fakeDb(), tenantId: 'tenant-a', actorId: ME, permissions: new Set(['integrations.view']), authKind: 'session', source: 'ui', ...o } as any)
const extra = (widgetKey: string, o: { fresh?: boolean; filters?: any; params?: any } = {}) => ({ params: o.params ?? {}, filters: o.filters ?? {}, widgetKey, preview: false, role: 'viewer' as const, fresh: o.fresh })

const LEDGER = { rows: Array.from({ length: 5 }, (_, i) => ({ _id: `e${i}`, kind: i % 2 ? 'payout' : 'booking', cashIn: i * 10 })), summary: { cash: 40, owed: 7 } }
const PEOPLE = Array.from({ length: 30 }, (_, i) => ({ _id: `u${i}`, fullName: `Person ${i}`, hostId: `h${i % 4}` }))
const BOOKED = Array.from({ length: 60 }, (_, i) => ({ _id: `b${i}`, studentId: `u${i % 25}`, status: i % 3 ? 'paid' : 'cancelled', price: 10 + (i % 4) }))

const execute = vi.fn(async (opts: any) => {
  await new Promise((r) => setTimeout(r, 5))
  if (opts.referenceId === USERS && opts.inputValues?.user_id) {
    const u = PEOPLE.find((p) => p._id === opts.inputValues.user_id)
    return u ? { status: 200, data: u } : { status: 404, data: null }
  }
  if (opts.referenceId === USERS) return { status: 200, data: { rows: PEOPLE } }
  if (opts.referenceId === BOOKINGS) return { status: 200, data: { rows: opts.inputValues?.where ? BOOKED.filter((b) => b.status === 'paid') : BOOKED } }
  return { status: 200, data: LEDGER }
})

beforeEach(() => {
  _resetReferenceCache(); execute.mockClear(); denyIntegration = false; lookupDeps.concurrency = 50
  referenceDeps.execute = execute as never
  referenceDeps.now = () => Date.now()
  refs.clear()
  refs.set(REF, { id: REF, name: 'Ledger', inputs: [{ name: 'host_id' }], request_config: { risk: 'read', connector_template: { key: 'query_collection' } }, integration_id: INT })
  refs.set(FN, { id: FN, name: 'Ledger (callable)', inputs: [{ name: 'host_id' }], request_config: { risk: 'read', path_template: '/_firebase/fn_call_read' }, integration_id: INT })
  refs.set(USERS, { id: USERS, name: 'Users', inputs: [{ name: 'user_id' }, { name: 'limit' }], request_config: { risk: 'read', connector_template: { key: 'query_collection' } }, integration_id: null })
  refs.set(BOOKINGS, { id: BOOKINGS, name: 'Bookings', inputs: [{ name: 'where' }, { name: 'limit' }], request_config: { risk: 'read', connector_template: { key: 'query_collection' } }, integration_id: null })
})

const src = (o: any = {}) => ({ reference_id: REF, reference_inputs: {}, results_path: 'rows', cache_ttl_s: 120, ...o })

describe('one call per question, across widgets', () => {
  it('widgets reading the same reference with the same inputs at once make one call; each reads its own path', async () => {
    const reads = await Promise.all([
      readReferenceSource(ctx(), src(), extra('app:ledger:grid')),
      readReferenceSource(ctx(), src({ results_path: 'summary' }), extra('app:ledger:m1')),
      readReferenceSource(ctx(), src({ results_path: 'summary' }), extra('app:ledger:m2')),
      readReferenceSource(ctx(), src(), extra('app:ledger:sel')),
    ]) as any[]
    expect(execute).toHaveBeenCalledTimes(1)
    expect(reads[0].records).toHaveLength(5)
    expect(reads[1].single).toEqual({ cash: 40, owed: 7 })
    expect(reads[3].records).toEqual(reads[0].records)
    // A later widget on another page: the cached answer.
    const later = await readReferenceSource(ctx(), src(), extra('app:other:w')) as any
    expect(later.cached).toBe(true)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('different inputs, or another workspace, are other questions', async () => {
    await readReferenceSource(ctx(), src(), extra('w1'))
    await readReferenceSource(ctx(), src({ reference_inputs: { host_id: 'h1' } }), extra('w1'))
    await readReferenceSource(ctx({ tenantId: 'tenant-b' }), src(), extra('w1'))
    expect(execute).toHaveBeenCalledTimes(3)
    expect(execute.mock.calls.map((c: any[]) => c[0].expectedTenantId)).toEqual(['tenant-a', 'tenant-a', 'tenant-b'])
  })

  it('a reference acting as the signed-in person (Cloud Functions) is never shared across viewers', async () => {
    await Promise.all([
      readReferenceSource(ctx(), src({ reference_id: FN }), extra('w1')),
      readReferenceSource(ctx({ actorId: OTHER }), src({ reference_id: FN }), extra('w1')),
      readReferenceSource(ctx(), src({ reference_id: FN }), extra('w2')),
    ])
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls.map((c: any[]) => c[0].actor.userId).sort()).toEqual([ME, OTHER].sort())
  })

  it('an identity input fixed by the designer and the same input from a filter are other questions', async () => {
    refs.set(FN, { ...refs.get(FN), inputs: [{ name: 'as_uid' }] })
    await readReferenceSource(ctx(), src({ reference_id: FN, reference_inputs: { as_uid: 'admin' } }), extra('w1'))
    await readReferenceSource(ctx(), src({ reference_id: FN, reference_inputs: { as_uid: '{{filter:uid}}' } }), extra('w2', { filters: { uid: 'admin' } }))
    expect(execute).toHaveBeenCalledTimes(2)
    expect([...execute.mock.calls[0][0].inputTrust.fixed]).toEqual(['as_uid'])
    expect([...execute.mock.calls[1][0].inputTrust.fixed]).toEqual([])
  })

  it('an edited reference is a new question', async () => {
    await readReferenceSource(ctx(), src(), extra('w1'))
    refs.set(REF, { ...refs.get(REF), request_config: { ...refs.get(REF).request_config, body_template: 'changed' } })
    await readReferenceSource(ctx(), src(), extra('w1'))
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('an explicit refresh calls again (and refreshes the answer the others get)', async () => {
    await readReferenceSource(ctx(), src(), extra('w1'))
    const fresh = await readReferenceSource(ctx(), src(), extra('w1', { fresh: true })) as any
    expect(fresh.cached).toBe(false)
    expect(execute).toHaveBeenCalledTimes(2)
    expect((await readReferenceSource(ctx(), src(), extra('w2')) as any).cached).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('within one request scope the reference row and the grant check run once', async () => {
    rowLoads = 0; grantChecks = 0
    await runInRequestScope(() => Promise.all([1, 2, 3].map((i) => readReferenceSource(ctx(), src(), extra(`w${i}`)))))
    expect([rowLoads, grantChecks]).toEqual([1, 1])
    expect(execute).toHaveBeenCalledTimes(1)
    // Outside a request scope (and in the next request) they run for every read.
    rowLoads = 0; grantChecks = 0
    await Promise.all([1, 2].map((i) => readReferenceSource(ctx(), src(), extra(`w${i}`))))
    expect([rowLoads, grantChecks]).toEqual([2, 2])
  })
})

describe('every read is still checked first', () => {
  it('a viewer without access is refused even when the answer is cached', async () => {
    await readReferenceSource(ctx(), src({ allow_viewers: false }), extra('w1'))
    await expect(readReferenceSource(ctx({ permissions: new Set() }), src({ allow_viewers: false }), extra('w1'))).rejects.toThrow(/integration access/)
  })
  it('an integration Execute grant is checked even when the answer is cached', async () => {
    await readReferenceSource(ctx(), src(), extra('w1'))
    denyIntegration = true
    await expect(readReferenceSource(ctx({ actorId: OTHER }), src(), extra('w1'))).rejects.toThrow(/restricted/)
    expect(execute).toHaveBeenCalledTimes(1)
  })
  it('a reference that changes data never runs, so it is never cached or shared', async () => {
    await readReferenceSource(ctx(), src(), extra('w1'))
    for (const risk of ['write', 'destructive']) {
      refs.set(REF, { ...refs.get(REF), request_config: { risk } })
      const all = await Promise.allSettled([1, 2].map((i) => readReferenceSource(ctx(), src(), extra(`w${i}`))))
      expect(all.every((r) => r.status === 'rejected')).toBe(true)
    }
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('lookups side by side', () => {
  const grid = (lookups: any[], o: any = {}) => ({ reference_id: USERS, reference_inputs: { limit: '1000' }, results_path: 'rows', page_size: 25, cache_ttl_s: 60, columns: ['fullName'], lookups, ...o })
  const LIST = [
    { column: 'paid', reference_id: BOOKINGS, reference_inputs: { limit: '1000', where: 'x' }, results_path: 'rows', key_field: '_id', match_field: 'studentId', aggregate: 'count' },
    { column: 'all', reference_id: BOOKINGS, reference_inputs: { limit: '1000' }, results_path: 'rows', key_field: '_id', match_field: 'studentId', aggregate: 'count' },
    { column: 'spent', reference_id: BOOKINGS, reference_inputs: { limit: '1000', where: 'x' }, results_path: 'rows', key_field: '_id', match_field: 'studentId', aggregate: 'sum', field: 'price' },
  ]
  const PER_KEY = [
    { column: 'name', reference_id: USERS, reference_inputs: { user_id: '{{key}}' }, key_field: 'hostId', field: 'fullName' },
    { column: 'name_again', reference_id: USERS, reference_inputs: { user_id: '{{key}}' }, key_field: 'hostId', field: '_id' },
  ]

  it('identical lookups share one read; the grid and its list lookups run side by side', async () => {
    const out = await referenceGrid(ctx(), grid(LIST) as any, extra('app:users:grid') as any) as any
    // Users + Bookings (paid) + Bookings (all): the two identical lookups shared one read.
    expect(execute).toHaveBeenCalledTimes(3)
    expect(out.rows[0].data).toMatchObject({ fullName: 'Person 0' })
    expect(out.rows.find((r: any) => r.data._id === 'u1').data).toMatchObject({ all: 3, paid: 2 })
  })

  it('results match reading one lookup at a time, one key at a time, exactly', async () => {
    const rows = PEOPLE.map((p) => ({ ...p, hostId: `u${Number(p._id.slice(1)) % 7}` }))
    const lookups = [...LIST, ...PER_KEY] as any
    lookupDeps.concurrency = 1
    const serial = await applyLookups(ctx(), rows, lookups, { cache_ttl_s: 0 }, extra('s') as any)
    _resetReferenceCache()
    lookupDeps.concurrency = 50
    const parallel = await applyLookups(ctx(), rows, lookups, { cache_ttl_s: 0 }, extra('p') as any)
    expect(parallel).toEqual(serial)
    expect(parallel.rows.find((r) => r._id === 'u3')).toMatchObject({ name: 'Person 3', name_again: 'u3' })
  })

  it('per-key lookups on the same reference and key share one read', async () => {
    const rows = [{ _id: 'a', hostId: 'u1' }, { _id: 'b', hostId: 'u2' }, { _id: 'c', hostId: 'u1' }]
    const out = await applyLookups(ctx(), rows, PER_KEY as any, { cache_ttl_s: 60 }, extra('k') as any)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(out.rows.map((r: any) => r.name)).toEqual(['Person 1', 'Person 2', 'Person 1'])
  })
})
