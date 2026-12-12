import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { fromSession, isServiceError } from '@/lib/services/context'
import { runUiRead } from '@/lib/services/ui-reads'
import { MAX_READS_PER_BATCH, READ_STREAM_TYPE } from '@/lib/server-read'
import { runInRequestScope } from '@/lib/request-scope'

/**
 * Dashboard reads (providers phase 4): the browser's batched serverRead()
 * calls (lib/server-read.ts). Session cookie auth; each read runs as the
 * user on the cookie-bound client, so RLS applies as it did to the browser
 * queries these replace.
 *
 *  - The reads of one batch share a request scope (lib/request-scope.ts):
 *    work they would repeat (an app page, the viewer's role, a reference
 *    row) runs once.
 *  - Accept: application/x-ndjson — one line per read as soon as it is done
 *    ({"i": <index>, "r": <result>}), so a fast widget is not held back by a
 *    slow one in the same batch. Otherwise one JSON body, results in
 *    request order.
 */

const Body = z.object({
  reads: z.array(z.object({ name: z.string().min(1).max(100), args: z.unknown().optional() })).min(1).max(MAX_READS_PER_BATCH),
})

const NO_STORE = { 'Cache-Control': 'no-store' }

export async function POST(request: NextRequest) {
  // JSON only: a cross-site form post can't send it without a CORS preflight.
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return NextResponse.json({ error: 'Expected application/json' }, { status: 415, headers: NO_STORE })
  }
  const body = Body.safeParse(await request.json().catch(() => null))
  if (!body.success) return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers: NO_STORE })

  let ctx
  try {
    ctx = await fromSession()
  } catch (error) {
    if (isServiceError(error)) return NextResponse.json({ error: error.message }, { status: error.status, headers: NO_STORE })
    throw error
  }

  const reads = body.data.reads
  if (request.headers.get('accept')?.includes(READ_STREAM_TYPE)) {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // runUiRead never throws (failures are results), so every read gets its line.
        let open = true
        const send = (i: number, r: unknown) => {
          if (!open) return
          let line: string
          try { line = JSON.stringify({ i, r }) } catch { line = JSON.stringify({ i, r: { ok: false, error: 'Read failed', status: 500 } }) }
          try { controller.enqueue(encoder.encode(`${line}\n`)) } catch { open = false }
        }
        void runInRequestScope(() => Promise.all(reads.map(async (read, i) => send(i, await runUiRead(ctx, read)))))
          .finally(() => { if (open) { open = false; controller.close() } })
      },
    })
    return new Response(stream, { headers: { ...NO_STORE, 'Content-Type': `${READ_STREAM_TYPE}; charset=utf-8`, 'X-Accel-Buffering': 'no' } })
  }
  const results = await runInRequestScope(() => Promise.all(reads.map((read) => runUiRead(ctx, read))))
  return NextResponse.json({ results }, { headers: NO_STORE })
}
