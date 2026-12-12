/* eslint-disable @typescript-eslint/no-explicit-any -- event payloads and the service DB client */
import { NextRequest, NextResponse } from 'next/server'
import { getServiceDb } from '@/lib/providers/db'
import { capResponseBody, ResponseBodyTooLargeError } from '@/lib/capped-response'
import { rateLimit } from '@/lib/rate-limit'
import { kickQueueProcessor } from '@/lib/process-queue'
import { handleFirebaseWebhook } from '@/lib/connectors/firebase/webhook'

/**
 * Firestore / Realtime Database changes (posted by the generated Cloud
 * Function, or another backend's signed webhooks) → Webhook-triggered workflows:
 * /api/webhooks/firebase/{integrationId}?hook={workflow webhook slug}[&events=created,updated,deleted]
 * Verified with the Firebase connector's webhook secret (lib/connectors/firebase/webhook).
 */

export const dynamic = 'force-dynamic'

const MAX_BODY_BYTES = 10 * 1024 * 1024 // a Firestore document is at most 1 MiB; before + after with headroom

export async function POST(request: NextRequest, ctx: { params: Promise<{ integrationId: string }> }) {
  const { integrationId } = await ctx.params
  const limited = await rateLimit(`firebase-webhook:${integrationId}`, { max: 600, windowMs: 60_000 })
  if (!limited.ok) {
    return NextResponse.json({ error: 'Too many requests' }, { status: 429, headers: { 'Retry-After': String(Math.max(1, Math.ceil(limited.retryAfterMs / 1000))) } })
  }
  let rawBody: Uint8Array
  try {
    rawBody = new Uint8Array(await capResponseBody(new Response(request.body), MAX_BODY_BYTES).arrayBuffer())
  } catch (error) {
    if (error instanceof ResponseBodyTooLargeError) return NextResponse.json({ error: 'Payload too large' }, { status: 413 })
    throw error
  }
  const db = getServiceDb({ anonFallback: true }) as any
  const url = new URL(request.url)
  try {
    const reply = await handleFirebaseWebhook(
      { integrationId, hook: url.searchParams.get('hook'), events: url.searchParams.get('events'), headers: request.headers, rawBody },
      {
        db,
        store: {
          claim: async (key, ttlMs) => (await (await import('@/lib/providers/cache')).getCacheStore()).setIfAbsent(key, '1', ttlMs),
          release: async (key) => (await (await import('@/lib/providers/cache')).getCacheStore()).delete(key),
        },
        enqueue: async ({ workflowId, tenantId, triggerData }) => {
          const { data, error } = await db.rpc('enqueue_workflow', {
            p_workflow_id: workflowId, p_tenant_id: tenantId, p_task_id: null,
            p_trigger_type: 'webhook_received', p_trigger_data: triggerData, p_priority: 0, p_delay_seconds: 0,
          })
          if (error) return { jobId: null, error: String(error.message ?? error) }
          kickQueueProcessor()
          return { jobId: data ? String(data) : null }
        },
      },
    )
    return NextResponse.json(reply.body, { status: reply.status })
  } catch (error) {
    console.error(`[firebase-webhook] processing failed: ${(error as Error)?.message}`)
    return NextResponse.json({ error: 'Processing failed; the function will retry' }, { status: 500 })
  }
}
