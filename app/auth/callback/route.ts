import { NextResponse } from "next/server"
import { getAuthProvider } from "@/lib/providers/auth"
import { applyOrgOnSignIn, soleOrgSlug } from "@/lib/providers/auth/provisioning"
import { touchUserLastSeen } from "@/lib/last-seen"
import { sanitizeRedirect } from "@/lib/safe-redirect"
import { withSsoError } from "@/lib/providers/auth/sso/auto"

/**
 * Supabase Auth redirect target: OAuth sign-in (Google / Microsoft) and
 * password-recovery links land here with a PKCE code, which is exchanged
 * for an httpOnly session cookie. Email confirmation links land here with a
 * token_hash + type (the Confirm signup template), verified server side; the
 * target is always a same-origin path (sanitizeRedirect). With `org` (from the
 * login page), the user is switched into that organisation or their
 * invitation is accepted. Built-in / OIDC / SAML sign-ins use
 * /auth/sso/<id>/callback and /auth/saml/<id>/acs instead.
 */
export async function GET(request: Request) {
  const { origin, searchParams } = new URL(request.url)

  // A passive (prompt=none) sign-in the provider couldn't complete silently
  // (lib/providers/auth/sso/auto.ts): an interactive sign-in at the same
  // provider, or — in a frame — back to the target with ?sso_error=. Only
  // ever starts a non-passive flow, so this can't loop or sign anyone in.
  const passive = /^([a-z0-9_-]{1,40})\.(interactive|return)$/.exec(searchParams.get("sso") ?? "")
  if (passive && searchParams.get("error") && !searchParams.get("code")) {
    const redirect = sanitizeRedirect(searchParams.get("redirect"))
    if (passive[2] === "return") return NextResponse.redirect(`${origin}${withSsoError(redirect, "login_required")}`, 303)
    try {
      const url = await (await getAuthProvider()).startSso(passive[1], { redirect, org: searchParams.get("org"), origin, passive: false })
      return NextResponse.redirect(url, 303)
    } catch {
      return NextResponse.redirect(`${origin}/login?error=auth_callback_error`)
    }
  }

  // A confirmation email's link (token_hash + type) rather than an OAuth / recovery code.
  const confirmationLink = searchParams.has("token_hash")
  try {
    const provider = await getAuthProvider()
    const { user, redirect, org, signedIn } = await provider.handleCallback(request)

    if (org) {
      const outcome = await applyOrgOnSignIn(user, org)
      if (outcome === "no_invite" || outcome === "invite_link_required") {
        return NextResponse.redirect(`${origin}/login?error=${outcome}&org=${encodeURIComponent(org)}`)
      }
    }

    // Verified, but no session came back: the sign-in page, with the address
    // and (for one workspace) the organisation already filled in.
    if (signedIn === false) return NextResponse.redirect(`${origin}${await confirmedLoginHref(user, redirect, org)}`)

    await touchUserLastSeen(user.id)
    return NextResponse.redirect(`${origin}${redirect}`)
  } catch {
    if (confirmationLink) {
      // Opened twice (the first click already signed them in): carry on.
      const current = await getAuthProvider().then((p) => p.getSessionUser()).catch(() => null)
      if (current) return NextResponse.redirect(`${origin}${sanitizeRedirect(searchParams.get("redirect") ?? searchParams.get("next"))}`)
      return NextResponse.redirect(`${origin}/login?error=confirm_link_invalid`)
    }
    return NextResponse.redirect(`${origin}/login?error=auth_callback_error`)
  }
}

/** /login for a confirmed address that still has to sign in: email and organisation prefilled, the target kept. */
async function confirmedLoginHref(user: { id: string; email?: string }, redirect: string, org: string | null): Promise<string> {
  const slug = org || await soleOrgSlug(user.id).catch(() => null)
  const params = new URLSearchParams({ confirmed: "1" })
  if (user.email) params.set("email", user.email)
  if (slug) params.set("org", slug)
  if (redirect !== "/home") params.set("redirect", redirect)
  return `/login?${params.toString()}`
}
