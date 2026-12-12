import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { fromSession, isServiceError } from '@/lib/services/context'
import { getAppRunStatus, RUN_STATUS_MAX_TICKETS, RUN_STATUS_MAX_WAIT_MS } from '@/lib/services/app-run-status'

/**
 * Background app action runs for the browser's action tray
 * (components/apps/action-tray.tsx): session cookie auth, the same service
 * as POST /api/v1/apps/runs/status. A long poll: answers as soon as one of
 * the runs ended, or after wait_ms (≤ 25 s). A route handler, not a server
 * action, so a waiting poll never holds up the page's other actions.
 */

export const maxDuration = 60
export const dynamic = 'force-dynamic'

const Body = z.object({
  tickets: z.array(z.string().max(2000)).min(1).max(RUN_STATUS_MAX_TICKETS),
  wait_ms: z.number().int().min(0).max(RUN_STATUS_MAX_WAIT_MS).optional(),
})
const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(request: NextRequest) {
  // JSON only: a cross-site form post can't send it without a CORS preflight.
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return NextResponse.json({ error: 'Expected application/json' }, { status: 415, headers: NO_STORE })
  }
  const body = Body.safeParse(await request.json().catch(() => null))
  if (!body.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers: NO_STORE })
  try {
    const ctx = await fromSession()
    return NextResponse.json(await getAppRunStatus(ctx, body.data), { headers: NO_STORE })
  } catch (error) {
    if (isServiceError(error)) return NextResponse.json({ error: error.message }, { status: error.status, headers: NO_STORE })
    throw error
  }
}
