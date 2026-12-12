import { NextRequest, NextResponse } from 'next/server'
import { requireServiceAuth } from '@/lib/cron-auth'
import { runDueWorkspacePurges } from '@/lib/services/instance-admin/deletion'

/**
 * Purge workspaces scheduled for deletion whose grace period has passed
 * (job registry `workspace-purge`, every 15 minutes; see
 * lib/services/instance-admin/deletion.ts). Processor secret required.
 */

export const dynamic = 'force-dynamic'
export const maxDuration = 60

async function handle(request: NextRequest) {
  const unauthorized = requireServiceAuth(request)
  if (unauthorized) return unauthorized
  return NextResponse.json({ ok: true, ...(await runDueWorkspacePurges({ deadline: Date.now() + 50_000 })) })
}

export const GET = handle
export const POST = handle
