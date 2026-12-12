/**
 * Plain-language messages for a model server the egress guard refused
 * (lib/egress-guard.ts): the agent run's error, the Agent's (assistant's)
 * connection test and the connector connection test / model discovery say
 * what to change instead of a generic "could not reach the provider".
 *
 *   self-hosted  "This server is on a private network (10.0.0.5:8000). Allow
 *                it with EGRESS_PRIVATE_ALLOW=10.0.0.5 (or
 *                ALLOW_PRIVATE_EGRESS=true) and restart."
 *   cloud        private addresses can't be reached from the cloud edition:
 *                expose the server over HTTPS on a public address.
 *   metadata     always blocked, whatever the settings.
 *
 * EGRESS_PRIVATE_ALLOW entries are hostnames, addresses or CIDRs (no port,
 * lib/egress-policy.ts), and a hostname entry does not cover a loopback or
 * link-local address: the suggested entry is the address then.
 *
 * Nothing here changes what the guard allows. Pure (no imports at runtime).
 */
import type { EgressBlockedError, EgressRefusal } from '@/lib/egress-guard'

const MODEL_SERVER = 'This server'

function hostAndPort(url: string): { host: string; port: string; hostPort: string } {
  try {
    const u = new URL(url)
    const host = u.hostname.replace(/^\[|\]$/g, '')
    const port = u.port || (u.protocol === 'https:' ? '443' : '80')
    return { host, port, hostPort: `${u.hostname}:${port}` }
  } catch {
    return { host: url, port: '', hostPort: url }
  }
}

const isIpLiteral = (host: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')

/** The EGRESS_PRIVATE_ALLOW entry that would allow this target. */
export function suggestedAllowEntry(host: string, refusal: Pick<EgressRefusal, 'category' | 'address'>): string {
  const lower = host.toLowerCase()
  // Loopback / link-local / unspecified addresses need an address (CIDR) entry: a hostname does not cover them.
  if (refusal.category === 'loopback' || refusal.category === 'link_local' || refusal.category === 'unspecified') {
    return refusal.address ?? (lower === 'localhost' || lower.endsWith('.localhost') ? '127.0.0.1' : host)
  }
  if (refusal.category === 'internal_name' && (lower === 'localhost' || lower.endsWith('.localhost'))) return '127.0.0.1'
  return isIpLiteral(host) ? host : lower
}

/** Is this a refusal of a private / loopback / internal target (not metadata, not a bad URL)? */
export function isPrivateRefusal(refusal: EgressRefusal | undefined): boolean {
  return Boolean(refusal && ['private', 'loopback', 'link_local', 'unspecified', 'internal_name'].includes(refusal.category))
}

/**
 * The message for a refused model-server URL. `mode` defaults to the
 * refusal's edition, else DEPLOYMENT_MODE.
 */
export function modelEgressMessage(url: string, refusal: EgressRefusal, fallback: string, mode?: 'cloud' | 'self_hosted'): string {
  const edition = mode ?? refusal.mode ?? (String(process.env.DEPLOYMENT_MODE ?? '').trim().toLowerCase() === 'cloud' ? 'cloud' : 'self_hosted')
  const { host, hostPort } = hostAndPort(url)
  if (refusal.category === 'metadata') {
    return `${MODEL_SERVER} (${host}) is a cloud metadata address, which is always blocked. Point the base URL at the model server itself.`
  }
  if (!isPrivateRefusal(refusal)) return fallback
  if (edition === 'cloud') {
    return `${MODEL_SERVER} is on a private network (${hostPort}). Private, loopback and internal addresses aren't reachable from the hosted sandbox: expose the model server over HTTPS on a public address (for example behind a reverse proxy that checks an API key) and use that URL.`
  }
  const entry = suggestedAllowEntry(host, refusal)
  return `${MODEL_SERVER} is on a private network (${hostPort}). Allow it with EGRESS_PRIVATE_ALLOW=${entry} (or ALLOW_PRIVATE_EGRESS=true) and restart. Entries are hosts, addresses or CIDRs, without the port.`
}

/** The EgressBlockedError of an error (thrown directly or as a fetch error's cause), or null. */
export function egressErrorOf(error: unknown): EgressBlockedError | null {
  const isEgress = (e: unknown): e is EgressBlockedError => Boolean(e && typeof e === 'object' && (e as Error).name === 'EgressBlockedError' && 'refusal' in (e as object))
  if (isEgress(error)) return error
  const cause = (error as { cause?: unknown } | null)?.cause
  return isEgress(cause) ? cause : null
}

/** The message for an error from a model call, when it is an egress refusal; else null. */
export function modelEgressMessageFor(error: unknown, url: string): string | null {
  const egress = egressErrorOf(error)
  if (!egress) return null
  return modelEgressMessage(url, egress.refusal, egress.message)
}
