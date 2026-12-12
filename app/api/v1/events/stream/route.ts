import { NextResponse } from 'next/server'
import { apiRoute } from '@/lib/api/route'
import { streamEventsEndpoint } from '@/lib/api-schemas/events'
import { createEventStream, SSE_HEADERS } from '@/lib/log-export/sse'
import { eventsClient, latestEventId, listEvents, resolveEventFilters, resolveTimestamp, splitList, type EventFilters } from '@/lib/services/events'
import { ServiceError } from '@/lib/services/context'
import { acquireSlots } from '@/lib/concurrency-slots'
import { limitValue } from '@/lib/limits/state'

// Long-lived response: the stream ends itself (with an `event: reconnect`
// hint) STREAM_END_MARGIN_MS before this limit so clients resume cleanly.
export const maxDuration = 300
export const dynamic = 'force-dynamic'

const STREAM_END_MARGIN_MS = 10_000
const PAGE_SIZE = 500
/** A stream's slot lapses this long after its server stops renewing it (crash). */
const SLOT_TTL_MS = 60_000
const SLOT_RENEW_MS = 20_000

/** GET /api/v1/events/stream (Server-Sent Events) */
export const GET = apiRoute(streamEventsEndpoint, async ({ request, ctx, query }) => {
  const filters: EventFilters = {
    categories: splitList(query.category),
    types: splitList(query.type),
    min_severity: query.severity,
    workflow_id: query.workflow_id,
    run_id: query.run_id,
    task_id: query.task_id,
    trace_id: query.trace_id,
  }
  // Validate filters and permissions before the 200 goes out.
  resolveEventFilters(ctx, filters)
  // Resolved once: a relative `since` (15m) must not slide with each poll.
  const since = query.since ? resolveTimestamp(query.since, 'since') : undefined

  const lastEventId = request.headers.get('last-event-id')?.trim()
  if (lastEventId && !/^\d{1,19}$/.test(lastEventId)) throw ServiceError.validation('Last-Event-ID must be an event id')
  const resumeFrom = lastEventId || query.after || null
  // Open streams per credential and per workspace (pen test SC-F7): slots in
  // the shared cache store, renewed while the stream runs and freed on close
  // (or by their TTL if this server dies).
  const keyId = ctx.credentialId ?? ctx.actorId ?? 'unknown'
  const slots = await acquireSlots([
    { name: `sse:key:${keyId}`, max: limitValue('api.event_streams_per_key', { tenantId: ctx.tenantId }) },
    { name: `sse:ws:${ctx.tenantId}`, max: limitValue('api.event_streams_per_workspace', { tenantId: ctx.tenantId }) },
  ], SLOT_TTL_MS)
  if (!slots.ok) {
    const perKey = slots.scope.name.startsWith('sse:key:')
    throw new ServiceError('rate_limited', perKey
      ? `Too many open event streams for this API credential (at most ${slots.scope.max}); close one and retry`
      : `Too many open event streams in this workspace (at most ${slots.scope.max}); close one and retry`,
    { status: 429, details: { reason: 'too_many_streams', retry_after: 5 } })
  }
  const lease = slots.lease
  let renewTimer: ReturnType<typeof setInterval> | undefined
  let released = false
  const releaseSlots = () => {
    released = true
    if (renewTimer) clearInterval(renewTimer)
    void lease.release()
  }

  let stream: ReadableStream<Uint8Array>
  try {
    const supabase = await eventsClient(ctx)
    // No resume point and no `since`: start live, from the newest event.
    const after = resumeFrom ?? (since ? null : String(await latestEventId(ctx, supabase)))

    stream = createEventStream({
      after,
      signal: request.signal,
      maxMs: maxDuration * 1000 - STREAM_END_MARGIN_MS,
      fetchPage: (cursor) => listEvents(ctx, { ...filters, since, after: cursor, limit: PAGE_SIZE }),
      onError: (error) => console.error('[api] GET /events/stream read failed:', error),
      onClose: releaseSlots,
    })
  } catch (error) {
    releaseSlots()
    throw error
  }
  if (!released) renewTimer = setInterval(() => { void lease.renew() }, SLOT_RENEW_MS)
  return new NextResponse(stream, { status: 200, headers: SSE_HEADERS })
})
