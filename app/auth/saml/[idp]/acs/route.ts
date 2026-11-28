import { NextResponse, type NextRequest } from 'next/server'
import { completeSamlResponse, completionUrl, ssoOrigin } from '@/lib/providers/auth/sso/flow'
import { randomToken, saveFlowState, takeFlowState } from '@/lib/providers/auth/builtin/store'
import { clientIp } from '@/lib/client-ip'
import { rateLimit } from '@/lib/rate-limit'
import { readCappedBody } from '@/lib/api/body-limit'

/**
 * SAML Assertion Consumer Service (HTTP-POST binding):
 * <APP_URL>/auth/saml/<id>/acs. Two legs:
 *
 *  1. POST from the IdP — cross-site, so the browser sends no SameSite=Lax
 *     cookie. Nothing is validated here: the SAMLResponse and RelayState are
 *     parked server-side for two minutes under a random one-time key, and
 *     the browser is sent (303) to leg 2.
 *  2. GET ?r=<key> — a top-level navigation, which carries the SSO
 *     flow-binding cookie set when the sign-in started (SameSite=Lax; None
 *     for frame flows). The signed assertion (audience, conditions, one-time
 *     assertion id) is checked, and an SP-initiated response is accepted only
 *     in the browser that started it, as the answer to that flow's request
 *     (lib/providers/auth/sso/saml.ts). That stops login CSRF: someone else's
 *     valid response posted into a victim's browser finds no matching cookie.
 */
export const dynamic = 'force-dynamic'

const PARK_TTL_MS = 2 * 60_000
const MAX_BODY_BYTES = 512 * 1024

function failed(origin: string): NextResponse {
  return NextResponse.redirect(`${origin}/login?error=sso_failed`, 303)
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ idp: string }> }) {
  const { idp } = await params
  const origin = ssoOrigin(request)
  const limited = await rateLimit(`saml-acs:${clientIp(request) ?? 'unknown'}`, { max: 60, windowMs: 60_000 })
  if (!limited.ok) return failed(origin)
  const raw = await readCappedBody(request, MAX_BODY_BYTES)
  if (!raw.ok) return failed(origin)
  const form = new URLSearchParams(raw.text)
  const SAMLResponse = form.get('SAMLResponse')
  if (!SAMLResponse) return failed(origin)
  const key = randomToken()
  await saveFlowState(key, `saml_post:${idp}`, { SAMLResponse, RelayState: form.get('RelayState') }, PARK_TTL_MS)
  const response = NextResponse.redirect(`${origin}/auth/saml/${encodeURIComponent(idp)}/acs?r=${encodeURIComponent(key)}`, 303)
  response.headers.set('Cache-Control', 'no-store')
  response.headers.set('Referrer-Policy', 'no-referrer')
  return response
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ idp: string }> }) {
  const { idp } = await params
  const origin = ssoOrigin(request)
  const key = request.nextUrl.searchParams.get('r') ?? ''
  const parked = key ? await takeFlowState(key, `saml_post:${idp}`) : null
  if (!parked || typeof parked.SAMLResponse !== 'string') return failed(origin)
  const ctx = { ip: clientIp(request), userAgent: request.headers.get('user-agent') }
  const target = await completeSamlResponse(idp, {
    SAMLResponse: parked.SAMLResponse,
    RelayState: typeof parked.RelayState === 'string' ? parked.RelayState : null,
  }, request, ctx)
  // A local path, or the IdP again (interactive sign-in after a passive attempt).
  const response = NextResponse.redirect(completionUrl(origin, target), 303)
  response.headers.set('Cache-Control', 'no-store')
  response.headers.set('Referrer-Policy', 'no-referrer')
  return response
}
