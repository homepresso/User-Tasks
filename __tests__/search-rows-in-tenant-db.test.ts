/**
 * Row-content search for service-role callers (migration
 * 20270203090000_search_rows_in_tenant). search_custom_table_rows relies on
 * RLS, so as service_role (what the MCP client is) it returns every
 * workspace's rows; search_custom_table_rows_in_tenant returns only the given
 * workspace's, and signed-in users cannot call it.
 *
 * Runs only against a local database with the migrations applied — set
 * EVENT_STREAM_DB_URL, e.g.
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:55481/usertasks_edge npx vitest run __tests__/search-rows-in-tenant-db.test.ts
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { dbCapabilities, setRoleSql } from './helpers/db-capabilities'

const DB_URL = process.env.EVENT_STREAM_DB_URL
// Managed PostgreSQL may not give service_role BYPASSRLS: the app then runs
// service-role requests as the schema owner (pg-query), and so does this test.
const CAPS = await dbCapabilities()
const A = '5e1a0000-0000-4000-8000-00000000000a'
const B = '5e1a0000-0000-4000-8000-00000000000b'
const TABLE_A = '5e1a0000-0000-4000-8000-0000000000a1'
const TABLE_B = '5e1a0000-0000-4000-8000-0000000000b1'

describe.skipIf(!DB_URL)('search_custom_table_rows_in_tenant (local DB)', () => {
  let client: Client

  beforeAll(async () => {
    client = new Client({ connectionString: DB_URL })
    await client.connect()
    await client.query('BEGIN')
    await client.query(`INSERT INTO tenants (id, name, slug) VALUES ($1, 'Search A', 'search-rows-a'), ($2, 'Search B', 'search-rows-b')`, [A, B])
    await client.query(`INSERT INTO custom_tables (id, tenant_id, name, slug) VALUES ($1, $2, 'A invoices', 'a-invoices'), ($3, $4, 'B salaries', 'b-salaries')`, [TABLE_A, A, TABLE_B, B])
    await client.query(`INSERT INTO custom_table_rows (table_id, tenant_id, data) VALUES ($1, $2, '{"note":"zqx invoice USD 100"}'), ($3, $4, '{"note":"zqx salary USD 250000"}')`, [TABLE_A, A, TABLE_B, B])
  })

  afterAll(async () => {
    await client?.query('ROLLBACK').catch(() => undefined)
    await client?.end()
  })

  async function as<T = any>(role: string, sql: string, params: unknown[] = []): Promise<{ rows: T[]; code?: string }> {
    await client.query('SAVEPOINT s')
    try {
      await client.query(setRoleSql(role, CAPS))
      const { rows } = await client.query(sql, params)
      await client.query('RELEASE SAVEPOINT s')
      return { rows: rows as T[] }
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT s')
      return { rows: [], code: (error as { code?: string }).code }
    } finally {
      await client.query('RESET ROLE').catch(() => undefined)
    }
  }

  it('the RLS-reliant search reaches every workspace as service_role (why MCP must not use it)', async () => {
    const { rows } = await as<{ table_name: string }>('service_role', `SELECT table_name FROM public.search_custom_table_rows('zqx', 10)`)
    expect(rows.map((r) => r.table_name).sort()).toEqual(['A invoices', 'B salaries'])
  })

  it('the _in_tenant search returns the given workspace only', async () => {
    const { rows } = await as<{ table_name: string; data: { note: string } }>('service_role', `SELECT table_name, data FROM public.search_custom_table_rows_in_tenant($1, 'zqx', 10)`, [A])
    expect(rows.map((r) => r.table_name)).toEqual(['A invoices'])
    const none = await as('service_role', `SELECT * FROM public.search_custom_table_rows_in_tenant(NULL, 'zqx', 10)`)
    expect(none.rows).toHaveLength(0)
  })

  it('signed-in and anonymous users cannot call it', async () => {
    expect((await as('authenticated', `SELECT * FROM public.search_custom_table_rows_in_tenant($1, 'zqx', 10)`, [A])).code).toBe('42501')
    expect((await as('anon', `SELECT * FROM public.search_custom_table_rows_in_tenant($1, 'zqx', 10)`, [A])).code).toBe('42501')
  })
})
