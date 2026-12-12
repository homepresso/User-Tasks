/**
 * `/` is served two ways (pen test SC-F4):
 *  - app/page.tsx: the static landing page (ISR, CDN-cacheable), no database
 *    or session work: signed-out visitors on the cloud apex;
 *  - app/landing-gate: dynamic, the old per-request logic (workspace address
 *    → app, signed in → /home, self-hosted → setup or /login).
 * The proxy decides from the request alone (no database): pure function,
 * kept here so the proxy stays small and the rule is tested.
 */

export const LANDING_GATE_PATH = '/landing-gate'

export interface LandingRequest {
  pathname: string
  /** DEPLOYMENT_MODE=cloud. */
  cloud: boolean
  /** classifyHost(...).kind (lib/workspace-address). */
  hostKind: string
  /** Any session cookie (Supabase or built-in). */
  hasSessionCookie: boolean
}

/** True when `/` must go to the dynamic gate instead of the static landing page. */
export function landingNeedsGate(request: LandingRequest): boolean {
  if (request.pathname !== '/') return false
  if (!request.cloud) return true
  if (request.hostKind === 'workspace' || request.hostKind === 'invalid') return true
  return request.hasSessionCookie
}
