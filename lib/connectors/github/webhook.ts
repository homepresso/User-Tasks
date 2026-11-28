/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub JSON payloads and test doubles */
/**
 * Inbound GitHub webhooks as a workflow trigger (server only).
 *
 *   POST /api/webhooks/github/{integrationId}?hook={workflow webhook slug}[&events=push,pull_request]
 *
 *  - The workspace and secret come from the GitHub connector integration in
 *    the URL (active, type github) — never from the payload. Every delivery
 *    is verified with that integration's webhook secret
 *    (X-Hub-Signature-256: HMAC-SHA256 of the raw body, constant-time
 *    compare) before anything is read from it.
 *  - The workflow is the Webhook-triggered workflow whose webhook slug is
 *    `hook`, in the same workspace; GitHub cannot send its API key, so the
 *    signature takes its place.
 *  - X-GitHub-Delivery is claimed once (shared cache store, 7 days): a
 *    redelivery of a processed delivery is acknowledged and ignored.
 *  - ping events are answered without starting anything; `events` limits
 *    which event types start the workflow.
 *
 * The workflow gets the payload's fields as variables (as the generic
 * webhook does) plus github_event, github_delivery, github_action,
 * github_repository and github_sender, and the webhook's payload mappings.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { decryptSensitiveFields } from '@/lib/secret-fields'

export const GITHUB_DELIVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000

export function githubSignature(rawBody: Uint8Array, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
}

/** Constant-time check of X-Hub-Signature-256. */
export function verifyGitHubSignature(rawBody: Uint8Array, header: string | null | undefined, secret: string): boolean {
  if (!secret || typeof header !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(header.trim())) return false
  const expected = Buffer.from(githubSignature(rawBody, secret))
  const given = Buffer.from(header.trim().toLowerCase())
  return expected.length === given.length && timingSafeEqual(expected, given)
}

export interface DeliveryStore {
  /** true when this call claimed the key. */
  claim(key: string, ttlMs: number): Promise<boolean>
  release(key: string): Promise<void>
}

export interface GitHubWebhookDeps {
  db: SupabaseClient
  store: DeliveryStore
  /** Queue the workflow run (enqueue_workflow + processor kick). */
  enqueue: (args: { workflowId: string; tenantId: string; triggerData: Record<string, any> }) => Promise<{ jobId: string | null; error?: string }>
}

export interface GitHubWebhookRequest {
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

export async function handleGitHubWebhook(req: GitHubWebhookRequest, deps: GitHubWebhookDeps): Promise<WebhookReply> {
  if (!UUID_RE.test(req.integrationId)) return { status: 404, body: { error: 'Not found' } }
  const { data: row } = await (deps.db as any).from('integrations').select('id, tenant_id, type, config, is_active')
    .eq('id', req.integrationId).eq('type', 'github').maybeSingle()
  if (!row || row.is_active === false) return { status: 404, body: { error: 'Not found' } }

  const config = decryptSensitiveFields(row.config ?? {}) as Record<string, any>
  const secret = String(config?.auth_config?.webhook_secret ?? '')
  if (!secret) return { status: 409, body: { error: 'Set a webhook secret on the GitHub connector first; unsigned deliveries are refused' } }
  if (!verifyGitHubSignature(req.rawBody, req.headers.get('x-hub-signature-256'), secret)) {
    return { status: 401, body: { error: 'Invalid or missing X-Hub-Signature-256' } }
  }

  const event = String(req.headers.get('x-github-event') ?? '').trim()
  const delivery = String(req.headers.get('x-github-delivery') ?? '').trim()
  if (!event || !delivery || delivery.length > 100) return { status: 400, body: { error: 'Missing X-GitHub-Event or X-GitHub-Delivery' } }
  if (event === 'ping') return { status: 200, body: { ok: true, pong: true } }

  const wanted = String(req.events ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (wanted.length && !wanted.includes(event)) return { status: 200, body: { ok: true, ignored: true, reason: `event ${event} is not in events` } }

  const hook = String(req.hook ?? '').trim()
  if (!hook) return { status: 400, body: { error: 'Missing ?hook=<workflow webhook slug>' } }
  const { data: webhook } = await (deps.db as any).from('workflow_webhooks')
    .select('id, tenant_id, payload_mapping, receive_count, workflow:workflows(id, is_active, trigger_type, published_version_id)')
    .eq('slug', hook).eq('tenant_id', row.tenant_id).eq('is_active', true).maybeSingle()
  if (!webhook) return { status: 404, body: { error: 'Workflow webhook not found or inactive' } }
  const workflow = webhook.workflow as any
  if (!workflow || !workflow.is_active) return { status: 200, body: { ok: true, queued: false, reason: 'Workflow is inactive' } }
  if (workflow.trigger_type === 'middleware_received') return { status: 409, body: { error: 'Middleware (request/response) workflows cannot be started by GitHub webhooks; use a Webhook trigger' } }

  let payload: Record<string, any> = {}
  try {
    const text = Buffer.from(req.rawBody).toString('utf8')
    const contentType = String(req.headers.get('content-type') ?? '')
    if (contentType.includes('application/x-www-form-urlencoded')) {
      const form = new URLSearchParams(text)
      payload = JSON.parse(form.get('payload') ?? '{}')
    } else if (text.trim()) payload = JSON.parse(text)
  } catch {
    return { status: 400, body: { error: 'The payload is not valid JSON' } }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {}

  const claimKey = `idem:github:delivery:${row.id}:${delivery}`
  if (!(await deps.store.claim(claimKey, GITHUB_DELIVERY_TTL_MS))) return { status: 200, body: { ok: true, duplicate: true } }

  const variables: Record<string, any> = {
    _raw: payload,
    ...payload,
    github_event: event,
    github_delivery: delivery,
    github_action: typeof payload.action === 'string' ? payload.action : null,
    github_repository: payload.repository?.full_name ?? null,
    github_sender: payload.sender?.login ?? null,
  }
  for (const mapping of Array.isArray(webhook.payload_mapping) ? webhook.payload_mapping : []) {
    const value = nested(payload, mapping?.incoming_field)
    if (value !== undefined && typeof mapping?.variable_name === 'string') variables[mapping.variable_name] = value
  }

  const queued = await deps.enqueue({ workflowId: String(workflow.id), tenantId: String(row.tenant_id), triggerData: { ...variables, _version_id: workflow.published_version_id ?? null } })
  if (queued.error) {
    await deps.store.release(claimKey).catch(() => {})
    return { status: 503, body: { error: 'Could not queue the workflow; redeliver from GitHub' } }
  }
  await (deps.db as any).from('workflow_webhooks')
    .update({ last_received_at: new Date().toISOString(), receive_count: (webhook.receive_count ?? 0) + 1 })
    .eq('id', webhook.id).then(() => undefined, () => undefined)
  return { status: 202, body: { ok: true, queued: true, job_id: queued.jobId, event, delivery } }
}
