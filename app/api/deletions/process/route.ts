import { NextRequest, NextResponse } from 'next/server'
import { kickDeletionProcessor, processDeletionQueueBatch } from '@/lib/deletion-queue'
import { requireServiceAuth } from '@/lib/cron-auth'

export const maxDuration = 60

/** Longest time budget a caller may ask for (the function is stopped at maxDuration). */
const MAX_BUDGET_MS = 45_000

export async function POST(request: NextRequest) {
  const unauthorized = requireServiceAuth(request)
  if (unauthorized) return unauthorized

  let body: any = {}
  try {
    body = await request.json()
  } catch {
    // empty body is fine
  }

  const budgetMs = Number(body.budget_ms)
  const result = await processDeletionQueueBatch({
    batchSize: body.batch_size ?? 10,
    workerId: body.worker_id,
    budgetMs: Number.isFinite(budgetMs) && budgetMs > 0 ? Math.min(budgetMs, MAX_BUDGET_MS) : undefined,
    concurrency: body.concurrency,
  })
  // A kicked pass that stopped with jobs left (and got some done) starts the next one.
  if (body.continue === true && result.more && result.processed > 0) kickDeletionProcessor()

  return NextResponse.json(result)
}
