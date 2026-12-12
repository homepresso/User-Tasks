import { getEmailProviderWithOptions } from '@/lib/providers/email'
import { emailOption, type EmailAttachment } from '@/lib/providers/email/types'

/**
 * Sends one email through the configured EmailProvider (lib/providers/email:
 * Resend by default; SMTP, SES, Azure Communication Services, Microsoft
 * Graph, Gmail API or the console sink). Every app email goes through here.
 *
 * Sender: params.from, else EMAIL_FROM (`email.from`), else Resend's
 * onboarding sender on Resend (as before) — other providers need EMAIL_FROM.
 * Reply-To: params.replyTo, else EMAIL_REPLY_TO (`email.reply_to`).
 *
 * Never throws: failures (including misconfiguration) come back as
 * `{ success: false, error }`. Logs recipients and subject, never bodies or
 * credentials.
 */

export interface SendEmailParams {
  to: string | string[]
  subject: string
  body: string
  /** Plain-text alternative (the provider derives one from the HTML when absent). */
  text?: string
  from?: string
  replyTo?: string
  /** Attached files (the workflow Send Email step). */
  attachments?: EmailAttachment[]
}

const RESEND_SANDBOX_FROM = 'UserTasks <onboarding@resend.dev>'
const CONSOLE_FROM = 'UserTasks <noreply@usertasks.local>'

export async function sendEmail(params: SendEmailParams): Promise<{ success: boolean; id?: string; error?: string }> {
  let providerId = 'email'
  try {
    const { provider, options } = await getEmailProviderWithOptions()
    providerId = provider.id
    const fallbackFrom = provider.id === 'resend' ? RESEND_SANDBOX_FROM : provider.id === 'console' ? CONSOLE_FROM : undefined
    const fromAddress = params.from || emailOption(options, 'from') || fallbackFrom
    if (!fromAddress) {
      console.error(`[email] EMAIL_FROM is not configured (required by the ${provider.id} provider)`)
      return { success: false, error: `Email service not configured. Set EMAIL_FROM for the ${provider.id} email provider` }
    }
    const toAddresses = (Array.isArray(params.to) ? params.to : [params.to]).map((to) => to.trim()).filter(Boolean)
    const replyTo = params.replyTo || emailOption(options, 'reply_to') || undefined

    const attachments = params.attachments?.length ? params.attachments : undefined
    // No addresses, subjects or file names in the logs (personal data): counts only.
    console.log(`[email] Sending via ${provider.id} to ${toAddresses.length} recipient(s)${attachments ? `, ${attachments.length} attachment(s)` : ''}`)
    const result = await provider.send({ from: fromAddress, to: toAddresses, subject: params.subject, html: params.body, ...(params.text?.trim() ? { text: params.text } : {}), replyTo, ...(attachments ? { attachments } : {}) })
    console.log(`[email] Sent successfully — id: ${result.id}`)
    return { success: true, id: result.id }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    console.error(`[email] ${providerId} error:`, message)
    return { success: false, error: message }
  }
}

/* ── Outbound email budget (pen test SURF-FM-1 / SC-F6) ────────────────────
 *
 * Every email a person (or their workflow) makes the platform send to an
 * address they choose spends the workspace's budget first: per workspace per
 * hour and per day on the shared rate-limit store (lib/rate-limit), lower for
 * a new workspace's invitations, and per invitation a resend cooldown and a
 * total. The numbers are instance limits (category `email`, workspace
 * overridable): Settings → Limits.
 */

export type OutboundEmailKind = 'invitation' | 'invitation_resend' | 'share' | 'workflow'

export interface OutboundEmailBudget {
  ok: boolean
  /** When refused: how long until a send fits again. */
  retryAfterMs: number
  /** When refused: a sentence for the person (no numbers that help probing beyond the wait). */
  reason?: string
}

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** Resend totals are counted over 30 days (longer than an invitation lives, renewals included). */
const RESEND_TOTAL_WINDOW_MS = 30 * DAY_MS

const workspaceAgeCache = new Map<string, { createdAt: number | null; at: number }>()

/** When the workspace was created (cached 10 minutes); null when unknown. */
async function workspaceCreatedAt(tenantId: string): Promise<number | null> {
  const hit = workspaceAgeCache.get(tenantId)
  if (hit && Date.now() - hit.at < 600_000) return hit.createdAt
  let createdAt: number | null = null
  try {
    const { getServiceDb } = await import('@/lib/providers/db')
    const { data } = await (getServiceDb() as any).from('tenants').select('created_at').eq('id', tenantId).maybeSingle()
    const t = data?.created_at ? Date.parse(String(data.created_at)) : NaN
    createdAt = Number.isFinite(t) ? t : null
  } catch {
    createdAt = null
  }
  workspaceAgeCache.set(tenantId, { createdAt, at: Date.now() })
  return createdAt
}

/** Tests: forget cached workspace ages. */
export function resetOutboundEmailBudgetCacheForTests(): void {
  workspaceAgeCache.clear()
}

function refused(retryAfterMs: number, reason: string): OutboundEmailBudget {
  const wait = Math.max(1, Math.ceil(retryAfterMs / 60_000))
  return { ok: false, retryAfterMs, reason: `${reason} Try again in ${wait} minute${wait === 1 ? '' : 's'}.` }
}

/**
 * Spend one message of the workspace's outbound email budget for `kind`
 * (call it before sending; a refused send must not be sent). `invitationId`
 * adds the per-invitation resend cooldown and total for `invitation_resend`.
 */
export async function outboundEmailBudget(
  tenantId: string,
  kind: OutboundEmailKind,
  options: { invitationId?: string } = {},
): Promise<OutboundEmailBudget> {
  const [{ rateLimit }, { limitValue }] = await Promise.all([import('@/lib/rate-limit'), import('@/lib/limits/state')])
  const limit = (key: string) => limitValue(key, { tenantId })
  const hit = (key: string, max: number, windowMs: number) => rateLimit(`email:${key}`, { max, windowMs })

  if (kind === 'invitation_resend' && options.invitationId) {
    const cooldownMs = limit('email.invitation_resend_cooldown_minutes') * 60_000
    if (cooldownMs > 0) {
      const cooldown = await hit(`resend-cooldown:${tenantId}:${options.invitationId}`, 1, cooldownMs)
      if (!cooldown.ok) return refused(cooldown.retryAfterMs, 'This invitation was resent a moment ago.')
    }
    const total = await hit(`resend-total:${tenantId}:${options.invitationId}`, limit('email.invitation_resends_max'), RESEND_TOTAL_WINDOW_MS)
    if (!total.ok) return refused(total.retryAfterMs, 'This invitation has been resent too many times; revoke it and invite again later.')
  }

  let perHour: number
  let perDay: number
  let family: string
  if (kind === 'invitation' || kind === 'invitation_resend') {
    family = 'invitations'
    perHour = limit('email.invitations_per_workspace_per_hour')
    perDay = limit('email.invitations_per_workspace_per_day')
    const newDays = limit('email.new_workspace_days')
    if (newDays > 0) {
      const createdAt = await workspaceCreatedAt(tenantId)
      // Unknown age counts as new (the lower allowance), never as established.
      if (createdAt === null || Date.now() - createdAt < newDays * DAY_MS) {
        perHour = Math.min(perHour, limit('email.new_workspace_invitations_per_hour'))
        perDay = Math.min(perDay, limit('email.new_workspace_invitations_per_day'))
      }
    }
  } else if (kind === 'share') {
    family = 'shares'
    perHour = limit('email.shares_per_workspace_per_hour')
    perDay = limit('email.shares_per_workspace_per_day')
  } else {
    family = 'workflow'
    perHour = limit('email.workflow_per_workspace_per_hour')
    perDay = limit('email.workflow_per_workspace_per_day')
  }
  const what = family === 'invitations' ? 'invitation emails' : family === 'shares' ? 'sharing emails' : 'workflow emails'
  const hourly = await hit(`${family}:hour:${tenantId}`, perHour, HOUR_MS)
  if (!hourly.ok) return refused(hourly.retryAfterMs, `This workspace has sent its hourly allowance of ${what}.`)
  const daily = await hit(`${family}:day:${tenantId}`, perDay, DAY_MS)
  if (!daily.ok) return refused(daily.retryAfterMs, `This workspace has sent its daily allowance of ${what}.`)
  return { ok: true, retryAfterMs: 0 }
}

/* ── Sender restriction for user-authored mail (pen test SC-F6) ─────────── */

/** The bare address of `Name <a@b>` or `a@b` (lower case), or null. */
export function emailAddressOf(value: string): string | null {
  const text = String(value ?? '').trim()
  const angle = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(text)
  const bare = angle ? angle[1] : text
  return /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(bare) ? bare.toLowerCase() : null
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

/**
 * The `from` a workspace's own content (a workflow Send Email step) may use:
 * the platform sender (EMAIL_FROM), or an address on an email domain the
 * workspace has verified (Settings → Domains, workspace_domains.verified_at).
 * Self-hosted, also any address on the platform sender's own domain (the
 * operator's). Anything else is refused: put it in Reply-To instead. A display
 * name is kept, without characters that could pass for an address.
 * Returns the `from` to send with (undefined: the platform default).
 */
export async function allowedWorkspaceFrom(tenantId: string, requested: string | undefined | null): Promise<{ ok: true; from: string | undefined } | { ok: false; error: string }> {
  const raw = String(requested ?? '').trim()
  if (!raw) return { ok: true, from: undefined }
  const address = emailAddressOf(raw)
  if (!address) return { ok: false, error: 'The From address is not a valid email address' }
  const nameMatch = /^(.*?)<[^<>]+>\s*$/.exec(raw)
  const displayName = nameMatch ? nameMatch[1].replace(/["<>@,;\\]/g, '').trim().slice(0, 80) : ''
  const formatted = displayName ? `${displayName} <${address}>` : address

  let platform: string | null = null
  try {
    const { options } = await getEmailProviderWithOptions()
    platform = emailAddressOf(String(emailOption(options, 'from') ?? ''))
  } catch {
    platform = null
  }
  if (platform && address === platform) return { ok: true, from: formatted }
  const { isCloud } = await import('@/lib/deployment')
  if (platform && !isCloud() && domainOf(address) === domainOf(platform)) return { ok: true, from: formatted }
  try {
    const { getServiceDb } = await import('@/lib/providers/db')
    const { data } = await (getServiceDb() as any).from('workspace_domains').select('domain')
      .eq('tenant_id', tenantId).eq('domain', domainOf(address)).not('verified_at', 'is', null).maybeSingle()
    if (data) return { ok: true, from: formatted }
  } catch {
    // No verified domains (or none readable): only the platform sender.
  }
  return { ok: false, error: 'The From address must be the platform sender or an address on an email domain this workspace has verified; put other addresses in Reply-To' }
}
