import type { NextRequest } from 'next/server'
import { getStorageProvider } from '@/lib/providers/storage'
import { serveStorageFile } from '@/lib/storage/serve'

/**
 * Stored files, streamed through the configured StorageProvider:
 *
 *   GET|HEAD /files/<bucket>/<key…>
 *
 * Public buckets need no session; private ones need an app-signed URL or a
 * member of the owning tenant (lib/storage/serve.ts) — for data-table files,
 * the table's tenant. Confidential workspace files are private however they
 * are linked (task-files-private). This is where
 * `storage://` references resolve to with the s3 / local / azure_blob / gcs
 * providers (unless a public base URL is configured).
 */

export const dynamic = 'force-dynamic'

async function sessionTenants(): Promise<string[] | null> {
  const { getSessionDbWithUser } = await import('@/lib/providers/db/session')
  const { supabase, user } = await getSessionDbWithUser()
  if (!user) return null
  const { data, error } = await supabase.rpc('get_user_tenant_ids')
  if (error) return null
  return ((data ?? []) as unknown[]).map((row) =>
    String(typeof row === 'object' && row !== null ? Object.values(row)[0] : row))
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The data table's tenant (service role: the caller's membership is checked against it next). */
async function tableTenant(tableId: string): Promise<string | null> {
  if (!UUID_RE.test(tableId)) return null
  const { requireServiceDb } = await import('@/lib/providers/db')
  const { data, error } = await (requireServiceDb() as any).from('custom_tables').select('tenant_id').eq('id', tableId).maybeSingle()
  if (error || !data?.tenant_id) return null
  return String(data.tenant_id)
}

async function handle(request: NextRequest, { params }: { params: Promise<{ bucket: string; key: string[] }> }) {
  const { bucket, key } = await params
  return serveStorageFile(request, bucket, key, { provider: getStorageProvider, sessionTenants, tableTenant })
}

export const GET = handle
export const HEAD = handle
