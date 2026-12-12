/* eslint-disable @typescript-eslint/no-explicit-any -- Google JSON and test doubles are free-form */
import { createPublicKey, createVerify, generateKeyPairSync, createSign } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))
const jwt = vi.hoisted(() => ({ calls: [] as any[], fail: '', idTokens: [] as string[] }))
vi.mock('google-auth-library', () => ({
  JWT: class {
    constructor(public opts: any) { jwt.calls.push(opts) }
    async authorize() {
      if (jwt.fail) throw Object.assign(new Error('bad'), { response: { data: { error: 'invalid_grant', error_description: jwt.fail } } })
      return { access_token: 'ya29.fake-firebase-token', expiry_date: Date.now() + 3_600_000 }
    }
    async fetchIdToken(audience: string) {
      jwt.idTokens.push(audience)
      const payload = Buffer.from(JSON.stringify({ aud: audience, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')
      return `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`
    }
  },
}))

import { getConnectorDefinition } from '@/lib/connectors/registry'
import { FIREBASE_REFERENCE_TEMPLATES, FIREBASE_TEMPLATE_GROUPS } from '@/lib/connectors/firebase/templates'
import { executeFirebaseReference, READ_ONLY_OPS } from '@/lib/connectors/firebase/executor'
import { clearCertCache, createCustomToken, verifyFirebaseIdToken } from '@/lib/connectors/firebase/auth'
import { clearGcpTokenCache } from '@/lib/connectors/gcp/auth'
import { clearMintedTokenCache } from '@/lib/integrations/token-mint'
import { aggregationResult, aggregationSpecs, buildAggregationQuery, buildStructuredQuery, buildWrite, buildWrites, cursorAfter, documentPath, fieldPath } from '@/lib/connectors/firebase/firestore'
import { firestoreRow, toFirestoreValue } from '@/lib/connectors/firestore-values'
import { signStorageUrl } from '@/lib/connectors/firebase/signing'
import { buildFcmMessage, stringData } from '@/lib/connectors/firebase/ops/messaging'
import { decodeCallable } from '@/lib/connectors/firebase/ops/functions'
import { rtdbPath, rtdbQuery } from '@/lib/connectors/firebase/ops/rtdb'
import { changedFields, eventKind, firebaseTriggerSnippet, firebaseWebhookSignature, handleFirebaseWebhook, verifyBodySignature, verifyFirebaseWebhook } from '@/lib/connectors/firebase/webhook'
import { probeFirebase } from '@/lib/connectors/firebase/probe'
import { FIREBASE_CONNECTOR_PAGE } from '@/lib/docs/content/connector-firebase'
import { createHmac } from 'node:crypto'

/**
 * Firebase connector: template contract, Firestore builders (values, queries,
 * writes, aggregations, cursors), requests as sent for every service, V4
 * signed URLs, FCM payloads, the callable protocol, change-trigger webhooks
 * and the per-service connection test. Every Google answer is mocked.
 */

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const SA = JSON.stringify({ type: 'service_account', project_id: 'demo-fb', client_email: 'fb-bot@demo-fb.iam.gserviceaccount.com', private_key: PRIVATE_PEM })
const ROOT = 'projects/demo-fb/databases/(default)/documents'
const FS = 'https://firestore.googleapis.com/v1/projects/demo-fb/databases/(default)/documents'
const def = getConnectorDefinition('firebase')!

function integration(config: Record<string, any> = {}, credentials: Record<string, any> = {}) {
  return def.buildIntegrationConfig({ project_id: 'demo-fb', database_id: '(default)', ...config }, { service_account_json: SA, ...credentials })
}

interface Call { url: string; method: string; headers: Record<string, string>; body: any }

function mockFetch(respond: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = []
  const fetchImpl = vi.fn(async (input: any, init: any = {}) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v)
    let body: any = init.body
    if (typeof body === 'string' && body) { try { body = JSON.parse(body) } catch { /* text */ } }
    const call = { url: String(input), method: String(init.method ?? 'GET'), headers, body }
    calls.push(call)
    return respond(call)
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

async function run(op: string, values: Record<string, any>, respond: (c: Call) => Response | Promise<Response>, opts: { config?: Record<string, any>; credentials?: Record<string, any>; files?: any; now?: Date } = {}) {
  const template = FIREBASE_REFERENCE_TEMPLATES.find((t) => t.pathTemplate === `/_firebase/${op}`)!
  const m = mockFetch(respond)
  const result = await executeFirebaseReference({
    integrationConfig: integration(opts.config, opts.credentials), reqConfig: {}, method: template?.method ?? 'POST', rawPathTemplate: `/_firebase/${op}`, rawBodyTemplate: '',
    values, queryParams: {}, timeout: 30_000, tenantId: '00000000-0000-4000-8000-000000000001', integrationId: '11111111-1111-4111-8111-111111111111',
    fetchImpl: m.fetchImpl, files: opts.files, appUrl: 'https://ut.example.com', now: opts.now ? () => opts.now! : undefined,
  })
  return { result, calls: m.calls }
}

beforeEach(() => {
  jwt.calls.length = 0
  jwt.idTokens.length = 0
  jwt.fail = ''
  clearGcpTokenCache()
  clearMintedTokenCache()
  clearCertCache()
})

// ─── Contract ────────────────────────────────────────────────────────────

describe('firebase connector contract', () => {
  it('every action has a unique key, description, risk and outputs; original Firestore keys are kept', () => {
    const keys = FIREBASE_REFERENCE_TEMPLATES.map((t) => t.key)
    expect(new Set(keys).size).toBe(keys.length)
    for (const key of ['list_documents', 'get_document', 'create_document', 'update_document', 'delete_document', 'run_query', 'run_query_in_document']) expect(keys).toContain(key)
    for (const t of FIREBASE_REFERENCE_TEMPLATES) {
      expect(t.description.length, t.key).toBeGreaterThan(20)
      expect(['read', 'write', 'destructive'], t.key).toContain(t.risk)
      if (t.pathTemplate.startsWith('/_firebase/')) expect(t.outputs.length, t.key).toBeGreaterThan(0)
    }
    expect(def.referenceTemplates).toBe(FIREBASE_REFERENCE_TEMPLATES)
    for (const t of FIREBASE_REFERENCE_TEMPLATES) expect(FIREBASE_CONNECTOR_PAGE.body, `docs for ${t.key}`).toContain(`| ${t.name.replace(/\|/g, '\\|')} |`)
    expect(FIREBASE_TEMPLATE_GROUPS.map((g) => g.id)).toEqual(['firestore', 'firestore-rest', 'auth', 'storage', 'rtdb', 'messaging', 'functions', 'remote-config', 'triggers'])
  })

  it('write and query inputs describe the real format, and their examples are accepted by the builders', () => {
    const input = (key: string, name: string) => FIREBASE_REFERENCE_TEMPLATES.find((t) => t.key === key)!.inputs.find((i) => i.name === name)!.description ?? ''
    for (const key of ['batch_write', 'commit_transaction']) {
      const help = input(key, 'writes')
      for (const word of ['"op"', '"path"', '"data"', '"merge"', '"precondition"', '"update_time"', '$serverTimestamp', '$increment', '$arrayUnion', '$arrayRemove', '$maximum', '$minimum', '$delete', 'iso_strings_as_timestamps']) expect(help, `${key}: ${word}`).toContain(word)
      const example = JSON.parse(/Example: (\[.*\])\. ISO/.exec(help)![1])
      expect(buildWrites(example, 'projects/p/databases/(default)/documents')).toHaveLength(3)
    }
    for (const key of ['set_document', 'update_document_fields', 'add_document']) expect(input(key, 'data'), key).toContain('$serverTimestamp')
    const where = input('query_collection', 'where')
    const whereExample = JSON.parse(/Example: (\[.*\])$/.exec(where)![1])
    expect(buildStructuredQuery({ collection: 'tickets', where: whereExample, order_by: 'status, createdAt desc' }).structuredQuery.where.compositeFilter.filters).toHaveLength(2)
    expect(input('query_collection', 'query_json')).toContain('"order_by"')
    expect(input('create_document', 'document_json')).toContain('stringValue')
  })

  it('classifies risk: deletes, access changes and credentials are destructive', () => {
    const risk = (k: string) => FIREBASE_REFERENCE_TEMPLATES.find((t) => t.key === k)?.risk
    for (const k of ['delete_documents', 'batch_write', 'delete_user', 'disable_user', 'set_custom_claims', 'revoke_refresh_tokens', 'generate_email_link', 'create_custom_token', 'delete_file', 'create_signed_url', 'set_file_public', 'rtdb_delete', 'call_function', 'publish_remote_config']) expect(risk(k), k).toBe('destructive')
    for (const k of ['read_document', 'query_collection', 'aggregate_collection', 'get_user', 'list_files', 'download_file', 'rtdb_query', 'call_function_read', 'get_trigger_setup', 'documents_changed_since']) expect(risk(k), k).toBe('read')
  })

  it('every op a template names exists, and the read-only set is only read ops', async () => {
    const { FIREBASE_OPS } = await import('@/lib/connectors/firebase/ops')
    for (const t of FIREBASE_REFERENCE_TEMPLATES) {
      const op = /^\/_firebase\/([a-z_]+)$/.exec(t.pathTemplate)?.[1]
      if (op) expect(FIREBASE_OPS[op], t.key).toBeTypeOf('function')
    }
    expect(READ_ONLY_OPS.has('fs_query')).toBe(true)
    expect(READ_ONLY_OPS.has('fn_call_read')).toBe(true)
    for (const op of ['fs_batch_write', 'fs_set', 'auth_delete_user', 'st_upload', 'fcm_send', 'fn_call']) expect(READ_ONLY_OPS.has(op), op).toBe(false)
  })

  it('builds a firebase executor config; legacy generic configs migrate on read (idempotent)', () => {
    const built = integration({ storage_bucket: 'gs://demo-fb.appspot.com/', functions_region: 'europe-west1' }, { webhook_secret: 's3cret' })
    expect(built.base_url).toBe(FS)
    expect(built.auth_config).toMatchObject({ _executor: 'firebase', project_id: 'demo-fb', database_id: '(default)', storage_bucket: 'gs://demo-fb.appspot.com/', functions_region: 'europe-west1', webhook_secret: 's3cret', access_mode: 'read_write' })
    const legacy = { base_url: 'https://firestore.googleapis.com/v1/apps/old-proj/databases/named/documents', auth_type: 'bearer', auth_config: { _executor: 'google_service_account', service_account_json: SA, scopes: ['https://www.googleapis.com/auth/datastore'] } }
    const up = def.upgradeIntegrationConfig!(legacy)
    expect(up.base_url).toBe('https://firestore.googleapis.com/v1/projects/old-proj/databases/named/documents')
    expect(up.auth_config).toEqual({ _executor: 'firebase', service_account_json: SA, project_id: 'old-proj', database_id: 'named' })
    expect(def.upgradeIntegrationConfig!(up)).toEqual(up)
  })
})

// ─── Values and queries ──────────────────────────────────────────────────

describe('Firestore plain JSON values', () => {
  it('encodes typed specials and decodes flat rows', () => {
    expect(toFirestoreValue({ $timestamp: '2026-12-01T10:00:00Z' })).toEqual({ timestampValue: '2026-12-01T10:00:00Z' })
    expect(toFirestoreValue({ $reference: 'users/alice' }, { documentRoot: ROOT })).toEqual({ referenceValue: `${ROOT}/users/alice` })
    expect(toFirestoreValue({ $geopoint: { lat: 1.5, lng: 2 } })).toEqual({ geoPointValue: { latitude: 1.5, longitude: 2 } })
    expect(() => toFirestoreValue({ $timestamp: 'yesterday' })).toThrow(/ISO-8601/)
    expect(toFirestoreValue({ a: { $x: 1, b: 2 } })).toEqual({ mapValue: { fields: { a: { mapValue: { fields: { $x: { integerValue: '1' }, b: { integerValue: '2' } } } } } } })
    const row = firestoreRow({ name: `${ROOT}/users/alice`, fields: { fullName: { stringValue: 'Ada' }, createdAt: { timestampValue: '2026-01-01T00:00:00Z' }, credits: { integerValue: '3' } }, updateTime: 'u' })
    expect(row).toEqual({ _id: 'alice', _path: 'users/alice', fullName: 'Ada', createdAt: '2026-01-01T00:00:00Z', credits: 3, _createTime: null, _updateTime: 'u' })
  })

  it('checks paths and quotes field paths', () => {
    expect(documentPath('/users/alice/')).toBe('users/alice')
    expect(() => documentPath('users')).toThrow(/even number/)
    expect(() => documentPath('users/../x')).toThrow(/relative/)
    expect(fieldPath('address.city')).toBe('address.city')
    expect(fieldPath('`first name`.x')).toBe('`first name`.x')
    expect(fieldPath('2fa')).toBe('`2fa`')
  })
})

describe('structured query builder', () => {
  it('turns plain filters into typed field / unary / composite filters', () => {
    const { structuredQuery: q } = buildStructuredQuery({
      collection: 'support_tickets',
      where: [{ field: 'status', op: 'in', value: ['open', 'in_progress'] }, { field: 'assignedToId', op: '==', value: null }, { or: [{ field: 'priority', op: '==', value: 'urgent' }, { field: 'priority', value: 'high' }] }],
      order_by: 'createdAt desc', limit: 25,
    })
    expect(q.from).toEqual([{ collectionId: 'support_tickets' }])
    expect(q.where.compositeFilter.op).toBe('AND')
    expect(q.where.compositeFilter.filters[0]).toEqual({ fieldFilter: { field: { fieldPath: 'status' }, op: 'IN', value: { arrayValue: { values: [{ stringValue: 'open' }, { stringValue: 'in_progress' }] } } } })
    expect(q.where.compositeFilter.filters[1]).toEqual({ unaryFilter: { field: { fieldPath: 'assignedToId' }, op: 'IS_NULL' } })
    expect(q.where.compositeFilter.filters[2].compositeFilter.op).toBe('OR')
    expect(q.orderBy).toEqual([{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }])
    expect(q.limit).toBe(25)
  })

  it('object shorthand, collection groups, subcollection paths, cursors and errors', () => {
    expect(buildStructuredQuery({ collection: 'bookings', where: { studentId: 'u1' } }).structuredQuery.where).toEqual({ fieldFilter: { field: { fieldPath: 'studentId' }, op: 'EQUAL', value: { stringValue: 'u1' } } })
    expect(buildStructuredQuery({ collection: 'messages', all_descendants: true }).structuredQuery.from).toEqual([{ collectionId: 'messages', allDescendants: true }])
    expect(buildStructuredQuery({ collection: 'companies/acme/orders' }).parentSuffix).toBe('companies/acme')
    const c = buildStructuredQuery({ collection: 'x', order_by: ['n'], start_after: ['b'] }).structuredQuery
    expect(c.startAt).toEqual({ values: [{ stringValue: 'b' }], before: false })
    expect(() => buildStructuredQuery({ collection: 'x', where: [{ field: 'a', op: 'like', value: 1 }] })).toThrow(/Unknown where operator/)
    expect(() => buildStructuredQuery({ collection: 'x', where: [{ field: 'a', op: 'in', value: [] }] })).toThrow(/non-empty array/)
  })

  it('paging adds the inequality field and __name__ for a stable cursor', () => {
    const { structuredQuery } = buildStructuredQuery({ collection: 'classes', where: [{ field: 'price', op: '>', value: 10 }] }, { forPaging: true })
    expect(structuredQuery.orderBy).toEqual([{ field: { fieldPath: 'price' }, direction: 'ASCENDING' }, { field: { fieldPath: '__name__' }, direction: 'ASCENDING' }])
    const last = { name: `${ROOT}/classes/c9`, fields: { price: { integerValue: '30' } } }
    expect(cursorAfter(structuredQuery, last)).toEqual({ values: [{ integerValue: '30' }, { referenceValue: `${ROOT}/classes/c9` }], before: false })
  })

  it('aggregation specs and results', () => {
    const specs = aggregationSpecs('count, sum(amount), avg(rating)')
    expect(specs.map((s) => s.alias)).toEqual(['count', 'sum_amount', 'avg_rating'])
    const body = buildAggregationQuery({ from: [{ collectionId: 'bookings' }] }, specs)
    expect(body.structuredAggregationQuery.aggregations).toEqual([
      { alias: 'count', count: {} }, { alias: 'sum_amount', sum: { field: { fieldPath: 'amount' } } }, { alias: 'avg_rating', avg: { field: { fieldPath: 'rating' } } },
    ])
    expect(aggregationResult([{ result: { aggregateFields: { count: { integerValue: '42' }, avg_rating: { doubleValue: 4.5 } } }, readTime: 't' }])).toEqual({ values: { count: 42, avg_rating: 4.5 }, readTime: 't' })
    expect(() => aggregationSpecs([{ op: 'sum' }])).toThrow(/needs a field/)
  })
})

describe('batch writes and transforms', () => {
  it('update: dotted masks, transforms out of the mask, $delete in it, exists precondition', () => {
    const w = buildWrite({ op: 'update', path: 'support_tickets/T1', data: {
      status: 'resolved', 'meta.by': 'ada', updatedAt: { $serverTimestamp: true }, messages: { $arrayUnion: [{ message: 'hi' }] }, replies: { $increment: 1 }, draft: { $delete: true },
    } }, ROOT)
    expect(w.update.name).toBe(`${ROOT}/support_tickets/T1`)
    expect(w.update.fields).toEqual({ status: { stringValue: 'resolved' }, meta: { mapValue: { fields: { by: { stringValue: 'ada' } } } } })
    expect(w.updateMask.fieldPaths).toEqual(['status', 'meta.by', 'draft'])
    expect(w.updateTransforms).toEqual([
      { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
      { fieldPath: 'messages', appendMissingElements: { values: [{ mapValue: { fields: { message: { stringValue: 'hi' } } } }] } },
      { fieldPath: 'replies', increment: { integerValue: '1' } },
    ])
    expect(w.currentDocument).toEqual({ exists: true })
  })

  it('set (replace), set merge (leaf mask), create, delete and preconditions', () => {
    expect(buildWrite({ op: 'set', path: 'a/b', data: { x: 1 } }, ROOT)).toEqual({ update: { name: `${ROOT}/a/b`, fields: { x: { integerValue: '1' } } } })
    const merge = buildWrite({ op: 'set', path: 'a/b', data: { address: { city: 'Paris', zip: '75' } }, merge: true }, ROOT)
    expect(merge.updateMask.fieldPaths).toEqual(['address.city', 'address.zip'])
    expect(buildWrite({ op: 'create', path: 'a/b', data: {} }, ROOT).currentDocument).toEqual({ exists: false })
    expect(buildWrite({ op: 'delete', path: 'a/b', precondition: { update_time: 't1' } }, ROOT)).toEqual({ delete: `${ROOT}/a/b`, currentDocument: { updateTime: 't1' } })
    expect(() => buildWrite({ op: 'set', path: 'a/b', data: { x: { $delete: true } } }, ROOT)).toThrow(/\$delete is only allowed/)
    expect(() => buildWrites(Array.from({ length: 501 }, (_, i) => ({ op: 'delete', path: `a/${i}` })), ROOT)).toThrow(/at most 500/)
    expect(() => buildWrites([{ op: 'upsert', path: 'a/b' }], ROOT)).toThrow(/Write 1: .*not one of/)
  })
})

// ─── Firestore requests as sent ──────────────────────────────────────────

describe('Firestore actions', () => {
  it('Query Collection follows cursors with all_pages and stops at max_documents', async () => {
    let page = 0
    const { result, calls } = await run('fs_query', { collection: 'users', where: '[{"field":"isHost","op":"==","value":false}]', all_pages: true, page_size: 2, max_documents: 5 }, (c) => {
      page++
      const docs = Array.from({ length: c.body.structuredQuery.limit }, (_, i) => ({ document: { name: `${ROOT}/users/u${page}${i}`, fields: { fullName: { stringValue: `n${page}${i}` } } }, readTime: 'rt' }))
      return json(docs)
    })
    expect(result.status).toBe(200)
    expect(calls.map((c) => c.body.structuredQuery.limit)).toEqual([2, 2, 1])
    expect(calls[0].url).toBe(`${FS}:runQuery`)
    expect(calls[0].body.structuredQuery.orderBy).toEqual([{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }])
    expect(calls[1].body.structuredQuery.startAt).toEqual({ values: [{ referenceValue: `${ROOT}/users/u11` }], before: false })
    expect(result.data.count).toBe(5)
    expect(result.data.rows[0]).toMatchObject({ _id: 'u10', fullName: 'n10' })
    expect(result.data.truncated).toBe(true)
    expect(result.data.next_cursor).toEqual(['users/u30'])
    expect(calls[0].headers.authorization).toBe('Bearer ya29.fake-firebase-token')
  })

  it('a cursor over a timestamp order keeps the type, so start_after continues (newest-first audit log)', async () => {
    const doc = (n: number, at: string) => ({ document: { name: `${ROOT}/admin_logs/l${n}`, fields: { timestamp: { timestampValue: at } } } })
    const first = await run('fs_query', { collection: 'admin_logs', order_by: 'timestamp desc', page_size: 2 }, () => json([doc(1, '2026-12-02T10:00:00Z'), doc(2, '2026-12-01T10:00:00Z')]))
    const cursor = first.result.data.next_cursor
    expect(cursor).toEqual([{ $timestamp: '2026-12-01T10:00:00Z' }, 'admin_logs/l2'])
    // Sent back as JSON text (what follow_pages and a grid's {{page.cursor}} pass): a timestamp again, not text.
    const second = await run('fs_query', { collection: 'admin_logs', order_by: 'timestamp desc', page_size: 2, start_after: JSON.stringify(cursor) }, () => json([]))
    expect(second.calls[0].body.structuredQuery.startAt).toEqual({ values: [{ timestampValue: '2026-12-01T10:00:00Z' }, { referenceValue: `${ROOT}/admin_logs/l2` }], before: false })
  })

  it('a query under a parent document, and prefix search', async () => {
    const { calls } = await run('fs_query', { collection: 'orders', parent_path: 'companies/acme', prefix_field: 'fullName', prefix: 'Ad' }, () => json([]))
    expect(calls[0].url).toBe(`${FS}/companies/acme:runQuery`)
    const filters = calls[0].body.structuredQuery.where.compositeFilter.filters
    expect(filters.map((f: any) => [f.fieldFilter.op, f.fieldFilter.value.stringValue])).toEqual([['GREATER_THAN_OR_EQUAL', 'Ad'], ['LESS_THAN', 'Ad\uf8ff']])
  })

  it('a missing index error says to create it', async () => {
    const { result } = await run('fs_query', { collection: 'x', where: { a: 1 } }, () => json({ error: { code: 400, status: 'FAILED_PRECONDITION', message: 'The query requires an index. You can create it here: https://console.firebase.google.com/...' } }, 400))
    expect(result.status).toBe(400)
    expect(result.error_message).toMatch(/composite index/)
  })

  it('Batch Write commits typed writes atomically, inside a transaction when given', async () => {
    const { result, calls } = await run('fs_batch_write', { writes: [{ op: 'update', path: 'users/u1', data: { credits: { $increment: 5 } } }, { op: 'delete', path: 'users/u2' }], transaction: 'tx-1' }, () => json({ writeResults: [{ updateTime: 't1' }, {}], commitTime: 'ct' }))
    expect(calls[0].url).toBe(`${FS}:commit`)
    expect(calls[0].body.transaction).toBe('tx-1')
    expect(calls[0].body.writes[1]).toEqual({ delete: `${ROOT}/users/u2` })
    expect(result.data).toMatchObject({ committed: true, write_count: 2, commit_time: 'ct', results: [{ path: 'users/u1', op: 'update', update_time: 't1' }, { path: 'users/u2', op: 'delete', update_time: null }] })
  })

  it('Read Many Documents by ids keeps the order asked and lists missing ones', async () => {
    const { result, calls } = await run('fs_get_many', { collection_path: 'hosts', document_ids: ['b', 'a', 'z'] }, () => json([
      { found: { name: `${ROOT}/hosts/a`, fields: { n: { stringValue: 'A' } } } }, { missing: `${ROOT}/hosts/z` }, { found: { name: `${ROOT}/hosts/b`, fields: { n: { stringValue: 'B' } } } },
    ]))
    expect(calls[0].body.documents).toEqual([`${ROOT}/hosts/b`, `${ROOT}/hosts/a`, `${ROOT}/hosts/z`])
    expect(result.data.rows.map((r: any) => r._id)).toEqual(['b', 'a'])
    expect(result.data.missing).toEqual(['hosts/z'])
  })

  it('Count / Sum / Average returns each alias as a number', async () => {
    const { result, calls } = await run('fs_aggregate', { collection: 'bookings', where: { status: 'confirmed' }, aggregations: 'count,sum(amount)' }, () => json([{ result: { aggregateFields: { count: { integerValue: '7' }, sum_amount: { doubleValue: 99.5 } } } }]))
    expect(calls[0].url).toBe(`${FS}:runAggregationQuery`)
    expect(result.data).toMatchObject({ count: 7, sum_amount: 99.5 })
  })

  it('Add Document generates a 20-character id and requires it to be new', async () => {
    const { result, calls } = await run('fs_add', { collection_path: 'support_tickets', data: { subject: 'Help' } }, () => json({ writeResults: [{ updateTime: 'u' }], commitTime: 'c' }))
    const name: string = calls[0].body.writes[0].update.name
    expect(name).toMatch(new RegExp(`^${ROOT.replace(/[()]/g, '\\$&')}/support_tickets/[A-Za-z0-9]{20}$`))
    expect(calls[0].body.writes[0].currentDocument).toEqual({ exists: false })
    expect(result.data.id).toHaveLength(20)
  })

  it('Documents Changed Since queries the timestamp field after since and returns next_since', async () => {
    const { result, calls } = await run('fs_changes_since', { collection: 'bookings', lookback_minutes: 10 }, () => json([
      { document: { name: `${ROOT}/bookings/b1`, fields: { updatedAt: { timestampValue: '2026-12-02T10:55:00Z' } } } },
    ]), { now: new Date('2026-12-02T11:00:00Z') })
    const f = calls[0].body.structuredQuery.where
    expect(f).toEqual({ fieldFilter: { field: { fieldPath: 'updatedAt' }, op: 'GREATER_THAN', value: { timestampValue: '2026-12-02T10:50:00.000Z' } } })
    expect(result.data).toMatchObject({ changed: true, since: '2026-12-02T10:50:00.000Z', next_since: '2026-12-02T10:55:00Z', count: 1 })
  })

  it('the original REST templates still render against the documents URL', async () => {
    const t = FIREBASE_REFERENCE_TEMPLATES.find((x) => x.key === 'get_document')!
    const m = mockFetch(() => json({ name: 'n' }))
    const res = await executeFirebaseReference({ integrationConfig: integration(), reqConfig: {}, method: 'GET', rawPathTemplate: t.pathTemplate, rawBodyTemplate: '', values: { document_path: 'users/alice', field_mask: '' }, queryParams: {}, timeout: 30_000, tenantId: 't', fetchImpl: m.fetchImpl })
    expect(res.status).toBe(200)
    expect(m.calls[0].url).toBe(`${FS}/users/alice`)
  })

  it('a read-only connector refuses changes, REST writes included, and runs reads', async () => {
    const ro = { access_mode: 'read_only' }
    const write = await run('fs_set', { document_path: 'a/b', data: { x: 1 } }, () => json({}), { config: ro })
    expect(write.result.status).toBe(403)
    expect(write.result.error_message).toMatch(/READ_ONLY_CONNECTOR/)
    expect(write.calls).toHaveLength(0)
    const read = await run('fs_get', { document_path: 'a/b' }, () => json({ name: `${ROOT}/a/b`, fields: {} }), { config: ro })
    expect(read.result.status).toBe(200)
    const m = mockFetch(() => json({}))
    const rest = await executeFirebaseReference({ integrationConfig: integration(ro), reqConfig: {}, method: 'DELETE', rawPathTemplate: '/{{document_path}}', rawBodyTemplate: '', values: { document_path: 'a/b' }, queryParams: {}, timeout: 30_000, tenantId: 't', fetchImpl: m.fetchImpl })
    expect(rest.status).toBe(403)
  })
})

// ─── Auth ────────────────────────────────────────────────────────────────

describe('Authentication actions', () => {
  it('looks up a user by email and returns a plain user with claims', async () => {
    const { result, calls } = await run('auth_get_user', { email: 'ada@example.com' }, () => json({ users: [{ localId: 'u1', email: 'ada@example.com', customAttributes: '{"admin":true}', createdAt: '1700000000000', providerUserInfo: [{ providerId: 'google.com' }] }] }))
    expect(calls[0].url).toBe('https://identitytoolkit.googleapis.com/v1/projects/demo-fb/accounts:lookup')
    expect(calls[0].body).toEqual({ email: ['ada@example.com'] })
    expect(result.data).toMatchObject({ found: true, uid: 'u1', custom_claims: { admin: true }, providers: ['google.com'], created_at: '2023-11-14T22:13:20.000Z' })
  })

  it('sets merged custom claims, disables, revokes and deletes', async () => {
    const claims = await run('auth_set_claims', { uid: 'u1', custom_claims: { role: 'host', old: null }, merge: true }, (c) => c.url.endsWith(':lookup') ? json({ users: [{ localId: 'u1', customAttributes: '{"admin":true,"old":1}' }] }) : json({ localId: 'u1' }))
    expect(claims.calls[1].body).toEqual({ localId: 'u1', customAttributes: '{"admin":true,"role":"host"}' })
    const disable = await run('auth_disable_user', { uid: 'u1' }, () => json({ users: [{ localId: 'u1', disabled: true }] }))
    expect(disable.calls[0].body).toEqual({ localId: 'u1', disableUser: true })
    const revoke = await run('auth_revoke_tokens', { uid: 'u1' }, () => json({}), { now: new Date('2026-12-02T00:00:00Z') })
    expect(revoke.calls[0].body).toEqual({ localId: 'u1', validSince: String(Date.parse('2026-12-02T00:00:00Z') / 1000) })
    const del = await run('auth_delete_user', { uid: 'u1' }, () => json({}))
    expect(del.calls[0].url).toMatch(/accounts:delete$/)
    await expect(run('auth_set_claims', { uid: 'u1', custom_claims: { sub: 'x' } }, () => json({}))).resolves.toMatchObject({ result: { status: 400 } })
  })

  it('a password reset link is returned and masked for the call log', async () => {
    const { result, calls } = await run('auth_email_link', { email: 'ada@example.com', link_type: 'password_reset' }, () => json({ oobLink: 'https://demo-fb.firebaseapp.com/__/auth/action?oobCode=SECRET', email: 'ada@example.com' }))
    expect(calls[0].body).toMatchObject({ requestType: 'PASSWORD_RESET', returnOobLink: true })
    expect(result.data.link).toContain('oobCode=SECRET')
    expect(JSON.stringify(result.responseBodyForLog ?? {})).not.toContain('SECRET')
  })

  it('custom tokens are RS256 JWTs for Identity Toolkit, and ID tokens verify', async () => {
    const token = createCustomToken(SA, 'admin-uid', { role: 'admin' }, 1_800_000_000)
    const [h, p, sig] = token.split('.')
    const verifier = createVerify('RSA-SHA256')
    verifier.update(`${h}.${p}`)
    expect(verifier.verify(createPublicKey(PUBLIC_PEM), Buffer.from(sig, 'base64url'))).toBe(true)
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toMatchObject({ iss: 'fb-bot@demo-fb.iam.gserviceaccount.com', uid: 'admin-uid', aud: 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit', exp: 1_800_003_600, claims: { role: 'admin' } })

    const now = 1_800_000_000
    const sign = (payload: any, kid = 'k1') => {
      const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid })).toString('base64url')
      const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
      const s = createSign('RSA-SHA256'); s.update(`${head}.${body}`)
      return `${head}.${body}.${s.sign(PRIVATE_PEM).toString('base64url')}`
    }
    const good = { iss: 'https://securetoken.google.com/demo-fb', aud: 'demo-fb', sub: 'u1', iat: now - 10, exp: now + 3000, auth_time: now - 10, email: 'ada@example.com', admin: true }
    const certs = mockFetch(() => json({ k1: PUBLIC_PEM }, 200, { 'cache-control': 'max-age=3600' }))
    const ok = await verifyFirebaseIdToken(sign(good), 'demo-fb', { fetchImpl: certs.fetchImpl, nowSec: now })
    expect(ok).toMatchObject({ uid: 'u1', email: 'ada@example.com' })
    await expect(verifyFirebaseIdToken(sign({ ...good, aud: 'other' }), 'demo-fb', { fetchImpl: certs.fetchImpl, nowSec: now })).rejects.toThrow(/issued for project "other"/)
    await expect(verifyFirebaseIdToken(sign({ ...good, exp: now - 1000 }), 'demo-fb', { fetchImpl: certs.fetchImpl, nowSec: now })).rejects.toThrow(/expired/)
    await expect(verifyFirebaseIdToken(sign(good, 'k2'), 'demo-fb', { fetchImpl: certs.fetchImpl, nowSec: now })).rejects.toThrow(/unknown key/)
    const tampered = sign(good).split('.'); tampered[1] = Buffer.from(JSON.stringify({ ...good, sub: 'evil' })).toString('base64url')
    await expect(verifyFirebaseIdToken(tampered.join('.'), 'demo-fb', { fetchImpl: certs.fetchImpl, nowSec: now })).rejects.toThrow(/signature/)
  })
})

// ─── Storage ─────────────────────────────────────────────────────────────

describe('Cloud Storage actions', () => {
  it('V4 signed URLs are deterministic and verify with the key', () => {
    const a = signStorageUrl({ bucket: 'demo-fb.firebasestorage.app', object: 'users/a b/photo (1).png', clientEmail: 'fb-bot@demo-fb.iam.gserviceaccount.com', privateKey: PRIVATE_PEM, expiresInSeconds: 600, now: new Date('2026-12-02T03:04:05Z') })
    const b = signStorageUrl({ bucket: 'demo-fb.firebasestorage.app', object: 'users/a b/photo (1).png', clientEmail: 'fb-bot@demo-fb.iam.gserviceaccount.com', privateKey: PRIVATE_PEM, expiresInSeconds: 600, now: new Date('2026-12-02T03:04:05Z') })
    expect(a.url).toBe(b.url)
    expect(a.url.startsWith('https://storage.googleapis.com/demo-fb.firebasestorage.app/users/a%20b/photo%20%281%29.png?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=fb-bot%40demo-fb.iam.gserviceaccount.com%2F20261202%2Fauto%2Fstorage%2Fgoog4_request&X-Goog-Date=20261202T030405Z&X-Goog-Expires=600&X-Goog-SignedHeaders=host&X-Goog-Signature=')).toBe(true)
    expect(a.canonical_request.split('\n')).toEqual(['GET', '/demo-fb.firebasestorage.app/users/a%20b/photo%20%281%29.png', a.url.split('?')[1].replace(/&X-Goog-Signature=.*$/, ''), 'host:storage.googleapis.com', '', 'host', 'UNSIGNED-PAYLOAD'])
    const sig = /X-Goog-Signature=([0-9a-f]+)$/.exec(a.url)![1]
    const v = createVerify('RSA-SHA256'); v.update(a.string_to_sign)
    expect(v.verify(createPublicKey(PUBLIC_PEM), Buffer.from(sig, 'hex'))).toBe(true)
    expect(a.expires_at).toBe('2026-12-02T03:14:05.000Z')
    expect(() => signStorageUrl({ bucket: 'b', object: 'o', clientEmail: 'e', privateKey: PRIVATE_PEM, expiresInSeconds: 700_000 })).toThrow(/7 days/)
  })

  it('uploads a workflow file as multipart with metadata and a download token', async () => {
    const files = { load: vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]), contentType: 'application/pdf', name: 'r.pdf' })) }
    const { result, calls } = await run('st_upload', { object_path: 'reports/r.pdf', file: { url: 'storage://x' }, metadata: { by: 'ut' }, create_download_url: true }, () => json({ name: 'reports/r.pdf', bucket: 'demo-fb.firebasestorage.app', size: '3', contentType: 'application/pdf' }), { files })
    expect(calls[0].url).toBe('https://storage.googleapis.com/upload/storage/v1/b/demo-fb.firebasestorage.app/o?uploadType=multipart')
    expect(calls[0].headers['content-type']).toMatch(/^multipart\/related; boundary=/)
    const text = Buffer.from(calls[0].body as Uint8Array).toString('latin1')
    expect(text).toContain('"name":"reports/r.pdf","contentType":"application/pdf","metadata":{"by":"ut","firebaseStorageDownloadTokens":"')
    expect(result.data).toMatchObject({ name: 'reports/r.pdf', size: 3 })
    expect(result.data.download_url).toMatch(/^https:\/\/firebasestorage\.googleapis\.com\/v0\/b\/demo-fb\.firebasestorage\.app\/o\/reports%2Fr\.pdf\?alt=media&token=/)
  })

  it('downloads to a workflow file; a missing default bucket says to set the appspot one', async () => {
    const store = vi.fn(async (bytes: Uint8Array, name: string, type: string) => ({ _file: true, name, size: bytes.byteLength, content_type: type }))
    const { result, calls } = await run('st_download', { object_path: 'a/b.png' }, () => new Response(new Uint8Array([9, 9]), { status: 200, headers: { 'content-type': 'image/png' } }), { files: { store } })
    expect(calls[0].url).toBe('https://storage.googleapis.com/storage/v1/b/demo-fb.firebasestorage.app/o/a%2Fb.png?alt=media')
    expect(result.data.file).toEqual({ _file: true, name: 'b.png', size: 2, content_type: 'image/png' })
    const missing = await run('st_list', { prefix: 'a/' }, () => json({ error: { code: 404, message: 'The specified bucket does not exist.' } }, 404))
    expect(missing.result.error_message).toMatch(/appspot\.com/)
  })
})

// ─── Realtime Database ───────────────────────────────────────────────────

describe('Realtime Database actions', () => {
  it('builds REST queries with JSON-encoded values and refuses bad keys', () => {
    expect(rtdbQuery({ order_by: 'createdAt', start_at: '2026', limit_to_last: 5 }).toString()).toBe('orderBy=%22createdAt%22&startAt=2026&limitToLast=5')
    expect(rtdbQuery({ order_by: '$key', equal_to: 'abc' }).toString()).toBe('orderBy=%22%24key%22&equalTo=%22abc%22')
    expect(() => rtdbQuery({ limit_to_first: 3 })).toThrow(/need order_by/)
    expect(rtdbPath('/rooms/a b/')).toBe('rooms/a%20b')
    expect(() => rtdbPath('rooms/a.b')).toThrow(/keys cannot have/)
  })

  it('reads with the token on the database host and pushes', async () => {
    const read = await run('rtdb_query', { path: 'messages', order_by: 'ts', limit_to_last: 2 }, () => json({ m1: { text: 'a' }, m2: { text: 'b' } }))
    expect(read.calls[0].url).toBe('https://demo-fb-default-rtdb.firebaseio.com/messages.json?orderBy=%22ts%22&limitToLast=2')
    expect(read.calls[0].headers.authorization).toBe('Bearer ya29.fake-firebase-token')
    expect(read.result.data.rows).toEqual([{ _key: 'm1', text: 'a' }, { _key: 'm2', text: 'b' }])
    const push = await run('rtdb_push', { path: 'messages', value: { text: 'c' } }, () => json({ name: '-Nabc' }))
    expect(push.result.data).toEqual({ key: '-Nabc', path: 'messages/-Nabc' })
    const denied = await run('rtdb_get', { path: 'x' }, () => json({ error: 'Permission denied' }, 401))
    expect(denied.result.error_message).toMatch(/roles\/firebasedatabase\.admin/)
    const root = await run('rtdb_set', { path: '', value: 1 }, () => json({}))
    expect(root.result.status).toBe(400)
    expect(jwt.calls.at(-1)?.scopes).toEqual(expect.arrayContaining(['https://www.googleapis.com/auth/firebase.database', 'https://www.googleapis.com/auth/userinfo.email']))
  })
})

// ─── Messaging ───────────────────────────────────────────────────────────

describe('Cloud Messaging', () => {
  it('builds v1 messages with string data and one target', () => {
    expect(buildFcmMessage({ topic: '/topics/promo', title: 'Hi', body: 'There', data: { n: 2, ok: true, o: { a: 1 } }, apns_json: { payload: { aps: { badge: 1 } } } })).toEqual({
      topic: 'promo', notification: { title: 'Hi', body: 'There' }, data: { n: '2', ok: 'true', o: '{"a":1}' }, apns: { payload: { aps: { badge: 1 } } },
    })
    expect(() => buildFcmMessage({ token: 't', topic: 'x', title: 'a' })).toThrow(/exactly one/)
    expect(() => buildFcmMessage({ token: 't' })).toThrow(/empty/)
    expect(() => stringData({ from: 'x' })).toThrow(/reserved/)
  })

  it('dry-run send and many-device send with unregistered tokens', async () => {
    const one = await run('fcm_send', { token: 'tok', title: 'x', dry_run: true }, () => json({ name: 'projects/demo-fb/messages/1' }))
    expect(one.calls[0].url).toBe('https://fcm.googleapis.com/v1/projects/demo-fb/messages:send')
    expect(one.calls[0].body).toEqual({ message: { token: 'tok', notification: { title: 'x' } }, validate_only: true })
    const many = await run('fcm_send_each', { tokens: ['a', 'b', 'c'], body: 'x' }, (c) => c.body.message.token === 'b' ? json({ error: { code: 404, status: 'NOT_FOUND', message: 'Requested entity was not found.', details: [{ errorCode: 'UNREGISTERED' }] } }, 404) : json({ name: `m-${c.body.message.token}` }))
    expect(many.result.data).toMatchObject({ success_count: 2, failure_count: 1, unregistered_tokens: ['b'] })
    const sub = await run('fcm_subscribe', { topic: 'promo', tokens: 'a,b' }, () => json({ results: [{}, { error: 'INVALID_ARGUMENT' }] }))
    expect(sub.calls[0].url).toBe('https://iid.googleapis.com/iid/v1:batchAdd')
    expect(sub.calls[0].headers.access_token_auth).toBe('true')
    expect(sub.calls[0].body).toEqual({ to: '/topics/promo', registration_tokens: ['a', 'b'] })
    expect(sub.result.data).toMatchObject({ success_count: 1, failure_count: 1 })
  })
})

// ─── Functions ───────────────────────────────────────────────────────────

describe('Cloud Functions', () => {
  it('calls a callable as the connector\'s uid: custom token → ID token (cached) → {data} → result', async () => {
    const respond = (c: Call) => {
      if (c.url.includes('signInWithCustomToken')) return json({ idToken: 'user-id-token', expiresIn: '3600' })
      return json({ result: { codes: [{ code: 'SPRING' }], total: { '@type': 'type.googleapis.com/google.protobuf.Int64Value', value: '12' } } })
    }
    const cfg = { config: { web_api_key: 'AIzaFAKE', default_function_uid: 'admin-uid' } }
    const { result, calls } = await run('fn_call', { function_name: 'adminListPromoCodes', data: { active: true } }, respond, cfg)
    expect(calls[0].url).toBe('https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=AIzaFAKE')
    expect(JSON.parse(Buffer.from(calls[0].body.token.split('.')[1], 'base64url').toString()).uid).toBe('admin-uid')
    expect(calls[1].url).toBe('https://us-central1-demo-fb.cloudfunctions.net/adminListPromoCodes')
    expect(calls[1].headers.authorization).toBe('Bearer user-id-token')
    expect(calls[1].body).toEqual({ data: { active: true } })
    expect(result.data).toEqual({ ok: true, result: { codes: [{ code: 'SPRING' }], total: 12 }, auth: 'user', as_uid: 'admin-uid', as_user: 'fixed' })
    const again = await run('fn_call', { function_name: 'adminListPromoCodes' }, respond, cfg)
    expect(again.calls.map((c) => c.url)).toEqual(['https://us-central1-demo-fb.cloudfunctions.net/adminListPromoCodes'])
    expect(again.calls[0].body).toEqual({ data: null })
  })

  it('surfaces HttpsError status / details, or returns them as a result to branch on', async () => {
    const err = () => json({ error: { status: 'FAILED_PRECONDITION', message: 'Class is full', details: { code: 'over_capacity' } } }, 400)
    const failed = await run('fn_call', { url: 'https://europe-west1-demo-fb.cloudfunctions.net/book', auth: 'none' }, err)
    expect(failed.result.status).toBe(400)
    expect(failed.result.data).toMatchObject({ ok: false, error_status: 'FAILED_PRECONDITION', error_code: 'over_capacity', error_text: 'Class is full' })
    expect(failed.result.error_message).toMatch(/^FAILED_PRECONDITION \(HTTP 400\): Class is full/)
    const branch = await run('fn_call', { function_name: 'book', auth: 'none', errors_as_result: true }, err)
    expect(branch.result.status).toBe(200)
    expect(branch.result.data).toMatchObject({ ok: false, error_code: 'over_capacity' })
    expect(decodeCallable({ a: [{ '@type': 'type.googleapis.com/google.protobuf.UInt64Value', value: '99999999999999999999' }] })).toEqual({ a: ['99999999999999999999'] })
  })

  it('service_account sends an OIDC token for the function URL; tokens never go to other hosts', async () => {
    const { calls } = await run('fn_http', { url: 'https://report-abc-uc.a.run.app', path: 'v1/run', method: 'GET', auth: 'service_account', query_json: { day: '2026-12-01' } }, () => json({ ok: 1 }))
    expect(jwt.idTokens).toEqual(['https://report-abc-uc.a.run.app/'])
    expect(calls[0].url).toBe('https://report-abc-uc.a.run.app/v1/run?day=2026-12-01')
    expect(calls[0].headers.authorization).toMatch(/^Bearer eyJ/)
    const evil = await run('fn_call', { url: 'https://evil.example.com/fn', auth: 'service_account' }, () => json({}))
    expect(evil.result.status).toBe(400)
    expect(evil.result.error_message).toMatch(/URL_NOT_ALLOWED/)
    expect(evil.calls).toHaveLength(0)
    const noKey = await run('fn_call', { function_name: 'x', as_uid: 'u1' }, () => json({}))
    expect(noKey.result.error_message).toMatch(/Web API key/)
  })

  it('a callable that wants a user, called with no identity configured, names the missing Act as uid', async () => {
    const unauth = () => json({ error: { status: 'UNAUTHENTICATED', message: 'Sign in required.' } }, 401)
    const none = await run('fn_call', { function_name: 'adminLedger' }, unauth)
    expect(none.result.status).toBe(401)
    expect(none.result.error_message).toMatch(/no Act as uid is configured on the connector.*default_function_uid.*web_api_key.*as_uid/)
    // Explicit auth "none": the general hint, not the configuration one.
    const explicit = await run('fn_call', { function_name: 'adminLedger', auth: 'none' }, unauth)
    expect(explicit.result.error_message).toMatch(/call it with auth "user" and as_uid/)
    // Explicit auth "user" without a uid fails before any call.
    const user = await run('fn_call', { function_name: 'adminLedger', auth: 'user' }, unauth)
    expect(user.calls).toHaveLength(0)
    expect(user.result.error_message).toMatch(/needs the Firebase uid/)
  })
})

// ─── Remote Config ───────────────────────────────────────────────────────

describe('Remote Config', () => {
  it('sets one parameter with the etag and retries once on a concurrent publish', async () => {
    let puts = 0
    const { result, calls } = await run('rc_set_parameter', { key: 'maintenance_mode', value: 'true', value_type: 'boolean' }, (c) => {
      if (c.method === 'GET') return json({ parameters: { maintenance_mode: { defaultValue: { value: 'false' } } }, version: { versionNumber: '3' } }, 200, { etag: `etag-${puts}` })
      puts++
      return puts === 1 ? json({ error: { code: 412, message: 'etag mismatch' } }, 412) : json({ version: { versionNumber: '4' } }, 200, { etag: 'etag-new' })
    })
    expect(calls.filter((c) => c.method === 'PUT').map((c) => c.headers['if-match'])).toEqual(['etag-0', 'etag-1'])
    expect(calls[1].body.parameters.maintenance_mode).toEqual({ defaultValue: { value: 'true' }, valueType: 'BOOLEAN' })
    expect(calls[1].body.version).toBeUndefined()
    expect(result.data).toMatchObject({ key: 'maintenance_mode', before: 'false', after: 'true', etag: 'etag-new' })
  })
})

// ─── Change triggers ─────────────────────────────────────────────────────

describe('change-trigger webhooks', () => {
  const SECRET = 'whsec-fake-0123456789'
  const INTEGRATION = '11111111-1111-4111-8111-111111111111'
  const TENANT = '00000000-0000-4000-8000-000000000001'

  function fakeDb(opts: { secret?: string; mode?: string; header?: string; workflowActive?: boolean } = {}) {
    const updates: any[] = []
    const db: any = {
      from(table: string) {
        const q: any = {
          select: () => q, eq: () => q,
          update: (v: any) => { updates.push(v); return { eq: () => Promise.resolve({}) } },
          maybeSingle: async () => table === 'integrations'
            ? { data: { id: INTEGRATION, tenant_id: TENANT, type: 'firebase', is_active: true, config: { auth_config: { webhook_secret: opts.secret ?? SECRET, webhook_signature_mode: opts.mode, webhook_signature_header: opts.header } } } }
            : { data: { id: 'wh1', tenant_id: TENANT, payload_mapping: [{ incoming_field: 'after.status', variable_name: 'status' }], receive_count: 0, workflow: { id: 'wf1', is_active: opts.workflowActive ?? true, trigger_type: 'webhook_received', published_version_id: 'v1' } } },
        }
        return q
      },
    }
    return { db, updates }
  }

  function deps(db: any) {
    const claimed = new Set<string>()
    const enqueued: any[] = []
    return {
      enqueued,
      deps: {
        db, nowSec: () => 1_800_000_000,
        store: { claim: async (k: string) => (claimed.has(k) ? false : (claimed.add(k), true)), release: async (k: string) => { claimed.delete(k) } },
        enqueue: async (a: any) => { enqueued.push(a); return { jobId: 'job-1' } },
      },
    }
  }

  const payload = { id: 'evt-1', type: 'google.cloud.firestore.document.v1.written', source: 'firestore', document: 'bookings/b1', before: { status: 'pending', n: 1 }, after: { status: 'confirmed', n: 1 }, params: { bookingId: 'b1' } }
  const signed = (body: string, ts = '1800000000', secret = SECRET) => new Headers({ 'x-usertasks-timestamp': ts, 'x-usertasks-signature': firebaseWebhookSignature(body, ts, secret), 'x-usertasks-event-id': 'evt-1' })

  it('verifies the HMAC of timestamp.body in constant time with a 5 minute window', () => {
    const body = new TextEncoder().encode('{"a":1}')
    const sig = firebaseWebhookSignature(body, '1800000000', SECRET)
    expect(sig).toBe(`sha256=${createHmac('sha256', SECRET).update('1800000000.{"a":1}').digest('hex')}`)
    expect(verifyFirebaseWebhook(body, { signature: sig, timestamp: '1800000000' }, SECRET, 1_800_000_100)).toEqual({ ok: true })
    expect(verifyFirebaseWebhook(body, { signature: sig, timestamp: '1800000000' }, SECRET, 1_800_000_301)).toMatchObject({ ok: false, reason: expect.stringMatching(/5 minute/) })
    expect(verifyFirebaseWebhook(body, { signature: sig, timestamp: '1800000000' }, 'other', 1_800_000_000).ok).toBe(false)
    expect(verifyBodySignature(body, `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`, SECRET)).toBe(true)
    expect(eventKind({ before: null, after: {} })).toBe('created')
    expect(changedFields({ a: 1, b: 2 }, { a: 1, b: 3, c: 1 })).toEqual(['b', 'c'])
  })

  it('queues the workflow once with firebase_* variables and mappings; duplicates are acknowledged', async () => {
    const { db, updates } = fakeDb()
    const d = deps(db)
    const body = JSON.stringify(payload)
    const req = { integrationId: INTEGRATION, hook: 'booking-changed', events: 'updated', headers: signed(body), rawBody: new TextEncoder().encode(body) }
    const first = await handleFirebaseWebhook(req, d.deps as any)
    expect(first).toMatchObject({ status: 202, body: { queued: true, event: 'updated', event_id: 'evt-1' } })
    expect(d.enqueued[0]).toMatchObject({ workflowId: 'wf1', tenantId: TENANT })
    expect(d.enqueued[0].triggerData).toMatchObject({ firebase_event: 'updated', firebase_path: 'bookings/b1', firebase_document_id: 'b1', firebase_collection: 'bookings', changed_fields: ['status'], data: { status: 'confirmed', n: 1 }, status: 'confirmed', params: { bookingId: 'b1' }, _version_id: 'v1' })
    expect(updates[0]).toMatchObject({ receive_count: 1 })
    expect(await handleFirebaseWebhook(req, d.deps as any)).toMatchObject({ status: 200, body: { duplicate: true } })
    expect(d.enqueued).toHaveLength(1)
  })

  it('refuses bad signatures, filters events, and needs a secret', async () => {
    const body = JSON.stringify(payload)
    const raw = new TextEncoder().encode(body)
    const bad = await handleFirebaseWebhook({ integrationId: INTEGRATION, hook: 'h', events: null, headers: signed(body, '1800000000', 'wrong'), rawBody: raw }, deps(fakeDb().db).deps as any)
    expect(bad.status).toBe(401)
    const filtered = await handleFirebaseWebhook({ integrationId: INTEGRATION, hook: 'h', events: 'created,deleted', headers: signed(body), rawBody: raw }, deps(fakeDb().db).deps as any)
    expect(filtered.body).toMatchObject({ ignored: true })
    const noSecret = await handleFirebaseWebhook({ integrationId: INTEGRATION, hook: 'h', events: null, headers: signed(body), rawBody: raw }, deps(fakeDb({ secret: '' }).db).deps as any)
    expect(noSecret.status).toBe(409)
    expect((await handleFirebaseWebhook({ integrationId: 'nope', hook: 'h', events: null, headers: signed(body), rawBody: raw }, deps(fakeDb().db).deps as any)).status).toBe(404)
  })

  it('body-signature mode serves another backend\'s signed webhooks (custom header, body hash as event id)', async () => {
    const body = JSON.stringify({ event: 'booking.cancelled', bookingId: 'b9' })
    const raw = new TextEncoder().encode(body)
    const headers = new Headers({ 'x-acme-signature': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}` })
    const d = deps(fakeDb({ mode: 'body', header: 'X-Acme-Signature' }).db)
    const res = await handleFirebaseWebhook({ integrationId: INTEGRATION, hook: 'h', events: null, headers, rawBody: raw }, d.deps as any)
    expect(res.status).toBe(202)
    expect(String(res.body.event_id)).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(d.enqueued[0].triggerData).toMatchObject({ event: 'booking.cancelled', bookingId: 'b9' })
  })

  it('body-signature mode keeps an envelope\'s own data ({ id, type, createdAt, data })', async () => {
    const envelope = { id: 'evt-acme-1', type: 'ticket.created', createdAt: '2026-12-01T10:00:00Z', data: { ticketId: 't1', subject: 'Help', body: '<p>Hi</p>' } }
    const body = JSON.stringify(envelope)
    const raw = new TextEncoder().encode(body)
    const headers = new Headers({ 'x-acme-signature': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}` })
    const d = deps(fakeDb({ mode: 'body', header: 'X-Acme-Signature' }).db)
    const res = await handleFirebaseWebhook({ integrationId: INTEGRATION, hook: 'h', events: null, headers, rawBody: raw }, d.deps as any)
    expect(res.status).toBe(202)
    expect(res.body.event_id).toBe('evt-acme-1')
    expect(d.enqueued[0].triggerData).toMatchObject({ data: envelope.data, firebase_type: 'ticket.created', createdAt: '2026-12-01T10:00:00Z', before: null, after: null })
    // A plain payload with no data at all: data is null, not undefined.
    const plainBody = JSON.stringify({ event: 'ping2' })
    const plainRaw = new TextEncoder().encode(plainBody)
    const d2 = deps(fakeDb({ mode: 'body', header: 'X-Acme-Signature' }).db)
    await handleFirebaseWebhook({ integrationId: INTEGRATION, hook: 'h', events: null, headers: new Headers({ 'x-acme-signature': `sha256=${createHmac('sha256', SECRET).update(plainRaw).digest('hex')}` }), rawBody: plainRaw }, d2.deps as any)
    expect(d2.enqueued[0].triggerData.data).toBeNull()
  })

  it('signature header: X-UserTasks-Signature by default; a configured header name (any case) is honoured as stored', async () => {
    const body = JSON.stringify({ event: 'ping', id: 'evt-hdr-1' })
    const raw = new TextEncoder().encode(body)
    const sig = `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`
    const call = (headers: Headers, header?: string) =>
      handleFirebaseWebhook({ integrationId: INTEGRATION, hook: 'h', events: null, headers, rawBody: raw }, deps(fakeDb({ mode: 'body', header }).db).deps as any)
    // No header configured: the documented default.
    expect((await call(new Headers({ 'X-UserTasks-Signature': sig }))).status).toBe(202)
    // A header name saved on an existing connector keeps working, whatever its spelling.
    expect((await call(new Headers({ 'x-acme-signature': sig }), 'X-Acme-Signature')).status).toBe(202)
    expect((await call(new Headers({ 'X-ACME-SIGNATURE': sig }), ' x-acme-signature ')).status).toBe(202)
    // Only the configured header counts: the default doesn't stand in for it, nor it for the default.
    const wrong = await call(new Headers({ 'X-UserTasks-Signature': sig }), 'X-Acme-Signature')
    expect(wrong.status).toBe(401)
    expect(wrong.body.error).toBe('Invalid or missing x-acme-signature')
    expect((await call(new Headers({ 'X-Acme-Signature': sig }))).status).toBe(401)
    // Timestamp mode reads the configured header too.
    const ts = '1800000000'
    const tsHeaders = new Headers({ 'x-usertasks-timestamp': ts, 'X-Acme-Signature': firebaseWebhookSignature(body, ts, SECRET), 'x-usertasks-event-id': 'evt-hdr-2' })
    expect((await handleFirebaseWebhook({ integrationId: INTEGRATION, hook: 'h', events: null, headers: tsHeaders, rawBody: raw }, deps(fakeDb({ header: 'X-Acme-Signature' }).db).deps as any)).status).toBe(202)
  })

  it('Get Change Trigger Setup returns the URL and a deployable signed 2nd gen function', async () => {
    const { result } = await run('trigger_setup', { hook: 'booking-changed', path: 'bookings/{bookingId}', events: 'created,updated' }, () => json({}), { credentials: { webhook_secret: SECRET } })
    expect(result.data.webhook_url).toBe(`https://ut.example.com/api/webhooks/firebase/${INTEGRATION}?hook=booking-changed&events=created,updated`)
    expect(result.data.secret_configured).toBe(true)
    const code: string = result.data.function_code
    expect(code).toContain("onDocumentWritten({ document: \"bookings/{bookingId}\", region: \"us-central1\", secrets: [USERTASKS_WEBHOOK_SECRET], retry: true }")
    expect(code).toContain('exports.usertasksBookings')
    expect(code).toContain("createHmac('sha256', USERTASKS_WEBHOOK_SECRET.value()).update(timestamp + '.' + body)")
    expect(firebaseTriggerSnippet({ webhookUrl: 'u', source: 'database', path: 'rooms/{id}' })).toContain('onValueWritten({ ref: "/rooms/{id}"')
  })
})

// ─── Connection test ─────────────────────────────────────────────────────

describe('connection test', () => {
  const allOk = (c: Call) => {
    if (c.url.includes(':listCollectionIds')) return json({ collectionIds: ['users'] })
    if (c.url.includes('accounts:batchGet')) return json({ users: [] })
    if (c.url.includes('/storage/v1/b/')) return json({ items: [] })
    if (c.url.includes('firebaseio.com')) return json(null)
    if (c.url.includes('messages:send')) return json({ name: 'projects/demo-fb/messages/fake' })
    return json({})
  }

  it('passes every step and dry-runs FCM', async () => {
    const m = mockFetch(allOk)
    const res = await probeFirebase(integration(), { fetchImpl: m.fetchImpl })
    expect(res.ok).toBe(true)
    expect(res.steps.map((s) => [s.step, s.status])).toEqual([['Service account token', 'ok'], ['Firestore', 'ok'], ['Authentication', 'ok'], ['Cloud Storage', 'ok'], ['Realtime Database', 'ok'], ['Cloud Messaging', 'ok']])
    expect(m.calls.find((c) => c.url.includes('messages:send'))?.body).toMatchObject({ validate_only: true })
  })

  it('names the failing step and the role to grant', async () => {
    const denied = (c: Call) => (c.url.includes('identitytoolkit') ? json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'Caller does not have permission' } }, 403) : allOk(c))
    const res = await probeFirebase(integration(), { fetchImpl: mockFetch(denied).fetchImpl })
    expect(res.ok).toBe(false)
    expect(res.message).toMatch(/^Step 3 \(Authentication\) failed: The service account is missing roles\/firebaseauth\.admin/)
    expect(res.message).toMatch(/Passed: Service account token, Firestore\./)
    const ro = await probeFirebase(integration({ access_mode: 'read_only' }), { fetchImpl: mockFetch(denied).fetchImpl })
    expect(ro.message).toMatch(/roles\/firebaseauth\.viewer/)
    clearMintedTokenCache()
    jwt.fail = 'Invalid JWT Signature.'
    const badKey = await probeFirebase(integration(), { fetchImpl: mockFetch(allOk).fetchImpl })
    expect(badKey.message).toMatch(/^Step 1 \(Service account token\) failed: Google rejected the service account key/)
  })

  it('finds the appspot bucket, skips an absent default RTDB, and a read-only connector skips FCM', async () => {
    const respond = (c: Call) => {
      if (c.url.includes('/b/demo-fb.firebasestorage.app/')) return json({ error: { code: 404, message: 'The specified bucket does not exist.' } }, 404)
      if (c.url.includes('firebaseio.com')) return json({ error: 'Firebase error. Please ensure that you have the URL of your Firebase Realtime Database instance configured correctly.' }, 404)
      return allOk(c)
    }
    const res = await probeFirebase(integration(), { fetchImpl: mockFetch(respond).fetchImpl })
    expect(res.message).toMatch(/Step 4 \(Cloud Storage\) failed: The bucket is demo-fb\.appspot\.com/)
    const noStorage = await probeFirebase(integration({ services: 'firestore, rtdb, fcm' }, {}), { fetchImpl: mockFetch(respond).fetchImpl })
    expect(noStorage.ok).toBe(true)
    expect(noStorage.message).toMatch(/Realtime Database skipped: No Realtime Database/)
    const ro = await probeFirebase(integration({ access_mode: 'read_only', services: 'firestore,fcm' }), { fetchImpl: mockFetch(allOk).fetchImpl })
    expect(ro.steps.find((s) => s.step === 'Cloud Messaging')).toMatchObject({ status: 'skipped' })
  })
})

describe('through the reference executor', () => {
  it('a generated reference dispatches to the firebase executor with plain JSON out', async () => {
    const { runConnectorTemplate } = await import('./helpers/connector-contract')
    const { call, result } = await runConnectorTemplate({
      connector: 'firebase', template: 'read_document', credentials: { service_account_json: SA }, config: { project_id: 'demo-fb', database_id: '(default)' },
      inputs: { document_path: 'users/alice' },
      respond: () => Response.json({ name: `${ROOT}/users/alice`, fields: { fullName: { stringValue: 'Ada' } } }),
    })
    expect(call.url).toBe(`${FS}/users/alice`)
    expect(call.headers.authorization).toBe('Bearer ***')
    expect((result as any).data).toMatchObject({ exists: true, id: 'alice', data: { fullName: 'Ada' }, row: { _id: 'alice', fullName: 'Ada' } })
  })
})

describe('Firestore as a data source (New reference wizard)', () => {
  it('suggests the flat rows level and offers collection ids for a collection input', async () => {
    const { suggestLevel, levelFields } = await import('@/lib/data-sources/result-table')
    const { collectionPickerInput } = await import('@/lib/integrations/new-reference')
    const sample = { documents: [{ id: 'u1', path: 'users/u1', data: { fullName: 'Ada' } }], rows: [{ _id: 'u1', _path: 'users/u1', fullName: 'Ada', createdAt: '2026-01-01T00:00:00Z' }], count: 1, next_cursor: null }
    expect(suggestLevel(sample)).toBe('rows')
    expect(levelFields(sample, 'rows').map((f) => f.path)).toEqual(expect.arrayContaining(['_id', 'fullName', 'createdAt']))
    const keys = FIREBASE_REFERENCE_TEMPLATES.map((t) => t.key)
    const query = FIREBASE_REFERENCE_TEMPLATES.find((t) => t.key === 'query_collection')!
    expect(collectionPickerInput({ kind: 'template', key: query.key, name: query.name, method: query.method, inputs: query.inputs }, keys)).toBe('collection')
    const browse = FIREBASE_REFERENCE_TEMPLATES.find((t) => t.key === 'browse_collection')!
    expect(collectionPickerInput({ kind: 'template', key: browse.key, name: browse.name, method: browse.method, inputs: browse.inputs }, keys)).toBe('collection_path')
    expect(collectionPickerInput({ kind: 'template', key: 'x', name: 'x', method: 'GET', inputs: [{ name: 'collection' }] }, ['other'])).toBeNull()
    // Plain reads are GETs, so the wizard saves them as read-only references usable by widgets and lookups.
    for (const k of ['query_collection', 'browse_collection', 'read_document', 'read_documents', 'aggregate_collection']) expect(FIREBASE_REFERENCE_TEMPLATES.find((t) => t.key === k)!.method).toBe('GET')
  })
})

describe('read-only connector and Cloud Functions', () => {
  it('refuses every function call unless the name is in "Functions allowed in read-only mode"', async () => {
    const ok = () => json({ result: { items: [] } })
    for (const op of ['fn_call_read', 'fn_call', 'fn_http']) {
      const refused = await run(op, { function_name: 'adminListGiftCards', auth: 'none' }, ok, { config: { access_mode: 'read_only' } })
      expect(refused.result.status, op).toBe(403)
      expect(refused.result.error_message).toMatch(/Functions allowed in read-only mode/)
      expect(refused.calls).toHaveLength(0)
    }
    const allowed = { config: { access_mode: 'read_only', read_only_functions: 'adminListGiftCards\nadminListPromoCodes' } }
    const listed = await run('fn_call_read', { function_name: 'adminListGiftCards', auth: 'none' }, ok, allowed)
    expect(listed.result.status).toBe(200)
    const byUrl = await run('fn_call', { url: 'https://us-central1-demo-fb.cloudfunctions.net/adminListPromoCodes', auth: 'none' }, ok, allowed)
    expect(byUrl.result.status).toBe(200)
    const other = await run('fn_call_read', { function_name: 'adminResendGiftCard', auth: 'none' }, ok, allowed)
    expect(other.result.status).toBe(403)
    expect(other.result.error_message).toMatch(/"adminResendGiftCard"/)
    // Outside read-only mode nothing changes.
    expect((await run('fn_call', { function_name: 'adminResendGiftCard', auth: 'none' }, ok)).result.status).toBe(200)
  })
})
