/**
 * Early request-body cap by route (pen test SC-F12), checked in proxy.ts on
 * the declared Content-Length before any route code runs.
 *
 * Next buffers every proxied request body up to proxyClientMaxBodySize
 * (next.config: FORM_UPLOAD_MAX_BODY_MB, default 50 MB) and server actions up
 * to serverActions.bodySizeLimit, whatever the route. Self-hosted there is no
 * platform cap in front (Vercel stops at ~4.5 MB), so without this any
 * client could make the app hold 50 MB per request on any path. The classes:
 *
 *  - upload routes (LARGE_BODY_ROUTES: file and attachment uploads, document
 *    analysis, /api/v1 and /api/mcp, which apply their own per-endpoint caps
 *    in lib/api/body-limit.ts): up to the app-wide maximum;
 *  - server actions (the Next-Action header): the app-wide maximum with a
 *    session cookie (in-app uploads of files, knowledge, imports), else
 *    SIGNED_OUT_ACTION_MAX_BYTES (sign-in and sign-up forms are tiny);
 *  - everything else: REQUEST_MAX_BODY_MB (default 5 MB, the same as the
 *    inbound webhook and JSON API caps).
 *
 * A body without Content-Length (chunked) is left to Next's own limit. Keep
 * this module free of heavy imports: it is bundled into the proxy.
 */

const MB = 1024 * 1024

/** Default cap for routes that are not upload routes (REQUEST_MAX_BODY_MB). */
export const DEFAULT_REQUEST_MAX_BODY_MB = 5

/** Server actions without a session cookie (sign-in, sign-up, password reset). */
export const SIGNED_OUT_ACTION_MAX_BYTES = 1 * MB

/** Routes that take large bodies and enforce their own, smaller per-route caps. */
export const LARGE_BODY_ROUTES: readonly RegExp[] = [
  /^\/api\/v1(\/|$)/,
  /^\/api\/mcp(\/|$)/,
  /^\/api\/public\/forms\/[^/]+\/files$/,
  /^\/api\/public\/infopath\/analyze$/,
  /^\/api\/public\/pdf\/analyze$/,
  /^\/api\/internal\/tasks\/[^/]+\/attachments$/,
  /^\/api\/internal\/forms\/files$/,
  /^\/api\/internal\/forms\/infopath$/,
  /^\/api\/internal\/importers\/[^/]+$/,
  /^\/api\/assistants\/attachments$/,
  /^\/api\/assistants\/transcribe$/,
  /^\/api\/gallery\/submissions$/,
  // Webhooks with their own caps: GitHub (25 MB), e-signature callbacks,
  // and inbound webhooks (api.webhook_max_body_bytes, configurable).
  /^\/api\/webhooks\/github\/[^/]+$/,
  /^\/api\/webhooks\/esign\/[^/]+\/[^/]+$/,
  /^\/api\/webhooks\/inbound$/,
]

function mbFromEnv(raw: string | undefined, fallback: number): number {
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** The app-wide maximum (next.config proxyClientMaxBodySize, FORM_UPLOAD_MAX_BODY_MB). */
export function appMaxBodyBytes(env: Record<string, string | undefined> = process.env): number {
  return Math.round(Math.max(1, Math.min(mbFromEnv(env.FORM_UPLOAD_MAX_BODY_MB, 50), 1024)) * MB)
}

/** REQUEST_MAX_BODY_MB (default 5), never above the app-wide maximum. */
export function defaultRouteMaxBodyBytes(env: Record<string, string | undefined> = process.env): number {
  return Math.min(Math.round(mbFromEnv(env.REQUEST_MAX_BODY_MB, DEFAULT_REQUEST_MAX_BODY_MB) * MB), appMaxBodyBytes(env))
}

export interface BodyRequest {
  method: string
  pathname: string
  contentLength: string | null
  serverAction: boolean
  hasSessionCookie: boolean
}

/** The body cap for a request, in bytes. */
export function requestBodyLimit(req: Omit<BodyRequest, 'contentLength'>, env: Record<string, string | undefined> = process.env): number {
  if (req.serverAction) return req.hasSessionCookie ? appMaxBodyBytes(env) : Math.min(SIGNED_OUT_ACTION_MAX_BYTES, appMaxBodyBytes(env))
  if (LARGE_BODY_ROUTES.some((re) => re.test(req.pathname))) return appMaxBodyBytes(env)
  return defaultRouteMaxBodyBytes(env)
}

/** The cap the request's declared Content-Length exceeds, or null when it fits (or declares none). */
export function oversizedBody(req: BodyRequest, env: Record<string, string | undefined> = process.env): number | null {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return null
  if (!req.contentLength) return null
  const length = Number(req.contentLength)
  if (!Number.isFinite(length) || length < 0) return null
  const limit = requestBodyLimit(req, env)
  return length > limit ? limit : null
}

/** The 413 body: JSON for APIs and actions alike (clients show `error`). */
export function bodyTooLargeJson(limit: number): { success: false; error: string; code: 'payload_too_large' } {
  const mb = Math.round((limit / MB) * 10) / 10
  return { success: false, error: `Request body is larger than ${mb} MB for this address`, code: 'payload_too_large' }
}
