import { afterEach, describe, expect, it } from 'vitest'
import { clientIpFrom, forwardedThroughProxy } from '@/lib/client-ip'
import { visitorIp } from '@/lib/public-forms/route'

// Per-IP rate limits must not take the client-settable left end of
// X-Forwarded-For (2026-11 QA pass): behind an appending proxy a random
// header per request never tripped a limit.
const h = (values: Record<string, string>) => new Headers(values)

describe('clientIpFrom', () => {
  const keys = ['TRUSTED_PROXY_HOPS', 'VERCEL', 'USERTASKS_PEER_HEADER', 'TRUSTED_CLIENT_IP_HEADER'] as const
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  afterEach(() => {
    for (const k of keys) { if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k] }
  })

  it('directly exposed (default, SURF-FM-2): the socket peer from server.js, never a forged X-Forwarded-For', () => {
    delete process.env.VERCEL
    delete process.env.TRUSTED_PROXY_HOPS
    process.env.USERTASKS_PEER_HEADER = '1'
    expect(clientIpFrom(h({ 'x-forwarded-for': '6.6.6.6', 'x-real-ip': '7.7.7.7', 'x-usertasks-peer': '203.0.113.9' }))).toBe('203.0.113.9')
    process.env.TRUSTED_PROXY_HOPS = '0'
    expect(clientIpFrom(h({ 'x-forwarded-for': '6.6.6.6', 'x-usertasks-peer': '203.0.113.9' }))).toBe('203.0.113.9')
  })

  it('ignores a peer header the process did not set (no server.js launcher)', () => {
    delete process.env.VERCEL
    delete process.env.TRUSTED_PROXY_HOPS
    delete process.env.USERTASKS_PEER_HEADER
    // next dev / next start: the right-most X-Forwarded-For (Next fills it from the socket).
    expect(clientIpFrom(h({ 'x-usertasks-peer': '6.6.6.6', 'x-forwarded-for': '203.0.113.9' }))).toBe('203.0.113.9')
    expect(clientIpFrom(h({}))).toBeNull()
  })

  it('TRUSTED_PROXY_HOPS=1 (one reverse proxy) takes the right-most entry, not the spoofed left one', () => {
    delete process.env.VERCEL
    process.env.TRUSTED_PROXY_HOPS = '1'
    process.env.USERTASKS_PEER_HEADER = '1'
    expect(clientIpFrom(h({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9', 'x-usertasks-peer': '10.0.0.2' }))).toBe('203.0.113.9')
    expect(clientIpFrom(h({ 'x-forwarded-for': '203.0.113.9' }))).toBe('203.0.113.9')
    // The proxy sent no header: the peer is the best there is.
    expect(clientIpFrom(h({ 'x-usertasks-peer': '10.0.0.2' }))).toBe('10.0.0.2')
  })

  it('TRUSTED_PROXY_HOPS=2 (CDN + nginx) takes the second from the right', () => {
    delete process.env.VERCEL
    process.env.TRUSTED_PROXY_HOPS = '2'
    expect(clientIpFrom(h({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9, 198.51.100.1' }))).toBe('203.0.113.9')
  })

  it('TRUSTED_CLIENT_IP_HEADER trusts the one header the proxy overwrites', () => {
    delete process.env.VERCEL
    process.env.TRUSTED_CLIENT_IP_HEADER = 'X-Real-IP'
    expect(clientIpFrom(h({ 'x-forwarded-for': '6.6.6.6', 'x-real-ip': '203.0.113.9' }))).toBe('203.0.113.9')
    expect(clientIpFrom(h({ 'x-forwarded-for': '6.6.6.6' }))).toBeNull()
  })

  it('setup wizard hint: a proxy evidently forwarded this request', () => {
    process.env.USERTASKS_PEER_HEADER = '1'
    expect(forwardedThroughProxy(h({ 'x-forwarded-for': '203.0.113.9', 'x-usertasks-peer': '10.0.0.2' }))).toBe(true)
    // Next filled X-Forwarded-For from the socket itself: no proxy.
    expect(forwardedThroughProxy(h({ 'x-forwarded-for': '203.0.113.9', 'x-usertasks-peer': '203.0.113.9' }))).toBe(false)
    delete process.env.USERTASKS_PEER_HEADER
    expect(forwardedThroughProxy(h({ 'x-forwarded-for': '203.0.113.9', 'x-usertasks-peer': '10.0.0.2' }))).toBe(false)
  })

  it('on Vercel uses the platform header', () => {
    process.env.VERCEL = '1'
    expect(clientIpFrom(h({ 'x-vercel-forwarded-for': '203.0.113.9', 'x-forwarded-for': '6.6.6.6' }))).toBe('203.0.113.9')
  })

  it('public-form visitor IPs follow the same rule', () => {
    delete process.env.VERCEL
    delete process.env.TRUSTED_PROXY_HOPS
    expect(visitorIp(new Request('http://x', { headers: { 'x-forwarded-for': `${Math.random()}, 203.0.113.9` } }))).toBe('203.0.113.9')
    expect(visitorIp(new Request('http://x'))).toBe('unknown')
  })
})
