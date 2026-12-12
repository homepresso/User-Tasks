"use client"

import { useState } from "react"
import Link from "next/link"
import { useSearchParams } from "next/navigation"
import { ArrowRight } from "lucide-react"
import { Button } from "@/components/ui/button"
import { InlineNotice } from "@/components/ui/inline-notice"
import { completeMagicLinkAction } from "@/app/actions/auth"
import { AuthHeading } from "../auth-heading"
import { BackToSignIn } from "../forgot-password/forgot-password-form"

/**
 * An emailed sign-in link opens this page and the person signs in with a
 * button (a POST): mail scanners that open links in advance (Safe Links and
 * the like) can't use up the one-time link. The server verifies it, signs
 * in and returns a same-origin redirect.
 */
export function SignInLinkForm() {
  const params = useSearchParams()
  const token = params.get("token") ?? ""
  const tokenHash = params.get("token_hash") ?? ""
  const redirectTo = params.get("redirect_to") ?? ""
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const hasLink = Boolean(token || tokenHash)

  async function signIn() {
    setLoading(true)
    setError(null)
    const result = await completeMagicLinkAction({
      token: token || null, tokenHash: tokenHash || null, redirectTo: redirectTo || null,
      // An unencoded {{ .RedirectTo }} splits at its own "&": its parts arrive as top-level parameters.
      redirect: params.get("redirect"), org: params.get("org"), invite: params.get("invite"),
    })
    if (result.ok) {
      window.location.assign(result.redirect)
      return
    }
    setError(result.error)
    setLoading(false)
  }

  return (
    <div>
      <AuthHeading title="Finish signing in" description="You opened a sign-in link from your email. Continue to sign in to UserTasks." />
      {!hasLink && <InlineNotice tone="danger" className="mb-4" message="This sign-in link is incomplete. Copy the whole link from the email, or ask for a new one." />}
      {error && <InlineNotice tone="danger" className="mb-4" message={error} />}
      <Button size="lg" className="w-full" loading={loading} disabled={!hasLink} onClick={signIn} trailingIcon={<ArrowRight />}>
        Sign in
      </Button>
      {error && (
        <p className="mt-4 text-center text-sm text-fg-muted">
          <Link href="/login?method=link" className="font-medium text-primary-text hover:underline">Email me a new link</Link>
        </p>
      )}
      <BackToSignIn />
    </div>
  )
}
