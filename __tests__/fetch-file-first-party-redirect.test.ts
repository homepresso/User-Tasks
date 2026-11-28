/**
 * fetchFile (workflow file URLs): the app's own origins (APP_URL, the
 * Supabase URL) were fetched with plain fetch(), which follows redirects on
 * its own. A first-party URL that redirects elsewhere — e.g. the OAuth
 * authorize endpoint bouncing an error to a dynamically registered client's
 * redirect_uri (https on any host, or http://localhost on any port) — took the
 * request past the egress guard to loopback / internal services, and the body
 * came back as the workflow's file. 2026-11-28 pass: redirects from
 * first-party URLs are followed by hand; a hop off the app's origins goes
 * through the egress guard (safeFetch).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

let app: http.Server
let internal: http.Server
let appPort = 0
let internalPort = 0
let internalHits = 0

beforeAll(async () => {
  internal = http.createServer((_req, res) => { internalHits++; res.end('internal secret') })
  await new Promise<void>((r) => internal.listen(0, '127.0.0.1', () => r()))
  internalPort = (internal.address() as AddressInfo).port
  app = http.createServer((req, res) => {
    if (req.url?.startsWith('/bounce')) {
      res.statusCode = 302
      res.setHeader('location', `http://localhost:${internalPort}/admin?error=unsupported_response_type`)
      return res.end()
    }
    if (req.url?.startsWith('/same')) {
      res.statusCode = 302
      res.setHeader('location', '/files/ok.txt')
      return res.end()
    }
    res.end('own file')
  })
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()))
  appPort = (app.address() as AddressInfo).port
  vi.stubEnv('NEXT_PUBLIC_APP_URL', `http://127.0.0.1:${appPort}`)
})
afterAll(async () => {
  vi.unstubAllEnvs()
  await new Promise<void>((r) => internal.close(() => r()))
  await new Promise<void>((r) => app.close(() => r()))
})

describe('fetchFile: redirects from the app\'s own origins', () => {
  it('a first-party URL that redirects to a loopback service does not reach it', async () => {
    const { fetchFile } = await import('@/lib/storage/files')
    const outcome = await fetchFile(`http://127.0.0.1:${appPort}/bounce`).then((r) => r.text(), (e: Error) => `refused: ${e.message}`)
    expect(internalHits).toBe(0)
    expect(outcome).not.toContain('internal secret')
    expect(outcome).toMatch(/refused: .*(loopback|internal hostnames)/)
  })

  it('a redirect that stays on the app\'s origin is still followed', async () => {
    const { fetchFile } = await import('@/lib/storage/files')
    const res = await fetchFile(`http://127.0.0.1:${appPort}/same`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('own file')
  })
})
