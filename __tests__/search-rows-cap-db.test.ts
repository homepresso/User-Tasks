/**
 * search_custom_table_rows caps its row count at 1..200 and anonymous callers
 * cannot execute it (migration 20270205140000_search_rows_cap). The function
 * runs as the caller, so RLS still decides which rows come back.
 *
 * Runs only against a local database with the migrations applied — set
 * EVENT_STREAM_DB_URL (see __tests__/search-rows-in-tenant-db.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { dbCapabilities, setRoleSql } from './helpers/db-capabilities'

const DB_URL = process.env.EVENT_STREAM_DB_URL
// Managed PostgreSQL may not give service_role BYPASSRLS: the app (pg-query)
// then runs service-role requests as the schema owner, and so does this test.
const CAPS = await dbCapabilities()
const T = '5e1b0000-0000-4000-8000-00000000000a'
const TABLE = '5e1b0000-0000-4000-8000-0000000000a1'

describe.skipIf(!DB_URL)('search_custom_table_rows cap and grants (local DB)', () => {
  let client: Client

  beforeAll(async () => {
    client = new Client({ connectionString: DB_URL })
    await client.connect()
    await client.query('BEGIN')
    await client.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Search cap', 'search-cap')`, [T])
    await client.query(`INSERT INTO custom_tables (id, tenant_id, name, slug) VALUES ($1, $2, 'Cap rows', 'cap-rows')`, [TABLE, T])
    await client.query(`INSERT INTO custom_table_rows (table_id, tenant_id, data) SELECT $1, $2, jsonb_build_object('note', 'kqv row ' || g) FROM generate_series(1, 230) g`, [TABLE, T])
  })

  afterAll(async () => {
    await client?.query('ROLLBACK').catch(() => undefined)
    await client?.end()
  })

  async function as(role: string, sql: string): Promise<{ count: number; code?: string }> {
    await client.query('SAVEPOINT s')
    try {
      await client.query(setRoleSql(role, CAPS))
      const { rows } = await client.query(sql)
      await client.query('RELEASE SAVEPOINT s')
      return { count: rows.length }
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT s')
      return { count: 0, code: (error as { code?: string }).code }
    } finally {
      await client.query('RESET ROLE').catch(() => undefined)
    }
  }

  it('never returns more than 200 rows, and at least 1 is asked for', async () => {
    expect((await as('service_role', `SELECT * FROM public.search_custom_table_rows('kqv', 1000000)`)).count).toBe(200)
    expect((await as('service_role', `SELECT * FROM public.search_custom_table_rows('kqv', 0)`)).count).toBe(1)
    expect((await as('service_role', `SELECT * FROM public.search_custom_table_rows('kqv', NULL)`)).count).toBe(6)
    expect((await as('service_role', `SELECT * FROM public.search_custom_table_rows('kqv', 25)`)).count).toBe(25)
  })

  it('anonymous callers cannot execute it; signed-in callers still can (RLS filters their rows)', async () => {
    expect((await as('anon', `SELECT * FROM public.search_custom_table_rows('kqv', 10)`)).code).toBe('42501')
    expect((await as('authenticated', `SELECT * FROM public.search_custom_table_rows('kqv', 10)`)).code).toBeUndefined()
  })
})
