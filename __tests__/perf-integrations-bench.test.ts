/**
 * Widget pipeline benchmark (BENCH=1 npx vitest run __tests__/perf-integrations-bench.test.ts):
 * realistic app pages over API references (a people list with list-mode lookups, a host balances
 * grid with per-key lookups, a ledger page whose eleven widgets read two callables), run as the
 * batched read route runs them — every widget of the page at once, inside one request scope —
 * against a provider with simulated latency and a database with simulated latency.
 *
 * Reports per page: time until the first widget is ready, until the median widget is ready and
 * until the last one, provider calls and database queries; then a repeat view (warm caches) and a
 * view after the cache TTL has run out (stale-while-revalidate).
 * Skipped unless BENCH=1 (it sleeps).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows and configs */
import { describe, expect, it, vi } from 'vitest'

const PROVIDER_MS = Number(process.env.BENCH_PROVIDER_MS ?? 150)
const DB_MS = Number(process.env.BENCH_DB_MS ?? 10)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const stats = { provider: 0, db: 0, byRef: new Map<string, number>() }
let clock = Date.now()
const realNow = Date.now.bind(Date)

/* ── Fake data (shaped like the real collections) ─────────────────────── */

const USERS = Array.from({ length: 571 }, (_, i) => ({ _id: `u${i}`, fullName: `Person ${i}`, email: `p${i}@example.com`, authProvider: i % 3 ? 'google' : 'password', isActive: i % 17 !== 0, isHost: i % 9 === 0, isGuest: i % 13 === 0, emailNotifications: i % 7 !== 0, createdAt: `2026-0${(i % 9) + 1}-10T10:00:00Z`, payoutDetails: { mercuryRecipientId: i % 2 ? `m${i}` : null } }))
const BOOKINGS = Array.from({ length: 1000 }, (_, i) => ({ _id: `b${i}`, studentId: `u${i % 400}`, hostId: `u${(i % 60) * 9}`, status: ['confirmed', 'paid', 'pending', 'cancelled', 'completed'][i % 5], numberOfPeople: (i % 3) + 1, price: 20 + (i % 5) * 5 }))
const CLASSES = Array.from({ length: 300 }, (_, i) => ({ _id: `c${i}`, hostId: `u${(i % 60) * 9}`, title: `Class ${i}` }))
const EARNINGS = Array.from({ length: 64 }, (_, i) => ({ _id: `u${i * 9}`, hostId: `u${i * 9}`, availableBalance: 1000 - i * 10, pendingBalance: i * 3 }))
const HOSTS = USERS.filter((u) => u.isHost)
const LEDGER = Array.from({ length: 800 }, (_, i) => ({ at: `2026-11-${String((i % 28) + 1).padStart(2, '0')}T10:00:00Z`, kind: ['booking', 'payout', 'refund', 'gift_card'][i % 4], cashIn: i % 4 === 0 ? 25 : 0, cashOut: i % 4 === 1 ? 40 : 0, revenue: i % 4 === 0 ? 5 : 0, cancelled: i % 11 === 0 }))

const id = (n: number) => `0f000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const R = {
  countUsers: id(1), countDocs: id(2), users: id(3), bookings: id(4), hosts: id(5), classes: id(6), hostEarnings: id(7), aggregate: id(8),
  hostProfile: id(9), user: id(10), ledger: id(11), ledgerSummary: id(12),
}
const CALLABLES = new Set([R.ledger, R.ledgerSummary])
const declared: Record<string, string[]> = {
  [R.countUsers]: [], [R.countDocs]: ['collection', 'where'], [R.users]: ['where', 'order_by', 'limit', 'start_after', 'prefix_field', 'prefix'],
  [R.bookings]: ['where', 'order_by', 'limit', 'start_after'], [R.hosts]: ['order_by', 'limit', 'start_after', 'prefix_field', 'prefix'],
  [R.classes]: ['where', 'order_by', 'limit'], [R.hostEarnings]: ['where', 'order_by', 'limit', 'start_after'], [R.aggregate]: ['collection', 'aggregations', 'where'],
  [R.hostProfile]: ['host_id'], [R.user]: ['user_id'], [R.ledger]: ['host_id', 'user_id'], [R.ledgerSummary]: ['host_id', 'user_id'],
}

function where(rows: any[], raw: unknown): any[] {
  if (typeof raw !== 'string') return rows
  const clauses = JSON.parse(raw) as Array<{ field: string; op: string; value: any }>
  return rows.filter((r) => clauses.every((c) => (c.op === 'in' ? c.value.includes(r[c.field]) : c.op === '>' ? r[c.field] > c.value : r[c.field] === c.value)))
}

function answer(ref: string, inputs: Record<string, any>): any {
  const limit = Number(inputs.limit ?? 50)
  switch (ref) {
    case R.countUsers: return { count: USERS.length }
    case R.countDocs: return { count: where(inputs.collection === 'hostEarnings' ? EARNINGS : USERS, inputs.where).length }
    case R.aggregate: return { count: EARNINGS.length, values: { sum: 1234 } }
    case R.users: return { rows: where(USERS, inputs.where).slice(0, limit), count: Math.min(limit, USERS.length) }
    case R.bookings: return { rows: where(BOOKINGS, inputs.where).slice(0, limit) }
    case R.hosts: return { rows: HOSTS.slice(0, limit) }
    case R.classes: return { rows: CLASSES.slice(0, limit) }
    case R.hostEarnings: return { rows: EARNINGS.slice(0, limit) }
    case R.hostProfile: return { _id: inputs.host_id, businessName: `Studio ${inputs.host_id}` }
    case R.user: return USERS.find((u) => u._id === inputs.user_id) ?? null
    case R.ledger: return { rows: LEDGER, summary: { cash: 1, owed: 2 } }
    case R.ledgerSummary: return { summary: { cashIn: 10, cashOut: 4, revenue: 3, owedHosts: 9, owedCredits: 2, owedGift: 1 } }
    default: return {}
  }
}

const executeReference = vi.fn(async (opts: any) => { try { return await execInner(opts) } catch (e) { console.error("EXEC", e); throw e } })
async function execInner(opts: any) {
  stats.provider++
  stats.byRef.set(opts.referenceId, (stats.byRef.get(opts.referenceId) ?? 0) + 1)
  // Executor overhead: the reference row (with its integration) is loaded first.
  stats.db++
  await sleep(DB_MS)
  await sleep(PROVIDER_MS)
  return { status: 200, data: answer(opts.referenceId, opts.inputValues ?? {}) }
}
vi.mock('@/lib/reference-executor', () => ({ executeReference: (...a: unknown[]) => (executeReference as any)(...a) }))
vi.mock('@/lib/trace', () => ({ newTraceId: () => 'trace' }))

function fakeDb() {
  const from = (table: string) => {
    let refId: string | null = null
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        const settle = async (single: boolean) => {
          stats.db++
          await sleep(DB_MS)
          if (table === 'integration_references' && refId) {
            const row = { id: refId, name: `Ref ${refId.slice(-2)}`, inputs: (declared[refId] ?? []).map((name) => ({ name })), request_config: { risk: 'read', connector_template: { key: 'query_collection' }, ...(CALLABLES.has(refId) ? { path_template: '/_firebase/fn_call_read' } : {}) }, integration_id: '0e000000-0000-4000-8000-0000000000e1' }
            return { data: single ? row : [row], error: null }
          }
          return { data: single ? null : [], error: null }
        }
        if (prop === 'then') return (resolve: any, reject: any) => settle(false).then(resolve, reject)
        if (prop === 'maybeSingle' || prop === 'single') return () => settle(true)
        if (prop === 'eq') return (col: string, v: string) => { if (col === 'id') refId = v; return chain }
        return () => chain
      },
    })
    return chain
  }
  return { from } as any
}
vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig()), serviceRoleClient: async () => fakeDb() }))
vi.mock('@/lib/services/object-access', async (orig) => ({
  ...(await orig()),
  requireObjectAccess: async () => { stats.db++; await sleep(DB_MS) },
  canAccessObject: async () => true,
}))

import type { ServiceContext } from '@/lib/services/context'
import { widgetData } from '@/lib/services/app-widgets'
import { resolveBindings } from '@/lib/apps/widgets'
import { _resetReferenceCache, referenceDeps } from '@/lib/services/app-reference-source'
import * as scope from '@/lib/request-scope'
// Loaded up front: concurrent first dynamic imports of a mocked module can miss the mock.
import '@/lib/reference-executor'
import '@/lib/trace'
import '@/lib/forms/reference-results'

const ME = '0a000000-0000-4000-8000-000000000001'
const ctx: ServiceContext = { db: fakeDb(), supabase: fakeDb(), tenantId: 'tenant-a', actorId: ME, permissions: new Set(['integrations.view', 'apps.view']), authKind: 'session', source: 'ui' } as any

type W = { id: string; type: string; config: any }
const build = (f: string) => ({ build: [{ field: f, op: '==', value: true }] })
const PAGES: Record<string, W[]> = {
  'People › Users (KPIs + grid with 2 list lookups)': [
    { id: 'u_all', type: 'kpi', config: { source: 'reference', reference_id: R.countUsers, reference_inputs: {}, results_path: '', aggregate: 'value', field: 'count', allow_viewers: true, cache_ttl_s: 120 } },
    { id: 'u_hosts', type: 'kpi', config: { source: 'reference', reference_id: R.countDocs, reference_inputs: { collection: 'users', where: build('isHost') }, results_path: '', aggregate: 'value', field: 'count', allow_viewers: true, cache_ttl_s: 120 } },
    { id: 'u_guests', type: 'kpi', config: { source: 'reference', reference_id: R.countDocs, reference_inputs: { collection: 'users', where: build('isGuest') }, results_path: '', aggregate: 'value', field: 'count', allow_viewers: true, cache_ttl_s: 120 } },
    { id: 'u_optout', type: 'kpi', config: { source: 'reference', reference_id: R.countDocs, reference_inputs: { collection: 'users', where: { build: [{ field: 'emailNotifications', op: '==', value: false }] } }, results_path: '', aggregate: 'value', field: 'count', allow_viewers: true, cache_ttl_s: 120 } },
    { id: 'users_grid', type: 'data_grid', config: { source: 'reference', reference_id: R.users, reference_inputs: { limit: '1000', where: { build: [{ field: 'authProvider', op: '==', from: { filter: 'provider' } }] } }, results_path: 'rows', allow_viewers: true, cache_ttl_s: 60, page_size: 25, columns: ['fullName', 'email', 'active_bookings', 'bookings_total'],
      lookups: [
        { column: 'active_bookings', reference_id: R.bookings, reference_inputs: { limit: '1000', where: { build: [{ field: 'status', op: 'in', value: 'confirmed,paid,pending' }] } }, key_field: '_id', match_field: 'studentId', aggregate: 'count' },
        { column: 'bookings_total', reference_id: R.bookings, reference_inputs: { limit: '1000' }, key_field: '_id', match_field: 'studentId', aggregate: 'count' },
      ],
      computed: [{ column: 'booking_state', expression: '{{=IF(active_bookings > 0, "Active", "None")}}' }] } },
  ],
  'People › Hosts (grid with 4 list lookups, two identical)': [
    { id: 'h_all', type: 'kpi', config: { source: 'reference', reference_id: R.countDocs, reference_inputs: { collection: 'users', where: build('isHost') }, results_path: '', aggregate: 'value', field: 'count', allow_viewers: true, cache_ttl_s: 120 } },
    { id: 'hosts_grid', type: 'data_grid', config: { source: 'reference', reference_id: R.hosts, reference_inputs: { limit: '500' }, results_path: 'rows', allow_viewers: true, cache_ttl_s: 60, page_size: 25, columns: ['fullName'],
      lookups: [
        { column: 'classes', reference_id: R.classes, reference_inputs: { limit: '1000' }, key_field: '_id', match_field: 'hostId', aggregate: 'count' },
        { column: 'students', reference_id: R.bookings, reference_inputs: { limit: '1000', where: { build: [{ field: 'status', op: 'in', value: 'confirmed,paid,completed' }] } }, key_field: '_id', match_field: 'hostId', aggregate: 'sum', field: 'numberOfPeople' },
        { column: 'revenue', reference_id: R.bookings, reference_inputs: { limit: '1000', where: { build: [{ field: 'status', op: 'in', value: 'confirmed,paid,completed' }] } }, key_field: '_id', match_field: 'hostId', aggregate: 'sum', field: 'price' },
        { column: 'balance', reference_id: R.hostEarnings, reference_inputs: { limit: '500' }, key_field: '_id', field: 'availableBalance' },
      ] } },
  ],
  'Finance › Host balances (grid with 3 per-key lookups)': [
    { id: 'metric-1', type: 'metric', config: { source: 'reference', reference_id: R.aggregate, reference_inputs: { collection: 'hostEarnings', aggregations: 'sum(availableBalance)' }, aggregate: 'value', field: 'values.sum', allow_viewers: true, cache_ttl_s: 120 } },
    { id: 'metric-2', type: 'metric', config: { source: 'reference', reference_id: R.aggregate, reference_inputs: { collection: 'hostEarnings', aggregations: 'sum(pendingBalance)' }, aggregate: 'value', field: 'values.sum', allow_viewers: true, cache_ttl_s: 120 } },
    { id: 'metric-3', type: 'metric', config: { source: 'reference', reference_id: R.countDocs, reference_inputs: { collection: 'hostEarnings', where: { build: [{ field: 'availableBalance', op: '>', value: 0, as: 'number' }] } }, aggregate: 'value', field: 'count', allow_viewers: true, cache_ttl_s: 120 } },
    { id: 'balances_grid', type: 'data_grid', config: { source: 'reference', reference_id: R.hostEarnings, reference_inputs: { limit: '500', order_by: 'availableBalance desc' }, results_path: 'rows', allow_viewers: true, cache_ttl_s: 60, page_size: 25, columns: ['hostId', 'availableBalance'],
      lookups: [
        { column: 'business_name', reference_id: R.hostProfile, reference_inputs: { host_id: '{{key}}' }, key_field: '_id', field: 'businessName' },
        { column: 'bank_id', reference_id: R.user, reference_inputs: { user_id: '{{key}}' }, key_field: '_id', field: 'payoutDetails.mercuryRecipientId' },
        { column: 'person_name', reference_id: R.user, reference_inputs: { user_id: '{{key}}' }, key_field: '_id', field: 'fullName' },
      ],
      computed: [{ column: 'host_name', expression: '{{business_name}}' }] } },
  ],
  'Finance › Ledger (11 widgets on 2 callables)': [
    ...[1, 2, 3, 4, 5, 6].map((n) => ({ id: `metric-${n}`, type: 'metric', config: { source: 'reference', reference_id: R.ledgerSummary, reference_inputs: {}, results_path: 'summary', aggregate: 'value', field: ['cashIn', 'cashOut', 'revenue', 'owedHosts', 'owedCredits', 'owedGift'][n - 1], allow_viewers: true, cache_ttl_s: 120 } })),
    ...['count', 'in', 'out', 'rev'].map((k) => ({ id: `sel-${k}`, type: 'metric', config: { source: 'reference', reference_id: R.ledger, reference_inputs: {}, results_path: 'rows', aggregate: k === 'count' ? 'count' : 'sum', field: k === 'in' ? 'cashIn' : k === 'out' ? 'cashOut' : 'revenue', reference_where: [{ field: 'kind', op: 'in', from: { filter: 'kind' } }], allow_viewers: true, cache_ttl_s: 120 } })),
    { id: 'ledger_grid', type: 'data_grid', config: { source: 'reference', reference_id: R.ledger, reference_inputs: {}, results_path: 'rows', allow_viewers: true, cache_ttl_s: 120, page_size: 25, reference_where: [{ field: 'kind', op: 'in', from: { filter: 'kind' } }] } },
  ],
}

async function loadPage(widgets: W[]) {
  stats.provider = 0; stats.db = 0; stats.byRef.clear()
  const t0 = realNow()
  const done: number[] = []
  const run = () => Promise.all(widgets.map(async (w, i) => {
    const config = resolveBindings(w.type as never, w.config as never, {})
    const data: any = await widgetData(ctx, w.type as never, config as never, { params: {}, filters: {}, role: 'viewer', widgetKey: `app:page:${w.id}`, preview: false } as never)
    done[i] = realNow() - t0
    if (data?.type === 'empty' || data?.error) throw new Error(`${w.id}: ${JSON.stringify(data).slice(0, 200)}`)
    return data
  }))
  const results = (scope as any).runInRequestScope ? await (scope as any).runInRequestScope(run) : await run()
  const sorted = [...done].sort((a, b) => a - b)
  return { first: sorted[0], median: sorted[Math.floor(sorted.length / 2)], last: sorted[sorted.length - 1], provider: stats.provider, db: stats.db, results }
}

describe.skipIf(!process.env.BENCH)('widget pipeline benchmark', () => {
  it('pages over API references', async () => {
    referenceDeps.now = () => clock
    referenceDeps.execute = executeReference as never
    const out: string[] = [`provider ${PROVIDER_MS} ms, database ${DB_MS} ms per query`, '| Page | View | First widget | Median | Last widget (whole batch) | Provider calls | DB queries |', '|---|---|---|---|---|---|---|']
    for (const [name, widgets] of Object.entries(PAGES)) {
      _resetReferenceCache()
      clock = realNow()
      const cold = await loadPage(widgets)
      const warm = await loadPage(widgets)
      clock += 70_000 // past the 60 s TTL of the grids
      const stale = await loadPage(widgets)
      await sleep(PROVIDER_MS * 4) // background revalidation settles
      for (const [view, r] of [['cold', cold], ['repeat (warm)', warm], ['after TTL', stale]] as const) {
        out.push(`| ${name} | ${view} | ${r.first} ms | ${r.median} ms | ${r.last} ms | ${r.provider} | ${r.db} |`)
      }
      expect(cold.results.length).toBe(widgets.length)
      // Same answers on every view.
      expect(JSON.stringify(warm.results.map(strip))).toBe(JSON.stringify(cold.results.map(strip)))
    }
    process.stdout.write(`\n${out.join("\n")}\n`)
    if (process.env.BENCH_OUT) (await import("node:fs")).writeFileSync(process.env.BENCH_OUT, `${out.join("\n")}\n`)
  }, 120_000)
})

function strip(d: any) {
  const { cached: _c, ...rest } = d ?? {}
  return rest
}
