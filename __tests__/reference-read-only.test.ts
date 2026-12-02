/**
 * Read-only reference runs (reports, report previews, REST / OData report
 * feeds, form lookups, Data table sources, Live Reference): every executor
 * refuses anything that could change the connected system
 * (lib/integrations/read-only-reference). Security review 2026-11-29 finding 1:
 * a plain DELETE reference used to run with readOnly: true.
 *
 * No network: HTTP goes to an in-memory transport; refusals happen before
 * any connection is opened (databases point at a closed local port).
 */
import { describe, expect, it, beforeAll } from 'vitest'
import { executeReference } from '@/lib/reference-executor'
import { executeDatabaseReference } from '@/lib/db-reference'
import { registerTransport } from '@/lib/integrations/transports'
import {
  ReadOnlyReferenceError,
  mongoReadOnlyProblem,
  sqlReadOnlyProblem,
  staticReferenceReadVerdict,
} from '@/lib/integrations/read-only-reference'
import { isReadOnlyReportReference, listTenantReportSources, resolveTenantReportSource } from '@/lib/report-source-registry'

/* eslint-disable @typescript-eslint/no-explicit-any */

const calls: Array<{ method: string; url: string }> = []
beforeAll(() => {
  registerTransport('read_only_test_capture', (() => (async (url: any, init: any) => {
    calls.push({ method: String(init?.method ?? 'GET'), url: String(url) })
    return new Response(JSON.stringify({ ok: true, rows: [{ id: 1 }] }), { status: 200, headers: { 'content-type': 'application/json' } })
  })) as any)
})

function stubSupabase(ref: any) {
  const chain: any = {
    select: () => chain, eq: () => chain, order: () => chain, range: () => chain,
    single: async () => ({ data: ref }), maybeSingle: async () => ({ data: null }),
    insert: () => ({ select: () => ({ single: async () => ({ data: { id: 'row-1' }, error: null }) }) }),
    delete: () => chain,
    then: (r: any) => r({ data: [], error: null }),
  }
  return { from: () => chain, rpc: async () => ({ data: null }) } as any
}

function httpRef(method: string, extra: Record<string, any> = {}) {
  return {
    id: 'r1', tenant_id: 't1', integration_id: 'i1', name: `${method} customer`,
    inputs: [{ name: 'id', type: 'string', required: true, location: 'path' }],
    request_config: { method, path_template: '/customers/{{id}}', ...extra },
    integration: { id: 'i1', tenant_id: 't1', type: 'rest_api', config: { base_url: 'https://crm.example.invalid', auth_type: 'none', auth_config: { _transport: 'read_only_test_capture' } } },
  }
}

const run = (ref: any, readOnly: boolean, inputValues: Record<string, any> = { id: 'CUST-42' }) =>
  executeReference({ supabase: stubSupabase(ref), referenceId: ref.id, inputValues, expectedTenantId: 't1', readOnly })

describe('executeReference readOnly: generic HTTP', () => {
  it.each(['DELETE', 'POST', 'PUT', 'PATCH'])('refuses a %s reference and sends nothing', async (method) => {
    calls.length = 0
    await expect(run(httpRef(method), true)).rejects.toBeInstanceOf(ReadOnlyReferenceError)
    expect(calls).toEqual([])
  })

  it('judges a method chosen at run time by the method it renders to', async () => {
    calls.length = 0
    const ref = httpRef('{{verb}}')
    ref.inputs.push({ name: 'verb', type: 'string', required: false, location: 'none' } as any)
    await expect(run(ref, true, { id: 'x', verb: 'DELETE' })).rejects.toThrow(/HTTP DELETE/)
    expect(calls).toEqual([])
    await expect(run(ref, true, { id: 'x', verb: 'GET' })).resolves.toMatchObject({ status: 200 })
  })

  it('ignores a stored risk: "read" on a hand-built write reference', async () => {
    calls.length = 0
    await expect(run(httpRef('DELETE', { risk: 'read' }), true)).rejects.toBeInstanceOf(ReadOnlyReferenceError)
    expect(calls).toEqual([])
  })

  it('runs GET read-only', async () => {
    calls.length = 0
    const result = await run(httpRef('GET'), true)
    expect(result.status).toBe(200)
    expect(calls).toEqual([{ method: 'GET', url: 'https://crm.example.invalid/customers/CUST-42' }])
  })

  it('still runs writes for callers that may write (no readOnly)', async () => {
    calls.length = 0
    const result = await run(httpRef('DELETE'), false)
    expect(result.status).toBe(200)
    expect(calls.map((c) => c.method)).toEqual(['DELETE'])
  })
})

describe('executeReference readOnly: other executors', () => {
  it('refuses a connector template whose risk is destructive, even a GET (Azure Key Vault Get Secret)', async () => {
    const ref = {
      id: 'r2', tenant_id: 't1', integration_id: 'i2', name: 'Get Secret', inputs: [],
      request_config: { method: 'GET', path_template: '/secrets/{{name}}', connector_template: { key: 'get_secret' }, risk: 'destructive' },
      integration: { id: 'i2', tenant_id: 't1', type: 'azure', config: { auth_config: { _executor: 'azure_arm' } } },
    }
    await expect(run(ref, true, {})).rejects.toThrow(/destructive/)
  })

  it('refuses table-object insert / delete, runs list', async () => {
    const objectRef = (operation: string) => ({
      id: 'r3', tenant_id: 't1', name: `Object ${operation}`, inputs: [],
      request_config: { _executor: 'object', table_id: 'tbl', operation },
      integration: { id: 'i3', tenant_id: 't1', type: 'rest_api', name: '__objects__', config: {} },
    })
    await expect(run(objectRef('insert'), true, { name: 'x' })).rejects.toBeInstanceOf(ReadOnlyReferenceError)
    await expect(run(objectRef('delete'), true, { id: 'row' })).rejects.toBeInstanceOf(ReadOnlyReferenceError)
    await expect(run(objectRef('list'), true, {})).resolves.toMatchObject({ status: 200 })
  })

  it.each(['delete', 'upload', 'rename', 'mkdir', 'rmdir', 'chmod'])('refuses the SFTP operation %s before connecting', async (op) => {
    const ref = {
      id: 'r4', tenant_id: 't1', name: `SFTP ${op}`, inputs: [],
      request_config: { method: 'POST', path_template: `/_internal/sftp/${op}`, body_template: '{"path":"/x"}' },
      integration: { id: 'i4', tenant_id: 't1', type: 'sftp', config: { auth_config: { _executor: 'sftp', host: '127.0.0.1', port: 1 } } },
    }
    await expect(run(ref, true, {})).rejects.toThrow(/SFTP operation/)
  })

  it('refuses an SFTP operation smuggled through an input into the body', async () => {
    const ref = {
      id: 'r5', tenant_id: 't1', name: 'SFTP list', inputs: [{ name: 'op', type: 'string', location: 'body' }],
      request_config: { method: 'POST', path_template: '/_internal/sftp/list', body_template: '{"operation":"{{op}}","path":"/x"}' },
      integration: { id: 'i5', tenant_id: 't1', type: 'sftp', config: { auth_config: { _executor: 'sftp', host: '127.0.0.1', port: 1 } } },
    }
    await expect(run(ref, true, { op: 'delete' })).rejects.toThrow(/"delete"/)
  })

  it('refuses S3 / Azure Blob writes (method rule)', async () => {
    const s3 = {
      id: 'r6', tenant_id: 't1', name: 'S3 delete', inputs: [],
      request_config: { method: 'DELETE', path_template: '/key.txt' },
      integration: { id: 'i6', tenant_id: 't1', type: 'aws_s3', config: { auth_config: { _executor: 'aws_s3', bucket: 'b' } } },
    }
    await expect(run(s3, true, {})).rejects.toBeInstanceOf(ReadOnlyReferenceError)
    const blob = { ...s3, name: 'Blob put', request_config: { method: 'PUT', path_template: '/c/x' }, integration: { ...s3.integration, type: 'azure_blob', config: { auth_config: { _executor: 'azure_blob' } } } }
    await expect(run(blob, true, {})).rejects.toBeInstanceOf(ReadOnlyReferenceError)
  })

  it('refuses a database write reference before connecting', async () => {
    const ref = {
      id: 'r7', tenant_id: 't1', name: 'Delete order', inputs: [{ name: 'id', type: 'string', location: 'body' }],
      request_config: { method: 'POST', path_template: '/_internal/db/query', body_template: JSON.stringify({ sql: 'DELETE FROM orders WHERE id = {{id}}' }) },
      integration: { id: 'i7', tenant_id: 't1', type: 'postgres', config: { db_config: { db_type: 'postgres', host: '127.0.0.1', port: 1, database: 'x', username: 'u', password: 'p' } } },
    }
    await expect(run(ref, true, { id: '1' })).rejects.toThrow(/not a query/)
  })
})

describe('executeDatabaseReference readOnly', () => {
  const integrationConfig = { db_config: { db_type: 'postgres', host: '127.0.0.1', port: 1, database: 'x', username: 'u', password: 'p' } }
  const base = { integrationConfig, method: 'POST', pathTemplate: '/_internal/db/query', inputs: [], values: {}, resultShape: 'rows' as const, readOnly: true, referenceName: 'Ref' }

  it('refuses procedures, EXEC and caller-written writes', async () => {
    await expect(executeDatabaseReference({ ...base, bodyTemplate: JSON.stringify({ procedure: 'purge' }) })).rejects.toThrow(/stored procedure/)
    await expect(executeDatabaseReference({ ...base, method: 'EXEC', pathTemplate: 'purge', bodyTemplate: '' })).rejects.toThrow(/stored procedure/)
    await expect(executeDatabaseReference({
      ...base, bodyTemplate: JSON.stringify({ sql: '{{sql}}' }), inputs: [{ name: 'sql', type: 'string' }], values: { sql: 'SELECT 1; DROP TABLE t' },
    })).rejects.toThrow(/more than one SQL statement/)
    await expect(executeDatabaseReference({ ...base, bodyTemplate: JSON.stringify({ sql: 'x' }), write: {} })).rejects.toThrow(/writes to the database/)
  })

  it('refuses Mongo writes', async () => {
    const mongo = { ...base, integrationConfig: { db_config: { db_type: 'mongodb', host: '127.0.0.1', port: 1, database: 'x', username: 'u', password: 'p' } } }
    await expect(executeDatabaseReference({ ...mongo, bodyTemplate: JSON.stringify({ operation: 'deleteMany', collection: 'c', filter: {} }) })).rejects.toBeInstanceOf(ReadOnlyReferenceError)
  })
})

describe('SQL / Mongo classification', () => {
  it.each([
    ['SELECT id, "update" FROM orders WHERE note = \'DELETE me\'', null],
    ['WITH x AS (SELECT 1) SELECT * FROM x', null],
    ['select last_updated, REPLACE(name, \'a\', \'b\') from t', null],
  ])('allows %s', (sql, expected) => expect(sqlReadOnlyProblem(sql)).toBe(expected))

  it.each([
    'DELETE FROM t',
    'WITH c AS (SELECT * FROM t) DELETE FROM c',
    'SELECT * INTO backup FROM t',
    'SELECT 1; UPDATE t SET a = 1',
    'EXPLAIN ANALYZE DELETE FROM t',
    'EXEC sp_purge',
    'SELECT * FROM t FOR UPDATE',
  ])('refuses %s', (sql) => expect(sqlReadOnlyProblem(sql)).not.toBeNull())

  it('Mongo: find runs, $out / $merge aggregation and writes do not', () => {
    expect(mongoReadOnlyProblem({ operation: 'find' })).toBeNull()
    expect(mongoReadOnlyProblem({ operation: 'aggregate', pipeline: [{ $match: {} }] })).toBeNull()
    expect(mongoReadOnlyProblem({ operation: 'aggregate', pipeline: [{ $out: 'x' }] })).not.toBeNull()
    expect(mongoReadOnlyProblem({ operation: 'insertOne' })).not.toBeNull()
  })
})

describe('report sources offer only read references', () => {
  const refs = [
    { id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'List customers', inputs: [], outputs: [], request_config: { method: 'GET', path_template: '/customers' }, integration: { id: 'i1', name: 'CRM', type: 'rest_api' } },
    { id: 'aaaaaaaa-0000-4000-8000-000000000002', name: 'Delete customer', inputs: [], outputs: [], request_config: { method: 'DELETE', path_template: '/customers/{{id}}' }, integration: { id: 'i1', name: 'CRM', type: 'rest_api' } },
    { id: 'aaaaaaaa-0000-4000-8000-000000000003', name: 'Create vendor', inputs: [], outputs: [], request_config: { method: 'POST', path_template: '/_internal/db/query', origin: 'custom', custom: { kind: 'create', source: { type: 'table', table: 'v' } } }, integration: { id: 'i2', name: 'ERP', type: 'postgres' } },
    { id: 'aaaaaaaa-0000-4000-8000-000000000004', name: 'Orders (SQL)', inputs: [], outputs: [], request_config: { method: 'POST', path_template: '/_internal/db/query', body_template: '{"sql":"SELECT * FROM orders WHERE id = {{id}}"}' }, integration: { id: 'i2', name: 'ERP', type: 'postgres' } },
  ]

  function listingSupabase() {
    const make = (table: string) => {
      let rows: any[] = table === 'integration_references' ? refs : []
      const chain: any = {
        select: () => chain, order: () => chain,
        eq: (k: string, v: any) => { if (k === 'id') rows = rows.filter((r) => r.id === v); return chain },
        single: async () => ({ data: rows[0] ?? null }),
        then: (r: any) => r({ data: rows, error: null }),
      }
      return chain
    }
    return { from: make } as any
  }

  it('static verdicts', () => {
    expect(refs.map((r) => isReadOnlyReportReference(r))).toEqual([true, false, false, true])
    expect(staticReferenceReadVerdict({ request_config: { method: 'POST', path_template: '/_internal/db/query', body_template: '{"sql":"{{sql}}"}' } }, 'postgres')).toBe('depends')
    expect(staticReferenceReadVerdict({ request_config: { method: 'POST', connector_template: { key: 'k' } } }, 'gcp', 'read')).toBe('read')
  })

  it('listTenantReportSources leaves write references out', async () => {
    const sources = await listTenantReportSources(listingSupabase(), 't1')
    const names = sources.filter((s: any) => String(s.key).startsWith('reference_')).map((s: any) => s.label ?? s.name)
    expect(names.join('|')).toMatch(/List customers/)
    expect(names.join('|')).toMatch(/Orders/)
    expect(names.join('|')).not.toMatch(/Delete customer|Create vendor/)
  })

  it('resolveTenantReportSource refuses a write reference', async () => {
    await expect(resolveTenantReportSource(listingSupabase(), 't1', 'reference_aaaaaaaa-0000-4000-8000-000000000002')).rejects.toThrow(/cannot be a report source/)
    await expect(resolveTenantReportSource(listingSupabase(), 't1', 'reference_aaaaaaaa-0000-4000-8000-000000000001')).resolves.toBeTruthy()
  })
})
