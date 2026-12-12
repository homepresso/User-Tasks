import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildCustomRoute } = require('next/dist/lib/build-custom-route') as { buildCustomRoute: (type: 'header', route: { source: string }) => { regex: string } }
import { ROUTE_OWNED_CSP, routeOwnsCsp } from '@/lib/csp'
import nextConfig from '@/next.config'

/**
 * "Route owns its CSP" (pen test 2026-12-09 SURF-GX-1): the proxy used to
 * overwrite the sandboxing policy of the gallery screenshot route with the app
 * policy (inline scripts allowed), turning an SVG screenshot into stored XSS.
 * Every route that sets its own Content-Security-Policy — directly or through
 * one of the sandboxing helpers — must be in lib/csp.ts ROUTE_OWNED_CSP, so
 * proxy.ts leaves its header alone.
 */
/** Helpers that build a response carrying its own CSP. */
const CSP_HELPERS = [
  'serveStorageFile', // lib/storage/serve.ts
  'jobDownloadResponse', // lib/user-jobs/download.ts
  'serveFormFileDownload', // lib/services/form-file-download.ts
  'serveControlFrame', // lib/services/form-control-frame.ts
  'serveGalleryControlFrame', // lib/gallery/control-preview.ts
  'safeWebhookResponseHeaders', // lib/webhook-response.ts
]

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return routeFiles(path)
    return /^route\.tsx?$/.test(name) ? [path] : []
  })
}

/** A concrete URL for an app/ route file (dynamic segments filled in). */
function sampleUrl(file: string): string {
  const parts = relative(join(process.cwd(), 'app'), file).split(sep).slice(0, -1)
    .filter((p) => !/^\(.*\)$/.test(p)) // route groups
    .map((p) => (/^\[\[?\.\.\./.test(p) ? 'a/b' : /^\[.*\]$/.test(p) ? 'x' : p))
  return `/${parts.join('/')}`
}

describe('routes that set their own CSP are left alone by the proxy', () => {
  const files = routeFiles(join(process.cwd(), 'app'))
  const owning = files.filter((file) => {
    const src = readFileSync(file, 'utf8')
    return /Content-Security-Policy/.test(src) || CSP_HELPERS.some((h) => new RegExp(`\\b${h}\\(`).test(src))
  })

  it('finds the known sandboxing routes', () => {
    const urls = owning.map(sampleUrl)
    for (const known of ['/api/gallery/community/x/screenshots/x', '/api/gallery/submissions/x/screenshots/x', '/api/v1/jobs/x/download', '/api/jobs/x/download', '/attachments/x', '/files/x/a/b']) {
      expect(urls).toContain(known)
    }
  })

  it.each(owning.map((f) => [sampleUrl(f)]))('%s is in ROUTE_OWNED_CSP', (url) => {
    expect(routeOwnsCsp(url)).toBe(true)
  })

  it('ordinary pages and APIs still get the app policy', () => {
    for (const url of ['/', '/tasks', '/apps/x', '/api/v1/tasks', '/api/gallery/community', '/attachments/x/y', '/filesx']) {
      expect(routeOwnsCsp(url)).toBe(false)
    }
  })
})

/**
 * The headers a response ends up with (pen test 2026-12-09 V-2): next.config's
 * rules matched the way Next matches them (build-custom-route; a later rule's
 * key wins), then proxy.ts, which sets the app CSP unless the route owns it.
 */
async function mergedHeaders(pathname: string): Promise<Record<string, string>> {
  const rules = await nextConfig.headers!()
  const out: Record<string, string> = {}
  for (const rule of rules) {
    if (!new RegExp(buildCustomRoute('header', rule).regex).test(pathname)) continue
    for (const h of rule.headers) out[h.key] = h.value
  }
  const configCsp = out['Content-Security-Policy']
  if (!routeOwnsCsp(pathname)) out['Content-Security-Policy'] = `proxy:${configCsp ?? ''}`
  return out
}

describe('merged config + proxy headers', () => {
  const files = routeFiles(join(process.cwd(), 'app'))
  const owning = files.filter((file) => {
    const src = readFileSync(file, 'utf8')
    return /Content-Security-Policy/.test(src) || CSP_HELPERS.some((h) => new RegExp(`\\b${h}\\(`).test(src))
  }).map(sampleUrl)

  it.each(owning.map((u) => [u]))('%s gets no app CSP from next.config or the proxy', async (url) => {
    const headers = await mergedHeaders(url)
    expect(headers['Content-Security-Policy']).toBeUndefined()
    expect(headers['X-Content-Type-Options']).toBe('nosniff')
  })

  it('every ROUTE_OWNED_CSP entry is excluded from the config CSP (sample paths)', async () => {
    const samples = ['/files/t/a.svg', '/form-controls/frame/x', '/attachments/abc', '/api/jobs/1/download', '/api/v1/jobs/1/download',
      '/api/gallery/community/s/screenshots/1', '/api/gallery/submissions/s/screenshots/1', '/api/webhooks/inbound']
    for (const re of ROUTE_OWNED_CSP) expect(samples.some((s) => re.test(s)), re.source).toBe(true)
    for (const url of samples) expect((await mergedHeaders(url))['Content-Security-Policy'], url).toBeUndefined()
    // Screenshots are not framed by anyone: they still get DENY.
    expect((await mergedHeaders('/api/gallery/community/s/screenshots/1'))['X-Frame-Options']).toBe('DENY')
  })

  it('ordinary pages and APIs keep the app CSP from both layers', async () => {
    for (const url of ['/', '/tasks', '/api/v1/tasks', '/api/gallery/community', '/attachments/x/y', '/api/jobs/1/download/x', '/api/webhooks/inboundx']) {
      const headers = await mergedHeaders(url)
      expect(headers['Content-Security-Policy'], url).toMatch(/^proxy:default-src 'self'/)
      expect(headers['X-Frame-Options'], url).toBe('DENY')
    }
  })
})

describe('gallery screenshots are re-checked when served', () => {
  it('a stored legacy SVG is sanitised again; an unusable one is refused', async () => {
    vi.resetModules()
    const stored: Record<string, string> = {
      'legacy.svg': '<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg" onload="alert(1)"><s:script>alert(2)</s:script><rect width="10" height="10"/></svg>',
      'broken.svg': '<html><script>alert(1)</script></html>',
    }
    vi.doMock('@/lib/config/bootstrap', async (orig) => ({ ...(await orig<object>()), readEnv: (k: string) => (k === 'GALLERY_COMMUNITY' ? 'on' : undefined) }))
    vi.doMock('@/lib/providers/storage', () => ({ getStorageProvider: async () => ({ get: async (_b: string, path: string) => ({ body: new Blob([stored[path]]).stream() }) }) }))
    vi.doMock('@/lib/providers/db', () => ({ getServiceDb: () => ({ from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { status: 'listed', screenshots: [{ path: 'legacy.svg', type: 'image/svg+xml' }, { path: 'broken.svg', type: 'image/svg+xml' }, { path: 'legacy.svg', type: 'text/html' }] } }) }) }) }) }) }))
    const { readScreenshot } = await import('@/lib/services/gallery-community')
    const shot = await readScreenshot({ slug: 'x' }, 1)
    const text = new TextDecoder().decode(shot.bytes)
    expect(shot.type).toBe('image/svg+xml')
    expect(text).toContain('<rect')
    expect(text).not.toMatch(/script|onload|alert/i)
    await expect(readScreenshot({ slug: 'x' }, 2)).rejects.toThrow(/not found/i)
    await expect(readScreenshot({ slug: 'x' }, 3)).rejects.toThrow(/not found/i)
    vi.doUnmock('@/lib/config/bootstrap'); vi.doUnmock('@/lib/providers/storage'); vi.doUnmock('@/lib/providers/db')
  })
})
