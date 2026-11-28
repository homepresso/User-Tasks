import { CLOUD_PLATFORM_SCOPE, parseServiceAccount } from './auth'
import { errorResult, GcpClient, GcpRequestError, operationResult, type GcpResponse } from './client'
import { isOperation, normalizeOperation } from './lro'
/* eslint-disable @typescript-eslint/no-explicit-any -- Google API JSON and connector config are free-form */

/**
 * Multi-step and encoding-aware gcp actions (templates whose path is
 * /_gcp/<op>): read-modify-write with etags / fingerprints, base64 payloads
 * (Pub/Sub, Secret Manager), the generic API call and operation status.
 * Each returns { status, data, error_message?, redact? } — redact marks a
 * result that carries a secret (the call log keeps a masked copy).
 */

export interface OpResult {
  status: number
  data: any
  error_message?: string
  /** The result carries a secret value: mask sensitive fields in the call log. */
  redact?: boolean
}

type V = Record<string, any>

const txt = (v: unknown): string => (v === undefined || v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v)).trim()
const bool = (v: unknown): boolean => v === true || /^(true|1|yes)$/i.test(txt(v))
const seg = (v: unknown, name: string): string => {
  const s = txt(v)
  if (!s) throw new GcpRequestError(`Input "${name}" is required.`, 400, 'MISSING_INPUT')
  if (s === '.' || s === '..' || /[/?#\s]/.test(s)) throw new GcpRequestError(`Input "${name}" must be a single name (no "/", "?", "#" or spaces).`, 400, 'INVALID_INPUT')
  return encodeURIComponent(s)
}

export function jsonInput(v: unknown, name: string): any {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v === 'object') return v
  try { return JSON.parse(String(v)) } catch { throw new GcpRequestError(`Input "${name}" must be valid JSON.`, 400, 'INVALID_INPUT') }
}

function fail(res: GcpResponse): OpResult {
  const e = errorResult(res)
  return { status: e.status, data: res.data, error_message: e.error_message }
}

/** A mutating call's result: operations normalised (and awaited when asked), anything else as returned. */
async function finish(client: GcpClient, res: GcpResponse, values: V): Promise<OpResult> {
  if (res.status >= 400) return fail(res)
  if (isOperation(res.data)) {
    let op = normalizeOperation(res.data, res.url)
    let timedOut = false
    if (bool(values.wait_for_completion) && !op.done) {
      const waited = await client.waitForOperation(op, values.wait_timeout_seconds)
      if (waited.response) return fail(waited.response)
      op = waited.op
      timedOut = waited.timedOut
    }
    return operationResult(op, timedOut)
  }
  return { status: res.status, data: res.data ?? {} }
}

const base = (client: GcpClient, service: string) => client.resolveBase(`https://${service}.googleapis.com`)
const project = (client: GcpClient, values: V) => seg(txt(values.project_id) || client.defaultProject, 'project_id')

// ── IAM policy bindings (project) ─────────────────────────────────────────

/** Add or remove one member from one role (optionally with a condition) in a policy object. Returns whether it changed. */
export function applyBindingChange(policy: Record<string, any>, change: { action: 'add' | 'remove'; role: string; member: string; condition?: any }): boolean {
  const bindings: any[] = Array.isArray(policy.bindings) ? policy.bindings.map((b: any) => ({ ...b, members: [...(b.members ?? [])] })) : []
  const sameCondition = (b: any) => JSON.stringify(b.condition ?? null) === JSON.stringify(change.condition ?? null)
  let changed = false
  if (change.action === 'add') {
    const existing = bindings.find((b) => b.role === change.role && sameCondition(b))
    if (existing) {
      if (!existing.members.includes(change.member)) { existing.members.push(change.member); changed = true }
    } else {
      bindings.push({ role: change.role, members: [change.member], ...(change.condition ? { condition: change.condition } : {}) })
      changed = true
    }
  } else {
    for (const b of bindings) {
      if (b.role !== change.role || (change.condition !== undefined && !sameCondition(b))) continue
      const before = b.members.length
      b.members = b.members.filter((m: string) => m !== change.member)
      if (b.members.length !== before) changed = true
    }
  }
  policy.bindings = bindings.filter((b) => b.members.length > 0)
  // Conditional bindings need policy version 3.
  if (policy.bindings.some((b: any) => b.condition)) policy.version = 3
  return changed
}

const MEMBER_RE = /^(user|serviceAccount|group|domain|principal|principalSet|deleted:user|deleted:serviceAccount|deleted:group):.+|^(allUsers|allAuthenticatedUsers)$/

async function iamModifyBinding(client: GcpClient, values: V): Promise<OpResult> {
  const action = txt(values.action).toLowerCase() === 'remove' ? 'remove' : 'add'
  const role = txt(values.role)
  const member = txt(values.member)
  if (!/^(roles|projects\/[^/]+\/roles|organizations\/[^/]+\/roles)\/[\w.]+$/.test(role)) throw new GcpRequestError('role must look like roles/viewer or projects/<id>/roles/<custom>.', 400, 'INVALID_INPUT')
  if (!MEMBER_RE.test(member)) throw new GcpRequestError('member must be a principal such as user:ada@example.com, serviceAccount:bot@proj.iam.gserviceaccount.com or group:ops@example.com.', 400, 'INVALID_INPUT')
  if (!bool(values.allow_public) && /^(allUsers|allAuthenticatedUsers)$/.test(member)) {
    throw new GcpRequestError(`Granting a role to ${member} makes the project public: set allow_public to true to do it on purpose.`, 400, 'PUBLIC_MEMBER_REFUSED')
  }
  const condition = jsonInput(values.condition_json, 'condition_json')
  const url = `${base(client, 'cloudresourcemanager')}/v3/projects/${project(client, values)}`
  // etag-guarded read-modify-write; a concurrent change (409 ABORTED) is retried twice.
  for (let attempt = 1; ; attempt++) {
    const got = await client.request('POST', `${url}:getIamPolicy`, { options: { requestedPolicyVersion: 3 } })
    if (got.status >= 400) return fail(got)
    const policy = { ...(got.data ?? {}) }
    const before = JSON.parse(JSON.stringify(policy.bindings ?? []))
    const changed = applyBindingChange(policy, { action, role, member, condition })
    const summary = { action, role, member, changed, etag: policy.etag ?? null, bindings_before: before, bindings_after: policy.bindings }
    if (!changed) return { status: 200, data: { ...summary, applied: false, note: action === 'add' ? 'The member already has this role.' : 'The member did not have this role.' } }
    if (bool(values.dry_run)) return { status: 200, data: { ...summary, applied: false, dry_run: true } }
    const set = await client.request('POST', `${url}:setIamPolicy`, { policy, updateMask: 'bindings,etag' })
    if (set.status === 409 && attempt < 3) continue
    if (set.status >= 400) return fail(set)
    return { status: 200, data: { ...summary, applied: true, etag: set.data?.etag ?? null, policy: set.data } }
  }
}

// ── Compute labels (fingerprint) ─────────────────────────────────────────

async function computeSetLabels(client: GcpClient, values: V): Promise<OpResult> {
  const url = `${base(client, 'compute')}/compute/v1/projects/${project(client, values)}/zones/${seg(values.zone, 'zone')}/instances/${seg(values.instance, 'instance')}`
  const got = await client.request('GET', url)
  if (got.status >= 400) return fail(got)
  const labels: Record<string, string> = { ...(got.data?.labels ?? {}) }
  const add = jsonInput(values.labels_json, 'labels_json') ?? {}
  if (typeof add !== 'object' || Array.isArray(add)) throw new GcpRequestError('labels_json must be an object of label → value.', 400, 'INVALID_INPUT')
  for (const [k, v] of Object.entries(add)) labels[k] = String(v)
  for (const k of txt(values.remove_labels).split(',').map((s) => s.trim()).filter(Boolean)) delete labels[k]
  if (bool(values.dry_run)) return { status: 200, data: { dry_run: true, labels_before: got.data?.labels ?? {}, labels_after: labels } }
  const res = await client.request('POST', `${url}/setLabels`, { labels, labelFingerprint: got.data?.labelFingerprint })
  return finish(client, res, values)
}

// ── Cloud Run (read-modify-write with etag) ──────────────────────────────

function runServiceUrl(client: GcpClient, values: V): string {
  return `${base(client, 'run')}/v2/projects/${project(client, values)}/locations/${seg(values.region, 'region')}/services/${seg(values.service, 'service')}`
}

async function runDeploy(client: GcpClient, values: V): Promise<OpResult> {
  const url = runServiceUrl(client, values)
  const got = await client.request('GET', url)
  if (got.status >= 400) return fail(got)
  const svc = got.data ?? {}
  const template = { ...(svc.template ?? {}) }
  const containers: any[] = Array.isArray(template.containers) ? template.containers.map((c: any) => ({ ...c })) : [{}]
  const name = txt(values.container_name)
  const idx = name ? containers.findIndex((c) => c.name === name) : 0
  if (idx < 0) throw new GcpRequestError(`The service has no container named "${name}".`, 400, 'INVALID_INPUT')
  const image = txt(values.image)
  if (image) containers[idx].image = image
  const env = jsonInput(values.env_json, 'env_json')
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    const current: any[] = Array.isArray(containers[idx].env) ? containers[idx].env.filter((e: any) => !(e.name in env)) : []
    for (const [k, v] of Object.entries(env)) if (v !== null) current.push({ name: k, value: String(v) })
    containers[idx].env = current
  }
  template.containers = containers
  // A new revision name is generated unless one is given.
  if (txt(values.revision_suffix)) template.revision = `${txt(values.service)}-${txt(values.revision_suffix)}`
  else delete template.revision
  const body = { ...svc, template }
  for (const k of ['uid', 'generation', 'createTime', 'updateTime', 'creator', 'lastModifier', 'observedGeneration', 'terminalCondition', 'conditions', 'latestReadyRevision', 'latestCreatedRevision', 'trafficStatuses', 'uri', 'reconciling', 'urls', 'satisfiesPzs']) delete (body as any)[k]
  const q = bool(values.dry_run) ? '?validateOnly=true' : ''
  const res = await client.request('PATCH', `${url}${q}`, body)
  return finish(client, res, values)
}

async function runUpdateTraffic(client: GcpClient, values: V): Promise<OpResult> {
  const url = runServiceUrl(client, values)
  const got = await client.request('GET', url)
  if (got.status >= 400) return fail(got)
  let traffic = jsonInput(values.traffic_json, 'traffic_json')
  if (!traffic) {
    const revision = txt(values.revision)
    traffic = revision
      ? [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision, percent: 100 }]
      : [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }]
  }
  if (!Array.isArray(traffic)) throw new GcpRequestError('traffic_json must be an array of traffic targets.', 400, 'INVALID_INPUT')
  const total = traffic.reduce((s: number, t: any) => s + (Number(t?.percent) || 0), 0)
  if (total !== 100) throw new GcpRequestError(`Traffic percentages must add up to 100 (they add up to ${total}).`, 400, 'INVALID_INPUT')
  const body = { ...got.data, traffic }
  for (const k of ['uid', 'generation', 'createTime', 'updateTime', 'creator', 'lastModifier', 'observedGeneration', 'terminalCondition', 'conditions', 'latestReadyRevision', 'latestCreatedRevision', 'trafficStatuses', 'uri', 'reconciling', 'urls', 'satisfiesPzs']) delete (body as any)[k]
  const q = bool(values.dry_run) ? '?validateOnly=true' : ''
  return finish(client, await client.request('PATCH', `${url}${q}`, body), values)
}

// ── Pub/Sub (base64 data) ────────────────────────────────────────────────

async function pubsubPublish(client: GcpClient, values: V): Promise<OpResult> {
  const message = values.message
  const data = typeof message === 'string' ? message : message === undefined || message === null ? '' : JSON.stringify(message)
  const attributes = jsonInput(values.attributes_json, 'attributes_json')
  const msg: Record<string, any> = { data: Buffer.from(data, 'utf8').toString('base64') }
  if (attributes && typeof attributes === 'object') msg.attributes = Object.fromEntries(Object.entries(attributes).map(([k, v]) => [k, String(v)]))
  if (txt(values.ordering_key)) msg.orderingKey = txt(values.ordering_key)
  const url = `${base(client, 'pubsub')}/v1/projects/${project(client, values)}/topics/${seg(values.topic, 'topic')}:publish`
  const res = await client.request('POST', url, { messages: [msg] })
  if (res.status >= 400) return fail(res)
  return { status: res.status, data: { messageIds: res.data?.messageIds ?? [], message_id: res.data?.messageIds?.[0] ?? null } }
}

async function pubsubPull(client: GcpClient, values: V): Promise<OpResult> {
  const sub = `${base(client, 'pubsub')}/v1/projects/${project(client, values)}/subscriptions/${seg(values.subscription, 'subscription')}`
  const max = Math.min(Math.max(Number(values.max_messages) || 10, 1), 1000)
  const res = await client.request('POST', `${sub}:pull`, { maxMessages: max })
  if (res.status >= 400) return fail(res)
  const received: any[] = Array.isArray(res.data?.receivedMessages) ? res.data.receivedMessages : []
  const messages = received.map((r) => {
    const raw = r?.message?.data ? Buffer.from(String(r.message.data), 'base64').toString('utf8') : ''
    let json: unknown = null
    try { json = raw ? JSON.parse(raw) : null } catch { /* not JSON */ }
    return { ack_id: r.ackId, message_id: r.message?.messageId, publish_time: r.message?.publishTime, attributes: r.message?.attributes ?? {}, ordering_key: r.message?.orderingKey ?? null, data_text: raw, data_json: json, delivery_attempt: r.deliveryAttempt ?? null }
  })
  if (bool(values.auto_acknowledge) && messages.length) {
    const ack = await client.request('POST', `${sub}:acknowledge`, { ackIds: messages.map((m) => m.ack_id) })
    if (ack.status >= 400) return fail(ack)
  }
  return { status: 200, data: { messages, count: messages.length, acknowledged: bool(values.auto_acknowledge) && messages.length > 0 } }
}

// ── Secret Manager (base64 payloads, redacted in logs) ───────────────────

async function secretAddVersion(client: GcpClient, values: V): Promise<OpResult> {
  const value = values.secret_value
  if (value === undefined || value === null || value === '') throw new GcpRequestError('Input "secret_value" is required.', 400, 'MISSING_INPUT')
  const data = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  const url = `${base(client, 'secretmanager')}/v1/projects/${project(client, values)}/secrets/${seg(values.secret, 'secret')}:addVersion`
  const res = await client.request('POST', url, { payload: { data: data.toString('base64') } })
  if (res.status >= 400) return fail(res)
  return { status: res.status, data: res.data }
}

async function secretAccess(client: GcpClient, values: V): Promise<OpResult> {
  const version = txt(values.version) || 'latest'
  const url = `${base(client, 'secretmanager')}/v1/projects/${project(client, values)}/secrets/${seg(values.secret, 'secret')}/versions/${seg(version, 'version')}:access`
  const res = await client.request('GET', url)
  if (res.status >= 400) return fail(res)
  const raw = res.data?.payload?.data ? Buffer.from(String(res.data.payload.data), 'base64').toString('utf8') : ''
  return { status: 200, data: { name: res.data?.name ?? null, secret_value: raw, data_crc32c: res.data?.payload?.dataCrc32c ?? null }, redact: true }
}

// ── IAM service-account keys (private key returned once, redacted in logs) ─

async function createServiceAccountKey(client: GcpClient, values: V): Promise<OpResult> {
  const email = txt(values.service_account)
  if (!/^[^\s@/]+@[^\s@/]+$/.test(email)) throw new GcpRequestError('service_account must be the service account email.', 400, 'INVALID_INPUT')
  const url = `${base(client, 'iam')}/v1/projects/${project(client, values)}/serviceAccounts/${encodeURIComponent(email)}/keys`
  const res = await client.request('POST', url, { keyAlgorithm: 'KEY_ALG_RSA_2048', privateKeyType: 'TYPE_GOOGLE_CREDENTIALS_FILE' })
  if (res.status >= 400) return fail(res)
  const { privateKeyData, ...rest } = res.data ?? {}
  const keyJson = privateKeyData ? Buffer.from(String(privateKeyData), 'base64').toString('utf8') : ''
  return { status: res.status, data: { ...rest, private_key_json: keyJson }, redact: true }
}

// ── Generic call, operation status, identity ─────────────────────────────

async function callApi(client: GcpClient, values: V, readOnly: boolean): Promise<OpResult> {
  const method = readOnly ? 'GET' : (txt(values.method) || 'GET').toUpperCase()
  if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) throw new GcpRequestError(`Unsupported method ${method}.`, 400, 'INVALID_INPUT')
  const target = new URL(txt(values.url))
  if (target.protocol !== 'https:') client.assertAllowedUrl(target.toString())
  const query = jsonInput(values.query_json, 'query_json')
  if (query && typeof query === 'object') for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') target.searchParams.set(k, typeof v === 'string' ? v : String(v))
  // A URL written for googleapis.com follows the connection's universe / overrides.
  const url = client.isAllowedUrl(target.toString()) ? target.toString() : rebase(client, target)
  client.assertAllowedUrl(url)
  const body = method === 'GET' || method === 'DELETE' ? undefined : jsonInput(values.body_json, 'body_json')
  const first = await client.request(method, url, body)
  if (first.status < 400 && method === 'GET' && bool(values.all_pages) && first.data?.nextPageToken) {
    const res = await client.listAll(first, (token) => { const u = new URL(url); u.searchParams.set('pageToken', token); return { method, url: u.toString() } }, values.max_pages)
    return res.status >= 400 ? fail(res) : { status: res.status, data: res.data }
  }
  return method === 'GET' ? (first.status >= 400 ? fail(first) : { status: first.status, data: first.data }) : finish(client, first, values)
}

function rebase(client: GcpClient, target: URL): string {
  const m = /^([a-z0-9-]+)\.googleapis\.com$/i.exec(target.hostname)
  if (!m) return target.toString()
  return `${client.resolveBase(`https://${m[1]}.googleapis.com`)}${target.pathname}${target.search}`
}

async function getOperation(client: GcpClient, values: V): Promise<OpResult> {
  const raw = txt(values.operation_url)
  if (!/^https:\/\//i.test(raw)) throw new GcpRequestError('operation_url must be the operation_url returned by the action (an https URL).', 400, 'INVALID_INPUT')
  const target = new URL(raw)
  if (target.protocol !== 'https:') client.assertAllowedUrl(raw)
  const url = client.isAllowedUrl(raw) ? raw : rebase(client, target)
  const res = await client.request('GET', url)
  if (res.status >= 400) return fail(res)
  if (!isOperation(res.data)) return { status: 200, data: { done: true, status: 'UNKNOWN', operation: res.data } }
  return finish(client, { ...res, url }, { ...values, wait_for_completion: values.wait_for_completion })
}

async function whoAmI(client: GcpClient): Promise<OpResult> {
  const sa = parseServiceAccount(client.authCfg.service_account_json)
  const impersonated = txt(client.authCfg.impersonate_account)
  const projectId = client.defaultProject
  const result: Record<string, any> = {
    service_account: sa.client_email,
    impersonated_service_account: impersonated || null,
    effective_identity: impersonated || sa.client_email,
    project_id: projectId || null,
    universe_domain: client.universe,
    scope: CLOUD_PLATFORM_SCOPE,
  }
  if (!projectId) return { status: 200, data: { ...result, project: null } }
  const res = await client.request('GET', `${base(client, 'cloudresourcemanager')}/v3/projects/${encodeURIComponent(projectId)}`)
  if (res.status >= 400) {
    const f = fail(res)
    return { ...f, data: { ...result, error: res.data?.error ?? res.data } }
  }
  return { status: 200, data: { ...result, project: { name: res.data?.name, projectId: res.data?.projectId, displayName: res.data?.displayName, state: res.data?.state } } }
}

export const GCP_OPS: Record<string, (client: GcpClient, values: V) => Promise<OpResult>> = {
  iam_modify_binding: iamModifyBinding,
  compute_set_labels: computeSetLabels,
  run_deploy: runDeploy,
  run_update_traffic: runUpdateTraffic,
  pubsub_publish: pubsubPublish,
  pubsub_pull: pubsubPull,
  secret_add_version: secretAddVersion,
  secret_access: secretAccess,
  create_service_account_key: createServiceAccountKey,
  call_api: (c, v) => callApi(c, v, false),
  call_api_read: (c, v) => callApi(c, v, true),
  get_operation: getOperation,
  whoami: (c) => whoAmI(c),
}

export { finish as finishGcpCall }
