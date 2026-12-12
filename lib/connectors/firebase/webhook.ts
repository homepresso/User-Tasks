/* eslint-disable @typescript-eslint/no-explicit-any -- event payloads and test doubles */
/**
 * Firestore / Realtime Database changes as a workflow trigger, without our
 * code running in the customer's project beyond one small Cloud Function:
 *
 *   POST /api/webhooks/firebase/{integrationId}?hook={workflow webhook slug}[&events=created,updated,deleted]
 *
 *  - The customer deploys the generated 2nd gen function (Firestore
 *    onDocumentWritten or Database onValueWritten) that posts each change,
 *    signed with the Firebase connector's webhook secret:
 *      X-UserTasks-Timestamp: <unix seconds>
 *      X-UserTasks-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>
 *      X-UserTasks-Event-Id:  <the CloudEvent id>
 *  - The workspace and secret come from the integration in the URL (active,
 *    type firebase), never from the payload. Signature is checked in
 *    constant time before the body is read; timestamps older or newer than
 *    5 minutes are refused (replay); each event id is claimed once (7 days),
 *    so the function's retries never start a workflow twice.
 *  - The workflow is the Webhook-triggered workflow whose slug is `hook`, in
 *    the integration's workspace. It gets firebase_event (created / updated /
 *    deleted), firebase_source, firebase_path, firebase_document_id,
 *    firebase_collection, before, after, data (after, or before for a
 *    delete, or else the payload's own data), changed_fields, params, the payload's top-level fields and the
 *    webhook's payload mappings.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { decryptSensitiveFields } from '@/lib/secret-fields'

export const FIREBASE_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_SKEW_SECONDS = 300

export function firebaseWebhookSignature(rawBody: Uint8Array | string, timestamp: string, secret: string): string {
  const mac = createHmac('sha256', secret)
  mac.update(`${timestamp}.`)
  mac.update(typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody)
  return `sha256=${mac.digest('hex')}`
}

/** Constant-time signature check plus the replay window. */
export function verifyFirebaseWebhook(rawBody: Uint8Array, headers: { signature: string | null; timestamp: string | null }, secret: string, nowSec = Math.floor(Date.now() / 1000)): { ok: true } | { ok: false; reason: string } {
  if (!secret) return { ok: false, reason: 'no secret' }
  const ts = String(headers.timestamp ?? '').trim()
  if (!/^\d{9,11}$/.test(ts)) return { ok: false, reason: 'Missing or invalid X-UserTasks-Timestamp' }
  if (Math.abs(nowSec - Number(ts)) > MAX_SKEW_SECONDS) return { ok: false, reason: 'X-UserTasks-Timestamp is outside the 5 minute window (check the function\'s clock, or a replayed request)' }
  const sig = String(headers.signature ?? '').trim().toLowerCase()
  if (!/^sha256=[0-9a-f]{64}$/.test(sig)) return { ok: false, reason: 'Missing or invalid X-UserTasks-Signature' }
  const expected = Buffer.from(firebaseWebhookSignature(rawBody, ts, secret))
  const given = Buffer.from(sig)
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return { ok: false, reason: 'Invalid X-UserTasks-Signature' }
  return { ok: true }
}

/**
 * Body-only signatures (another backend's signed webhooks, e.g.
 * "X-Acme-Signature: sha256=<hex HMAC of the raw body>"): the header
 * name is the connector's Signature header; no timestamp, so replays are
 * stopped only by the event id (or body hash) claim.
 */
export function verifyBodySignature(rawBody: Uint8Array, header: string | null, secret: string): boolean {
  if (!secret) return false
  const given = String(header ?? '').trim().toLowerCase().replace(/^sha256=/, '')
  if (!/^[0-9a-f]{64}$/.test(given)) return false
  const expected = Buffer.from(createHmac('sha256', secret).update(rawBody).digest('hex'))
  const got = Buffer.from(given)
  return expected.length === got.length && timingSafeEqual(expected, got)
}

export interface DeliveryStore {
  claim(key: string, ttlMs: number): Promise<boolean>
  release(key: string): Promise<void>
}

export interface FirebaseWebhookDeps {
  db: SupabaseClient
  store: DeliveryStore
  enqueue: (args: { workflowId: string; tenantId: string; triggerData: Record<string, any> }) => Promise<{ jobId: string | null; error?: string }>
  nowSec?: () => number
}

export interface FirebaseWebhookRequest {
  integrationId: string
  hook: string | null
  events: string | null
  headers: Headers
  rawBody: Uint8Array
}

export interface WebhookReply { status: number; body: Record<string, any> }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function nested(obj: any, path: string): any {
  return String(path).split('.').reduce((o: any, k) => {
    if (o === undefined || o === null) return undefined
    const m = /^(\w+)\[(\d+)\]$/.exec(k)
    return m ? o[m[1]]?.[Number(m[2])] : o[k]
  }, obj)
}

/** created / updated / deleted from the payload (kind, or before / after presence). */
export function eventKind(payload: any): 'created' | 'updated' | 'deleted' | 'unknown' {
  const k = String(payload?.kind ?? '').toLowerCase()
  if (k === 'created' || k === 'updated' || k === 'deleted') return k
  const hasBefore = payload?.before !== null && payload?.before !== undefined
  const hasAfter = payload?.after !== null && payload?.after !== undefined
  if (!hasBefore && hasAfter) return 'created'
  if (hasBefore && !hasAfter) return 'deleted'
  if (hasBefore && hasAfter) return 'updated'
  return 'unknown'
}

/** Top-level fields whose value differs between before and after. */
export function changedFields(before: any, after: any): string[] {
  const a = before && typeof before === 'object' ? before : {}
  const b = after && typeof after === 'object' ? after : {}
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  return [...keys].filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])).sort()
}

export async function handleFirebaseWebhook(req: FirebaseWebhookRequest, deps: FirebaseWebhookDeps): Promise<WebhookReply> {
  if (!UUID_RE.test(req.integrationId)) return { status: 404, body: { error: 'Not found' } }
  const { data: row } = await (deps.db as any).from('integrations').select('id, tenant_id, type, config, is_active')
    .eq('id', req.integrationId).eq('type', 'firebase').maybeSingle()
  if (!row || row.is_active === false) return { status: 404, body: { error: 'Not found' } }

  const config = decryptSensitiveFields(row.config ?? {}) as Record<string, any>
  const secret = String(config?.auth_config?.webhook_secret ?? '')
  if (!secret) return { status: 409, body: { error: 'Set a webhook secret on the Firebase connector first; unsigned events are refused' } }
  const auth = config?.auth_config ?? {}
  const bodyMode = String(auth.webhook_signature_mode ?? '') === 'body'
  const headerName = String(auth.webhook_signature_header ?? '').trim().toLowerCase() || 'x-usertasks-signature'
  if (bodyMode) {
    if (!verifyBodySignature(req.rawBody, req.headers.get(headerName), secret)) return { status: 401, body: { error: `Invalid or missing ${headerName}` } }
  } else {
    const verified = verifyFirebaseWebhook(req.rawBody, { signature: req.headers.get(headerName), timestamp: req.headers.get('x-usertasks-timestamp') }, secret, deps.nowSec?.())
    if (!verified.ok) return { status: 401, body: { error: verified.reason } }
  }

  let payload: Record<string, any>
  try {
    const text = Buffer.from(req.rawBody).toString('utf8')
    payload = text.trim() ? JSON.parse(text) : {}
  } catch {
    return { status: 400, body: { error: 'The payload is not valid JSON' } }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 400, body: { error: 'The payload must be a JSON object' } }
  if (payload.type === 'ping' || payload.kind === 'ping') return { status: 200, body: { ok: true, pong: true } }

  const eventId = String(req.headers.get('x-usertasks-event-id') ?? payload.id ?? payload.eventId ?? payload.event_id ?? (bodyMode ? `sha256:${createHash('sha256').update(req.rawBody).digest('hex')}` : '')).trim()
  if (!eventId || eventId.length > 200) return { status: 400, body: { error: 'Missing X-UserTasks-Event-Id' } }
  const kind = eventKind(payload)
  const wanted = String(req.events ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  if (wanted.length && !wanted.includes(kind)) return { status: 200, body: { ok: true, ignored: true, reason: `event ${kind} is not in events` } }

  const hook = String(req.hook ?? '').trim()
  if (!hook) return { status: 400, body: { error: 'Missing ?hook=<workflow webhook slug>' } }
  const { data: webhook } = await (deps.db as any).from('workflow_webhooks')
    .select('id, tenant_id, payload_mapping, receive_count, workflow:workflows(id, is_active, trigger_type, published_version_id)')
    .eq('slug', hook).eq('tenant_id', row.tenant_id).eq('is_active', true).maybeSingle()
  if (!webhook) return { status: 404, body: { error: 'Workflow webhook not found or inactive' } }
  const workflow = webhook.workflow as any
  if (!workflow || !workflow.is_active) return { status: 200, body: { ok: true, queued: false, reason: 'Workflow is inactive' } }
  if (workflow.trigger_type === 'middleware_received') return { status: 409, body: { error: 'Middleware (request/response) workflows cannot be started by Firebase events; use a Webhook trigger' } }

  const claimKey = `idem:firebase:event:${row.id}:${eventId}`
  if (!(await deps.store.claim(claimKey, FIREBASE_EVENT_TTL_MS))) return { status: 200, body: { ok: true, duplicate: true } }

  const path = String(payload.document ?? payload.ref ?? payload.path ?? '').replace(/^\/+/, '')
  const segments = path.split('/').filter(Boolean)
  const before = payload.before ?? null
  const after = payload.after ?? null
  const variables: Record<string, any> = {
    _raw: payload,
    ...payload,
    firebase_event: kind,
    firebase_source: payload.source === 'database' ? 'database' : 'firestore',
    firebase_type: payload.type ?? null,
    firebase_event_id: eventId,
    firebase_path: path || null,
    firebase_document_id: segments.length ? segments[segments.length - 1] : null,
    firebase_collection: segments.length >= 2 ? segments.slice(0, -1).join('/') : null,
    before,
    after,
    // A Firestore change: after (before for a delete). Another backend's
    // envelope ({ id, type, createdAt, data: {…} }) keeps its own data.
    data: after ?? before ?? payload.data ?? null,
    changed_fields: changedFields(before, after),
    params: payload.params ?? {},
  }
  for (const mapping of Array.isArray(webhook.payload_mapping) ? webhook.payload_mapping : []) {
    const value = nested(payload, mapping?.incoming_field)
    if (value !== undefined && typeof mapping?.variable_name === 'string') variables[mapping.variable_name] = value
  }

  const queued = await deps.enqueue({ workflowId: String(workflow.id), tenantId: String(row.tenant_id), triggerData: { ...variables, _version_id: workflow.published_version_id ?? null } })
  if (queued.error) {
    await deps.store.release(claimKey).catch(() => {})
    return { status: 503, body: { error: 'Could not queue the workflow; the function will retry' } }
  }
  await (deps.db as any).from('workflow_webhooks')
    .update({ last_received_at: new Date().toISOString(), receive_count: (webhook.receive_count ?? 0) + 1 })
    .eq('id', webhook.id).then(() => undefined, () => undefined)
  return { status: 202, body: { ok: true, queued: true, job_id: queued.jobId, event: kind, event_id: eventId } }
}

// ─── The Cloud Function the customer deploys ─────────────────────────────

export interface TriggerSnippetInput {
  /** Full webhook URL including ?hook=… */
  webhookUrl: string
  source: 'firestore' | 'database'
  /** Firestore document pattern (orders/{orderId}) or database ref (/orders/{orderId}). */
  path: string
  functionName?: string
  region?: string
  /** Firestore: a named database; Database: the instance name. */
  database?: string
}

function jsString(s: string): string {
  return JSON.stringify(s)
}

/** A safe export name from the path: orders/{orderId} → usertasksOrders. */
export function triggerFunctionName(path: string): string {
  const words = path.split('/').filter((s) => s && !s.startsWith('{')).map((s) => s.replace(/[^A-Za-z0-9]/g, ''))
  const camel = words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join('')
  return `usertasks${camel || 'Changes'}`.slice(0, 60)
}

export function firebaseTriggerSnippet(input: TriggerSnippetInput): string {
  const path = input.source === 'database' ? `/${input.path.replace(/^\/+/, '')}` : input.path.replace(/^\/+/, '')
  const name = input.functionName && /^[A-Za-z][A-Za-z0-9_]{0,61}$/.test(input.functionName) ? input.functionName : triggerFunctionName(input.path)
  const region = input.region && /^[a-z]+-[a-z]+\d$/.test(input.region) ? input.region : 'us-central1'
  const firestore = input.source !== 'database'
  const opts = firestore
    ? `{ document: ${jsString(path)}, region: ${jsString(region)},${input.database ? ` database: ${jsString(input.database)},` : ''} secrets: [USERTASKS_WEBHOOK_SECRET], retry: true }`
    : `{ ref: ${jsString(path)}, region: ${jsString(region)},${input.database ? ` instance: ${jsString(input.database)},` : ''} secrets: [USERTASKS_WEBHOOK_SECRET], retry: true }`
  return `// Posts ${firestore ? 'Firestore document' : 'Realtime Database'} changes at ${path} to a UserTasks workflow.
// 1. firebase functions:secrets:set USERTASKS_WEBHOOK_SECRET   (paste the Firebase connector's webhook secret)
// 2. Add this to your functions source (Node 20+, firebase-functions v6+), then:
//    firebase deploy --only functions:${name}
const { ${firestore ? 'onDocumentWritten' : 'onValueWritten'} } = require('firebase-functions/v2/${firestore ? 'firestore' : 'database'}');
const { defineSecret } = require('firebase-functions/params');
const crypto = require('node:crypto');

const USERTASKS_WEBHOOK_SECRET = defineSecret('USERTASKS_WEBHOOK_SECRET');
const USERTASKS_WEBHOOK_URL = ${jsString(input.webhookUrl)};

// Firestore values → plain JSON (timestamps as ISO text, references as paths).
function plain(value) {
  if (value === null || value === undefined) return null;
  if (typeof value.toDate === 'function') return value.toDate().toISOString();
  if (typeof value.path === 'string' && typeof value.id === 'string' && value.firestore) return value.path;
  if (typeof value.latitude === 'number' && typeof value.longitude === 'number') return { latitude: value.latitude, longitude: value.longitude };
  if (typeof value.toBase64 === 'function') return value.toBase64();
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

async function postToUserTasks(payload) {
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = crypto.createHmac('sha256', USERTASKS_WEBHOOK_SECRET.value()).update(timestamp + '.' + body).digest('hex');
  const res = await fetch(USERTASKS_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-UserTasks-Timestamp': timestamp, 'X-UserTasks-Signature': 'sha256=' + signature, 'X-UserTasks-Event-Id': payload.id },
    body,
  });
  // 5xx / 429: throw so the function retries (UserTasks ignores a repeated event id).
  if (res.status >= 500 || res.status === 429) throw new Error('UserTasks answered ' + res.status);
  if (res.status >= 400) console.error('UserTasks refused the event', res.status, await res.text());
}

exports.${name} = ${firestore ? 'onDocumentWritten' : 'onValueWritten'}(${opts}, async (event) => {
  const before = event.data && event.data.before;
  const after = event.data && event.data.after;
${firestore
    ? `  const beforeData = before && before.exists ? plain(before.data()) : null;
  const afterData = after && after.exists ? plain(after.data()) : null;`
    : `  const beforeData = before && before.exists() ? before.val() : null;
  const afterData = after && after.exists() ? after.val() : null;`}
  await postToUserTasks({
    id: event.id,
    type: event.type,
    source: ${jsString(firestore ? 'firestore' : 'database')},
    kind: beforeData === null ? 'created' : afterData === null ? 'deleted' : 'updated',
    ${firestore ? 'document: event.document' : 'ref: event.ref'},
    params: event.params,
    time: event.time,
    before: beforeData,
    after: afterData,
  });
});
`
}
