import { NextResponse, type NextRequest } from 'next/server'
import { fromSession, isServiceError } from '@/lib/services/context'
import { SSE_HEADERS } from '@/lib/log-export/sse'
import { authorizeSubscriptions, loadAudience, sharedAudience } from '@/lib/realtime/authorize'
import { getRealtimeHub } from '@/lib/realtime/hub'
import { createRealtimeStream } from '@/lib/realtime/stream'
import { limitValue } from '@/lib/limits/state'

/**
 * Realtime change notifications for the SSE realtime provider
 * (REALTIME_PROVIDER=sse; lib/providers/realtime/sse.ts).
 *
 *   GET /api/internal/realtime?s=<subscription key>&s=…
 *
 * Session cookie auth. One connection per browser tab carries every
 * subscription the tab's hooks hold (keys from lib/realtime/topics). Events
 * carry ids only, filtered per subscriber by the same tenant/user rules as
 * the tables' SELECT policies; the client refetches through the normal read
 * APIs. Resume with Last-Event-ID (or `after`). See lib/realtime/stream.ts
 * for the message format.
 */

// Long-lived response: the stream ends itself (`event: reconnect`) before the
// limit and EventSource reconnects with Last-Event-ID.
export const maxDuration = 300
export const dynamic = 'force-dynamic'

const STREAM_END_MARGIN_MS = 10_000
const openStreams = new Map<string, number>()

const NO_STORE = { 'Cache-Control': 'no-store' }

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: NO_STORE })
}

export async function GET(request: NextRequest) {
  const keys = request.nextUrl.searchParams.getAll('s')
  if (keys.length === 0) return fail(400, 'No subscriptions')
  const maxSubscriptions = limitValue('realtime.max_subscriptions')
  if (keys.length > maxSubscriptions) return fail(400, `At most ${maxSubscriptions} subscriptions`)

  const resume = request.headers.get('last-event-id')?.trim() || request.nextUrl.searchParams.get('after')?.trim() || ''
  if (resume && !/^\d{1,16}$/.test(resume)) return fail(400, 'Last-Event-ID must be a timestamp')

  let ctx
  try {
    ctx = await fromSession()
  } catch (error) {
    if (isServiceError(error)) return fail(error.status, error.message)
    throw error
  }
  const userId = ctx.actorId
  if (!userId) return fail(401, 'Not authenticated')
  const db = ctx.db ?? ctx.supabase

  // Open streams per user on this instance (each tab holds one): instance limit realtime.max_streams_per_user.
  if ((openStreams.get(userId) ?? 0) >= limitValue('realtime.max_streams_per_user')) return fail(429, 'Too many realtime connections')
  // Counted before the awaits below: counted after them, a burst of requests
  // all passed the check while the first ones were still authorising.
  openStreams.set(userId, (openStreams.get(userId) ?? 0) + 1)
  const release = () => {
    const n = (openStreams.get(userId) ?? 1) - 1
    if (n <= 0) openStreams.delete(userId)
    else openStreams.set(userId, n)
  }
  let accepted, rejected, audience
  try {
    ;({ accepted, rejected } = await authorizeSubscriptions({ userId, permissions: ctx.permissions, db }, keys))
    audience = await loadAudience(db, userId)
  } catch (error) {
    release()
    throw error
  }

  const stream = createRealtimeStream({
    hub: getRealtimeHub(),
    subscriptions: accepted,
    rejected,
    audience,
    refreshAudience: () => sharedAudience(userId, () => loadAudience(db, userId)),
    lastEventId: resume ? Number(resume) : null,
    signal: request.signal,
    maxMs: maxDuration * 1000 - STREAM_END_MARGIN_MS,
    onClose: release,
  })
  return new NextResponse(stream, { status: 200, headers: SSE_HEADERS })
}
