/**
 * The client's IP address for rate limits, lockouts and audit — from the
 * proxy chain the deployment actually has, never a client-settable header.
 *
 * TRUSTED_PROXY_HOPS is how many proxies in front of the app append to
 * X-Forwarded-For (nginx `$proxy_add_x_forwarded_for`, Caddy, Traefik, a load
 * balancer); the client is the entry that many places from the right. Set it
 * to 1 behind one reverse proxy or load balancer, 2 behind a CDN plus nginx.
 * The installers ask and write it; the setup wizard asks and stores it as
 * the instance limit api.trusted_proxy_hops, which wins over the variable.
 *
 * Unset or 0 (the default; pen test SURF-FM-2): nothing in front of the app,
 * so every forwarding header is client-supplied and ignored. The address is
 * the TCP peer, which the image's server.js (scripts/peer-address-server.cjs)
 * writes to `x-usertasks-peer` on every request, overwriting any client copy;
 * USERTASKS_PEER_HEADER=1 marks a process started that way. Without it
 * (`next dev`, `next start`) the right-most X-Forwarded-For entry is used:
 * Next fills it from the socket when the client sent none.
 *
 * TRUSTED_CLIENT_IP_HEADER names one header your proxy sets to the client
 * address and always overwrites (e.g. `x-real-ip` with nginx
 * `proxy_set_header X-Real-IP $remote_addr`); it wins over the hop count.
 * On Vercel (the online trial) the platform's x-vercel-forwarded-for /
 * x-real-ip are used.
 */

import { limitValue } from '@/lib/limits/state'

type HeaderSource = { get(name: string): string | null }

/** Written by scripts/peer-address-server.cjs; trusted only when USERTASKS_PEER_HEADER=1. */
export const PEER_ADDRESS_HEADER = 'x-usertasks-peer'

/** Instance limit api.trusted_proxy_hops (the setup wizard / Settings → Limits), else TRUSTED_PROXY_HOPS, else 0. */
export function trustedProxyHops(): number {
  const value = limitValue('api.trusted_proxy_hops')
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

function trustedClientIpHeader(): string | null {
  const name = process.env.TRUSTED_CLIENT_IP_HEADER?.trim().toLowerCase()
  return name && /^[a-z0-9-]+$/.test(name) ? name : null
}

export function clientIpFrom(headers: HeaderSource): string | null {
  if (process.env.VERCEL) {
    const platform = headers.get('x-vercel-forwarded-for') ?? headers.get('x-real-ip') ?? headers.get('x-forwarded-for')
    const first = platform?.split(',')[0]?.trim()
    return first || null
  }
  const named = trustedClientIpHeader()
  if (named) return headers.get(named)?.split(',')[0]?.trim() || null
  const hops = trustedProxyHops()
  const chain = (headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (hops > 0) {
    // Fewer entries than proxies: the left-most is the best we have.
    return chain.length ? chain[Math.max(0, chain.length - hops)] || null : peerAddress(headers)
  }
  return peerAddress(headers) ?? chain[chain.length - 1] ?? null
}

/** The TCP peer recorded by the image's server.js, when this process was started by it. */
function peerAddress(headers: HeaderSource): string | null {
  if (process.env.USERTASKS_PEER_HEADER !== '1') return null
  return headers.get(PEER_ADDRESS_HEADER)?.trim() || null
}

/** For a Request / NextRequest. */
export function clientIp(request: { headers: HeaderSource }): string | null {
  return clientIpFrom(request.headers)
}

/**
 * Whether this request evidently came through a proxy: started by the image's
 * server.js, an X-Forwarded-For whose right-most entry is not the socket peer
 * (Next only fills it from the socket when it is absent). A hint for the
 * setup wizard, not a security decision (a client can send the header too).
 */
export function forwardedThroughProxy(headers: HeaderSource): boolean {
  const peer = peerAddress(headers)
  if (!peer) return false
  const chain = (headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  return chain.length > 0 && chain[chain.length - 1] !== peer
}
