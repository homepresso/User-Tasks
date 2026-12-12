'use server'

import { headers } from 'next/headers'
import { after } from 'next/server'
import { createServiceClient } from '@/lib/cron-auth'
import { isCloud } from '@/lib/deployment'
import { provisionTenant } from '@/lib/tenant-provisioning'
import { getAuthProvider } from '@/lib/providers/auth'
import { rateLimit } from '@/lib/rate-limit'
import { notifyBetaSignup } from '@/lib/contact/beta-signup-chirp'
import { clientIpFrom } from '@/lib/client-ip'
import { configuredAppUrl } from '@/lib/config/bootstrap'
import { emailConfirmationRequired } from '@/lib/providers/auth/options'
import { passwordProblem } from '@/lib/providers/auth/password-policy'
import { TRY_FORM } from '@/lib/site-copy/try'

/**
 * Try UserTasks sign-up (the hosted sandbox, cloud mode only; the code keeps
 * its beta-era names): rate-limits, filters bots, then provisions a
 * brand-new isolated tenant via provisionTenant.
 */

export interface BetaSignupInput {
  fullName: string
  email: string
  password: string
  company: string
  companySize?: string
  useCase?: string
  /** honeypot — bots fill it, humans never see it */
  website?: string
}

export interface BetaSignupResult {
  ok: boolean
  error?: string
  slug?: string
  /** The account must confirm its address first: a link was sent (pen test DYN-03). */
  confirmEmail?: boolean
}

// ── IP rate limit (shared across replicas with a shared cache store) ──
const RATE_WINDOW_MS = 60 * 60 * 1000 // 1 hour
const RATE_MAX = 5

async function rateLimited(ip: string): Promise<boolean> {
  return !(await rateLimit(`beta-signup:${ip}`, { max: RATE_MAX, windowMs: RATE_WINDOW_MS })).ok
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

export async function betaSignup(input: BetaSignupInput): Promise<BetaSignupResult> {
  if (!isCloud()) return { ok: false, error: 'Self-signup is disabled on this deployment' }

  // Honeypot: pretend success so bots move on.
  if (input.website) return { ok: true }

  const fullName = String(input.fullName ?? '').trim().slice(0, 120)
  const email = String(input.email ?? '').trim().toLowerCase().slice(0, 254)
  const password = String(input.password ?? '')
  const company = String(input.company ?? '').trim().slice(0, 120)

  if (!fullName || !company) return { ok: false, error: 'Please fill in your name and company.' }
  if (!EMAIL_RE.test(email)) return { ok: false, error: 'Please enter a valid email address.' }
  const weak = passwordProblem(password)
  if (weak) return { ok: false, error: weak }

  const hdrs = await headers()
  const ip = clientIpFrom(hdrs) ?? 'unknown'
  if (await rateLimited(ip)) return { ok: false, error: TRY_FORM.errors.tooMany }

  const provider = await getAuthProvider()
  const confirm = await emailConfirmationRequired()
  const result = await provisionTenant(createServiceClient(), {
    fullName,
    email,
    password,
    company,
    emailConfirmed: !confirm,
    onboardingCompleted: true,
    userMetadata: { beta_signup: true },
    settings: {
      beta_signup: {
        company_size: input.companySize ?? null,
        use_case: String(input.useCase ?? '').slice(0, 2000) || null,
        source: 'beta-landing',
        signed_up_at: new Date().toISOString(),
      },
    },
  }, provider.admin)
  if (result.ok) {
    // Tell the team (ChirpMe) once the response has gone; never blocks or fails the signup.
    after(() => notifyBetaSignup({
      fullName, email, company,
      companySize: input.companySize ?? null,
      useCase: String(input.useCase ?? '').slice(0, 2000) || null,
      slug: result.slug ?? null,
    }))
    // Self-service: confirm the address before the first sign-in (pen test DYN-03).
    if (confirm) {
      const origin = (configuredAppUrl()?.trim() || '').replace(/\/+$/, '')
      await provider.resendConfirmation(email, { origin }).catch((error) => console.warn('[beta-signup] confirmation email failed:', (error as Error)?.message ?? error))
    }
    return { ok: true, slug: result.slug, ...(confirm ? { confirmEmail: true } : {}) }
  }
  if (result.reason === 'user_exists') {
    return { ok: false, error: TRY_FORM.errors.exists }
  }
  if (result.reason === 'auth_failed') {
    console.error('[beta-signup] auth user creation failed:', result.error)
    return { ok: false, error: 'Could not create your account. Please try again.' }
  }
  console.error('[beta-signup] provisioning failed:', result.error)
  return { ok: false, error: 'Could not set up your workspace. Please try again.' }
}
