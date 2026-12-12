import { getStorageProvider, getStorageProviderFor } from '@/lib/providers/storage'
import type { SupabaseStorageClient } from '@/lib/providers/storage/supabase'
import type { StorageProvider } from '@/lib/providers/storage/types'
import { bucketPolicy, canonicalStorageObject, CONFIDENTIAL_FILES_BUCKET } from './buckets'
import { formatStorageRef, isStorageRef, parseOwnStorageUrl, resolveStorageUrl, storageObjectUrl } from './refs'
import { getPublicConfig } from '@/lib/config/public'
import { capResponseBody } from '@/lib/capped-response'

/**
 * Server helpers for files the workflow engine and document handlers write
 * and read (task-files-private: workflow files are confidential).
 */

export const TASK_FILES_BUCKET = 'task-files'
export const WORKFLOW_FILES_PREFIX = 'workflow-files/'

export interface StoredWorkflowFile {
  /** Usable absolute URL: the authorised /files/task-files-private/<path> route. */
  url: string
  path: string
  /** `storage://task-files-private/<path>`. */
  ref?: string
}

const ensuredConfidential = new WeakMap<StorageProvider, Promise<void>>()

/**
 * The provider with the private confidential-files bucket ensured (Supabase:
 * the migration creates it; local: a directory; cloud stores: created where
 * the credentials allow, else configured — as form-files).
 */
export async function confidentialFilesStorage(provider?: StorageProvider): Promise<StorageProvider> {
  const storage = provider ?? await getStorageProvider()
  let ready = ensuredConfidential.get(storage)
  if (!ready) {
    ready = storage.ensureBucket(CONFIDENTIAL_FILES_BUCKET, { public: false }).catch(() => { ensuredConfidential.delete(storage) })
    ensuredConfidential.set(storage, ready)
  }
  await ready
  return storage
}

/**
 * Store a confidential workspace file (data-table file, agent knowledge,
 * workflow file) in task-files-private. The result's `url` is the authorised
 * /files route (absolute on APP_URL) and `ref` its storage reference: never a
 * public object URL.
 */
export async function storeConfidentialFile(
  storage: StorageProvider,
  key: string,
  body: Uint8Array | ArrayBuffer | Blob,
  options: { contentType?: string } = {},
): Promise<{ url: string; path: string; ref: string }> {
  await (await confidentialFilesStorage(storage)).put(CONFIDENTIAL_FILES_BUCKET, key, body, options)
  return { url: storageObjectUrl(CONFIDENTIAL_FILES_BUCKET, key, { absolute: true }), path: key, ref: formatStorageRef(CONFIDENTIAL_FILES_BUCKET, key) }
}

/**
 * Store a generated / downloaded file at task-files-private/workflow-files/<tenant>/<uuid>.<ext>.
 * `client` is the caller's service client, used when the provider is Supabase
 * Storage.
 */
export async function storeWorkflowFile(
  client: SupabaseStorageClient,
  tenantId: string,
  body: Uint8Array | ArrayBuffer,
  ext: string,
  contentType: string,
): Promise<StoredWorkflowFile> {
  const path = `${WORKFLOW_FILES_PREFIX}${tenantId}/${crypto.randomUUID()}.${ext}`
  return storeConfidentialFile(await getStorageProviderFor(client), path, body, { contentType })
}

/**
 * A confidential object for a server read on behalf of `tenantId`: the
 * private copy, else the legacy public one (same key); null when it is
 * missing or belongs to another workspace (data-table files: the table's
 * tenant).
 */
export async function readConfidentialObject(key: string, tenantId: string | null | undefined) {
  if (!tenantId) return null
  const policy = bucketPolicy(CONFIDENTIAL_FILES_BUCKET)!
  const { storageObjectOwner } = await import('./serve')
  const owner = await storageObjectOwner(policy, key, async (tableId) => {
    const { createServiceClient } = await import('@/lib/cron-auth')
    const { data } = await (createServiceClient() as any).from('custom_tables').select('tenant_id').eq('id', tableId).maybeSingle()
    return data?.tenant_id ? String(data.tenant_id) : null
  })
  if (!owner || owner !== tenantId) return null
  const storage = await getStorageProvider()
  return (await storage.get(CONFIDENTIAL_FILES_BUCKET, key)) ?? (policy.legacyBucket ? await storage.get(policy.legacyBucket, key) : null)
}

/**
 * The string fetchFile() takes for a file-ish workflow value: a form
 * attachment object → its `storage://form-files/…` reference; another file
 * object (`{ url }`, `{ file_url }`) → its URL; a list → its first file;
 * anything else → String(value).
 */
export function fileSource(value: unknown): string {
  // A file object passed as JSON text (e.g. an uploaded prompt file handed to a reference input).
  if (typeof value === 'string') {
    const t = value.trim()
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try { return fileSource(JSON.parse(t)) } catch { /* not JSON: a plain string */ }
    }
  }
  if (Array.isArray(value)) return value.length ? fileSource(value[0]) : ''
  if (value && typeof value === 'object') {
    const v = value as Record<string, unknown>
    if (typeof v.storage_ref === 'string' && v.storage_ref.startsWith('storage://form-files/')) return v.storage_ref
    if (typeof v.url === 'string') return v.url
    if (typeof v.file_url === 'string') return v.file_url
    if (typeof v.ref === 'string') return v.ref
    // An uploaded file record ({ id, name, mime_type, size }, form attachments and prompt uploads):
    // its attachment link, which fetchFile reads through the run's workspace only.
    if (typeof v.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.id) && typeof v.name === 'string') return `/attachments/${v.id.toLowerCase()}`
  }
  return value === null || value === undefined ? '' : String(value)
}

/**
 * fetch() for a file URL a workflow references. Form attachments (their
 * `storage://form-files/…` reference or /attachments/<id> link) are read
 * through the storage provider for the run's tenant only (`tenantId`; none
 * → 404). Own stored objects are read through the storage provider when it
 * isn't Supabase (no HTTP round trip to the app's own /files route, and it
 * works where APP_URL isn't reachable from the server); `storage://`
 * references are resolved first. URLs on the app's own origins (Supabase
 * URL, APP_URL) are a plain fetch as before; any other URL goes through the
 * egress guard (safeFetch: every redirect hop checked, private targets only
 * via EGRESS_PRIVATE_ALLOW, metadata never).
 */
export async function fetchFile(url: string, init?: RequestInit, options: { tenantId?: string | null } = {}): Promise<Response> {
  const { formFileTarget, readWorkflowFile } = await import('@/lib/services/form-files')
  if (formFileTarget(url)) {
    if (!options.tenantId) return new Response('Not found', { status: 404 })
    const { createServiceClient } = await import('@/lib/cron-auth')
    const file = await readWorkflowFile(createServiceClient() as never, options.tenantId, url)
    if (!file) return new Response('Not found', { status: 404 })
    return new Response(file.bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        'content-type': file.mime_type,
        'content-length': String(file.size),
        'content-disposition': `attachment; filename="${file.name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
      },
    })
  }
  const own = parseOwnStorageUrl(url)
  // Confidential workspace files: the run's workspace only, read through the provider (private bucket).
  if (own && canonicalStorageObject(own.bucket, own.key).bucket === CONFIDENTIAL_FILES_BUCKET) {
    const object = await readConfidentialObject(own.key, options.tenantId)
    if (!object) return new Response('Not found', { status: 404 })
    const headers: Record<string, string> = { 'content-type': object.contentType ?? 'application/octet-stream' }
    if (object.size) headers['content-length'] = String(object.size)
    const name = own.key.split('/').pop()
    if (name) headers['content-disposition'] = `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"`
    return new Response(object.body, { status: 200, headers })
  }
  const target = isStorageRef(url) ? resolveStorageUrl(url, { absolute: true }) : url
  if (own) {
    const storage = await getStorageProvider()
    if (storage.id !== 'supabase') {
      const object = await storage.get(own.bucket, own.key)
      if (!object) return new Response('Not found', { status: 404 })
      const headers: Record<string, string> = { 'content-type': object.contentType ?? 'application/octet-stream' }
      if (object.size) headers['content-length'] = String(object.size)
      const name = own.key.split('/').pop()
      if (name) headers['content-disposition'] = `attachment; filename="${name.replace(/["\\]/g, '_')}"`
      return new Response(object.body, { status: 200, headers })
    }
  }
  // The app's own storage / file routes (configured origins) as before;
  // anything else a workflow names is egress-guarded on every redirect hop.
  if (isFirstPartyUrl(target)) return fetchFirstParty(target, init)
  const { safeFetch } = await import('@/lib/egress-guard')
  // Capped (WORKFLOW_DOWNLOAD_MAX_BYTES): callers read the body into memory.
  return capResponseBody(await safeFetch(target, init, { maxRedirects: 5 }))
}

const FIRST_PARTY_MAX_REDIRECTS = 5

/**
 * A plain fetch for the app's own origins, but redirects are followed by
 * hand: a hop that stays on the app's origins is fetched the same way, and
 * the first hop that leaves them goes through the egress guard (safeFetch,
 * capped). Plain fetch() followed every redirect itself, so an own URL that
 * bounces elsewhere (the OAuth authorize endpoint redirects errors to a
 * registered client's redirect_uri: any https host, or http://localhost on
 * any port) reached loopback and internal services past the guard.
 */
async function fetchFirstParty(target: string, init?: RequestInit): Promise<Response> {
  let current = target
  let currentInit: RequestInit = { ...init, redirect: 'manual' }
  for (let hop = 0; hop <= FIRST_PARTY_MAX_REDIRECTS; hop++) {
    const res = await fetch(current, currentInit)
    const location = res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get('location') : null
    if (!location) return res
    await res.body?.cancel().catch(() => {})
    const next = new URL(location, current).toString()
    // 303 (and 301/302 after POST) continue as GET without a body, as fetch does.
    const verb = String(currentInit.method ?? 'GET').toUpperCase()
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && verb === 'POST')) {
      const { body: _body, ...rest } = currentInit
      currentInit = { ...rest, method: 'GET' }
    }
    if (!isFirstPartyUrl(next)) {
      const { safeFetch } = await import('@/lib/egress-guard')
      // Credentials meant for the app's own origin never leave it.
      const { redirect: _redirect, ...rest } = currentInit
      return capResponseBody(await safeFetch(next, { ...rest, headers: withoutCredentials(rest.headers) }, { maxRedirects: Math.max(0, FIRST_PARTY_MAX_REDIRECTS - hop - 1) }))
    }
    current = next
  }
  throw new Error(`Too many redirects fetching ${new URL(target).origin}`)
}

/** Header names that carry credentials: never forwarded off the app's own origins. */
const CREDENTIAL_HEADER_RE = /^(authorization|cookie|proxy-authorization|apikey|x-api-key|api-key)$/i

function withoutCredentials(headers: HeadersInit | undefined): Record<string, string> {
  const entries = headers instanceof Headers ? [...headers.entries()] : Array.isArray(headers) ? headers : Object.entries(headers ?? {})
  const out: Record<string, string> = {}
  for (const [k, v] of entries) if (!CREDENTIAL_HEADER_RE.test(k)) out[k] = String(v)
  return out
}

/** Same origin as the configured Supabase URL or APP_URL (the app's own storage and file routes). */
function isFirstPartyUrl(target: string): boolean {
  let origin: string
  try { origin = new URL(target).origin } catch { return false }
  const config = getPublicConfig()
  return [config.supabaseUrl, config.appUrl].some((base) => {
    if (!base) return false
    try { return new URL(base).origin === origin } catch { return false }
  })
}
