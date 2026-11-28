/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:dns/promises', () => ({ lookup: async () => [{ address: '93.184.216.34', family: 4 }] }))
const jwt = vi.hoisted(() => ({ calls: [] as any[], fail: '' }))
vi.mock('google-auth-library', () => ({
  JWT: class {
    constructor(public opts: any) { jwt.calls.push(opts) }
    async authorize() {
      if (jwt.fail) throw Object.assign(new Error('bad'), { response: { data: { error: 'invalid_grant', error_description: jwt.fail } } })
      return { access_token: 'ya29.fake-base-token', expiry_date: Date.now() + 3_600_000 }
    }
  },
}))

import { getConnectorDefinition } from '@/lib/connectors/registry'
import { GCP_REFERENCE_TEMPLATES, GCP_TEMPLATE_GROUPS } from '@/lib/connectors/gcp/templates'
import { executeGcpReference, maskSecretFields } from '@/lib/connectors/gcp/executor'
import { clearGcpTokenCache } from '@/lib/connectors/gcp/auth'
import { formatGoogleError, parseGoogleError } from '@/lib/connectors/gcp/errors'
import { normalizeOperation, operationKind, operationPollUrl } from '@/lib/connectors/gcp/lro'
import { countItems, mergePages } from '@/lib/connectors/gcp/paging'
import { applyBindingChange } from '@/lib/connectors/gcp/ops'
import { probeGcp } from '@/lib/connectors/gcp/probe'
import { clearMintedTokenCache } from '@/lib/integrations/token-mint'
import { GCP_CONNECTOR_PAGE } from '@/lib/docs/content/connector-gcp'
import { runConnectorTemplate, type RecordedRequest } from './helpers/connector-contract'

/**
 * Google Cloud (gcp) connector: template contract, requests as sent by the
 * real runtime, token exchange and impersonation, paging, long-running
 * operations, error mapping, host allowlist and secret redaction. Every
 * Google answer is mocked; no real cloud call is made.
 */

const FAKE_SA = JSON.stringify({
  type: 'service_account',
  project_id: 'key-project',
  client_email: 'ops-bot@key-project.iam.gserviceaccount.com',
  private_key: '-----BEGIN PRIVATE KEY-----\nFAKE\n-----END PRIVATE KEY-----\n',
})
const CONFIG = { project_id: 'demo-project', region: 'us-central1', zone: 'us-central1-a', billing_account_id: '000000-000000-000000', impersonate_account: '', universe_domain: 'googleapis.com', endpoint_overrides: '' }
const def = getConnectorDefinition('gcp')!

const SAMPLE: Record<string, unknown> = {
  instance_json: { name: 'web-1' }, firewall_json: { name: 'allow-https' }, policy_json: { bindings: [], etag: 'BwX' },
  labels_json: { env: 'prod' }, patch_json: { labels: { a: 'b' } }, rules_json: [], permissions: ['compute.instances.get'],
  ack_ids: ['a1'], size_gb: 200, size: 3, node_count: 2, enabled: true, location: 'us-central1', url: 'https://compute.googleapis.com/compute/v1/projects/demo-project/regions',
  operation_url: 'https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/operations/op-1',
  service_account: 'bot@demo-project.iam.gserviceaccount.com', member: 'user:ada@example.com', role: 'roles/viewer', action: 'add', method: 'GET',
  message: 'hello', secret_value: 'fake-secret-value', version: '1',
}

function requiredInputs(key: string): Record<string, unknown> {
  const t = def.referenceTemplates.find((x) => x.key === key)!
  const out: Record<string, unknown> = {}
  for (const i of t.inputs) if (i.required) out[i.name] = SAMPLE[i.name] ?? `v-${i.name.replace(/_/g, '-')}`
  return out
}

function run(template: string, opts: { inputs?: Record<string, unknown>; config?: Record<string, unknown>; respond?: (r: RecordedRequest) => Response | Promise<Response> } = {}) {
  return runConnectorTemplate({
    connector: 'gcp', template, credentials: { service_account_json: FAKE_SA }, config: { ...CONFIG, ...(opts.config ?? {}) },
    inputs: { ...requiredInputs(template), ...(opts.inputs ?? {}) }, respond: opts.respond,
  })
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

beforeEach(() => {
  jwt.calls.length = 0
  jwt.fail = ''
  clearGcpTokenCache()
  clearMintedTokenCache()
})

describe('gcp connector contract', () => {
  it('is registered as a cloud connector with a service-account credential', () => {
    expect(def.name).toBe('Google Cloud')
    expect(def.category).toBe('cloud')
    expect(def.credentialFields.map((f) => f.key)).toEqual(['service_account_json'])
    expect(def.recommendedPermissions?.items.length).toBeGreaterThan(3)
  })

  it('every action has a unique key, description, inputs, outputs, risk and a docs entry', () => {
    const keys = new Set<string>()
    for (const t of GCP_REFERENCE_TEMPLATES) {
      expect(keys.has(t.key), t.key).toBe(false)
      keys.add(t.key)
      expect(t.description.length, t.key).toBeGreaterThan(15)
      expect(Array.isArray(t.inputs), t.key).toBe(true)
      expect(Array.isArray(t.outputs), t.key).toBe(true)
      expect(['read', 'write', 'destructive'], t.key).toContain(t.risk)
      for (const i of t.inputs) expect(i.description, `${t.key}.${i.name}`).toBeTruthy()
      // Placeholders all have an input or a connector setting.
      const names = new Set([...t.inputs.map((i) => i.name), 'project_id', 'region', 'zone', 'billing_account_id'])
      for (const m of `${t.pathTemplate} ${t.bodyTemplate ?? ''}`.matchAll(/\{\{(\w+)\}\}/g)) expect(names.has(m[1]), `${t.key}: {{${m[1]}}}`).toBe(true)
      expect(GCP_CONNECTOR_PAGE.body, `docs for ${t.key}`).toContain(t.name)
      if (!t.pathTemplate.startsWith('/_gcp/')) expect(t.baseUrl, t.key).toMatch(/^https:\/\/[a-z0-9]+\.googleapis\.com$/)
    }
    expect(GCP_REFERENCE_TEMPLATES.length).toBeGreaterThanOrEqual(100)
    expect(GCP_TEMPLATE_GROUPS.reduce((n, g) => n + g.templates.length, 0)).toBe(GCP_REFERENCE_TEMPLATES.length)
  })

  it('classifies risk: reads are read, deletes / IAM / secrets are destructive', () => {
    for (const t of GCP_REFERENCE_TEMPLATES) {
      if (/^(delete|destroy)_/.test(t.key) || t.method === 'DELETE') expect(t.risk, t.key).toBe('destructive')
      if (/^(list|get|search|query)_/.test(t.key) && t.key !== 'get_operation') expect(t.risk, t.key).toBe('read')
      if (/iam_policy$|iam_binding$|service_account|custom_role|secret/.test(t.key) && !/^(list|get)_/.test(t.key)) expect(t.risk, t.key).toBe('destructive')
    }
    expect(def.referenceTemplates.find((t) => t.key === 'access_secret_version')!.risk).toBe('destructive')
    expect(def.referenceTemplates.find((t) => t.key === 'call_api')!.risk).toBe('destructive')
    expect(def.referenceTemplates.find((t) => t.key === 'call_api_read')!.risk).toBe('read')
  })

  it('list actions page; operation actions can wait', () => {
    for (const t of GCP_REFERENCE_TEMPLATES) {
      const names = t.inputs.map((i) => i.name)
      if (t.outputs.some((o) => o.name === 'nextPageToken')) expect(names, t.key).toEqual(expect.arrayContaining(['page_token', 'all_pages', 'max_pages']))
      if (t.outputs.some((o) => o.name === 'operation_url')) expect(names, t.key).toEqual(expect.arrayContaining(['wait_for_completion', 'wait_timeout_seconds']))
    }
  })

  it('builds an integration config for the gcp executor (project from the key when unset)', () => {
    const built = def.buildIntegrationConfig({ project_id: '' }, { service_account_json: FAKE_SA })
    expect(built.auth_config._executor).toBe('gcp')
    expect(built.auth_config.default_project).toBe('key-project')
    expect(built.auth_config.universe_domain).toBe('googleapis.com')
  })
})

describe('gcp requests as sent', () => {
  it('every REST template reaches its Google host with a bearer token and no unfilled placeholder', async () => {
    for (const t of GCP_REFERENCE_TEMPLATES.filter((x) => !x.pathTemplate.startsWith('/_gcp/'))) {
      const { call, result } = await run(t.key)
      expect(call, t.key).toBeTruthy()
      expect(call.method, t.key).toBe(t.method)
      expect(new URL(call.url).origin, t.key).toBe(t.baseUrl)
      expect(call.url, t.key).not.toContain('{{')
      expect(call.url, t.key).not.toMatch(/\/\/[^/]*\/.*\/\//)
      expect(call.headers.authorization, t.key).toBe('Bearer ***')
      expect(result.status, t.key).toBe(200)
      if (call.body && call.body !== '') expect(() => JSON.parse(call.body!), t.key).not.toThrow()
    }
  }, 60_000)

  it('fills project, zone and region from the connector and drops empty query parameters', async () => {
    const { call } = await run('list_instances')
    expect(call.url).toBe('https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/instances')
    const filtered = await run('list_instances', { inputs: { filter: 'status = RUNNING', page_size: 50, zone: 'europe-west1-b', project_id: 'other' } })
    expect(filtered.call.url).toBe('https://compute.googleapis.com/compute/v1/projects/other/zones/europe-west1-b/instances?filter=status%20%3D%20RUNNING&maxResults=50')
    const run2 = await run('get_run_service', { inputs: { service: 'web' } })
    expect(run2.call.url).toBe('https://run.googleapis.com/v2/projects/demo-project/locations/us-central1/services/web')
  })

  it('uses the key\'s project when the connector has none, and refuses an empty zone by name', async () => {
    const { call } = await run('get_project', { config: { project_id: '' } })
    expect(call.url).toBe('https://cloudresourcemanager.googleapis.com/v3/projects/key-project')
    const noZone = await run('list_instances', { config: { zone: '' } })
    expect(noZone.result.status).toBe(400)
    expect(noZone.result.error_message).toMatch(/MISSING_INPUT: Input "zone" is required \(or set a default zone/)
    expect(noZone.requests.filter((r) => r.url.includes('compute'))).toHaveLength(0)
  })

  it('renders bodies with typed values (set machine type, node pool size, logging query)', async () => {
    const mt = await run('set_machine_type', { inputs: { instance: 'web-1', machine_type: 'e2-standard-4' } })
    expect(mt.call.url).toBe('https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/instances/web-1/setMachineType')
    expect(JSON.parse(mt.call.body!)).toEqual({ machineType: 'zones/us-central1-a/machineTypes/e2-standard-4' })
    const np = await run('resize_node_pool', { inputs: { location: 'us-central1', cluster: 'prod', node_pool: 'default', node_count: '4' } })
    expect(np.call.url).toBe('https://container.googleapis.com/v1/projects/demo-project/locations/us-central1/clusters/prod/nodePools/default:setSize')
    expect(JSON.parse(np.call.body!)).toEqual({ nodeCount: 4 })
    const logs = await run('query_logs', { inputs: { filter: 'severity>=ERROR', page_size: 20 } })
    expect(JSON.parse(logs.call.body!)).toEqual({ resourceNames: ['projects/demo-project'], filter: 'severity>=ERROR', orderBy: 'timestamp desc', pageSize: 20 })
    const bucket = await run('create_bucket', { inputs: { bucket: 'acme-reports' } })
    expect(bucket.call.url).toBe('https://storage.googleapis.com/storage/v1/b?project=demo-project')
    expect(JSON.parse(bucket.call.body!)).toMatchObject({ name: 'acme-reports', location: 'US', storageClass: 'STANDARD', iamConfiguration: { publicAccessPrevention: 'enforced', uniformBucketLevelAccess: { enabled: true } } })
  })

  it('maps Google errors with the provider code and an actionable hint', async () => {
    const { result } = await run('get_instance', {
      inputs: { instance: 'web-1' },
      respond: () => json({ error: { code: 403, message: 'Compute Engine API has not been used in project demo-project before or it is disabled.', status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', metadata: { service: 'compute.googleapis.com' } }] } }, 403),
    })
    expect(result.status).toBe(403)
    expect(result.error_message).toMatch(/^SERVICE_DISABLED \(HTTP 403\)/)
    expect(result.error_message).toContain('Enable the compute.googleapis.com API')
    expect(result.data.error.status).toBe('PERMISSION_DENIED')
  })

  it('follows nextPageToken for all_pages, merging items, and stops at max_pages', async () => {
    const pages: Record<string, unknown> = {
      '': { items: [{ name: 'a' }], nextPageToken: 't1' },
      t1: { items: [{ name: 'b' }], nextPageToken: 't2' },
      t2: { items: [{ name: 'c' }] },
    }
    const respond = (r: RecordedRequest) => json(pages[new URL(r.url).searchParams.get('pageToken') ?? ''])
    const all = await run('list_instances', { inputs: { all_pages: true }, respond })
    expect(all.result.data.items.map((i: any) => i.name)).toEqual(['a', 'b', 'c'])
    expect(all.result.data).toMatchObject({ pages: 3, truncated: false })
    expect(all.result.data.nextPageToken).toBeUndefined()
    // Control inputs are never sent to Google.
    expect(all.requests.every((r) => !/all_pages|max_pages/.test(r.url))).toBe(true)
    const capped = await run('list_instances', { inputs: { all_pages: 'true', max_pages: 2 }, respond })
    expect(capped.result.data).toMatchObject({ pages: 2, truncated: true, nextPageToken: 't2' })
  })

  it('pages Logging through the body token', async () => {
    let n = 0
    const { result, requests } = await run('query_logs', {
      inputs: { filter: 'severity>=ERROR', all_pages: true },
      respond: (r) => {
        if (!r.url.includes('entries:list')) return json({})
        n++
        return json(n === 1 ? { entries: [{ insertId: '1' }], nextPageToken: 'L2' } : { entries: [{ insertId: '2' }] })
      },
    })
    expect(result.data.entries).toHaveLength(2)
    const second = requests.filter((r) => r.url.includes('entries:list'))[1]
    expect(JSON.parse(second.body!).pageToken).toBe('L2')
  })

  it('normalises an operation answer (Compute stop)', async () => {
    const op = { kind: 'compute#operation', name: 'op-1', status: 'RUNNING', selfLink: 'https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/operations/op-1', targetLink: 'https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/instances/web-1' }
    const { result, call } = await run('stop_instance', { inputs: { instance: 'web-1' }, respond: () => json(op) })
    expect(call.method).toBe('POST')
    expect(call.url).toBe('https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/instances/web-1/stop')
    expect(result.data).toMatchObject({ done: false, status: 'RUNNING', operation_url: op.selfLink, target: op.targetLink, timed_out: false })
  })
})

// ── Direct executor tests (fake fetch + instant sleep) ──────────────────

function directRun(templateKey: string, values: Record<string, unknown>, responder: (url: string, init: RequestInit) => Response | Promise<Response>, authOverrides: Record<string, unknown> = {}) {
  const t = def.referenceTemplates.find((x) => x.key === templateKey)!
  const built = def.buildIntegrationConfig(CONFIG, { service_account_json: FAKE_SA })
  const calls: Array<{ url: string; method: string; body: string | null; auth: string | null }> = []
  const fetchImpl = vi.fn(async (input: any, init: RequestInit = {}) => {
    const url = String(input)
    const headers = new Headers(init.headers as HeadersInit)
    calls.push({ url, method: String(init.method ?? 'GET'), body: typeof init.body === 'string' ? init.body : null, auth: headers.get('authorization') })
    return responder(url, init)
  }) as unknown as typeof fetch
  const promise = executeGcpReference({
    integrationConfig: { ...built, auth_config: { ...built.auth_config, ...authOverrides } },
    reqConfig: { base_url: t.baseUrl, path_template: t.pathTemplate },
    method: t.method,
    rawPathTemplate: t.pathTemplate,
    rawBodyTemplate: t.bodyTemplate ?? '',
    values: { ...Object.fromEntries(t.inputs.map((i) => [i.name, i.defaultValue ?? ''])), project_id: 'demo-project', region: 'us-central1', zone: 'us-central1-a', ...values },
    queryParams: {},
    contentType: 'application/json',
    timeout: 30_000,
    tenantId: 'tenant-1',
    fetchImpl,
    sleep: async () => {},
  })
  return { promise, calls }
}

describe('gcp long-running operations', () => {
  it('waits for a Compute operation until DONE', async () => {
    const selfLink = 'https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/operations/op-9'
    let polls = 0
    const { promise, calls } = directRun('start_instance', { instance: 'web-1', wait_for_completion: 'true' }, (url) => {
      if (url === selfLink) { polls++; return json({ kind: 'compute#operation', name: 'op-9', selfLink, status: polls < 3 ? 'RUNNING' : 'DONE' }) }
      return json({ kind: 'compute#operation', name: 'op-9', selfLink, status: 'PENDING' })
    })
    const out = await promise
    expect(out.status).toBe(200)
    expect(out.data).toMatchObject({ done: true, status: 'DONE', timed_out: false })
    expect(polls).toBe(3)
    expect(calls.every((c) => c.auth === 'Bearer ya29.fake-base-token')).toBe(true)
  })

  it('reports a failed operation with a mapped status and the provider code', async () => {
    const selfLink = 'https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/operations/op-x'
    const { promise } = directRun('set_machine_type', { instance: 'web-1', machine_type: 'e2-small', wait_for_completion: true }, (url) => url === selfLink
      ? json({ kind: 'compute#operation', name: 'op-x', selfLink, status: 'DONE', httpErrorStatusCode: 400, error: { errors: [{ code: 'RESOURCE_NOT_READY', message: 'The instance must be stopped' }] } })
      : json({ kind: 'compute#operation', name: 'op-x', selfLink, status: 'RUNNING' }))
    const out = await promise
    expect(out.status).toBe(400)
    expect(out.error_message).toBe('Operation failed: RESOURCE_NOT_READY: The instance must be stopped')
  })

  it('polls google.longrunning operations at <version>/<name> on the same host and returns the response', async () => {
    const name = 'projects/demo-project/locations/us-central1/operations/abc'
    const { promise, calls } = directRun('run_job', { job: 'nightly', wait_for_completion: true }, (url) => url.endsWith(`/v2/${name}`)
      ? json({ name, done: true, response: { name: 'executions/nightly-x', succeededCount: 1 } })
      : json({ name, metadata: { '@type': 'x' } }))
    const out = await promise
    expect(calls[1].url).toBe(`https://run.googleapis.com/v2/${name}`)
    expect(out.data).toMatchObject({ done: true, response: { succeededCount: 1 } })
  })

  it('times out with 202 and timed_out when the operation outlives the wait', async () => {
    const selfLink = 'https://compute.googleapis.com/compute/v1/projects/demo-project/global/operations/op-slow'
    const { promise } = directRun('delete_snapshot', { snapshot: 's1', wait_for_completion: true, wait_timeout_seconds: 1 }, () => json({ kind: 'compute#operation', name: 'op-slow', selfLink, status: 'RUNNING' }))
    const out = await promise
    expect(out.status).toBe(202)
    expect(out.data).toMatchObject({ done: false, timed_out: true, operation_url: selfLink })
  })

  it('Get Operation Status reads (and waits for) an operation_url; refuses non-Google URLs', async () => {
    const url = SAMPLE.operation_url as string
    const { promise } = directRun('get_operation', { operation_url: url }, () => json({ kind: 'compute#operation', name: 'op-1', selfLink: url, status: 'DONE' }))
    expect((await promise).data).toMatchObject({ done: true, status: 'DONE' })
    const bad = directRun('get_operation', { operation_url: 'https://metadata.example.com/x' }, () => json({}))
    const out = await bad.promise
    expect(out.status).toBe(400)
    expect(out.error_message).toMatch(/URL_NOT_ALLOWED/)
    expect(bad.calls).toHaveLength(0)
  })

  it('detects and normalises the three operation shapes', () => {
    expect(operationKind({ kind: 'compute#instance', status: 'RUNNING', selfLink: 'x' })).toBeNull()
    expect(operationKind({ kind: 'sql#operation', status: 'DONE', selfLink: 'https://sqladmin.googleapis.com/v1/projects/p/operations/o' })).toBe('selflink')
    expect(operationKind({ name: 'op', operationType: 'SET_NODE_POOL_SIZE', status: 'RUNNING', selfLink: 'https://container.googleapis.com/v1/projects/1/zones/z/operations/op' })).toBe('selflink')
    expect(operationKind({ name: 'operations/cp.123', done: false })).toBe('longrunning')
    expect(operationKind({ name: 'projects/p/topics/t' })).toBeNull()
    expect(operationPollUrl({ name: 'operations/acat.p2-1' }, 'https://serviceusage.googleapis.com/v1/projects/p/services/x:enable')).toBe('https://serviceusage.googleapis.com/v1/operations/acat.p2-1')
    const failed = normalizeOperation({ name: 'operations/x', done: true, error: { code: 7, message: 'denied' } }, 'https://cloudresourcemanager.googleapis.com/v3/projects/p')
    expect(failed.error).toMatchObject({ code: 'PERMISSION_DENIED', message: 'denied' })
  })
})

describe('gcp auth', () => {
  it('mints a cloud-platform token from the key (domain-wide delegation subject never set)', async () => {
    const { promise } = directRun('get_project', {}, () => json({ projectId: 'demo-project' }))
    await promise
    expect(jwt.calls[0]).toMatchObject({ email: 'ops-bot@key-project.iam.gserviceaccount.com', scopes: ['https://www.googleapis.com/auth/cloud-platform'] })
    expect(jwt.calls[0].subject).toBeUndefined()
  })

  it('impersonates through IAM Credentials and caches the impersonated token', async () => {
    const target = 'deployer@demo-project.iam.gserviceaccount.com'
    const responder = (url: string) => url.includes('iamcredentials.googleapis.com')
      ? json({ accessToken: 'ya29.impersonated', expireTime: new Date(Date.now() + 3_600_000).toISOString() })
      : json({ projectId: 'demo-project' })
    const first = directRun('get_project', {}, responder, { impersonate_account: target })
    await first.promise
    expect(first.calls[0].url).toBe(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(target)}:generateAccessToken`)
    expect(first.calls[0].auth).toBe('Bearer ya29.fake-base-token')
    expect(JSON.parse(first.calls[0].body!)).toMatchObject({ scope: ['https://www.googleapis.com/auth/cloud-platform'], lifetime: '3600s' })
    expect(first.calls[1].auth).toBe('Bearer ya29.impersonated')
    const second = directRun('get_project', {}, responder, { impersonate_account: target })
    await second.promise
    expect(second.calls.map((c) => c.url)).toEqual(['https://cloudresourcemanager.googleapis.com/v3/projects/demo-project'])
  })

  it('says what to grant when impersonation is denied', async () => {
    const { promise } = directRun('get_project', {}, () => json({ error: { code: 403, message: 'Permission iam.serviceAccounts.getAccessToken denied', status: 'PERMISSION_DENIED' } }, 403), { impersonate_account: 'deployer@demo-project.iam.gserviceaccount.com' })
    const out = await promise
    expect(out.status).toBe(403)
    expect(out.error_message).toMatch(/IMPERSONATION_DENIED: .*roles\/iam\.serviceAccountTokenCreator/)
  })

  it('a rejected key is a clear INVALID_CREDENTIALS error (no key material in the message)', async () => {
    jwt.fail = 'Invalid JWT Signature.'
    const { promise, calls } = directRun('get_project', {}, () => json({}))
    const out = await promise
    expect(out.status).toBe(401)
    expect(out.error_message).toMatch(/^INVALID_CREDENTIALS: Google rejected the service account key/)
    expect(out.error_message).not.toContain('PRIVATE KEY')
    expect(calls).toHaveLength(0)
  })

  it('retries once with a fresh token after a 401', async () => {
    let n = 0
    const { promise, calls } = directRun('get_project', {}, () => (++n === 1 ? json({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'expired' } }, 401) : json({ projectId: 'demo-project' })))
    const out = await promise
    expect(out.status).toBe(200)
    expect(calls).toHaveLength(2)
    expect(jwt.calls).toHaveLength(2)
  })
})

describe('gcp endpoints and host allowlist', () => {
  it('call_api refuses hosts outside googleapis.com and plain http', async () => {
    for (const url of ['https://evil.example.com/v1/x', 'http://compute.googleapis.com/compute/v1/x', 'https://googleapis.com.evil.example/x']) {
      const { promise, calls } = directRun('call_api', { url, method: 'GET' }, () => json({}))
      const out = await promise
      expect(out.status, url).toBe(400)
      expect(out.error_message, url).toMatch(/URL_NOT_ALLOWED/)
      expect(calls, url).toHaveLength(0)
    }
  })

  it('call_api_read only GETs; call_api sends the method, body and query', async () => {
    const r = directRun('call_api_read', { url: 'https://compute.googleapis.com/compute/v1/projects/demo-project/regions', method: 'DELETE', query_json: { filter: 'status = UP' } }, () => json({ items: [] }))
    await r.promise
    expect(r.calls[0]).toMatchObject({ method: 'GET', url: 'https://compute.googleapis.com/compute/v1/projects/demo-project/regions?filter=status+%3D+UP' })
    const w = directRun('call_api', { url: 'https://pubsub.googleapis.com/v1/projects/demo-project/topics/t', method: 'PUT', body_json: '{"labels":{"a":"b"}}' }, () => json({ name: 'projects/demo-project/topics/t' }))
    const out = await w.promise
    expect(w.calls[0]).toMatchObject({ method: 'PUT', body: '{"labels":{"a":"b"}}' })
    expect(out.data).toEqual({ name: 'projects/demo-project/topics/t' })
  })

  it('follows a sovereign universe domain and endpoint overrides', async () => {
    const u = directRun('get_project', {}, () => json({}), { universe_domain: 'example-universe.goog' })
    await u.promise
    expect(u.calls[0].url).toBe('https://cloudresourcemanager.example-universe.goog/v3/projects/demo-project')
    const o = directRun('list_instances', {}, () => json({ items: [] }), { endpoint_overrides: '{"compute":"https://compute-psc1.p.googleapis.com"}' })
    await o.promise
    expect(o.calls[0].url).toBe('https://compute-psc1.p.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/instances')
    const bad = directRun('list_instances', {}, () => json({}), { endpoint_overrides: '{"compute":"http://10.0.0.5"}' })
    expect((await bad.promise).error_message).toMatch(/INVALID_ENDPOINT_OVERRIDES/)
  })
})

describe('gcp multi-step actions', () => {
  const policy = { version: 1, etag: 'BwXa', bindings: [{ role: 'roles/viewer', members: ['user:bob@example.com'] }] }

  it('adds an IAM binding with the policy etag', async () => {
    const { promise, calls } = directRun('modify_project_iam_binding', { action: 'add', role: 'roles/viewer', member: 'user:ada@example.com' }, (url) => url.endsWith(':getIamPolicy') ? json(policy) : json({ ...policy, etag: 'BwXb' }))
    const out = await promise
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['demo-project:getIamPolicy', 'demo-project:setIamPolicy'])
    const sent = JSON.parse(calls[1].body!)
    expect(sent.policy.etag).toBe('BwXa')
    expect(sent.policy.bindings).toEqual([{ role: 'roles/viewer', members: ['user:bob@example.com', 'user:ada@example.com'] }])
    expect(out.data).toMatchObject({ applied: true, changed: true, etag: 'BwXb' })
  })

  it('dry_run previews without writing; retries a concurrent change; refuses allUsers without allow_public', async () => {
    const dry = directRun('modify_project_iam_binding', { action: 'remove', role: 'roles/viewer', member: 'user:bob@example.com', dry_run: true }, () => json(policy))
    expect((await dry.promise).data).toMatchObject({ dry_run: true, applied: false, bindings_after: [] })
    expect(dry.calls).toHaveLength(1)
    let sets = 0
    const retry = directRun('modify_project_iam_binding', { action: 'add', role: 'roles/editor', member: 'group:ops@example.com' }, (url) => {
      if (url.endsWith(':getIamPolicy')) return json(policy)
      return ++sets === 1 ? json({ error: { code: 409, status: 'ABORTED', message: 'There were concurrent policy changes.' } }, 409) : json(policy)
    })
    expect((await retry.promise).status).toBe(200)
    expect(retry.calls).toHaveLength(4)
    const pub = directRun('modify_project_iam_binding', { action: 'add', role: 'roles/viewer', member: 'allUsers' }, () => json(policy))
    expect((await pub.promise).error_message).toMatch(/PUBLIC_MEMBER_REFUSED/)
    expect(pub.calls).toHaveLength(0)
  })

  it('applyBindingChange handles conditions and removals', () => {
    const p: any = { bindings: [{ role: 'roles/a', members: ['user:x@example.com'] }] }
    expect(applyBindingChange(p, { action: 'add', role: 'roles/a', member: 'user:x@example.com' })).toBe(false)
    expect(applyBindingChange(p, { action: 'add', role: 'roles/a', member: 'user:y@example.com', condition: { title: 't', expression: 'true' } })).toBe(true)
    expect(p.version).toBe(3)
    expect(p.bindings).toHaveLength(2)
    expect(applyBindingChange(p, { action: 'remove', role: 'roles/a', member: 'user:x@example.com' })).toBe(true)
    expect(p.bindings).toEqual([{ role: 'roles/a', members: ['user:y@example.com'], condition: { title: 't', expression: 'true' } }])
  })

  it('sets instance labels with the current fingerprint', async () => {
    const { promise, calls } = directRun('set_instance_labels', { instance: 'web-1', labels_json: { env: 'prod' }, remove_labels: 'old' }, (url) => url.endsWith('/setLabels')
      ? json({ kind: 'compute#operation', name: 'op', selfLink: 'https://compute.googleapis.com/compute/v1/projects/demo-project/zones/us-central1-a/operations/op', status: 'DONE' })
      : json({ name: 'web-1', labels: { old: '1', team: 'a' }, labelFingerprint: 'fp-1' }))
    const out = await promise
    expect(JSON.parse(calls[1].body!)).toEqual({ labels: { team: 'a', env: 'prod' }, labelFingerprint: 'fp-1' })
    expect(out.data.done).toBe(true)
  })

  it('deploys a Cloud Run revision (read-modify-write) and validates only on dry_run', async () => {
    const svc = { name: 'projects/demo-project/locations/us-central1/services/web', uid: 'u', etag: '"e1"', uri: 'https://web.example.run.app', template: { revision: 'web-0001', containers: [{ image: 'old:1', env: [{ name: 'A', value: '1' }, { name: 'B', value: '2' }] }] }, traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }] }
    const op = { name: 'projects/demo-project/locations/us-central1/operations/o1', metadata: {} }
    const { promise, calls } = directRun('deploy_run_service', { service: 'web', image: 'us-docker.pkg.dev/demo-project/app/web:2', env_json: { B: null, C: '3' }, dry_run: true }, (_url, init) => (init.method === 'PATCH' ? json(op) : json(svc)))
    const out = await promise
    expect(calls[1].method).toBe('PATCH')
    expect(calls[1].url).toBe('https://run.googleapis.com/v2/projects/demo-project/locations/us-central1/services/web?validateOnly=true')
    const body = JSON.parse(calls[1].body!)
    expect(body.template.containers[0]).toEqual({ image: 'us-docker.pkg.dev/demo-project/app/web:2', env: [{ name: 'A', value: '1' }, { name: 'C', value: '3' }] })
    expect(body.template.revision).toBeUndefined()
    expect(body.uid).toBeUndefined()
    expect(body.uri).toBeUndefined()
    expect(body.etag).toBe('"e1"')
    expect(out.data).toMatchObject({ done: false, operation_name: op.name })
  })

  it('updates Cloud Run traffic and checks the split adds to 100', async () => {
    const svc = { name: 'web', traffic: [] }
    const { promise, calls } = directRun('update_run_traffic', { service: 'web', revision: 'web-0003' }, (_u, init) => (init.method === 'PATCH' ? json({ name: 'projects/p/locations/r/operations/o', done: true, response: {} }) : json(svc)))
    await promise
    expect(JSON.parse(calls[1].body!).traffic).toEqual([{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'web-0003', percent: 100 }])
    const bad = directRun('update_run_traffic', { service: 'web', traffic_json: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 90 }] }, () => json(svc))
    expect((await bad.promise).error_message).toMatch(/add up to 100/)
  })

  it('publishes base64 Pub/Sub data and decodes pulled messages', async () => {
    const pub = directRun('publish_message', { topic: 'events', message: '{"id":1}', attributes_json: { source: 'usertasks' } }, () => json({ messageIds: ['m-1'] }))
    const out = await pub.promise
    expect(JSON.parse(pub.calls[0].body!)).toEqual({ messages: [{ data: Buffer.from('{"id":1}').toString('base64'), attributes: { source: 'usertasks' } }] })
    expect(out.data.message_id).toBe('m-1')
    const pull = directRun('pull_messages', { subscription: 'events-sub', auto_acknowledge: true }, (url) => url.endsWith(':pull')
      ? json({ receivedMessages: [{ ackId: 'ack-1', message: { messageId: 'm-1', data: Buffer.from('{"id":1}').toString('base64') } }] })
      : json({}))
    const pulled = await pull.promise
    expect(pulled.data.messages[0]).toMatchObject({ ack_id: 'ack-1', data_text: '{"id":1}', data_json: { id: 1 } })
    expect(JSON.parse(pull.calls[1].body!)).toEqual({ ackIds: ['ack-1'] })
  })
})

describe('gcp secret redaction', () => {
  it('Access Secret Version returns the value but marks a masked copy for the call log', async () => {
    const { promise, calls } = directRun('access_secret_version', { secret: 'db-password' }, () => json({ name: 'projects/1/secrets/db-password/versions/3', payload: { data: Buffer.from('fake-secret-value').toString('base64'), dataCrc32c: '123' } }))
    const out = await promise
    expect(calls[0].url).toBe('https://secretmanager.googleapis.com/v1/projects/demo-project/secrets/db-password/versions/latest:access')
    expect(out.data.secret_value).toBe('fake-secret-value')
    expect(JSON.stringify(out.responseBodyForLog)).not.toContain('fake-secret-value')
    expect((out.responseBodyForLog as any).secret_value).toBe('***')
  })

  it('Add Secret Version sends base64 and Create Key masks the key file in the log copy', async () => {
    const add = directRun('add_secret_version', { secret: 'api-key', secret_value: 'fake-secret-value' }, () => json({ name: 'projects/1/secrets/api-key/versions/4', state: 'ENABLED' }))
    await add.promise
    expect(JSON.parse(add.calls[0].body!)).toEqual({ payload: { data: Buffer.from('fake-secret-value').toString('base64') } })
    const key = directRun('create_service_account_key', { service_account: 'bot@demo-project.iam.gserviceaccount.com' }, () => json({ name: 'projects/demo-project/serviceAccounts/bot/keys/k1', privateKeyData: Buffer.from('{"private_key":"FAKE"}').toString('base64') }))
    const out = await key.promise
    expect(out.data.private_key_json).toBe('{"private_key":"FAKE"}')
    expect(out.data.privateKeyData).toBeUndefined()
    expect(JSON.stringify(out.responseBodyForLog)).not.toContain('FAKE')
  })

  it('the reference executor writes the masked copy to the call log and never returns it', async () => {
    const inserted: any[] = []
    const t = def.referenceTemplates.find((x) => x.key === 'access_secret_version')!
    const built = def.buildIntegrationConfig(CONFIG, { service_account_json: FAKE_SA })
    const reference = {
      id: 'ref-1', tenant_id: 'tenant-1', integration_id: 'int-1', inputs: t.inputs.map((i) => ({ ...i, default_value: i.defaultValue ?? '' })),
      request_config: { method: t.method, path_template: t.pathTemplate, body_template: '', headers: t.headers, typed_placeholders: true },
      integration: { id: 'int-1', tenant_id: 'tenant-1', name: 'Google Cloud', type: 'gcp', config: { ...built, template_vars: { project_id: 'demo-project' } } },
    }
    const b: any = { select: () => b, eq: () => b, single: async () => ({ data: reference, error: null }), maybeSingle: async () => ({ data: null }), insert: async (row: any) => { inserted.push(row); return { error: null } } }
    const supabase: any = { from: () => b }
    vi.stubGlobal('fetch', vi.fn(async () => json({ name: 'projects/1/secrets/s/versions/1', payload: { data: Buffer.from('fake-secret-value').toString('base64') } })))
    try {
      const { executeReference } = await import('@/lib/reference-executor')
      const result = await executeReference({ supabase, referenceId: 'ref-1', inputValues: { secret: 's' }, expectedTenantId: 'tenant-1' })
      expect(result.data.secret_value).toBe('fake-secret-value')
      expect((result.log as any).responseBodyForLog).toBeUndefined()
      await new Promise((r) => setTimeout(r, 0))
      expect(inserted).toHaveLength(1)
      expect(JSON.stringify(inserted[0])).not.toContain('fake-secret-value')
      expect(inserted[0].response_body.secret_value).toBe('***')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('maskSecretFields masks credential-like keys deeply', () => {
    expect(maskSecretFields({ a: 1, nested: [{ secret_value: 'x', private_key_json: 'y', privateKeyData: 'z', ok: 'k' }] })).toEqual({ a: 1, nested: [{ secret_value: '***', private_key_json: '***', privateKeyData: '***', ok: 'k' }] })
  })
})

describe('gcp error mapping and paging helpers', () => {
  it('parses rpc, legacy and plain errors keeping the provider code', () => {
    const rpc = parseGoogleError(404, { error: { code: 404, message: 'Service web not found.', status: 'NOT_FOUND' } })
    expect(formatGoogleError(rpc)).toBe('NOT_FOUND (HTTP 404): Service web not found. Check the project ID, region or zone and the resource name.')
    const legacy = parseGoogleError(403, { error: { code: 403, message: "Required 'compute.instances.stop' permission", errors: [{ reason: 'forbidden', message: "Required 'compute.instances.stop' permission" }] } })
    expect(legacy.code).toBe('forbidden')
    expect(parseGoogleError(429, null).code).toBe('RESOURCE_EXHAUSTED')
    const etag = parseGoogleError(409, { error: { code: 409, status: 'ABORTED', message: 'etag mismatch' } })
    expect(formatGoogleError(etag)).toContain('read it again and retry')
  })

  it('merges aggregated Compute pages and counts items', () => {
    const a = { items: { 'zones/a': { instances: [{ n: 1 }] }, 'zones/b': { warning: {} } }, nextPageToken: 'x' }
    const b = { items: { 'zones/a': { instances: [{ n: 2 }] }, 'zones/c': { instances: [{ n: 3 }] } } }
    const merged = mergePages(a, b)
    expect(merged.items['zones/a'].instances).toHaveLength(2)
    expect(merged.items['zones/c'].instances).toHaveLength(1)
    expect(merged.nextPageToken).toBeUndefined()
    expect(countItems(merged)).toBe(3)
  })
})

describe('gcp connection test', () => {
  const integration = () => def.buildIntegrationConfig(CONFIG, { service_account_json: FAKE_SA })

  it('names the identity and project on success', async () => {
    const fetchImpl = vi.fn(async () => json({ name: 'projects/123', projectId: 'demo-project', state: 'ACTIVE' })) as unknown as typeof fetch
    const res = await probeGcp(integration(), { fetchImpl })
    expect(res).toMatchObject({ ok: true, message: 'Connected as ops-bot@key-project.iam.gserviceaccount.com to project demo-project.' })
  })

  it('separates bad credentials, missing permission and a wrong project', async () => {
    jwt.fail = 'Invalid JWT Signature.'
    const bad = await probeGcp(integration(), { fetchImpl: vi.fn() as unknown as typeof fetch })
    expect(bad.ok).toBe(false)
    expect(bad.message).toMatch(/Google rejected the service account key/)
    jwt.fail = ''
    const denied = await probeGcp(integration(), { fetchImpl: vi.fn(async () => json({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'The caller does not have permission' } }, 403)) as unknown as typeof fetch })
    expect(denied.message).toMatch(/cannot read project demo-project: grant it a role on the project/)
    const missing = await probeGcp(integration(), { fetchImpl: vi.fn(async () => json({ error: { code: 404, status: 'NOT_FOUND', message: 'not found' } }, 404)) as unknown as typeof fetch })
    expect(missing.message).toMatch(/project demo-project was not found/)
    const badJson = await probeGcp({ auth_config: { ...integration().auth_config, service_account_json: '{"type":"authorized_user"}' } })
    expect(badJson.message).toMatch(/needs a service account key/)
  })
})
