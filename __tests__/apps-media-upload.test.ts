import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemorySupabase } from './fixtures/supabase-memory'
import { makeJpeg, makePng } from './fixtures/images'

/**
 * Uploading app icons and header images (lib/services/app-icons.ts): edit
 * access, validation errors, where files go (public task-files under
 * unguessable names, so read-only viewers load them) and the library entry.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- fixture rows */

const files = new Map<string, { bytes: Uint8Array; contentType?: string }>()
let mem: ReturnType<typeof createMemorySupabase>
let access: 'edit' | 'view' | null = 'edit'
vi.mock('@/lib/services/_shared', async (orig) => ({ ...(await orig() as object), serviceRoleClient: async () => mem, audit: vi.fn(async () => {}) }))
vi.mock('@/lib/services/apps', async (orig) => ({ ...(await orig() as object), getAppAccess: vi.fn(async () => access) }))
vi.mock('@/lib/providers/storage', () => ({
  getStorageProvider: async () => ({
    id: 'supabase',
    put: async (bucket: string, path: string, bytes: Uint8Array, opts: { contentType?: string }) => { files.set(`${bucket}/${path}`, { bytes, contentType: opts?.contentType }) },
    publicUrl: (bucket: string, path: string) => `https://files.example/${bucket}/${path}`,
  }),
}))

const { uploadAppIcon, uploadAppBanner } = await import('@/lib/services/app-icons')
const T = '0a9e0000-0000-4000-8000-0000000000a0'
const ctx = () => ({ supabase: mem as any, tenantId: T, actorId: 'u', permissions: null, authKind: 'session', source: 'app' }) as any

beforeEach(() => {
  files.clear()
  access = 'edit'
  mem = createMemorySupabase({ tenants: [{ id: T, settings: {} }] })
})

describe('app icon upload', () => {
  it('stores a square PNG as a filled icon in the library', async () => {
    const icon = await uploadAppIcon(ctx(), { app: 'ops', name: 'logo.png', type: 'image/png', bytes: makePng(128, 128) })
    expect(icon).toMatchObject({ name: 'logo', format: 'png', fill: true, tint: false, token: `svg:${icon.id}` })
    expect(icon.url).toBe(`https://files.example/task-files/app-icons/${T}/${icon.id}.png`)
    expect(files.get(`task-files/app-icons/${T}/${icon.id}.png`)!.contentType).toBe('image/png')
    expect(mem.tables.tenants[0].settings.apps.icons).toHaveLength(1)
  })

  it('SVGs keep tint and do not fill unless asked', async () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M0 0"/></svg>')
    const icon = await uploadAppIcon(ctx(), { app: 'ops', name: 'a.svg', type: 'image/svg+xml', bytes: svg, tint: true })
    expect(icon).toMatchObject({ tint: true })
    expect(icon.fill).toBeUndefined()
    expect(icon.format).toBeUndefined()
    const filled = await uploadAppIcon(ctx(), { app: 'ops', name: 'b.svg', type: 'image/svg+xml', bytes: svg, fill: true })
    expect(filled.fill).toBe(true)
  })

  it('refuses non-editors, non-square and oversized icons', async () => {
    await expect(uploadAppIcon(ctx(), { app: 'ops', name: 'w.png', type: 'image/png', bytes: makePng(300, 100) })).rejects.toThrow(/square/)
    const big = new Uint8Array(600 * 1024); big.set(makePng(10, 10))
    await expect(uploadAppIcon(ctx(), { app: 'ops', name: 'b.png', type: 'image/png', bytes: big })).rejects.toThrow(/512 KB/)
    access = 'view'
    await expect(uploadAppIcon(ctx(), { app: 'ops', name: 'a.png', type: 'image/png', bytes: makePng(10, 10) })).rejects.toThrow(/editors/)
    expect(files.size).toBe(0)
  })
})

describe('app header image upload', () => {
  it('stores the image under app-banners and returns its URL; the app is not changed', async () => {
    const r = await uploadAppBanner(ctx(), { app: 'ops', name: 'header.jpg', type: 'image/jpeg', bytes: makeJpeg(1600, 400) })
    expect(r).toMatchObject({ format: 'jpeg', width: 1600, height: 400, name: 'header.jpg' })
    expect(r.url).toMatch(new RegExp(`^https://files\\.example/task-files/app-banners/${T}/[0-9a-f-]{36}\\.jpg$`))
    expect(mem.tables.tenants[0].settings).toEqual({})
  })

  it('sanitises SVG header images and refuses other files', async () => {
    const r = await uploadAppBanner(ctx(), { app: 'ops', name: 'h.svg', type: 'image/svg+xml', bytes: new TextEncoder().encode('<svg viewBox="0 0 400 100" onload="x()"><script>alert(1)</script><rect width="400" height="100"/></svg>') })
    const stored = new TextDecoder().decode([...files.values()][0].bytes)
    expect(r.format).toBe('svg')
    expect(stored).not.toMatch(/script|onload/)
    await expect(uploadAppBanner(ctx(), { app: 'ops', name: 'x.html', type: 'text/html', bytes: new TextEncoder().encode('<html></html>') })).rejects.toThrow(/PNG, JPEG, WebP or SVG/)
    access = null
    await expect(uploadAppBanner(ctx(), { app: 'ops', name: 'h.png', type: 'image/png', bytes: makePng(10, 10) })).rejects.toThrow(/editors/)
  })
})
