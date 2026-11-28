/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub JSON payloads and test doubles */
import { generateKeyPairSync, verify } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))

import { runConnectorTemplate, type RecordedRequest } from './helpers/connector-contract'
import { getConnectorDefinition } from '@/lib/connectors/registry'
import { githubConnector } from '@/lib/connectors/definitions/github'
import { GITHUB_REFERENCE_TEMPLATES, GITHUB_TEMPLATE_GROUPS } from '@/lib/connectors/github/templates'
import { githubAppJwt, githubGraphqlUrl, githubInstallationToken, normalizeGitHubApiBase } from '@/lib/connectors/github/auth'
import { collectionOf, executeGitHubRequest, mapGitHubError, parseLinkHeader, type GitHubRequestInput } from '@/lib/connectors/github/executor'
import { openSealedBox } from '@/lib/connectors/github/sealed-box'
import { clearMintedTokenCache } from '@/lib/integrations/token-mint'
import { isSensitiveKey } from '@/lib/secret-fields'
import { connectorActionBlocks } from '@/lib/docs/generated'
import { GITHUB_CONNECTOR_PAGE } from '@/lib/docs/content/connector-github'

/**
 * GitHub connector: templates through the real runtime (reference executor →
 * GitHub executor → lib/integrations/http) with fetch replaced, plus unit
 * tests of auth, pagination, rate limits, error mapping and the multi-call
 * conveniences. Every credential is fake; no request leaves the process.
 */

const API = 'https://api.github.com'
const PAT = { auth_mode: 'pat', token: 'github_pat_FAKE_TOKEN_VALUE', app_id: '', installation_id: '', private_key: '', webhook_secret: '' }
const CONFIG = { server_url: '', owner: 'acme', repo: 'widgets', org: 'acme' }

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', ...(init.headers as any) }, ...init })

function run(template: string, inputs: Record<string, any> = {}, respond?: (req: RecordedRequest) => Response | Promise<Response>, extra: { config?: Record<string, any>; credentials?: Record<string, any> } = {}) {
  return runConnectorTemplate({ connector: 'github', template, inputs, config: { ...CONFIG, ...(extra.config ?? {}) }, credentials: { ...PAT, ...(extra.credentials ?? {}) }, respond })
}

afterEach(() => { clearMintedTokenCache(); vi.unstubAllGlobals() })

describe('GitHub connector contract', () => {
  it('is registered with unique, documented, risk-classified actions', () => {
    expect(getConnectorDefinition('github')).toBe(githubConnector)
    const keys = GITHUB_REFERENCE_TEMPLATES.map((t) => t.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(keys.length).toBeGreaterThanOrEqual(150)
    const docs = JSON.stringify(connectorActionBlocks('github'))
    for (const t of GITHUB_REFERENCE_TEMPLATES) {
      expect(t.risk, t.key).toMatch(/^(read|write|destructive)$/)
      expect(Array.isArray(t.inputs), t.key).toBe(true)
      expect(t.outputs.length, t.key).toBeGreaterThan(0)
      expect(t.description.length, t.key).toBeGreaterThanOrEqual(10)
      for (const input of t.inputs) {
        expect(input.description, `${t.key}.${input.name}`).toBeTruthy()
        expect(['path', 'query', 'body', 'header'], `${t.key}.${input.name}`).toContain(input.location)
        // An input the template places must be declared, and every path placeholder must be an input.
      }
      for (const m of t.pathTemplate.matchAll(/\{\{(\w+)\}\}/g)) expect(t.inputs.some((i) => i.name === m[1]), `${t.key} {{${m[1]}}}`).toBe(true)
      for (const m of (t.bodyTemplate ?? '').matchAll(/\{\{(\w+)\}\}/g)) expect(t.inputs.some((i) => i.name === m[1]), `${t.key} body {{${m[1]}}}`).toBe(true)
      expect(docs, `docs list ${t.key}`).toContain(t.name)
    }
    expect(GITHUB_CONNECTOR_PAGE.body).toContain('::connector-actions github')
  })

  it('classifies risk: reads are GETs, deletes and secret / access changes are destructive', () => {
    for (const t of GITHUB_REFERENCE_TEMPLATES) {
      if (t.method === 'DELETE' && !['remove_label', 'remove_assignees', 'remove_requested_reviewers'].includes(t.key)) expect(t.risk, t.key).toBe('destructive')
      if (/\/secrets\/\{\{secret_name\}\}$/.test(t.pathTemplate) && t.method === 'PUT') expect(t.risk, t.key).toBe('destructive')
      if (t.risk === 'read') expect(['GET', 'POST'], t.key).toContain(t.method)
      if (t.method === 'GET') expect(t.risk, t.key).toBe('read')
    }
    const byKey = Object.fromEntries(GITHUB_REFERENCE_TEMPLATES.map((t) => [t.key, t.risk]))
    for (const key of ['add_collaborator', 'set_org_membership', 'create_org_invitation', 'set_team_membership', 'set_team_repo_permission', 'update_branch_protection', 'review_pending_deployments', 'create_repo_webhook', 'call_api', 'graphql_query', 'transfer_repo']) {
      expect(byKey[key], key).toBe('destructive')
    }
    expect(GITHUB_TEMPLATE_GROUPS.length).toBeGreaterThanOrEqual(12)
  })

  it('secret-bearing inputs are masked in call logs', () => {
    for (const t of GITHUB_REFERENCE_TEMPLATES) {
      for (const input of t.inputs) if (/secret_value|webhook_secret/.test(input.name)) expect(isSensitiveKey(input.name)).toBe(true)
    }
    expect(isSensitiveKey('private_key')).toBe(true)
    expect(isSensitiveKey('token')).toBe(true)
  })
})

describe('auth and endpoints', () => {
  it('normalizes github.com, GHES and GHE.com API bases', () => {
    expect(normalizeGitHubApiBase('')).toBe(API)
    expect(normalizeGitHubApiBase('https://github.com')).toBe(API)
    expect(normalizeGitHubApiBase('https://github.example.com')).toBe('https://github.example.com/api/v3')
    expect(normalizeGitHubApiBase('github.example.com/')).toBe('https://github.example.com/api/v3')
    expect(normalizeGitHubApiBase('https://github.example.com/api/v3/')).toBe('https://github.example.com/api/v3')
    expect(normalizeGitHubApiBase('https://octo.ghe.com')).toBe('https://api.octo.ghe.com')
    expect(githubGraphqlUrl('https://github.example.com/api/v3')).toBe('https://github.example.com/api/graphql')
    expect(githubGraphqlUrl(API)).toBe(`${API}/graphql`)
  })

  it('sends a PAT as a Bearer token with the API version, UA and default owner / repo', async () => {
    const { call, result } = await run('get_repo')
    expect(call.url).toBe(`${API}/repos/acme/widgets`)
    expect(call.headers.authorization).toBe('Bearer ***')
    expect(call.headers['x-github-api-version']).toBe('2022-11-28')
    expect(call.headers['user-agent']).toMatch(/UserTasks/)
    expect(result.status).toBe(200)
  })

  it('targets GitHub Enterprise Server', async () => {
    const { call } = await run('list_branches', { per_page: 50 }, () => json([]), { config: { server_url: 'https://github.example.com' } })
    expect(call.url).toBe('https://github.example.com/api/v3/repos/acme/widgets/branches?per_page=50')
  })

  it('signs a GitHub App JWT (RS256, iss = app id, 10 minute window)', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    const jwt = githubAppJwt('123456', pem.replace(/\n/g, '\\n'), 1_800_000_000_000)
    const [h, p, s] = jwt.split('.')
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' })
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString())
    expect(claims).toEqual({ iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: 123456 })
    expect(verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url'))).toBe(true)
    expect(() => githubAppJwt('1', 'not a key')).toThrow(/not a valid PEM/)
  })

  it('exchanges the JWT for an installation token, caches it until expiry', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    const calls: string[] = []
    const fetchImpl = vi.fn(async (url: any, init: any) => {
      calls.push(`${init.method} ${url}`)
      expect(String(init.headers.Authorization)).toMatch(/^Bearer ey/)
      return json({ token: 'ghs_FAKE_INSTALLATION_TOKEN', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 })
    }) as unknown as typeof fetch
    const cfg = { auth_mode: 'app', app_id: '42', installation_id: '777', private_key: pem }
    const a = await githubInstallationToken(cfg, API, 'tenant-a', { fetchImpl })
    const b = await githubInstallationToken(cfg, API, 'tenant-a', { fetchImpl })
    expect(a.token).toBe('ghs_FAKE_INSTALLATION_TOKEN')
    expect(b.token).toBe(a.token)
    expect(calls).toEqual([`POST ${API}/app/installations/777/access_tokens`])
    // Another workspace never shares the cache entry.
    await githubInstallationToken(cfg, API, 'tenant-b', { fetchImpl })
    expect(calls).toHaveLength(2)
  })

  it('explains installation token failures', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    const fetch404 = (async () => json({ message: 'Not Found' }, { status: 404 })) as unknown as typeof fetch
    await expect(githubInstallationToken({ app_id: '42', installation_id: '9', private_key: pem }, API, 't', { fetchImpl: fetch404 })).rejects.toThrow(/installation 9 was not found/)
    const fetch401 = (async () => json({ message: 'A JSON web token could not be decoded' }, { status: 401 })) as unknown as typeof fetch
    await expect(githubInstallationToken({ app_id: '43', installation_id: '9', private_key: pem }, API, 't', { fetchImpl: fetch401 })).rejects.toThrow(/App ID and private key/)
    await expect(githubInstallationToken({ app_id: '43', installation_id: 'abc', private_key: pem }, API, 't')).rejects.toThrow(/numeric installation ID/)
  })

  it('runs a reference with GitHub App auth through the runtime', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    const { requests, result } = await run('list_installation_repos', {}, (req) => req.url.endsWith('/access_tokens')
      ? json({ token: 'ghs_FAKE', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 })
      : json({ total_count: 1, repositories: [{ full_name: 'acme/widgets' }] }), { credentials: { auth_mode: 'app', app_id: '42', installation_id: '777', private_key: pem, token: '' } })
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`POST ${API}/app/installations/777/access_tokens`, `GET ${API}/installation/repositories?per_page=30`])
    expect(result.data).toMatchObject({ items: [{ full_name: 'acme/widgets' }], total_count: 1, has_more: false })
  })
})

function direct(overrides: Partial<GitHubRequestInput> & { respond: (url: string, init: RequestInit) => Response | Promise<Response> }) {
  const sent: Array<{ url: string; method: string; body: any; headers: Record<string, string> }> = []
  const fetchImpl = vi.fn(async (url: any, init: any = {}) => {
    sent.push({ url: String(url), method: String(init.method ?? 'GET'), body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers })
    return overrides.respond(String(url), init)
  }) as unknown as typeof fetch
  const sleeps: number[] = []
  const input: GitHubRequestInput = {
    integrationConfig: { base_url: API, auth_config: { _executor: 'github', auth_mode: 'pat', token: 'github_pat_FAKE', api_base_url: API } },
    method: 'GET', path: '/repos/acme/widgets', body: '', query: {}, headers: {}, values: {}, timeout: 30_000, tenantId: 't1',
    fetchImpl, sleep: async (ms) => { sleeps.push(ms) },
    ...overrides,
  }
  return { run: () => executeGitHubRequest(input), sent, sleeps }
}

describe('GitHub App token refresh', () => {
  it('mints a fresh installation token once after a 401', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString()
    let mints = 0
    let calls = 0
    const d = direct({
      integrationConfig: { base_url: API, auth_config: { _executor: 'github', auth_mode: 'app', app_id: '42', installation_id: '7', private_key: pem, api_base_url: API } },
      respond: (url, init) => {
        if (url.endsWith('/access_tokens')) return json({ token: `ghs_${++mints}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 })
        calls++
        return (init.headers as any).Authorization === 'Bearer ghs_1' ? json({ message: 'Bad credentials' }, { status: 401 }) : json({ full_name: 'acme/widgets' })
      },
    })
    const r = await d.run()
    expect(mints).toBe(2)
    expect(calls).toBe(2)
    expect(r.status).toBe(200)
  })
})

describe('pagination', () => {
  it('parses Link headers and list shapes', () => {
    expect(parseLinkHeader('<https://api.github.com/x?page=2>; rel="next", <https://api.github.com/x?page=5>; rel="last"')).toEqual({ next: 'https://api.github.com/x?page=2', last: 'https://api.github.com/x?page=5' })
    expect(collectionOf({ total_count: 2, workflow_runs: [1, 2] })).toEqual({ items: [1, 2], extra: { total_count: 2 } })
    expect(collectionOf([1])).toEqual({ items: [1], extra: {} })
  })

  it('returns one page with next_page, or follows every page up to max_items', async () => {
    const page = (n: number) => (url: string) => {
      const p = Number(new URL(url).searchParams.get('page') ?? '1')
      const items = Array.from({ length: n }, (_, i) => ({ id: (p - 1) * n + i }))
      return json(items, { headers: p < 4 ? { link: `<${API}/repos/acme/widgets/issues?per_page=${n}&page=${p + 1}>; rel="next"` } : {} })
    }
    const one = direct({ path: '/repos/acme/widgets/issues', query: { per_page: '2' }, values: { per_page: 2 }, respond: page(2) })
    const r1 = await one.run()
    expect(r1.data).toMatchObject({ count: 2, next_page: 2, has_more: true, pages: 1 })

    const all = direct({ path: '/repos/acme/widgets/issues', query: { per_page: '2', all_pages: 'true', max_items: '5' }, values: { per_page: 2, all_pages: true, max_items: 5 }, respond: page(2) })
    const r2 = await all.run()
    expect(all.sent.map((s) => s.url)).toEqual([
      `${API}/repos/acme/widgets/issues?per_page=2`,
      `${API}/repos/acme/widgets/issues?per_page=2&page=2`,
      `${API}/repos/acme/widgets/issues?per_page=2&page=3`,
    ])
    expect(r2.data.items.map((i: any) => i.id)).toEqual([0, 1, 2, 3, 4])
    expect(r2.data).toMatchObject({ count: 5, has_more: true, pages: 3 })

    const everything = direct({ path: '/repos/acme/widgets/issues', query: {}, values: { per_page: 3, all_pages: 'true' }, respond: page(3) })
    const r3 = await everything.run()
    expect(r3.data).toMatchObject({ count: 12, has_more: false, next_page: null, pages: 4 })
  })

  it('never follows a next link to another host', async () => {
    const d = direct({ path: '/repos/acme/widgets/issues', values: { per_page: 1, all_pages: true }, respond: () => json([{ id: 1 }], { headers: { link: '<https://evil.example.com/steal?page=2>; rel="next"' } }) })
    const r = await d.run()
    expect(d.sent).toHaveLength(1)
    expect(r.data.has_more).toBe(true)
  })
})

describe('rate limits and errors', () => {
  it('waits out a secondary rate limit (403 + Retry-After) and retries', async () => {
    let n = 0
    const d = direct({ method: 'POST', path: '/repos/acme/widgets/issues', body: '{"title":"x"}', respond: () => (n++ === 0
      ? json({ message: 'You have exceeded a secondary rate limit' }, { status: 403, headers: { 'retry-after': '3' } })
      : json({ number: 7 }, { status: 201 })) })
    const r = await d.run()
    expect(d.sleeps).toEqual([3000])
    expect(r.status).toBe(201)
    expect(r.data.number).toBe(7)
  })

  it('returns a primary rate limit that resets too late, with the reset time', async () => {
    const reset = Math.floor(Date.now() / 1000) + 3600
    const d = direct({ respond: () => json({ message: 'API rate limit exceeded for installation' }, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }) })
    const r = await d.run()
    expect(d.sleeps).toEqual([])
    expect(r.status).toBe(403)
    expect(r.data.error_code).toBe('rate_limited')
    expect(r.error_message).toContain(new Date(reset * 1000).toISOString())
  })

  it('maps bad credentials, missing permission, not found and validation errors', () => {
    const h = (o: Record<string, string> = {}) => new Headers(o)
    expect(mapGitHubError(401, { message: 'Bad credentials' }, h())).toMatchObject({ code: 'bad_credentials' })
    const perm = mapGitHubError(403, { message: 'Resource not accessible by integration' }, h({ 'x-accepted-github-permissions': 'contents=write', 'x-github-request-id': 'ABCD:1' }))
    expect(perm.code).toBe('missing_permission')
    expect(perm.message).toContain('contents=write')
    expect(perm.message).toContain('ABCD:1')
    expect(mapGitHubError(404, { message: 'Not Found' }, h()).message).toMatch(/cannot see it/)
    const invalid = mapGitHubError(422, { message: 'Validation Failed', errors: [{ resource: 'Issue', field: 'title', code: 'missing_field' }] }, h())
    expect(invalid).toMatchObject({ code: 'validation_failed' })
    expect(invalid.message).toContain('Issue title missing_field')
  })

  it('keeps the provider payload and code on errors', async () => {
    const { result } = await run('get_issue', { issue_number: 9 }, () => json({ message: 'Not Found', documentation_url: 'https://docs.github.com/rest' }, { status: 404, headers: { 'x-github-request-id': 'R1' } }))
    expect(result.status).toBe(404)
    expect(result.data).toMatchObject({ message: 'Not Found', error_code: 'not_found', request_id: 'R1', status: 404 })
    expect(result.error_message).toMatch(/^GitHub 404 not_found: Not Found/)
  })

  it('refuses owner / repo values that would change the path', async () => {
    await expect(run('get_repo', { owner: 'acme/../orgs', repo: 'x' })).rejects.toThrow()
    await expect(run('get_repo', { owner: 'orgs/evil', repo: 'x' })).rejects.toThrow(/single name/)
  })
})

describe('multi-call conveniences', () => {
  it('seals secrets with the repository public key; the plaintext never leaves', async () => {
    const { publicKey, privateKey } = generateKeyPairSync('x25519')
    const pk = Buffer.from(String(publicKey.export({ format: 'jwk' }).x), 'base64url')
    const sk = Buffer.from(String(privateKey.export({ format: 'jwk' }).d), 'base64url')
    const { requests, result } = await run('set_repo_secret', { secret_name: 'DEPLOY_TOKEN', secret_value: 'super-secret-value' }, (req) => req.url.endsWith('/public-key')
      ? json({ key_id: '568250167242549743', key: pk.toString('base64') })
      : new Response(null, { status: 201 }))
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `GET ${API}/repos/acme/widgets/actions/secrets/public-key`,
      `PUT ${API}/repos/acme/widgets/actions/secrets/DEPLOY_TOKEN`,
    ])
    for (const r of requests) expect(`${r.url} ${r.body ?? ''}`).not.toContain('super-secret-value')
    const sent = JSON.parse(requests[1].body!)
    expect(sent.key_id).toBe('568250167242549743')
    expect(Buffer.from(openSealedBox(Buffer.from(sent.encrypted_value, 'base64'), pk, sk)!).toString()).toBe('super-secret-value')
    expect(result.data).toEqual({ success: true, status: 201 })
  })

  it('org secrets keep visibility and repository ids', async () => {
    const { publicKey } = generateKeyPairSync('x25519')
    const pk = Buffer.from(String(publicKey.export({ format: 'jwk' }).x), 'base64url').toString('base64')
    const { requests } = await run('set_org_secret', { secret_name: 'NPM_TOKEN', secret_value: 'x', visibility: 'selected', selected_repository_ids: '101, 202' }, (req) => req.url.endsWith('/public-key') ? json({ key_id: 'k1', key: pk }) : new Response(null, { status: 204 }))
    expect(requests[0].url).toBe(`${API}/orgs/acme/actions/secrets/public-key`)
    const sent = JSON.parse(requests[1].body!)
    expect(sent).toMatchObject({ visibility: 'selected', selected_repository_ids: [101, 202], key_id: 'k1' })
    expect(sent.secret_value).toBeUndefined()
  })

  it('base64-encodes file content and looks up the existing sha', async () => {
    const { requests } = await run('create_or_update_file', { path: 'config/app.yaml', message: 'Update config', content: 'replicas: 3\n', branch: 'main' }, (req) => req.method === 'GET'
      ? json({ type: 'file', sha: 'abc123', path: 'config/app.yaml' })
      : json({ content: { sha: 'def456' }, commit: { sha: 'c0ffee' } }))
    expect(requests[0].url).toBe(`${API}/repos/acme/widgets/contents/config/app.yaml?ref=main`)
    const put = JSON.parse(requests[1].body!)
    expect(put).toEqual({ message: 'Update config', content: Buffer.from('replicas: 3\n').toString('base64'), branch: 'main', sha: 'abc123' })
  })

  it('creates a new file when the lookup finds nothing', async () => {
    const { requests, result } = await run('create_or_update_file', { path: 'NEW.md', message: 'Add', content: 'aGk=', content_encoding: 'base64' }, (req) => req.method === 'GET' ? json({ message: 'Not Found' }, { status: 404 }) : json({ content: { sha: 'n1' } }, { status: 201 }))
    expect(JSON.parse(requests[1].body!)).toEqual({ message: 'Add', content: 'aGk=' })
    expect(result.status).toBe(201)
  })

  it('decodes file text', async () => {
    const { result } = await run('get_file', { path: 'README.md' }, () => json({ type: 'file', encoding: 'base64', content: Buffer.from('# Widgets\n').toString('base64'), sha: 's' }))
    expect(result.data).toMatchObject({ decoded_content: '# Widgets\n', is_binary: false })
  })

  it('a file path ending in logs is a file read, not a download', async () => {
    const { call, result } = await run('get_file', { path: 'var/logs' }, () => json([{ name: 'app.log', type: 'file' }]))
    expect(call.url).toBe(`${API}/repos/acme/widgets/contents/var/logs`)
    expect(result.data).toEqual([{ name: 'app.log', type: 'file' }])
  })

  it('creates a branch from the default branch head', async () => {
    const { requests } = await run('create_branch', { branch: 'release/1.2' }, (req) => {
      if (req.url === `${API}/repos/acme/widgets`) return json({ default_branch: 'main' })
      if (req.url === `${API}/repos/acme/widgets/commits/main`) return json({ sha: 'deadbeef' })
      return json({ ref: 'refs/heads/release/1.2' }, { status: 201 })
    })
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`GET ${API}/repos/acme/widgets`, `GET ${API}/repos/acme/widgets/commits/main`, `POST ${API}/repos/acme/widgets/git/refs`])
    expect(JSON.parse(requests[2].body!)).toEqual({ ref: 'refs/heads/release/1.2', sha: 'deadbeef' })
  })

  it('creates a variable when the update finds none', async () => {
    const { requests, result } = await run('set_repo_variable', { variable_name: 'REGION', value: 'us-east-1' }, (req) => req.method === 'PATCH' ? json({ message: 'Not Found' }, { status: 404 }) : new Response(null, { status: 201 }))
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([`PATCH ${API}/repos/acme/widgets/actions/variables/REGION`, `POST ${API}/repos/acme/widgets/actions/variables`])
    expect(JSON.parse(requests[1].body!)).toEqual({ name: 'REGION', value: 'us-east-1' })
    expect(result.data).toMatchObject({ success: true, created: true })
  })

  it('returns the short-lived logs URL instead of downloading', async () => {
    const { call, result } = await run('get_run_logs_url', { run_id: 55 }, () => new Response(null, { status: 302, headers: { location: 'https://pipelines.actions.githubusercontent.com/logs/55.zip?sig=fake' } }))
    expect(call.url).toBe(`${API}/repos/acme/widgets/actions/runs/55/logs`)
    expect(result.data).toMatchObject({ download_url: 'https://pipelines.actions.githubusercontent.com/logs/55.zip?sig=fake', expires_in_seconds: 60 })
  })

  it('dispatches a workflow with inputs', async () => {
    const { call, result } = await run('dispatch_workflow', { workflow_id: 'deploy.yml', ref: 'main', inputs: { environment: 'staging' } }, () => new Response(null, { status: 204 }))
    expect(call.url).toBe(`${API}/repos/acme/widgets/actions/workflows/deploy.yml/dispatches`)
    expect(JSON.parse(call.body!)).toEqual({ ref: 'main', inputs: { environment: 'staging' } })
    expect(result.data).toEqual({ success: true, status: 204 })
  })

  it('splits comma-separated arrays and drops empty optional fields', async () => {
    const { call } = await run('create_issue', { title: 'Disk full', labels: 'ops, urgent' }, () => json({ number: 1 }, { status: 201 }))
    expect(JSON.parse(call.body!)).toEqual({ title: 'Disk full', labels: ['ops', 'urgent'] })
  })

  it('call_api takes a raw query string and body', async () => {
    const { call } = await run('call_api', { method: 'POST', path: '/orgs/acme/actions/runners/registration-token', query: 'a=1&b=two words', body: { x: 1 } }, () => json({ token: 'r' }, { status: 201 }))
    expect(call.method).toBe('POST')
    expect(call.url).toBe(`${API}/orgs/acme/actions/runners/registration-token?a=1&b=two%20words`)
    expect(JSON.parse(call.body!)).toEqual({ x: 1 })
  })

  it('GraphQL goes to the GraphQL endpoint and surfaces errors', async () => {
    const { call, result } = await run('graphql_query', { query: 'query { viewer { login } }' }, () => json({ errors: [{ message: 'Field x does not exist' }] }), { config: { server_url: 'https://github.example.com' } })
    expect(call.url).toBe('https://github.example.com/api/graphql')
    expect(result.error_message).toMatch(/Field x does not exist/)
  })

  it('secret scanning hides leaked secret values', async () => {
    const { call } = await run('list_secret_scanning_alerts', { state: 'open' }, () => json([]))
    expect(call.url).toBe(`${API}/repos/acme/widgets/secret-scanning/alerts?hide_secret=true&state=open&per_page=30`)
  })
})
