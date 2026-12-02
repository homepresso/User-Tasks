/**
 * Direct-to-storage uploads for data imports (lib/services/import-uploads):
 * the signed token is bound to one key under imports/<tenant>/, the
 * workspace and the person; the upload becomes the job's input by a storage
 * copy and is then deleted; orphans are swept. Local storage provider.
 */
import { mkdtemp, rm, utimes } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocalStorageProvider } from '@/lib/providers/storage/local'
import type { StorageProvider } from '@/lib/providers/storage/types'
import { createMemorySupabase } from './fixtures/supabase-memory'

/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles */

process.env.WORKFLOW_SIGNING_SECRET ??= 'import-uploads-test-signing-secret-0123456789'

let provider: StorageProvider
let issued: string[] = []
vi.mock('@/lib/providers/storage', async (orig) => ({ ...(await orig() as object), getStorageProvider: async () => provider }))

const uploads = await import('@/lib/services/import-uploads')
const { enqueueUserJob } = await import('@/lib/user-jobs/runner')
const { readJobObject, JOB_RESULTS_BUCKET } = await import('@/lib/user-jobs/store')
const { DATA_IMPORT_LIMITS } = await import('@/lib/data-import/parse')

const A = '0b100000-0000-4000-8000-00000000000a'
const B = '0b100000-0000-4000-8000-00000000000b'
const ME = '0b100000-0000-4000-8000-0000000000c1'
const OTHER = '0b100000-0000-4000-8000-0000000000c2'
const ctx = (tenantId = A, actorId: string | null = ME) => ({ tenantId, actorId, permissions: new Set(['data.manage_rows']), authKind: 'session', source: 'ui' }) as any

let root: string
/** Local provider plus a signed-upload stub (what S3 / Supabase give). */
async function freshProvider(direct: boolean) {
  root = await mkdtemp(path.join(os.tmpdir(), 'import-uploads-'))
  const local = createLocalStorageProvider({ local_root: root })
  issued = []
  provider = direct
    ? Object.assign(Object.create(local), local, {
        async createUploadUrl(bucket: string, key: string, opts: { contentType: string; contentLength?: number }) {
          issued.push(key)
          return { url: `https://storage.test/${bucket}/${key}?len=${opts.contentLength}`, method: 'PUT' as const, headers: { 'Content-Type': opts.contentType } }
        },
      })
    : local
}
const roots: string[] = []
beforeEach(async () => { await freshProvider(true); roots.push(root) })
afterAll(async () => { for (const r of roots) await rm(r, { recursive: true, force: true }) })

async function uploaded(bytes: Uint8Array, as = ctx()) {
  const target = await uploads.createImportUpload(as, { file_name: 'orders.xlsx', size: bytes.byteLength, content_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })
  if (target.mode !== 'direct') throw new Error('expected a direct upload')
  // The browser's PUT.
  await provider.put(JOB_RESULTS_BUCKET, issued.at(-1)!, bytes)
  return target
}

describe('createImportUpload', () => {
  it('signs one random key under imports/<tenant>/, short-lived, with the exact size', async () => {
    const target = await uploads.createImportUpload(ctx(), { file_name: 'a.csv', size: 1234 })
    expect(target.mode).toBe('direct')
    expect(issued[0]).toMatch(new RegExp(`^imports/${A}/[0-9a-f-]{36}$`))
    expect((target as any).url).toContain('len=1234')
    expect(Date.parse((target as any).expires_at) - Date.now()).toBeLessThanOrEqual(10 * 60 * 1000)
    await uploads.createImportUpload(ctx(), { file_name: 'a.csv', size: 1234 })
    expect(issued[1]).not.toBe(issued[0])
  })

  it('refuses files over the cap, empty files, and callers without data.manage_rows', async () => {
    await expect(uploads.createImportUpload(ctx(), { file_name: 'a.csv', size: DATA_IMPORT_LIMITS.maxBytes + 1 })).rejects.toThrow(/larger than 25 MB/)
    await expect(uploads.createImportUpload(ctx(), { file_name: 'a.csv', size: 0 })).rejects.toThrow(/empty/)
    await expect(uploads.createImportUpload({ ...ctx(), permissions: new Set() }, { file_name: 'a.csv', size: 10 })).rejects.toThrow()
  })

  it('a provider without signed uploads (local disk) answers server mode', async () => {
    await freshProvider(false)
    roots.push(root)
    expect(await uploads.createImportUpload(ctx(), { file_name: 'a.csv', size: 10 })).toEqual({ mode: 'server' })
  })
})

describe('resolveImportUpload: key scoping', () => {
  it('this workspace and person: the key and its size', async () => {
    const target = await uploaded(new Uint8Array([1, 2, 3]))
    expect(await uploads.resolveImportUpload(ctx(), target.token)).toEqual({ bucket: JOB_RESULTS_BUCKET, key: issued[0], size: 3 })
  })

  it('another workspace\'s token is refused, as is another person\'s, a tampered or expired one, or a missing object', async () => {
    const target = await uploaded(new Uint8Array([1, 2, 3]))
    await expect(uploads.resolveImportUpload(ctx(B), target.token)).rejects.toThrow(/not available/)
    await expect(uploads.resolveImportUpload(ctx(A, OTHER), target.token)).rejects.toThrow(/not available/)
    // Swap in a key of workspace B: the signature no longer matches.
    const [payload, sig] = target.token.split('.')
    const body = JSON.parse(Buffer.from(payload, 'base64url').toString())
    const forged = `${Buffer.from(JSON.stringify({ ...body, t: B, k: `imports/${B}/${body.k.split('/').at(-1)}` })).toString('base64url')}.${sig}`
    await expect(uploads.resolveImportUpload(ctx(B), forged)).rejects.toThrow(/not available/)
    await expect(uploads.resolveImportUpload(ctx(), 'garbage')).rejects.toThrow(/not available/)
    vi.useFakeTimers({ now: Date.now() + 3 * 60 * 60 * 1000 })
    try {
      await expect(uploads.resolveImportUpload(ctx(), target.token)).rejects.toThrow(/not available/)
    } finally {
      vi.useRealTimers()
    }
    await provider.delete(JOB_RESULTS_BUCKET, [issued[0]])
    await expect(uploads.resolveImportUpload(ctx(), target.token)).rejects.toThrow(/not available/)
  })

  it('an uploaded object over the cap is refused and deleted', async () => {
    const target = await uploads.createImportUpload(ctx(), { file_name: 'a.csv', size: 10 })
    if (target.mode !== 'direct') throw new Error('direct expected')
    await provider.put(JOB_RESULTS_BUCKET, issued[0], new Uint8Array(DATA_IMPORT_LIMITS.maxBytes + 1))
    await expect(uploads.resolveImportUpload(ctx(), target.token)).rejects.toThrow(/larger than 25 MB/)
    expect(await provider.head(JOB_RESULTS_BUCKET, issued[0])).toBeNull()
  })
})

describe('the import job takes the upload', () => {
  it('copied to the job input in storage; the upload is deleted', async () => {
    const bytes = new TextEncoder().encode('Order No,Amount\nA-1,10\n')
    const target = await uploaded(bytes)
    const from = await uploads.resolveImportUpload(ctx(), target.token)
    const supabase = createMemorySupabase({ user_jobs: [] }) as any
    // The job checks object grants on the table (none here: unrestricted).
    const job = await enqueueUserJob({ ...ctx(), db: supabase, supabase }, 'data.import', { table_id: '0b100000-0000-4000-8000-0000000000d1', file_name: 'orders.csv' }, { supabase, start: false, inputFrom: { key: from.key, size: from.size } })
    expect(await readJobObject(`storage://job-results/${A}/${job.id}/input`)).toEqual(bytes)
    expect(await provider.head(JOB_RESULTS_BUCKET, from.key)).toBeNull()
  })
})

describe('purgeStaleImportUploads', () => {
  it('deletes uploads older than 24 hours, keeps recent ones and other job files', async () => {
    const old = (await uploaded(new Uint8Array([1])), issued.at(-1)!)
    const fresh = (await uploaded(new Uint8Array([2])), issued.at(-1)!)
    await provider.put(JOB_RESULTS_BUCKET, `${A}/some-job/input`, new Uint8Array([3]))
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000)
    await utimes(path.join(root, JOB_RESULTS_BUCKET, ...old.split('/')), dayAgo, dayAgo)
    expect(await uploads.purgeStaleImportUploads()).toEqual({ deleted: 1 })
    expect(await provider.head(JOB_RESULTS_BUCKET, old)).toBeNull()
    expect(await provider.head(JOB_RESULTS_BUCKET, fresh)).not.toBeNull()
    expect(await provider.head(JOB_RESULTS_BUCKET, `${A}/some-job/input`)).not.toBeNull()
  })
})
