/**
 * Composite objects against the real schema and RLS (local DB): an owner
 * creates an object the way the integrations view does (camelCase sources,
 * a joined table), reads it back through the dashboard read, runs its own
 * reference through the reference executor (it used to fail with "Object
 * reference missing _executor flag"), edits it (a rename used to overwrite
 * every generated reference with the object's name and outputs), generates
 * references twice (it used to add copies) and tests it. Another
 * workspace's rows never join. A viewer can neither create nor test.
 *
 * Writes go through a pg-query client bound to the user's identity (role
 * authenticated + JWT claims), on this test's connection inside one
 * transaction that is rolled back; pg-query's per-request COMMIT releases a
 * savepoint so later requests see earlier writes, ROLLBACK undoes it.
 *
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npx vitest run __tests__/integration-objects-db.test.ts
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client, type Pool } from 'pg'
import { createPgQuery } from '@user-tasks/pg-query'

vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import { runUiRead } from '@/lib/services/ui-reads'
import * as objects from '@/lib/services/objects'
import { executeReference } from '@/lib/reference-executor'
import type { ServiceContext } from '@/lib/services/context'

/* eslint-disable @typescript-eslint/no-explicit-any -- fixture rows */

const DB_URL = process.env.EVENT_STREAM_DB_URL

function uid(key: string): string {
  const h = createHash('md5').update(`integration-objects-db:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const TENANT = { A: uid('tenant:A'), B: uid('tenant:B') }
const OWNER = uid('user:owner')
const VIEWER = uid('user:viewer')
const OTHER = uid('user:other')
const CUSTOMERS = uid('customers:A')
const ORDERS = uid('orders:A')

/** One connection inside the test's transaction; COMMIT releases pg-query's savepoint, ROLLBACK undoes it. */
function savepointPool(client: Client): Pool {
  let chain: Promise<unknown> = Promise.resolve()
  let statements: Promise<unknown> = Promise.resolve()
  const query = (text: any, values?: any) => {
    const next = statements.then(() => client.query(text, values))
    statements = next.catch(() => {})
    return next
  }
  return {
    query,
    async connect() {
      let release!: () => void
      const turn = chain.then(() => undefined)
      chain = turn.then(() => new Promise<void>((r) => { release = r }))
      await turn
      return {
        query(text: any, values?: any) {
          if (typeof text === 'string' && /^BEGIN\b/.test(text)) return query('SAVEPOINT pgq')
          if (text === 'COMMIT') return query('RELEASE SAVEPOINT pgq')
          if (text === 'ROLLBACK') return query('ROLLBACK TO SAVEPOINT pgq; RELEASE SAVEPOINT pgq')
          return query(text, values)
        },
        release: () => release(),
      }
    },
  } as unknown as Pool
}

const uiSources = [
  { id: 'draft-1', sourceType: 'table', tableId: CUSTOMERS, alias: 't1', isPrimary: true },
  { id: 'draft-2', sourceType: 'table', tableId: ORDERS, alias: 't2', isPrimary: false, joinType: 'left', joinOnLocal: 'customer_id', joinOnForeign: 'customer_id', joinToAlias: 't1' },
]

describe.skipIf(!DB_URL)('composite objects (local DB, RLS)', () => {
  const db = new Client({ connectionString: DB_URL })
  let pgq: ReturnType<typeof createPgQuery>
  const ctxFor = (user: string, tenant: string, permissions: string[] | null = null): ServiceContext => {
    const client = pgq.client({ role: 'authenticated', claims: { sub: user, role: 'authenticated', aud: 'authenticated' } }) as any
    return { db: client, supabase: client, tenantId: tenant, actorId: user, permissions: permissions ? new Set(permissions) : null, authKind: 'session', source: 'ui' }
  }
  let owner: ServiceContext
  let objectId = ''
  let ownReferenceId = ''

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    for (const k of ['A', 'B'] as const) {
      await db.query('INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3)', [TENANT[k], `objects ${k}`, `integration-objects-db-${k.toLowerCase()}`])
      const { rows } = await db.query('SELECT 1 FROM public.roles WHERE tenant_id = $1', [TENANT[k]])
      if (!rows.length) await db.query('SELECT public.seed_tenant_roles($1)', [TENANT[k]])
    }
    for (const [user, k, role] of [[OWNER, 'A', 'owner'], [VIEWER, 'A', 'viewer'], [OTHER, 'B', 'owner']] as const) {
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [user, `${user.slice(0, 8)}@objects-db.test`])
      await db.query('DELETE FROM public.user_memberships WHERE user_id = $1', [user])
      await db.query('DELETE FROM public.user_roles WHERE user_id = $1', [user])
      await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [user, TENANT[k]])
      await db.query('INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home) VALUES ($1, $2, $3, true)', [user, TENANT[k], role])
      await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) SELECT $1, $2, id FROM public.roles WHERE tenant_id = $1 AND slug = $3', [TENANT[k], user, role])
    }
    const columns = (cols: string[]) => JSON.stringify(cols.map((key) => ({ key, name: key.replace(/_/g, ' '), type: key === 'total' ? 'number' : 'text' })))
    await db.query('INSERT INTO public.custom_tables (id, tenant_id, name, slug, columns) VALUES ($1, $2, $3, $4, $5), ($6, $2, $7, $8, $9)', [
      CUSTOMERS, TENANT.A, 'Customers', 'objects-db-customers', columns(['customer_id', 'name']),
      ORDERS, 'Orders', 'objects-db-orders', columns(['order_no', 'customer_id', 'total']),
    ])
    const row = (table: string, tenant: string, data: object, at: string) =>
      db.query('INSERT INTO public.custom_table_rows (table_id, tenant_id, data, created_at) VALUES ($1, $2, $3, $4)', [table, tenant, JSON.stringify(data), at])
    await row(CUSTOMERS, TENANT.A, { customer_id: 'C-1', name: 'Acme Corp' }, '2026-01-03T00:00:00Z')
    await row(CUSTOMERS, TENANT.A, { customer_id: 'C-2', name: 'Globex' }, '2026-01-02T00:00:00Z')
    await row(CUSTOMERS, TENANT.A, { customer_id: 'C-3', name: 'Initech' }, '2026-01-01T00:00:00Z')
    await row(ORDERS, TENANT.A, { order_no: 'O-100', customer_id: 'C-1', total: 250 }, '2026-02-01T00:00:00Z')
    await row(ORDERS, TENANT.A, { order_no: 'O-101', customer_id: 'C-1', total: 99.5 }, '2026-02-02T00:00:00Z')
    await row(ORDERS, TENANT.A, { order_no: 'O-102', customer_id: 'C-2', total: 1200 }, '2026-02-03T00:00:00Z')
    // Workspace B's row stored under A's table id: RLS and the tenant filter keep it out of every join.
    await row(ORDERS, TENANT.B, { order_no: 'B-LEAK', customer_id: 'C-1', total: 1 }, '2026-02-04T00:00:00Z')

    pgq = createPgQuery({ pool: savepointPool(db), maxRows: 1000 })
    owner = ctxFor(OWNER, TENANT.A)
  }, 60_000)

  afterAll(async () => {
    // Let fire-and-forget call-log writes finish before the rollback.
    await new Promise((r) => setTimeout(r, 200))
    await db.query('ROLLBACK').catch(() => {})
    await db.end()
  })

  it('an owner creates an object the way the builder sends it, and the Objects tab reads it back', async () => {
    const created = await objects.createObject(owner, { name: 'Customer orders', description: null, sources: uiSources as any })
    objectId = created.object.id
    ownReferenceId = created.generated_reference!.id
    const read = await runUiRead(owner, { name: 'integrations.objects', args: undefined })
    expect(read.ok).toBe(true)
    const listed = (read as any).data.find((o: any) => o.id === objectId)
    expect(listed.sources.map((s: any) => [s.alias, s.table?.name, s.join_type])).toEqual([['t1', 'Customers', null], ['t2', 'Orders', 'left']])
  })

  it("the object's own reference runs the object: joined rows, nothing from another workspace", async () => {
    const result = await executeReference({ supabase: owner.supabase as any, referenceId: ownReferenceId, inputValues: {}, expectedTenantId: TENANT.A })
    expect(result.status).toBe(200)
    const rows = (result.data as any).rows as any[]
    expect(rows.map((r) => `${r.t1.name}:${r.t2?.order_no ?? '-'}`)).toEqual(['Acme Corp:O-101', 'Acme Corp:O-100', 'Globex:O-102', 'Initech:-'])
    expect(JSON.stringify(result.data)).not.toContain('B-LEAK')
    // Filter on a primary field (the generated filter_column / filter_value inputs).
    const one = await executeReference({ supabase: owner.supabase as any, referenceId: ownReferenceId, inputValues: { filter_column: 'customer_id', filter_value: 'C-2' }, expectedTenantId: TENANT.A })
    expect((one.data as any).first).toMatchObject({ t1: { name: 'Globex' }, t2: { order_no: 'O-102', total: 1200 } })
  })

  it('renaming the object renames its references and leaves the generated ones\' inputs and outputs alone', async () => {
    await objects.generateObjectReferences(owner, objectId)
    const before = await owner.supabase.from('integration_references').select('id, name, outputs, request_config').eq('tenant_id', TENANT.A)
    const insertBefore = (before.data as any[]).find((r) => r.request_config?.operation === 'insert')
    await objects.updateObject(owner, objectId, { name: 'Accounts' })
    const after = await owner.supabase.from('integration_references').select('id, name, outputs, request_config').eq('tenant_id', TENANT.A)
    const names = (after.data as any[]).map((r) => r.name).sort()
    expect(names).toEqual(['Accounts: Delete', 'Accounts: Get by ID', 'Accounts: Insert', 'Accounts: List All', 'Accounts: Update', 'Object: Accounts'])
    expect((after.data as any[]).find((r) => r.id === insertBefore.id).outputs).toEqual(insertBefore.outputs)
  })

  it('generating references again refreshes them instead of adding copies', async () => {
    const count = async () => ((await owner.supabase.from('integration_references').select('id').eq('tenant_id', TENANT.A)).data as any[]).length
    const before = await count()
    await objects.generateObjectReferences(owner, objectId)
    expect(await count()).toBe(before)
  })

  it('edit replaces the sources; Test runs the stored object or an unsaved draft', async () => {
    const updated = await objects.updateObject(owner, objectId, { sources: [uiSources[0], { ...uiSources[1], joinType: 'inner' }] as any })
    expect(updated.changed).toBe(true)
    const tested = await objects.testObject(owner, objectId, { inputs: { limit: 10 } })
    expect(tested).toMatchObject({ ok: true, count: 3, errors: [] })
    expect(tested.sources.map((s) => [s.alias, s.name, s.rows])).toEqual([['t1', 'Customers', 3], ['t2', 'Orders', 3]])
    const draft = await objects.testObject(owner, objectId, { sources: [uiSources[0]] as any })
    expect(draft.count).toBe(3)
    // The draft wasn't saved.
    const stored = await objects.getObject(owner, objectId)
    expect(stored.sources).toHaveLength(2)
  })

  it('flat rows (R2): config round-trips through the real schema; the own reference returns flat rows', async () => {
    const updated = await objects.updateObject(owner, objectId, { shape: 'flat', columns: [{ alias: 't1', field: 'name', name: 'customer' }, { alias: 't2', field: 'order_no', name: 'order_no' }] })
    expect(updated.config).toEqual({ version: 2, shape: 'flat', columns: [{ alias: 't1', field: 'name', name: 'customer' }, { alias: 't2', field: 'order_no', name: 'order_no' }] })
    const result = await executeReference({ supabase: owner.supabase as any, referenceId: ownReferenceId, inputValues: {}, expectedTenantId: TENANT.A })
    expect((result.data as any).rows).toEqual([{ customer: 'Acme Corp', order_no: 'O-101' }, { customer: 'Acme Corp', order_no: 'O-100' }, { customer: 'Globex', order_no: 'O-102' }])
    const back = await objects.updateObject(owner, objectId, { shape: 'nested' })
    expect(back.config).toEqual({ version: 2, shape: 'nested' })
  })

  it('a viewer cannot create, edit or test; another workspace cannot see the object', async () => {
    const viewer = ctxFor(VIEWER, TENANT.A, ['integrations.view'])
    await expect(objects.createObject(viewer, { name: 'x', sources: uiSources as any })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(objects.testObject(viewer, objectId)).rejects.toMatchObject({ code: 'forbidden' })
    // Even past the service check, RLS refuses the write for a role without integrations.* permissions.
    const viewerAll = ctxFor(VIEWER, TENANT.A)
    await expect(objects.createObject(viewerAll, { name: 'x', sources: uiSources as any })).rejects.toThrow(/row-level security/)
    const other = ctxFor(OTHER, TENANT.B)
    await expect(objects.getObject(other, objectId)).rejects.toMatchObject({ code: 'not_found' })
    await expect(objects.testObject(ctxFor(OTHER, TENANT.B), null, { sources: uiSources as any })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Data table not found') })
  })
})
