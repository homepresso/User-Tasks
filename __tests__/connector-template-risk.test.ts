/**
 * Every connector reference template declares its risk (follow-up to the
 * security review 2026-11-29, finding 1). Read-only callers — reports and
 * their previews, REST / OData feeds, form lookups, Data table sources, Live
 * Reference — run a template only when it is declared 'read' or, undeclared,
 * when what it sends is a read (lib/integrations/read-only-reference). So a
 * read that is sent as POST (a search, a query, a listing, AI inference)
 * must say 'read', and the risk also drives agent approvals and MCP
 * confirmation (lib/connectors/reference-risk).
 */
import { describe, expect, it } from 'vitest'
import { CONNECTOR_CATALOG } from '@/lib/connectors/registry'
import { REFERENCE_RISKS } from '@/lib/connectors/reference-risk'
import { executeReference } from '@/lib/reference-executor'
import { registerTransport } from '@/lib/integrations/transports'
import { ReadOnlyReferenceError } from '@/lib/integrations/read-only-reference'

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Templates left WITHOUT a risk on purpose, and why. */
const NO_RISK: Record<string, string> = {
  'postgres.query': 'Run Query: the caller writes the SQL; the executor classifies each statement (read-only callers: one read, read-only transaction)',
  'mssql.query': 'Run Query: as postgres.query',
  'mysql.query': 'Run Query: as postgres.query',
  'snowflake.query': 'Run Query: as postgres.query',
  'oracle.query': 'Run Query: as postgres.query',
  'mongodb.aggregate': 'A pipeline may write ($out / $merge); the executor refuses those for read-only callers',
}

const all = (CONNECTOR_CATALOG as any[]).flatMap((c) => (c.referenceTemplates ?? []).map((t: any) => ({ id: `${c.key}.${t.key}`, method: String(t.method ?? ''), risk: t.risk as string | undefined, path: String(t.pathTemplate ?? '') })))
const byId = new Map(all.map((t) => [t.id, t]))

describe('connector template risk', () => {
  it('every template declares a valid risk, except the listed ones', () => {
    const missing = all.filter((t) => !t.risk && !(t.id in NO_RISK)).map((t) => t.id)
    expect(missing).toEqual([])
    expect(all.filter((t) => t.risk && !(REFERENCE_RISKS as readonly string[]).includes(t.risk)).map((t) => t.id)).toEqual([])
    for (const id of Object.keys(NO_RISK)) expect(byId.get(id), id).toBeDefined()
    for (const id of Object.keys(NO_RISK)) expect(byId.get(id)?.risk, id).toBeUndefined()
  })

  it('DELETE / PUT / PATCH templates are never read (a DELETE is destructive unless it removes something recoverable)', () => {
    expect(all.filter((t) => t.method === 'DELETE' && t.risk === 'read').map((t) => t.id)).toEqual([])
    // GitHub declares these recoverable removals 'write' (a label, an assignee, a review request is added back in one call).
    expect(all.filter((t) => t.method === 'DELETE' && t.risk !== 'destructive').map((t) => t.id).sort()).toEqual(['github.remove_assignees', 'github.remove_label', 'github.remove_requested_reviewers'])
    expect(all.filter((t) => (t.method === 'PUT' || t.method === 'PATCH') && t.risk === 'read').map((t) => t.id)).toEqual([])
  })

  it('reads sent as POST are declared read (searches, queries, listings, AI inference)', () => {
    for (const id of ['postgres.list_records', 'mssql.get_record', 'snowflake.list_tables', 'oracle.list_views', 'mongodb.find', 'mongodb.count',
      'dropbox.search', 'dropbox.list_folder', 'jira.count_issues', 'firebase.run_query', 'sftp.list_directory', 'sftp.download_file',
      'openai.chat_completion', 'claude.message', 'google_gemini.count_tokens', 'azure_openai.create_embedding']) {
      expect(byId.get(id)?.risk, id).toBe('read')
    }
  })

  it('writes and access changes sent as POST are not read', () => {
    for (const [id, risk] of Object.entries({
      'slack.send_message': 'write', 'slack.delete_message': 'destructive', 'stripe.create_refund': 'destructive', 'mercury.create_transaction': 'destructive',
      'google_drive.share_file': 'destructive', 'box.add_collaborator': 'destructive', 'postgres.execute': 'destructive', 'postgres.insert_record': 'write',
      'salesforce.bulk_ingest': 'destructive', 'sap_odata.batch_request': 'destructive', 'docusign.cancel_envelope': 'destructive', 'docusign.send_documents': 'write',
      'aws_s3.presign_url': 'destructive', 'sap_odata.raw_request': 'destructive', 'workday.rest_delete': 'destructive', 'workday.get_workers': 'read',
    })) expect(byId.get(id)?.risk, id).toBe(risk)
  })
})

describe('a POST read template runs for read-only callers; a POST write template does not', () => {
  const calls: Array<{ method: string; url: string }> = []
  registerTransport('risk_test_capture', (() => (async (url: any, init: any) => {
    calls.push({ method: String(init?.method ?? 'GET'), url: String(url) })
    return new Response(JSON.stringify({ matches: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  })) as any)
  const ref = (key: string, method: string, path: string) => ({
    id: `r-${key}`, tenant_id: 't1', integration_id: 'i1', name: key, inputs: [{ name: 'query', type: 'string', location: 'body' }, { name: 'path', type: 'string', location: 'body' }],
    request_config: { method, path_template: path, body_template: '{"query":"{{query}}","path":"{{path}}"}', connector_template: { key } },
    integration: { id: 'i1', tenant_id: 't1', type: 'dropbox', config: { base_url: 'https://api.dropboxapi.example.invalid', auth_type: 'none', auth_config: { _transport: 'risk_test_capture' } } },
  })
  const run = (r: any) => {
    const chain: any = { select: () => chain, eq: () => chain, single: async () => ({ data: r }), maybeSingle: async () => ({ data: null }), insert: async () => ({}), then: (res: any) => res({ data: [] }) }
    return executeReference({ supabase: { from: () => chain, rpc: async () => ({ data: null }) } as any, referenceId: r.id, inputValues: { query: 'invoice', path: '/x' }, expectedTenantId: 't1', readOnly: true })
  }

  it('Dropbox Search (POST, declared read) runs read-only', async () => {
    calls.length = 0
    expect(byId.get('dropbox.search')?.method).toBe('POST')
    const result = await run(ref('search', 'POST', '/2/files/search_v2'))
    expect(result.status).toBe(200)
    expect(calls.map((c) => c.method)).toEqual(['POST'])
  })

  it('Dropbox Delete (POST, declared destructive) is refused read-only, nothing sent', async () => {
    calls.length = 0
    await expect(run(ref('delete', 'POST', '/2/files/delete_v2'))).rejects.toBeInstanceOf(ReadOnlyReferenceError)
    expect(calls).toEqual([])
  })
})
