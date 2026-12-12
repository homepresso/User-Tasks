import { ROUTE_OWNED_CSP } from './csp'

/**
 * next.config.ts `headers()`: the defense-in-depth headers every response
 * gets, with the app Content-Security-Policy evaluated at build / start time
 * (proxy.ts replaces it per request on every proxied path — lib/csp.ts).
 *
 * Routes that set their OWN policy (lib/csp.ts ROUTE_OWNED_CSP: sandboxed
 * stored files, user screenshots, job downloads, control frames, webhook
 * replies) must never get the app policy from here either: a config header
 * is merged over the route's, so the app policy (inline scripts allowed)
 * would replace the sandbox (pen test 2026-12-09 V-2). The exclusion is
 * built from the same list the proxy uses, so the two can't drift;
 * __tests__/csp-route-owned.test.ts checks the merged result per route.
 */

export interface HeaderPair { key: string; value: string }
export interface HeaderRule { source: string; headers: HeaderPair[] }

/** Paths that have their own config rule below (framing rules differ). */
const OWN_RULE_PREFIXES = ['form-controls/frame/', 'f/', 'form/', 'form-login', 'p/', 'embed/', 'files/']

/**
 * A ROUTE_OWNED_CSP pattern as a path-to-regexp fragment matching the path
 * after its leading `/` (e.g. `attachments\/[^/]+$`). Every entry must start
 * `^\/`, so the fragment is anchored where the config source puts it.
 */
export function routeOwnedSourceFragment(re: RegExp): string {
  if (!re.source.startsWith('^\\/')) throw new Error(`ROUTE_OWNED_CSP entries must start with ^\\/ (got ${re.source})`)
  return re.source.slice(3)
}

export function securityHeaderRules(contentSecurityPolicy: string): HeaderRule[] {
  const securityHeaders: HeaderPair[] = [
    { key: 'Content-Security-Policy', value: contentSecurityPolicy },
    { key: 'X-Frame-Options', value: 'DENY' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
    { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
    // The app's own pages may use the microphone (the Agent's dictation,
    // components/assistants/dictation) — on our origin only, never a frame.
    { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=(), payment=()' },
  ]
  // Pages other sites embed and custom control frames: no microphone at all.
  const embedSecurityHeaders = securityHeaders.map((h) =>
    h.key === 'Permissions-Policy' ? { ...h, value: 'camera=(), microphone=(), geolocation=(), payment=()' } : h,
  )
  const without = (list: HeaderPair[], ...keys: string[]) => list.filter((h) => !keys.includes(h.key))

  // Route-owned paths that no other rule below already handles.
  const routeOwned = ROUTE_OWNED_CSP.map(routeOwnedSourceFragment)
    .filter((f) => !OWN_RULE_PREFIXES.some((p) => f.startsWith(p.replace(/\//g, '\\/'))))
  const excluded = [...OWN_RULE_PREFIXES, ...routeOwned]

  return [
    // Everything else: the full set, app CSP included.
    { source: `/((?!${excluded.join('|')}).*)`, headers: securityHeaders },
    // Routes that set their own CSP (lib/csp.ts ROUTE_OWNED_CSP): the rest of
    // the set, never the app CSP.
    ...(routeOwned.length ? [{ source: `/:owned(${routeOwned.map((f) => `(?:${f})`).join('|')})`, headers: without(securityHeaders, 'Content-Security-Policy') }] : []),
    // Stored files (lib/storage/serve.ts) set their own sandboxing CSP.
    { source: '/files/:path*', headers: without(securityHeaders, 'Content-Security-Policy') },
    // Trusted-embedding routes (lib/embedding.ts): no static
    // X-Frame-Options; proxy.ts sets frame-ancestors per request ('self' +
    // the approved sites, or 'none' with DENY when none are configured).
    { source: '/embed/:path*', headers: without(embedSecurityHeaders, 'X-Frame-Options') },
    // Form link pages other sites may embed (lib/forms/embed.ts): no
    // X-Frame-Options; proxy.ts sets their CSP with `frame-ancestors *`.
    ...['/f/:path*', '/form/:path*', '/p/:path*', '/form-login'].map((source) => ({
      source,
      headers: without(embedSecurityHeaders, 'X-Frame-Options'),
    })),
    // Custom form control frames (app/form-controls/frame) set their own
    // CSP (sandboxed, framed by the app only): no DENY framing, no app CSP.
    { source: '/form-controls/frame/:path*', headers: without(embedSecurityHeaders, 'Content-Security-Policy', 'X-Frame-Options') },
  ]
}
