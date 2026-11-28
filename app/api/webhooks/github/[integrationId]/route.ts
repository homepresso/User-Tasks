/* eslint-disable @typescript-eslint/no-explicit-any -- GitHub JSON payloads and test doubles */
import { NextRequest, NextResponse } from 'next/server'
import { getServiceDb } from '@/lib/providers/db'
import { capResponseBody, ResponseBodyTooLargeError } from '@/lib/capped-response'
import { rateLimit } from '@/lib/rate-limit'
import { kickQueueProcessor } from '@/lib/process-queue'
import { handleGitHubWebhook } from '@/lib/connectors/github/webhook'

/**
 * GitHub webhooks → Webhook-triggered workflows:
 * /api/webhooks/github/{integrationId}?hook={workflow webhook slug}[&events=push,pull_request]
 * Verified with the GitHub connector's webhook secret (lib/connectors/github/webhook).
 */

export const dynamic = 'force-dynamic'

const MAX_BODY_BYTES = 25 * 1024 * 1024 // GitHub caps payloads at 25 MB

export async function POST(request: NextRequest, ctx: { params: Promise<{ integrationId: string }> }) {
  const { integrationId } = await ctx.params
  const limited = await rateLimit(`github-webhook:${integrationId}`, { max: 600, windowMs: 60_000 })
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
    const reply = await handleGitHubWebhook(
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
    console.error(`[github-webhook] processing failed: ${(error as Error)?.message}`)
    return NextResponse.json({ error: 'Processing failed — redeliver from GitHub' }, { status: 500 })
  }
}
