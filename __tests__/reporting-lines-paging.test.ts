import { describe, expect, it } from 'vitest'
import { forgetReportingIndex, isInManagerChain, loadReportingIndex, loadReportingLines } from '@/lib/reporting-lines'
import { createMemorySupabase } from './fixtures/supabase-memory'

/** A memory client that, like PostgREST, never returns more than 1,000 rows per request. */
function capped(db: any, maxRows = 1000) {
  const from = db.from.bind(db)
  db.from = (table: string) => {
    const q: any = from(table)
    const then = q.then.bind(q)
    q.then = (resolve: any, reject: any) => then((res: any) => resolve(Array.isArray(res?.data) ? { ...res, data: res.data.slice(0, maxRows) } : res), reject)
    return q
  }
  return db
}

describe('reporting lines in workspaces over max_rows', () => {
  it('reads every active member (2,500) and finds a manager chain past row 1,000', async () => {
    const T = 'tenant-a'
    const pad = (i: number) => `u${String(i).padStart(5, '0')}`
    const rows = Array.from({ length: 2500 }, (_, i) => ({ tenant_id: T, user_id: pad(i), manager_user_id: i > 0 ? pad(i - 1) : null, is_active: true }))
    const db = capped(createMemorySupabase({ user_memberships: [...rows, { tenant_id: T, user_id: 'gone', manager_user_id: null, is_active: false }] }))
    const lines = await loadReportingLines(db, T)
    expect(lines).toHaveLength(2500)
    const index = await loadReportingIndex(db, T)
    expect(isInManagerChain(index, pad(2399), pad(2400))).toBe(true) // u02400 reports to u02399: unknown when only 1,000 rows were read
  })
})

describe('reporting index reuse within one request (2026-11-28 review)', () => {
  const T = 'tenant-b'
  const lines = [{ tenant_id: T, user_id: 'boss', manager_user_id: null, is_active: true }, { tenant_id: T, user_id: 'me', manager_user_id: 'boss', is_active: true }]
  function counting(db: any) {
    const from = db.from.bind(db)
    const counter = { reads: 0 }
    db.from = (table: string) => { if (table === 'user_memberships') counter.reads++; return from(table) }
    return counter
  }

  it('several authorisation checks on one client read the reporting lines once', async () => {
    const db = createMemorySupabase({ user_memberships: lines.map((l) => ({ ...l })) })
    const counter = counting(db)
    const [a, b, c] = await Promise.all([loadReportingIndex(db, T), loadReportingIndex(db, T), loadReportingIndex(db, T)])
    expect(isInManagerChain(a, 'boss', 'me')).toBe(true)
    expect(b).toBe(a)
    expect(c).toBe(a)
    expect(counter.reads).toBe(1)
  })

  it('another client (another request) reads its own; forgetReportingIndex drops it', async () => {
    const db1 = createMemorySupabase({ user_memberships: lines.map((l) => ({ ...l })) })
    const db2 = createMemorySupabase({ user_memberships: lines.map((l) => ({ ...l })) })
    const c1 = counting(db1)
    const c2 = counting(db2)
    await loadReportingIndex(db1, T)
    await loadReportingIndex(db2, T)
    forgetReportingIndex(db1, T)
    await loadReportingIndex(db1, T)
    expect([c1.reads, c2.reads]).toEqual([2, 1])
  })
})
