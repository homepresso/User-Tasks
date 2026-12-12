/**
 * Pen test 2026-12-09 round 2 (F-1 follow-up): confidential workspace files
 * (data-table files, agent knowledge, workflow files) are private.
 *  - new writes go to task-files-private and are linked through /files;
 *  - every stored link to such a file — legacy Supabase public URLs, public
 *    bases, /files/task-files/…, storage:// references — resolves to the
 *    authorised /files/task-files-private/<key> route;
 *  - /files serves those keys only to members of the owning workspace (from
 *    the key, or the data table's tenant) or with an app-signed URL, reading
 *    the private copy, else the legacy public one;
 *  - server reads (fetchFile) are limited to the run's workspace;
 *  - the copy + backfill job is idempotent;
 *  - brand / display assets stay public.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PublicConfig } from '@/lib/config/public'
import { createLocalStorageProvider } from '@/lib/providers/storage/local'
import type { StorageProvider } from '@/lib/providers/storage/types'
import {
  CONFIDENTIAL_FILES_BUCKET, STORAGE_BUCKETS, bucketPolicy, canonicalStorageObject, isConfidentialFileKey,
} from '@/lib/storage/buckets'
import { confidentialStorageUrl, resolveStorageUrl, storageObjectUrl } from '@/lib/storage/refs'
import { serveStorageFile, type ServeFileDeps } from '@/lib/storage/serve'
import { appSignedFilesUrl } from '@/lib/storage/signing'
import { copyConfidentialObjects, rewriteConfidentialLinks } from '@/lib/storage/confidential-migration'
import { publicBasesFor } from '@/lib/providers/storage/options'
import { ownStorageDenied } from '@/lib/files/resolve-input'
import { linkItems } from '@/lib/apps/link-items'

const SB = 'https://proj.supabase.co'
const APP = 'https://tasks.example.com'
const TABLE = '11111111-1111-4111-8111-111111111111'
const TENANT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TENANT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const supabaseCfg: PublicConfig = { supabaseUrl: SB, supabaseAnonKey: 'anon', appUrl: APP, ssoMicrosoft: false }
const s3Cfg: PublicConfig = { ...supabaseCfg, storage: { provider: 's3', publicBases: { 'task-files': 'https://cdn.example.com/acme-files' } } }
const localCfg: PublicConfig = { ...supabaseCfg, storage: { provider: 'local' } }

describe('bucket rules', () => {
  it('the confidential prefixes, and only those, belong to the private bucket', () => {
    expect(STORAGE_BUCKETS[CONFIDENTIAL_FILES_BUCKET].public).toBe(false)
    for (const key of [`data-tables/${TABLE}/a.pdf`, `agent-knowledge/${TENANT_A}/k.docx`, `workflow-files/${TENANT_A}/r.xlsx`]) {
      expect(isConfidentialFileKey(key)).toBe(true)
      expect(canonicalStorageObject('task-files', key)).toEqual({ bucket: CONFIDENTIAL_FILES_BUCKET, key })
    }
    for (const key of ['integration-icons/x.svg', `form-headers/${TENANT_A}/h.png`, `app-icons/${TENANT_A}/i.svg`, 'data-tables/']) {
      expect(isConfidentialFileKey(key)).toBe(false)
      expect(canonicalStorageObject('task-files', key)).toEqual({ bucket: 'task-files', key })
    }
    // Brand and public assets stay public.
    expect(bucketPolicy('logos')?.public).toBe(true)
    expect(bucketPolicy('brand-fonts')?.public).toBe(true)
    expect(bucketPolicy('task-files')?.public).toBe(true)
  })

  it('a public base URL is never configured for the private bucket', () => {
    const bases = publicBasesFor({ public_base_url: 'https://cdn.example.com/{bucket}' }) ?? {}
    expect(bases['task-files']).toBeDefined()
    expect(bases[CONFIDENTIAL_FILES_BUCKET]).toBeUndefined()
  })
})

describe('resolver: stored links to confidential files', () => {
  const key = `data-tables/${TABLE}/Q3 plan.pdf`
  const enc = `data-tables/${TABLE}/Q3%20plan.pdf`
  const authorised = `${APP}/files/task-files-private/${enc}`

  it.each([
    ['legacy Supabase public URL', `${SB}/storage/v1/object/public/task-files/${enc}`, supabaseCfg],
    ['storage:// reference (task-files)', `storage://task-files/${enc}`, supabaseCfg],
    ['storage:// reference (private)', `storage://task-files-private/${enc}`, localCfg],
    ['/files URL of task-files', `/files/task-files/${enc}`, localCfg],
    ['public base URL (S3 / CDN)', `https://cdn.example.com/acme-files/${enc}`, s3Cfg],
  ])('%s → the authorised route', (_label, stored, config) => {
    expect(resolveStorageUrl(stored, { absolute: true, config })).toBe(authorised)
    expect(confidentialStorageUrl(stored, { config })).toBe(`/files/task-files-private/${enc}`)
  })

  it('keeps a query string and leaves public assets and foreign URLs alone', () => {
    expect(resolveStorageUrl(`${SB}/storage/v1/object/public/task-files/workflow-files/${TENANT_A}/r.xlsx?download=1`, { config: supabaseCfg }))
      .toBe(`/files/task-files-private/workflow-files/${TENANT_A}/r.xlsx?download=1`)
    const icon = `${SB}/storage/v1/object/public/task-files/integration-icons/x.svg`
    expect(resolveStorageUrl(icon, { config: supabaseCfg })).toBe(icon)
    expect(resolveStorageUrl('https://example.org/data-tables/x/y.pdf', { config: supabaseCfg })).toBe('https://example.org/data-tables/x/y.pdf')
    expect(storageObjectUrl('task-files', 'integration-icons/x.svg', { config: supabaseCfg })).toBe(icon)
  })

  it('new objects are linked through /files whatever the provider (never a public object URL)', () => {
    expect(storageObjectUrl(CONFIDENTIAL_FILES_BUCKET, key, { absolute: true, config: supabaseCfg })).toBe(authorised)
    expect(storageObjectUrl(CONFIDENTIAL_FILES_BUCKET, key, { absolute: true, config: s3Cfg })).toBe(authorised)
  })

  it('link chips (apps) open the authorised route', () => {
    const items = linkItems([{ url: `${SB}/storage/v1/object/public/task-files/${enc}`, name: 'Q3 plan.pdf' }])
    expect(items[0].url).toMatch(/\/files\/task-files-private\/data-tables\//)
  })
})

describe('/files serves confidential files to members only', () => {
  let root: string
  let provider: StorageProvider
  const env = { ...process.env }

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY = 'test-encryption-key-for-signing-0123456789'
    root = await mkdtemp(path.join(tmpdir(), 'ut-confidential-'))
    provider = createLocalStorageProvider({ local_root: root })
    // Legacy objects in the public bucket.
    await provider.put('task-files', `data-tables/${TABLE}/old.pdf`, new TextEncoder().encode('legacy-table'), { contentType: 'application/pdf' })
    await provider.put('task-files', `agent-knowledge/${TENANT_A}/k.txt`, new TextEncoder().encode('legacy-knowledge'), { contentType: 'text/plain' })
    await provider.put('task-files', 'integration-icons/x.svg', new TextEncoder().encode('<svg/>'), { contentType: 'image/svg+xml' })
    // A new object in the private bucket.
    await provider.put(CONFIDENTIAL_FILES_BUCKET, `workflow-files/${TENANT_A}/new.txt`, new TextEncoder().encode('private-new'), { contentType: 'text/plain' })
  })
  afterAll(async () => {
    process.env = env
    await rm(root, { recursive: true, force: true })
  })

  const deps = (tenants: string[] | null): ServeFileDeps => ({
    provider: async () => provider,
    sessionTenants: async () => tenants,
    tableTenant: async (id) => (id === TABLE ? TENANT_A : null),
  })
  const serve = (bucket: string, key: string, d: ServeFileDeps, query = '') =>
    serveStorageFile(new Request(`http://app.test/files/${bucket}/${key}${query}`), bucket, key.split('/'), d)

  it('a legacy link under task-files is private: 404 for anonymous / other workspaces, served to members', async () => {
    expect((await serve('task-files', `data-tables/${TABLE}/old.pdf`, deps(null))).status).toBe(404)
    expect((await serve('task-files', `data-tables/${TABLE}/old.pdf`, deps([TENANT_B]))).status).toBe(404)
    const ok = await serve('task-files', `data-tables/${TABLE}/old.pdf`, deps([TENANT_A]))
    expect(ok.status).toBe(200)
    expect(await ok.text()).toBe('legacy-table')
    expect(ok.headers.get('cache-control')).toBe('private, max-age=60')
    expect(ok.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('the private route reads the private copy, else the legacy one', async () => {
    const legacy = await serve(CONFIDENTIAL_FILES_BUCKET, `agent-knowledge/${TENANT_A}/k.txt`, deps([TENANT_A]))
    expect(await legacy.text()).toBe('legacy-knowledge')
    const fresh = await serve(CONFIDENTIAL_FILES_BUCKET, `workflow-files/${TENANT_A}/new.txt`, deps([TENANT_A]))
    expect(await fresh.text()).toBe('private-new')
    expect((await serve(CONFIDENTIAL_FILES_BUCKET, `workflow-files/${TENANT_A}/new.txt`, deps([TENANT_B]))).status).toBe(404)
    // An unknown table has no owner: nobody.
    expect((await serve(CONFIDENTIAL_FILES_BUCKET, `data-tables/22222222-2222-4222-8222-222222222222/x.pdf`, deps([TENANT_A]))).status).toBe(404)
  })

  it('an app-signed URL opens it without a session', async () => {
    const signed = new URL(appSignedFilesUrl(CONFIDENTIAL_FILES_BUCKET, `workflow-files/${TENANT_A}/new.txt`, 60), 'http://app.test')
    expect((await serve(CONFIDENTIAL_FILES_BUCKET, `workflow-files/${TENANT_A}/new.txt`, deps(null), signed.search)).status).toBe(200)
  })

  it('public display assets stay public', async () => {
    const res = await serve('task-files', 'integration-icons/x.svg', deps(null))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toContain('public')
  })

  it('the copy job copies once, leaves the public copy unless asked, and is idempotent', async () => {
    const first = await copyConfidentialObjects(provider)
    expect(first.copied).toBe(2)
    expect(first.failed).toEqual([])
    expect(await provider.head(CONFIDENTIAL_FILES_BUCKET, `data-tables/${TABLE}/old.pdf`)).not.toBeNull()
    expect(await provider.head('task-files', `data-tables/${TABLE}/old.pdf`)).not.toBeNull()
    expect(await provider.head(CONFIDENTIAL_FILES_BUCKET, 'integration-icons/x.svg')).toBeNull()
    const again = await copyConfidentialObjects(provider)
    expect(again.copied).toBe(0)
    expect(again.alreadyPrivate).toBe(2)
    const dry = await copyConfidentialObjects(provider, { dryRun: true, deleteSource: true })
    expect(dry.deletedSource).toBe(2)
    expect(await provider.head('task-files', `data-tables/${TABLE}/old.pdf`)).not.toBeNull()
    const cleanup = await copyConfidentialObjects(provider, { deleteSource: true })
    expect(cleanup.deletedSource).toBe(2)
    expect(await provider.head('task-files', `data-tables/${TABLE}/old.pdf`)).toBeNull()
    // Still served (from the private copy) after the public one is gone.
    const res = await serve('task-files', `data-tables/${TABLE}/old.pdf`, deps([TENANT_A]))
    expect(await res.text()).toBe('legacy-table')
  })
})

describe('backfill rewrite', () => {
  it('rewrites links at any depth and is idempotent', () => {
    const cell = {
      file: { name: 'a.pdf', url: `${SB}/storage/v1/object/public/task-files/data-tables/${TABLE}/a.pdf`, path: `data-tables/${TABLE}/a.pdf` },
      list: [`storage://task-files/workflow-files/${TENANT_A}/r.xlsx`],
      icon: `${SB}/storage/v1/object/public/task-files/integration-icons/x.svg`,
      note: 'plain text',
    }
    const urls = rewriteConfidentialLinks(cell, { refs: false, config: supabaseCfg })
    expect(urls.changed).toBe(true)
    expect(urls.value.file.url).toBe(`${APP}/files/task-files-private/data-tables/${TABLE}/a.pdf`)
    expect(urls.value.list[0]).toBe(`${APP}/files/task-files-private/workflow-files/${TENANT_A}/r.xlsx`)
    expect(urls.value.icon).toBe(cell.icon)
    expect(rewriteConfidentialLinks(urls.value, { refs: false, config: supabaseCfg }).changed).toBe(false)
    const refs = rewriteConfidentialLinks(cell, { refs: true, config: localCfg })
    expect(refs.value.file.url).toBe(`storage://task-files-private/data-tables/${TABLE}/a.pdf`)
    expect(rewriteConfidentialLinks(refs.value, { refs: true, config: localCfg }).changed).toBe(false)
  })
})

describe('server reads are limited to the run’s workspace', () => {
  it('ownStorageDenied: another tenant’s knowledge / workflow file is refused; data-table files are checked by fetchFile', () => {
    expect(ownStorageDenied(`storage://task-files-private/agent-knowledge/${TENANT_B}/k.txt`, TENANT_A)).toBe('another tenant')
    expect(ownStorageDenied(`storage://task-files/agent-knowledge/${TENANT_B}/k.txt`, TENANT_A)).toBe('another tenant')
    expect(ownStorageDenied(`storage://task-files-private/workflow-files/${TENANT_A}/r.xlsx`, TENANT_A)).toBeNull()
    expect(ownStorageDenied(`storage://task-files-private/data-tables/${TABLE}/a.pdf`, TENANT_A)).toBeNull()
  })

  it('fetchFile reads a confidential object for its own workspace only', async () => {
    vi.resetModules()
    const objects: Record<string, string> = {
      [`task-files-private/data-tables/${TABLE}/a.pdf`]: 'table-file',
      [`task-files/agent-knowledge/${TENANT_A}/k.txt`]: 'legacy-knowledge',
    }
    const fake = {
      id: 'local',
      get: async (bucket: string, key: string) => {
        const text = objects[`${bucket}/${key}`]
        return text === undefined ? null : { key, size: text.length, contentType: 'text/plain', etag: null, lastModified: null, cacheControl: null, body: new Response(text).body! }
      },
    }
    vi.doMock('@/lib/providers/storage', () => ({ getStorageProvider: async () => fake, getStorageProviderFor: async () => fake }))
    vi.doMock('@/lib/cron-auth', () => ({
      createServiceClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { tenant_id: TENANT_A }, error: null }) }) }) }) }),
    }))
    const { fetchFile } = await import('@/lib/storage/files')
    const own = await fetchFile(`storage://task-files/data-tables/${TABLE}/a.pdf`, undefined, { tenantId: TENANT_A })
    expect(own.status).toBe(200)
    expect(await own.text()).toBe('table-file')
    expect((await fetchFile(`storage://task-files/data-tables/${TABLE}/a.pdf`, undefined, { tenantId: TENANT_B })).status).toBe(404)
    expect((await fetchFile(`storage://task-files/data-tables/${TABLE}/a.pdf`, undefined, {})).status).toBe(404)
    // Legacy copy (not yet moved) through the private path.
    const legacy = await fetchFile(`storage://task-files-private/agent-knowledge/${TENANT_A}/k.txt`, undefined, { tenantId: TENANT_A })
    expect(await legacy.text()).toBe('legacy-knowledge')
    vi.doUnmock('@/lib/providers/storage')
    vi.doUnmock('@/lib/cron-auth')
  }, 60_000)
})
