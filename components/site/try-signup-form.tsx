'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { betaSignup } from '@/app/actions/beta-signup'
import { passwordSignInAction } from '@/app/actions/auth'
import { useSubmitGuard } from '@/hooks/use-submit-guard'
import { PASSWORD_MIN_LENGTH, PASSWORD_RULE_TEXT } from '@/lib/providers/auth/password-policy'
import { completeBetaSignup } from '@/lib/signup-link'
import { TRY_FORM } from '@/lib/site-copy/try'

/**
 * The /try sign-up: creates a sandbox workspace through the betaSignup server
 * action (rate limit, honeypot, password policy, email confirmation and tenant
 * provisioning all live there, unchanged), then signs the person in or sends
 * them to /check-email. `redirect` (a safe same-origin path, e.g. a CLI's OAuth
 * authorize) and `next` pick where they land (completeBetaSignup).
 */
export function TrySignupForm({ defaultEmail = '', next = null, redirect = null }: { defaultEmail?: string; next?: string | null; redirect?: string | null }) {
  const router = useRouter()
  const [form, setForm] = useState({ fullName: '', email: defaultEmail, password: '', company: '', companySize: '', useCase: '', website: '' })
  const [error, setError] = useState<string | null>(null)
  const [phase, setPhase] = useState<'idle' | 'provisioning' | 'signing-in' | 'done'>('idle')
  // Synchronous guard: a double click or Enter in one frame would sign up twice.
  const guard = useSubmitGuard()
  const busy = phase === 'provisioning' || phase === 'signing-in'
  const set = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm((f) => ({ ...f, [key]: event.target.value }))

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    await guard.run(async () => {
      setError(null)
      setPhase('provisioning')
      try {
        const outcome = await completeBetaSignup(form, { redirect, next }, {
          signup: betaSignup,
          // Server-side sign-in: the action sets the httpOnly session cookies.
          signIn: passwordSignInAction,
          onProvisioned: () => setPhase('signing-in'),
        })
        if (outcome.kind === 'error') { setError(outcome.error); setPhase('idle'); return }
        // Confirm the address first; the link lands back here signed in.
        if (outcome.kind === 'confirm_email') { window.location.href = outcome.href; return }
        // The workspace exists but sign-in failed: the login page, keeping `redirect`.
        if (outcome.kind === 'sign_in') { router.push(outcome.href); return }
        setPhase('done')
        // A full navigation, so the next request carries the new session cookie.
        window.location.href = outcome.href
      } catch {
        setError(TRY_FORM.errors.generic)
        setPhase('idle')
      }
    })
  }

  const { labels, placeholders } = TRY_FORM
  return (
    <form onSubmit={onSubmit} className="s-form" aria-busy={busy} noValidate={false}>
      {/* Honeypot: hidden from people and skipped by the keyboard; bots fill it. */}
      <input type="text" name="website" value={form.website} onChange={set('website')} tabIndex={-1} autoComplete="off" aria-hidden="true" className="s-sr-only" />

      <div className="s-form-row">
        <div className="s-field">
          <label htmlFor="try-name" className="s-label">{labels.fullName}</label>
          <input id="try-name" className="s-input" required autoComplete="name" value={form.fullName} onChange={set('fullName')} placeholder={placeholders.fullName} disabled={busy} />
        </div>
        <div className="s-field">
          <label htmlFor="try-company" className="s-label">{labels.company}</label>
          <input id="try-company" className="s-input" required autoComplete="organization" aria-describedby="try-company-hint" value={form.company} onChange={set('company')} placeholder={placeholders.company} disabled={busy} />
          <p id="try-company-hint" className="s-hint">{TRY_FORM.companyHint}</p>
        </div>
      </div>

      <div className="s-field">
        <label htmlFor="try-email" className="s-label">{labels.email}</label>
        <input id="try-email" className="s-input" required type="email" autoComplete="email" aria-describedby="try-email-hint" value={form.email} onChange={set('email')} placeholder={placeholders.email} disabled={busy} />
        <p id="try-email-hint" className="s-hint">{TRY_FORM.emailHint}</p>
      </div>

      <div className="s-field">
        <label htmlFor="try-password" className="s-label">{labels.password}</label>
        <input id="try-password" className="s-input" required type="password" autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} aria-describedby="try-password-hint" value={form.password} onChange={set('password')} disabled={busy} />
        <p id="try-password-hint" className="s-hint">{PASSWORD_RULE_TEXT}</p>
      </div>

      <div className="s-form-row">
        <div className="s-field">
          <label htmlFor="try-size" className="s-label">{labels.companySize} <span className="s-label-optional">({TRY_FORM.optional})</span></label>
          <select id="try-size" className="s-input" value={form.companySize} onChange={set('companySize')} disabled={busy}>
            <option value="">{TRY_FORM.sizeChoose}</option>
            {TRY_FORM.companySizes.map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </div>
        <div className="s-field">
          <label htmlFor="try-usecase" className="s-label">{labels.useCase} <span className="s-label-optional">({TRY_FORM.optional})</span></label>
          <input id="try-usecase" className="s-input" aria-describedby="try-usecase-hint" value={form.useCase} onChange={set('useCase')} placeholder={placeholders.useCase} disabled={busy} />
          <p id="try-usecase-hint" className="s-hint">{TRY_FORM.useCaseHint}</p>
        </div>
      </div>

      {error && <p role="alert" className="s-form-error">{error}</p>}

      {busy && (
        <div className="s-progress" role="status" aria-live="polite">
          <div className="s-progress-track"><div className="s-progress-bar" style={{ width: phase === 'signing-in' ? '85%' : '45%' }} /></div>
          <p className="s-hint">{phase === 'provisioning' ? TRY_FORM.progress.provisioning : TRY_FORM.progress.signingIn}</p>
        </div>
      )}

      <button type="submit" className="s-button" data-variant="primary" data-size="lg" disabled={busy}>
        {phase === 'done' ? TRY_FORM.done : busy ? TRY_FORM.busy : TRY_FORM.submit}
      </button>
      <p className="s-form-footnote">{TRY_FORM.footnote}</p>
    </form>
  )
}
