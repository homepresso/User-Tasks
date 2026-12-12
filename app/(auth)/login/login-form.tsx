"use client"

import { useEffect, useState } from "react"
import { useSearchParams } from "next/navigation"
import Link from "next/link"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ArrowRight, KeyRound, Mail, MailCheck } from "lucide-react"
import { Field } from "@/components/ui/field"
import { InlineNotice } from "@/components/ui/inline-notice"
import { BusyBar } from "@/components/ui/busy-bar"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { PERMISSION_PAYLOAD_VERSION } from "@/lib/permissions"
import { getMySession } from "@/app/actions/session"
import { requestMagicLinkAction, signInAction, startSsoAction } from "@/app/actions/auth"
import type { LoginOptions, SsoOption } from "@/lib/providers/auth/types"
import { sanitizeRedirect } from "@/lib/safe-redirect"
import { AuthHeading } from "../auth-heading"

/** Fixed messages for the `?error=` codes the auth routes redirect with (never reflected text). */
const ERROR_MESSAGES: Record<string, string> = {
  no_invite: "You don't have an invitation to this organisation. Ask an admin to invite you.",
  invite_link_required: "Your account was set up by another organisation's directory. Open the invitation link from your email to join this organisation.",
  auth_callback_error: "Sign-in could not be completed. Please try again.",
  confirm_link_invalid: "This confirmation link has expired or was already used. Sign in, or ask for a new link from the sign-in page.",
  sso_failed: "Single sign-on failed. Please try again, or contact your administrator.",
  sso_unavailable: "That sign-in option is not available.",
  no_profile: "Your account has no profile here yet. Ask an admin to invite you.",
}

/** Seconds before "Send the link again" works (Supabase also allows one email per address a minute). */
const RESEND_COOLDOWN_S = 60
const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

type Method = "password" | "link"

/**
 * Sign-in form. Every step runs server side (app/actions/auth.ts): the
 * server action signs in, or creates the invited account, and sets httpOnly
 * session cookies; the browser never sees a token. Sign-in options come from
 * the configured auth provider (names and buttons only).
 */
export function LoginForm({ options, defaultOrg = "", singleOrg = null, signupHref = null }: {
  options: LoginOptions
  defaultOrg?: string
  /** Self-hosted with one organisation: shown by name instead of the organisation field (which "Change" brings back). */
  singleOrg?: { slug: string; name: string } | null
  /** Hosted Try UserTasks site: the sandbox sign-up link (`/try`, carrying `?redirect=`). Null on self-hosted, where sign-in is invite-only. */
  signupHref?: string | null
}) {
  const searchParams = useSearchParams()
  const redirectTo = sanitizeRedirect(searchParams.get("redirect"))
  const orgParam = searchParams.get("org") ?? defaultOrg
  const inviteToken = searchParams.get("invite") ?? ""

  const [tenant, setTenant] = useState(orgParam)
  const [editOrg, setEditOrg] = useState(false)
  // Prefilled after a confirmation link (/auth/callback): never trusted, only shown.
  const [email, setEmail] = useState((searchParams.get("email") ?? "").slice(0, 254))
  const [password, setPassword] = useState("")
  const [error, setError] = useState<string | null>(ERROR_MESSAGES[searchParams.get("error") ?? ""] ?? null)
  const confirmed = searchParams.get("confirmed") === "1"
  const [loading, setLoading] = useState(false)
  const [step, setStep] = useState("")
  // LDAP / Active Directory bind login: jdoe, CONTOSO\jdoe or jdoe@corp.example.
  const directoryLogin = options.directoryLogin === true
  // "Email me a sign-in link": offered only when the server says so (AUTH_MAGIC_LINK and working email).
  const linkAvailable = options.magicLink === true && options.password
  const [method, setMethod] = useState<Method>(linkAvailable && searchParams.get("method") === "link" ? "link" : "password")
  const [linkSentTo, setLinkSentTo] = useState<string | null>(null)
  const [cooldown, setCooldown] = useState(0)
  const [resendNotice, setResendNotice] = useState<string | null>(null)
  // A user name (directory login) can't receive a link: the option waits for an email address.
  const userNameOnly = directoryLogin && email.trim() !== "" && !email.includes("@")

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = window.setTimeout(() => setCooldown((s) => s - 1), 1000)
    return () => window.clearTimeout(timer)
  }, [cooldown])

  function chooseMethod(next: Method) {
    setError(null)
    setLinkSentTo(null)
    setResendNotice(null)
    setMethod(next)
  }

  async function sendLink(address: string): Promise<boolean> {
    const result = await requestMagicLinkAction({ email: address, org: tenant.trim().toLowerCase() || null, inviteToken: inviteToken || null, redirect: redirectTo })
    if (!result.ok) { setError(result.error); return false }
    setCooldown(RESEND_COOLDOWN_S)
    return true
  }

  async function handleLinkSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    const address = email.trim()
    if (!LOOKS_LIKE_EMAIL.test(address)) { setError("Enter your email address. Sign-in links need an email address, not a user name."); return }
    setLoading(true)
    setStep("Sending your link…")
    const sent = await sendLink(address)
    setLoading(false)
    setStep("")
    if (sent) setLinkSentTo(address)
  }

  async function handleResend() {
    if (!linkSentTo || cooldown > 0) return
    setError(null)
    setResendNotice(null)
    if (await sendLink(linkSentTo)) setResendNotice("We sent another link. Use the newest one.")
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)

    // The organisation may be left blank: the server opens the one workspace an account belongs to.
    if (!email.trim() || !password) { setError(directoryLogin ? "User name and password are required." : "Email and password are required."); return }

    setLoading(true)
    const slug = tenant.trim().toLowerCase()

    setStep("Signing in…")
    const result = await signInAction({ org: slug, email, password, inviteToken: inviteToken || null, redirect: redirectTo })

    if (!result.ok) {
      if (result.code === "email_not_confirmed") {
        // Confirm the address first: the "check your email" screen can send the link again.
        window.location.assign(`/check-email?email=${encodeURIComponent(email.trim())}`)
        return
      }
      setError(result.error)
      setLoading(false)
      setStep("")
      return
    }

    if (result.step === "confirm_email") {
      window.location.assign(result.redirect)
      return
    }

    setStep(result.step === "created" ? "Welcome!" : "Welcome back!")
    // Pre-warm the auth cache for an instant dashboard load. Profile, role
    // and permissions come from a server action, which needs the session
    // cookie the sign-in action just set.
    const mine = await getMySession().catch(() => null)
    if (mine?.ok && mine.data.profile) {
      try {
        sessionStorage.setItem('dashboard_auth_cache', JSON.stringify({
          userId: mine.data.profile.id,
          profile: mine.data.profile,
          userRole: mine.data.role,
          permissions: mine.data.permissions,
          permissionVersion: PERMISSION_PAYLOAD_VERSION,
        }))
      } catch {}
    }
    window.location.assign(result.redirect)
  }

  async function handleSso(option: SsoOption) {
    // The configured IdPs can carry their own organisation; Supabase's Google /
    // Microsoft sign-in needs one from the form, as before.
    if (options.provider === "supabase" && !tenant.trim()) { setError("Enter your organisation name first."); return }
    setError(null)
    const result = await startSsoAction({ provider: option.id, org: tenant.trim().toLowerCase() || null, redirect: redirectTo })
    if (!result.ok) { setError(result.error); return }
    window.location.assign(result.url)
  }

  const ssoOptions = options.sso
  const showPassword = options.password
  const orgFixed = !!singleOrg && !editOrg && !inviteToken && tenant === singleOrg.slug
  const orgField = orgFixed ? (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-panel px-4 py-3">
      <p className="min-w-0 text-sm text-fg-muted">
        Organisation <strong className="ml-1 font-semibold text-fg">{singleOrg.name}</strong>
      </p>
      <button type="button" className="shrink-0 text-xs font-medium text-primary-text hover:underline" onClick={() => setEditOrg(true)}>
        Change
      </button>
    </div>
  ) : (
    <Field
      label="Organisation"
      optional
      description={showPassword ? "The organisation name from your administrator or your welcome email. Leave it blank if you belong to one organisation." : undefined}
    >
      <Input id="tenant" size="lg" value={tenant} onChange={e => setTenant(e.target.value)} placeholder="your-organisation"
        readOnly={!!orgParam && !!inviteToken} autoComplete="organization"
        // Phones: an organisation's sign-in name is lower case; don't let the keyboard capitalise or "correct" it.
        autoCapitalize="none" autoCorrect="off" spellCheck={false} />
    </Field>
  )

  if (linkSentTo) {
    return (
      <div data-testid="login-link-sent">
        <div className="mb-4 inline-flex size-10 items-center justify-center rounded-lg border border-border bg-subtle text-fg-muted">
          <MailCheck className="size-5" aria-hidden />
        </div>
        <AuthHeading
          title="Check your email"
          description={<>If <strong className="font-medium text-fg">{linkSentTo}</strong> can sign in here, a sign-in link is on its way. Open it on any device to sign in. It works once and expires soon.</>}
        />
        {error && <InlineNotice tone="danger" className="mb-4" message={error} />}
        {resendNotice && !error && <InlineNotice tone="success" className="mb-4" message={resendNotice} />}
        <div className="space-y-2">
          <Button variant="secondary" size="lg" className="w-full" disabled={cooldown > 0} onClick={handleResend}>
            {cooldown > 0 ? `Send the link again in ${cooldown}s` : "Send the link again"}
          </Button>
          <Button variant="ghost" size="lg" className="w-full" leadingIcon={<KeyRound />} onClick={() => chooseMethod("password")}>
            Use my password instead
          </Button>
        </div>
        <p className="mt-6 text-center text-xs text-fg-muted">
          Nothing arrived? Check your spam folder, or{" "}
          <button type="button" className="font-medium text-primary-text hover:underline" onClick={() => { setLinkSentTo(null); setResendNotice(null) }}>use a different email</button>.
        </p>
      </div>
    )
  }

  const linkMode = linkAvailable && method === "link"

  return (
    <div>
      {inviteToken && (
        <InlineNotice tone="info" className="mb-6" message={<>You&apos;ve been invited to join <strong>{orgParam}</strong>.</>} />
      )}

      <AuthHeading
        title="Sign in"
        description={linkMode ? <>
          {orgFixed ? "Enter your email" : "Enter your organisation and email"} and we&apos;ll send you a link that signs you in. No password needed.
        </> : <>
          {orgFixed
            ? (directoryLogin ? "Enter your email or user name and password." : "Enter your email and password.")
            : (directoryLogin ? "Enter your organisation, email or user name and password." : "Enter your organisation, email and password.")} New users with an invitation are set up automatically.
        </>}
      />

      {confirmed && !error && <InlineNotice tone="success" className="mb-5" message="Your email address is confirmed. Sign in to continue." />}
      {error && <InlineNotice tone="danger" className="mb-5" message={error} />}

      {loading ? (
        <div className="space-y-3 rounded-lg border border-border bg-panel p-5" role="status" aria-live="polite">
          <p className="text-sm font-medium text-fg">{step || (linkMode ? "Sending your link…" : "Signing in…")}</p>
          <BusyBar />
        </div>
      ) : (
        <>
          {linkAvailable && (
            <div className="mb-5">
              <SegmentedControl<Method>
                aria-label="How to sign in"
                className="flex w-full [&>button]:flex-1"
                value={method}
                onValueChange={chooseMethod}
                options={[
                  { value: "password", text: "Password", icon: <KeyRound /> },
                  { value: "link", text: "Email me a link", icon: <Mail />, disabled: userNameOnly },
                ]}
              />
              {userNameOnly && method === "password" && (
                <p className="mt-2 text-xs text-fg-muted">Sign-in links need an email address. User names sign in with a password.</p>
              )}
            </div>
          )}
          {linkMode ? (
            <form onSubmit={handleLinkSubmit} className="space-y-4" data-testid="login-link-form">
              {orgField}
              <Field label="Email address">
                <Input id="email" type="email" size="lg" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@company.com" required autoComplete="email" />
              </Field>
              <Button type="submit" size="lg" className="mt-2 w-full" trailingIcon={<ArrowRight />}>
                Email me a sign-in link
              </Button>
              {inviteToken && (
                <p className="text-xs text-fg-muted">New to UserTasks? Choose Password to set up your account first: sign-in links are for existing accounts.</p>
              )}
              <p className="text-center text-xs text-fg-muted">
                We&apos;ll email you a link that works once. Prefer your password?{" "}
                <button type="button" className="font-medium text-primary-text hover:underline" onClick={() => chooseMethod("password")}>Use password instead</button>
              </p>
            </form>
          ) : showPassword ? (
            <form onSubmit={handleSubmit} className="space-y-4">
              {orgField}
              <Field label={directoryLogin ? "Email or user name" : "Email address"}>
                {directoryLogin ? (
                  <Input id="email" type="text" size="lg" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@company.com or DOMAIN\username" required autoComplete="username" autoCapitalize="none" spellCheck={false} />
                ) : (
                  <Input id="email" type="email" size="lg" value={email} onChange={e => setEmail(e.target.value)} placeholder="you@company.com" required autoComplete="email" />
                )}
              </Field>
              <Field label="Password" labelAside={<Link href="/forgot-password" className="text-xs font-medium text-primary-text hover:underline">Forgot password?</Link>}>
                <Input id="password" type="password" size="lg" value={password} onChange={e => setPassword(e.target.value)} placeholder="Enter your password" required autoComplete="current-password" />
              </Field>
              <Button type="submit" size="lg" className="mt-2 w-full" trailingIcon={<ArrowRight />}>
                Sign in
              </Button>
            </form>
          ) : orgField}

          {ssoOptions.length > 0 && (
            <>
              {showPassword && (
                <div className="my-6 flex items-center gap-3">
                  <div className="h-px flex-1 bg-border-subtle" />
                  <span className="text-xs text-fg-muted">or continue with</span>
                  <div className="h-px flex-1 bg-border-subtle" />
                </div>
              )}
              <div className={`space-y-2 ${showPassword ? "" : "mt-6"}`}>
                {ssoOptions.map((option) => (
                  <Button key={option.id} variant="secondary" size="lg" className="w-full" leadingIcon={<SsoIcon kind={option.kind} />} onClick={() => handleSso(option)}>
                    {option.name}
                  </Button>
                ))}
              </div>
            </>
          )}

          {signupHref ? (
            <div className="mt-8 space-y-2 border-t border-border-subtle pt-6 text-center" data-testid="login-signup">
              <p className="text-sm text-fg-muted">
                No account?{" "}
                <Link href={signupHref} className="font-semibold text-primary-text hover:underline">Create a free sandbox workspace</Link>
              </p>
              {showPassword && !linkMode && (
                <p className="text-xs text-fg-muted">Invited to an organisation? Enter your details above and your account is created automatically.</p>
              )}
            </div>
          ) : showPassword && !linkMode && (
            <p className="mt-8 text-center text-xs text-fg-muted">
              New here? Enter your details above. If you have an invitation, your account is created automatically.
            </p>
          )}
        </>
      )}
    </div>
  )
}

function SsoIcon({ kind }: { kind: SsoOption["kind"] }) {
  if (kind === "google") {
    return (
      <svg className="size-4" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z" fill="#4285F4" />
        <path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853" />
        <path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" fill="#FBBC05" />
        <path d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335" />
      </svg>
    )
  }
  if (kind === "microsoft") {
    return (
      <svg className="size-4" viewBox="0 0 24 24" aria-hidden="true">
        <path d="M2 2h9.5v9.5H2z" fill="#F25022" />
        <path d="M12.5 2H22v9.5h-9.5z" fill="#7FBA00" />
        <path d="M2 12.5h9.5V22H2z" fill="#00A4EF" />
        <path d="M12.5 12.5H22V22h-9.5z" fill="#FFB900" />
      </svg>
    )
  }
  return <KeyRound className="size-4" aria-hidden />
}
