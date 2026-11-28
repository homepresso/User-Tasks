import { NextRequest, NextResponse } from 'next/server'
import { requireServiceAuth } from '@/lib/cron-auth'
import { purgeExpiredUserJobs } from '@/lib/user-jobs/runner'
import { purgeStaleImportUploads } from '@/lib/services/import-uploads'

/**
 * Delete expired background jobs and their stored files, and data-import
 * uploads that never became an import (job registry
 * `user-jobs-cleanup`, every 15 minutes). Processor secret required.
 */

export const dynamic = 'force-dynamic'

async function handle(request: NextRequest) {
  const unauthorized = requireServiceAuth(request)
  if (unauthorized) return unauthorized
  const deadline = Date.now() + 20_000
  const jobs = await purgeExpiredUserJobs({ deadline })
  const importUploads = await purgeStaleImportUploads({ deadline }).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))
  return NextResponse.json({ ok: true, ...jobs, import_uploads: importUploads })
}

export const GET = handle
export const POST = handle
