/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub JSON payloads and test doubles */
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))

import { githubSignature, handleGitHubWebhook, verifyGitHubSignature, type GitHubWebhookDeps } from '@/lib/connectors/github/webhook'
import { probeGitHub } from '@/lib/connectors/github/probe'
import { clearMintedTokenCache } from '@/lib/integrations/token-mint'

const INTEGRATION = '11111111-2222-4333-8444-555555555555'
const TENANT = '00000000-0000-4000-8000-000000000001'
const SECRET = 'fake-webhook-secret'

function fakeDb(opts: { secret?: string; workflow?: Record<string, any> | null } = {}) {
  const updates: any[] = []
  const queries: Array<{ table: string; filters: Record<string, unknown> }> = []
  const db: any = {
    from(table: string) {
      const filters: Record<string, unknown> = {}
      queries.push({ table, filters })
      const q: any = {
        select: () => q,
        eq: (k: string, v: unknown) => { filters[k] = v; return q },
        update: (row: any) => { updates.push({ table, row }); return q },
        then: (resolve: any) => resolve({ data: null, error: null }),
        maybeSingle: async () => {
          if (table === 'integrations') {
            return { data: { id: INTEGRATION, tenant_id: TENANT, type: 'github', is_active: true, config: { auth_config: opts.secret === undefined ? { webhook_secret: SECRET } : opts.secret ? { webhook_secret: opts.secret } : {} } } }
          }
          if (table === 'workflow_webhooks') {
            if (opts.workflow === null) return { data: null }
            return { data: { id: 'wh1', tenant_id: TENANT, receive_count: 2, payload_mapping: [{ incoming_field: 'pull_request.number', variable_name: 'pr_number' }], workflow: { id: 'wf1', is_active: true, trigger_type: 'webhook_received', published_version_id: 'v3', ...(opts.workflow ?? {}) } } }
          }
          return { data: null }
        },
      }
      return q
    },
  }
  return { db, updates, queries }
}

function deps(db: any) {
  const claimed = new Set<string>()
  const enqueued: any[] = []
  const d: GitHubWebhookDeps = {
    db,
    store: { claim: async (key) => (claimed.has(key) ? false : (claimed.add(key), true)), release: async (key) => { claimed.delete(key) } },
    enqueue: async (args) => { enqueued.push(args); return { jobId: 'job-1' } },
  }
  return { d, enqueued, claimed }
}

const payload = { action: 'opened', pull_request: { number: 42 }, repository: { full_name: 'acme/widgets' }, sender: { login: 'octocat' } }
function request(body: unknown, headers: Record<string, string> = {}, extra: { hook?: string | null; events?: string | null; sign?: string } = {}) {
  const rawBody = new Uint8Array(Buffer.from(JSON.stringify(body)))
  return {
    integrationId: INTEGRATION,
    hook: extra.hook === undefined ? 'pr-review' : extra.hook,
    events: extra.events ?? null,
    rawBody,
    headers: new Headers({ 'content-type': 'application/json', 'x-github-event': 'pull_request', 'x-github-delivery': 'd-1', 'x-hub-signature-256': githubSignature(rawBody, extra.sign ?? SECRET), ...headers }),
  }
}

describe('GitHub webhook signature', () => {
  it('verifies X-Hub-Signature-256 in constant time', () => {
    const body = Buffer.from('{"zen":"Keep it logically awesome."}')
    // GitHub's documented example: secret "It's a Secret to Everybody", payload "Hello, World!".
    expect(githubSignature(Buffer.from('Hello, World!'), "It's a Secret to Everybody")).toBe('sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17')
    expect(verifyGitHubSignature(body, githubSignature(body, SECRET), SECRET)).toBe(true)
    expect(verifyGitHubSignature(body, githubSignature(body, 'other'), SECRET)).toBe(false)
    expect(verifyGitHubSignature(body, null, SECRET)).toBe(false)
    expect(verifyGitHubSignature(body, 'sha1=abc', SECRET)).toBe(false)
    expect(verifyGitHubSignature(body, githubSignature(body, SECRET), '')).toBe(false)
  })
})

describe('GitHub webhook trigger', () => {
  it('queues the workflow with GitHub variables and payload mappings, once per delivery', async () => {
    const { db, queries, updates } = fakeDb()
    const { d, enqueued } = deps(db)
    const first = await handleGitHubWebhook(request(payload), d)
    expect(first.status).toBe(202)
    expect(first.body).toMatchObject({ queued: true, job_id: 'job-1', event: 'pull_request' })
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0]).toMatchObject({ workflowId: 'wf1', tenantId: TENANT })
    expect(enqueued[0].triggerData).toMatchObject({ github_event: 'pull_request', github_delivery: 'd-1', github_action: 'opened', github_repository: 'acme/widgets', github_sender: 'octocat', pr_number: 42, _version_id: 'v3' })
    // The workflow webhook is looked up in the integration's workspace only.
    expect(queries.find((q) => q.table === 'workflow_webhooks')?.filters).toMatchObject({ slug: 'pr-review', tenant_id: TENANT, is_active: true })
    expect(updates.some((u) => u.table === 'workflow_webhooks' && u.row.receive_count === 3)).toBe(true)

    const again = await handleGitHubWebhook(request(payload), d)
    expect(again.body).toMatchObject({ duplicate: true })
    expect(enqueued).toHaveLength(1)
  })

  it('refuses unsigned or wrongly signed deliveries, and integrations without a secret', async () => {
    const { db } = fakeDb()
    expect((await handleGitHubWebhook(request(payload, {}, { sign: 'wrong' }), deps(db).d)).status).toBe(401)
    const noSig = request(payload)
    noSig.headers.delete('x-hub-signature-256')
    expect((await handleGitHubWebhook(noSig, deps(db).d)).status).toBe(401)
    expect((await handleGitHubWebhook(request(payload), deps(fakeDb({ secret: '' }).db).d)).status).toBe(409)
    expect((await handleGitHubWebhook({ ...request(payload), integrationId: 'nope' }, deps(db).d)).status).toBe(404)
  })

  it('answers ping, filters events, needs a hook and releases the claim when queueing fails', async () => {
    const { db } = fakeDb()
    const ping = await handleGitHubWebhook(request({ zen: 'x' }, { 'x-github-event': 'ping' }), deps(db).d)
    expect(ping.body).toMatchObject({ pong: true })
    const filtered = await handleGitHubWebhook(request(payload, {}, { events: 'push' }), deps(db).d)
    expect(filtered.body).toMatchObject({ ignored: true })
    expect((await handleGitHubWebhook(request(payload, {}, { hook: null }), deps(db).d)).status).toBe(400)
    expect((await handleGitHubWebhook(request(payload), deps(fakeDb({ workflow: null }).db).d)).status).toBe(404)
    expect((await handleGitHubWebhook(request(payload), deps(fakeDb({ workflow: { trigger_type: 'middleware_received' } }).db).d)).status).toBe(409)

    const { d, claimed } = deps(db)
    d.enqueue = async () => ({ jobId: null, error: 'queue down' })
    expect((await handleGitHubWebhook(request(payload), d)).status).toBe(503)
    expect(claimed.size).toBe(0)
  })
})

describe('GitHub connection test', () => {
  afterEach(() => clearMintedTokenCache())
  const cfg = { base_url: 'https://api.github.com', auth_config: { _executor: 'github', auth_mode: 'pat', token: 'github_pat_FAKE', api_base_url: 'https://api.github.com' } }
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

  it('reports the login, token expiry and the default repository access', async () => {
    const fetchImpl = (async (url: any) => String(url).endsWith('/user')
      ? reply(200, { login: 'octocat' }, { 'github-authentication-token-expiration': '2027-01-01 00:00:00 UTC' })
      : reply(200, { full_name: 'acme/widgets', permissions: { admin: false, push: true, pull: true } })) as unknown as typeof fetch
    const r = await probeGitHub(cfg, { owner: 'acme', repo: 'widgets' }, { fetchImpl })
    expect(r.ok).toBe(true)
    expect(r.message).toContain('as octocat')
    expect(r.message).toContain('2027-01-01')
    expect(r.message).toContain('repository acme/widgets (push, pull)')
  })

  it('separates bad credentials, missing access and SSO', async () => {
    const bad = await probeGitHub(cfg, {}, { fetchImpl: (async () => reply(401, { message: 'Bad credentials' })) as unknown as typeof fetch })
    expect(bad).toMatchObject({ ok: false, statusCode: 401 })
    expect(bad.message).toMatch(/bad credentials/i)

    const repo404 = await probeGitHub(cfg, { owner: 'acme', repo: 'secret' }, { fetchImpl: (async (url: any) => String(url).endsWith('/user') ? reply(200, { login: 'octocat' }) : reply(404, { message: 'Not Found' })) as unknown as typeof fetch })
    expect(repo404.ok).toBe(false)
    expect(repo404.message).toMatch(/acme\/secret is not accessible.*cannot see it/)

    const sso = await probeGitHub(cfg, {}, { fetchImpl: (async () => reply(403, { message: 'Resource protected by organization SAML enforcement.' }, { 'x-github-sso': 'required; url=https://github.com/orgs/acme/sso?authorization_request=fake' })) as unknown as typeof fetch })
    expect(sso.message).toMatch(/SAML SSO: authorize the token/)

    const missing = await probeGitHub({ ...cfg, auth_config: { ...cfg.auth_config, token: '' } }, {})
    expect(missing.message).toMatch(/personal access token is missing/)
  })

  it('tests a GitHub App installation', async () => {
    const { generateKeyPairSync } = await import('node:crypto')
    const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    const fetchImpl = (async (url: any) => String(url).endsWith('/access_tokens')
      ? reply(201, { token: 'ghs_FAKE', expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      : reply(200, { total_count: 3, repositories: [] })) as unknown as typeof fetch
    const r = await probeGitHub({ base_url: 'https://api.github.com', auth_config: { auth_mode: 'app', app_id: '1', installation_id: '99', private_key: pem } }, {}, { fetchImpl })
    expect(r).toMatchObject({ ok: true })
    expect(r.message).toContain('GitHub App installation 99 (3 repositories)')
  })
})
