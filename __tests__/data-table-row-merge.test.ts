/**
 * mergeRowData (lib/data-table-row-merge.ts): a row's cells are merged
 * against the row as it is when written, so a concurrent writer's change to
 * another column is kept (the real-database race is in
 * data-table-row-merge-db.test.ts).
 */
import { describe, expect, it } from 'vitest'
import { mergeRowData, RowMergeConflictError } from '@/lib/data-table-row-merge'
import { createFakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */

const TENANT = 't1'
const row = () => ({ id: 'r1', tenant_id: TENANT, table_id: 'tb1', data: { a: 1 }, updated_at: '2030-01-01T00:00:00.000000+00:00' })

/** Another writer changes the row between this writer's read and its write, `times` times. */
function withRival(fake: ReturnType<typeof createFakeSupabase>, times: number) {
  const client = fake.client as any
  const from = client.from.bind(client)
  let left = times
  client.from = (table: string) => {
    const builder = from(table)
    const update = builder.update.bind(builder)
    builder.update = (patch: unknown) => {
      if (left > 0) {
        left--
        const current = fake.tables.custom_table_rows[0] as any
        current.data = { ...current.data, [`rival${left}`]: true }
        current.updated_at = `2030-01-01T00:00:0${times - left}.000000+00:00`
      }
      return update(patch)
    }
    return builder
  }
}

describe('mergeRowData', () => {
  it('merges over the current cells and returns the updated row', async () => {
    const fake = createFakeSupabase({ custom_table_rows: [row()] })
    const result = await mergeRowData(fake.client, { tenantId: TENANT, rowId: 'r1', tableId: 'tb1' }, (existing) => ({ ...existing, b: 2 }), { extra: { updated_by: 'u1' }, returning: 'id, data' })
    expect(result).toMatchObject({ found: true, data: { a: 1, b: 2 } })
    expect(fake.tables.custom_table_rows[0]).toMatchObject({ data: { a: 1, b: 2 }, updated_by: 'u1' })
  })

  it('reads again when another writer changed the row in between, keeping both changes', async () => {
    const fake = createFakeSupabase({ custom_table_rows: [row()] })
    withRival(fake, 2)
    const result = await mergeRowData(fake.client, { tenantId: TENANT, rowId: 'r1' }, (existing) => ({ ...existing, mine: 'x' }))
    expect(result.found).toBe(true)
    expect(fake.tables.custom_table_rows[0].data).toEqual({ a: 1, rival1: true, rival0: true, mine: 'x' })
  })

  it('a row of another workspace or table is not found and nothing is written', async () => {
    const fake = createFakeSupabase({ custom_table_rows: [row()] })
    expect((await mergeRowData(fake.client, { tenantId: 'other', rowId: 'r1' }, (e) => ({ ...e, b: 2 }))).found).toBe(false)
    expect((await mergeRowData(fake.client, { tenantId: TENANT, rowId: 'r1', tableId: 'other' }, (e) => ({ ...e, b: 2 }))).found).toBe(false)
    expect(fake.tables.custom_table_rows[0].data).toEqual({ a: 1 })
  })

  it('gives up with a clear error when the row never stops changing', async () => {
    const fake = createFakeSupabase({ custom_table_rows: [row()] })
    withRival(fake, 1000)
    await expect(mergeRowData(fake.client, { tenantId: TENANT, rowId: 'r1' }, (e) => ({ ...e, b: 2 }))).rejects.toBeInstanceOf(RowMergeConflictError)
  })
})
