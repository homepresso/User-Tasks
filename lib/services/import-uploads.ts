/**
 * Direct-to-storage uploads for data-table imports.
 *
 * A hosted (serverless) instance refuses request bodies over ~4.5 MB, so a
 * 25 MB workbook cannot reach the import through the app. Instead:
 *
 *  1. createImportUpload: the wizard asks for a time-limited upload URL from
 *     the storage provider (createUploadUrl) for ONE random key,
 *     `imports/<tenant>/<uuid>` in the private `job-results` bucket, and gets
 *     a signed token naming that key, the tenant and the person.
 *  2. The browser PUTs the file straight to storage.
 *  3. resolveImportUpload: the import job is started with the token. The
 *     server checks the signature, that the token is this workspace's and this
 *     person's and has not expired, that the key is under this workspace's
 *     imports prefix, and that the object exists and is within the size cap.
 *     The job runner then copies the object to the job's input (server-side
 *     copy) and deletes the upload; the import reads it as any job input
 *     (size cap, gzip cap, .xlsx guard: lib/services/data-import).
 *  4. purgeStaleImportUploads (job `user-jobs-cleanup`) deletes uploads that
 *     never became an import, after IMPORT_UPLOAD_ORPHAN_HOURS.
 *
 * Providers without signed uploads (local disk) answer `{ mode: 'server' }`:
 * the wizard sends the file through the app as before (self-hosted, no
 * platform body limit). The REST API and MCP keep their in-request paths.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { requireSigningKey, signingKeys } from '@/lib/config/signing'
import { getStorageProvider, type StorageProvider } from '@/lib/providers/storage'
import { DATA_IMPORT_LIMITS } from '@/lib/data-import/parse'
import { JOB_RESULTS_BUCKET } from '@/lib/user-jobs/store'
import { requirePerm, ServiceError, type ServiceContext } from './context'

export const IMPORT_UPLOAD_PREFIX = 'imports/'
/** How long the browser has to start the upload. */
export const IMPORT_UPLOAD_URL_TTL_SECONDS = 10 * 60
/** How long a token may be used to start the import after it was issued. */
export const IMPORT_UPLOAD_TOKEN_TTL_MS = 2 * 60 * 60 * 1000
/** Uploads that never became an import are deleted after this long. */
export const IMPORT_UPLOAD_ORPHAN_HOURS = 24

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ImportUploadTarget =
  | { mode: 'server' }
  | { mode: 'direct'; token: string; url: string; method: 'PUT'; headers: Record<string, string>; expires_at: string }

interface TokenBody { v: 1; t: string; u: string | null; k: string; exp: number }

const b64url = (buf: Buffer) => buf.toString('base64url')

function mac(key: Buffer, payload: string): Buffer {
  return createHmac('sha256', key).update(`import_upload\n${payload}`).digest()
}

function signToken(body: TokenBody): string {
  const payload = b64url(Buffer.from(JSON.stringify(body)))
  return `${payload}.${b64url(mac(requireSigningKey(), payload))}`
}

function readToken(token: unknown): TokenBody | null {
  if (typeof token !== 'string' || token.length > 2_000) return null
  const [payload, sig, extra] = token.split('.')
  if (!payload || !sig || extra !== undefined) return null
  const given = Buffer.from(sig, 'base64url')
  let ok = false
  for (const { key } of signingKeys()) {
    const want = mac(key, payload)
    if (want.length === given.length && timingSafeEqual(want, given)) ok = true
  }
  if (!ok) return null
  try {
    const body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as TokenBody
    return body && body.v === 1 && typeof body.k === 'string' && typeof body.t === 'string' && typeof body.exp === 'number' ? body : null
  } catch {
    return null
  }
}

/** The key an upload of this workspace may use: `imports/<tenant>/<uuid>`. */
export function importUploadKey(tenantId: string, id: string = randomUUID()): string {
  return `${IMPORT_UPLOAD_PREFIX}${tenantId}/${id}`
}

function isTenantUploadKey(key: string, tenantId: string): boolean {
  const prefix = `${IMPORT_UPLOAD_PREFIX}${tenantId}/`
  return key.startsWith(prefix) && UUID.test(key.slice(prefix.length))
}

let bucketReady: Promise<void> | null = null
async function storage(): Promise<StorageProvider> {
  const provider = await getStorageProvider()
  bucketReady ??= provider.ensureBucket(JOB_RESULTS_BUCKET, { public: false }).catch(() => { bucketReady = null })
  await bucketReady
  return provider
}

/** A signed upload URL for one import file, or `{ mode: 'server' }` when the provider has none. */
export async function createImportUpload(ctx: ServiceContext, input: { file_name: string; size: number; content_type?: string | null }): Promise<ImportUploadTarget> {
  requirePerm(ctx, 'data.manage_rows')
  const size = Number(input.size)
  if (!Number.isSafeInteger(size) || size <= 0) throw ServiceError.validation('The file is empty')
  if (size > DATA_IMPORT_LIMITS.maxBytes) {
    throw ServiceError.validation(`The file is larger than ${DATA_IMPORT_LIMITS.maxBytes / 1024 / 1024} MB`)
  }
  const provider = await storage()
  if (typeof provider.createUploadUrl !== 'function') return { mode: 'server' }
  const key = importUploadKey(ctx.tenantId)
  const contentType = typeof input.content_type === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(input.content_type) ? input.content_type : 'application/octet-stream'
  // contentLength: providers that sign it (S3) refuse a body of any other size.
  const target = await provider.createUploadUrl(JOB_RESULTS_BUCKET, key, { contentType, ttlSeconds: IMPORT_UPLOAD_URL_TTL_SECONDS, contentLength: size })
  const token = signToken({ v: 1, t: ctx.tenantId, u: ctx.actorId ?? null, k: key, exp: Date.now() + IMPORT_UPLOAD_TOKEN_TTL_MS })
  return { mode: 'direct', token, url: target.url, method: target.method, headers: target.headers, expires_at: new Date(Date.now() + IMPORT_UPLOAD_URL_TTL_SECONDS * 1000).toISOString() }
}

/**
 * The uploaded object a token names, after every check: signature, this
 * workspace, this person, not expired, a key under this workspace's imports
 * prefix, the object present and within the size cap. Throws ServiceError.
 */
export async function resolveImportUpload(ctx: ServiceContext, token: unknown): Promise<{ bucket: string; key: string; size: number }> {
  const body = readToken(token)
  const refuse = () => ServiceError.validation('The uploaded file is not available: upload it again')
  if (!body) throw refuse()
  if (body.t !== ctx.tenantId || (body.u ?? null) !== (ctx.actorId ?? null) || body.exp < Date.now() || !isTenantUploadKey(body.k, ctx.tenantId)) throw refuse()
  const provider = await storage()
  const info = await provider.head(JOB_RESULTS_BUCKET, body.k)
  if (!info) throw refuse()
  if (info.size > DATA_IMPORT_LIMITS.maxBytes) {
    await provider.delete(JOB_RESULTS_BUCKET, [body.k]).catch(() => undefined)
    throw ServiceError.validation(`The file is larger than ${DATA_IMPORT_LIMITS.maxBytes / 1024 / 1024} MB`)
  }
  return { bucket: JOB_RESULTS_BUCKET, key: body.k, size: info.size }
}

/** Delete one upload (missing is fine). */
export async function deleteImportUpload(key: string): Promise<void> {
  if (!key.startsWith(IMPORT_UPLOAD_PREFIX)) return
  const provider = await storage()
  await provider.delete(JOB_RESULTS_BUCKET, [key])
}

/** Uploads under imports/ older than IMPORT_UPLOAD_ORPHAN_HOURS (never started as an import). */
export async function purgeStaleImportUploads(options: { now?: number; deadline?: number; olderThanMs?: number } = {}): Promise<{ deleted: number }> {
  const provider = await storage()
  const cutoff = (options.now ?? Date.now()) - (options.olderThanMs ?? IMPORT_UPLOAD_ORPHAN_HOURS * 60 * 60 * 1000)
  let deleted = 0
  let cursor: string | null = null
  do {
    if (options.deadline && Date.now() >= options.deadline) break
    const page = await provider.list(JOB_RESULTS_BUCKET, IMPORT_UPLOAD_PREFIX, { limit: 1000, cursor })
    cursor = page.cursor
    const stale = page.objects
      .filter((o) => o.key.startsWith(IMPORT_UPLOAD_PREFIX))
      .filter((o) => { const at = o.lastModified ? Date.parse(o.lastModified) : NaN; return Number.isFinite(at) && at < cutoff })
      .map((o) => o.key)
    if (stale.length) {
      await provider.delete(JOB_RESULTS_BUCKET, stale)
      deleted += stale.length
    }
  } while (cursor)
  return { deleted }
}
