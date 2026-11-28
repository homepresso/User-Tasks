/**
 * The daily retention pass lists policy-bound records across all workspaces.
 * Unpaged, the data API cut each list at 1,000 rows (by the
 * (tenant_id, retention_policy_id) index order), so records past the cut —
 * always the same workspaces' — never came due.
 */
import { describe, expect, it } from 'vitest'
import { listDueFormSubmissionPurges, listDueRetentionExecutions, listDueRetentionReviews } from '@/lib/retention-review'
import { createMemorySupabase } from './fixtures/supabase-memory'

function capped(seed: Record<string, any[]>, maxRows = 1000) {
  const db: any = createMemorySupabase(seed)
  const from = db.from.bind(db)
  db.from = (table: string) => {
    const q: any = from(table)
    // .match() as the unpaged version used it (so this test fails there on the cut, not on the fixture)
    q.match = (filter: Record<string, unknown>) => { for (const [k, v] of Object.entries(filter)) q.eq(k, v); return q }
    const then = q.then.bind(q)
    q.then = (resolve: any, reject: any) => then((res: any) => resolve(Array.isArray(res?.data) ? { ...res, data: res.data.slice(0, maxRows) } : res), reject)
    return q
  }
  return db
}

const pad = (prefix: string, i: number) => `${prefix}${String(i).padStart(5, '0')}`
const purge = { id: 'p-purge', name: 'Purge after 1 day', policy_mode: 'purge_on', duration_value: 1, duration_unit: 'days', exact_date: null }
const review = { id: 'p-review', name: 'Review after 1 day', policy_mode: 'review', duration_value: 1, duration_unit: 'days', exact_date: null }
const OLD = '2020-01-01T00:00:00.000Z'

describe('retention due lists past max_rows', () => {
  const rows = (policy: unknown) => Array.from({ length: 2300 }, (_, i) => ({
    id: pad('r', i), tenant_id: i < 1200 ? 'tenant-a' : 'tenant-b', created_at: OLD, data: { name: `Row ${i}` },
    retention_policy_id: (policy as { id: string }).id, retention_policy: policy,
  }))

  it('executions: every due row of every workspace is listed (2,300, not the first 1,000)', async () => {
    const db = capped({ custom_table_rows: [...rows(purge), { id: 'unbound', tenant_id: 'tenant-a', created_at: OLD, data: {}, retention_policy_id: null }], custom_tables: [] })
    const due = await listDueRetentionExecutions(db)
    expect(due).toHaveLength(2300)
    expect(due.filter((d) => d.tenant_id === 'tenant-b')).toHaveLength(1100) // none of tenant-b's were seen before
    expect(due[2299].asset_name).toBe('Row 2299')
  })

  it('reviews: rows, tables, roles and forms past the cut are listed; a workspace filter still applies', async () => {
    const tables = Array.from({ length: 1100 }, (_, i) => ({ id: pad('t', i), tenant_id: 'tenant-b', name: `T${i}`, created_at: OLD, retention_applied_at: OLD, retention_policy_id: review.id, retention_policy: review }))
    const db = capped({ custom_table_rows: rows(review), custom_tables: tables, roles: [], forms: [] })
    const due = await listDueRetentionReviews(db)
    expect(due.filter((d) => d.target_type === 'data_row')).toHaveLength(2300)
    expect(due.filter((d) => d.target_type === 'data_table')).toHaveLength(1100)
    const onlyB = await listDueRetentionReviews(db, 'tenant-b')
    expect(onlyB.every((d) => d.tenant_id === 'tenant-b')).toBe(true)
    expect(onlyB).toHaveLength(1100 + 1100)
  })

  it('form submission purges: forms past the cut are listed', async () => {
    const forms = Array.from({ length: 1050 }, (_, i) => ({ id: pad('f', i), tenant_id: 'tenant-a', name: `F${i}`, legal_hold: false, retention_policy_id: purge.id, retention_policy: purge }))
    const due = await listDueFormSubmissionPurges(capped({ forms }))
    expect(due).toHaveLength(1050)
  })
})
