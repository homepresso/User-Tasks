import Link from "next/link"
import { MailCheck } from "lucide-react"
import { isCloud } from "@/lib/deployment"
import { CHECK_EMAIL_SANDBOX } from "@/lib/site-copy/try"
import { pageMetadata } from "@/lib/page-title"
import { AuthHeading } from "../auth-heading"
import { BackToSignIn } from "../forgot-password/forgot-password-form"
import { ResendConfirmation } from "./resend-confirmation"
import { ORG_SLUG_RE } from "@/lib/signup-link"

export const metadata = pageMetadata("Check your email")

export default async function CheckEmailPage({ searchParams }: { searchParams: Promise<{ email?: string | string[]; org?: string | string[] }> }) {
  const params = await searchParams
  const raw = params.email
  const email = (Array.isArray(raw) ? raw[0] : raw ?? "").slice(0, 254)
  // The organisation name the sign-up just created (the sign-up form passes it on): shown so it is
  // known at sign-in. Only a well-formed slug is shown; nothing is looked up from the address.
  const rawOrg = Array.isArray(params.org) ? params.org[0] : params.org
  const org = rawOrg && ORG_SLUG_RE.test(rawOrg) ? rawOrg : null
  return (
    <div>
      <div className="mb-4 inline-flex size-10 items-center justify-center rounded-lg border border-border bg-subtle text-fg-muted">
        <MailCheck className="size-5" aria-hidden />
      </div>
      <AuthHeading
        title="Check your email"
        description="We sent you a confirmation link. Open it to activate your account, then sign in."
      />
      {org && (
        <p className="mb-4 rounded-lg border border-border bg-panel px-4 py-3 text-sm text-fg-muted" data-testid="check-email-org">
          Your organisation name is <strong className="font-mono font-semibold text-fg">{org}</strong>. The link signs you in; if you are ever asked, sign in with this name, your email and your password.
        </p>
      )}
      {/* The hosted site: confirming opens a Try UserTasks sandbox, so say what it is for. */}
      {isCloud() && (
        <p className="mb-4 rounded-lg border border-border bg-subtle px-3 py-2.5 text-sm text-fg-muted" data-testid="check-email-sandbox">
          {CHECK_EMAIL_SANDBOX.text} <Link href={CHECK_EMAIL_SANDBOX.link.href} className="font-medium text-primary-text hover:underline">{CHECK_EMAIL_SANDBOX.link.label}</Link>
        </p>
      )}
      <ResendConfirmation defaultEmail={email} />
      <BackToSignIn />
    </div>
  )
}
