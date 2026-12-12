import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Pen test SURF-FM-1 / SC-F6: every email a person (or their workflow) makes
 * the platform send to an address of their choosing spends the workspace's
 * outbound email budget (lib/email.ts outboundEmailBudget, on the shared
 * rate-limit store), and the workflow Send Email step can't spoof its sender
 * or blast unlimited recipients.
 */

const db = vi.hoisted(() => ({
  tenants: new Map<string, string>(),
  verified: new Set<string>(),
}))
vi.mock('@/lib/providers/db', () => ({
  getServiceDb: () => ({
    from(table: string) {
      const eq: Record<string, unknown> = {}
      const q: any = {
        select: () => q,
        eq: (c: string, v: unknown) => { eq[c] = v; return q },
        not: () => q,
        async maybeSingle() {
          if (table === 'tenants') return { data: db.tenants.has(String(eq.id)) ? { created_at: db.tenants.get(String(eq.id)) } : null, error: null }
          if (table === 'workspace_domains') return { data: db.verified.has(`${eq.tenant_id}:${eq.domain}`) ? { domain: eq.domain } : null, error: null }
          return { data: null, error: null }
        },
      }
      return q
    },
  }),
  hasServiceDb: () => true,
}))
const mode = vi.hoisted(() => ({ cloud: true }))
vi.mock('@/lib/deployment', () => ({ isCloud: () => mode.cloud }))
vi.mock('@/lib/providers/email', () => ({
  getEmailProviderWithOptions: async () => ({ provider: { id: 'console', send: async () => ({ id: 'x' }) }, options: { from: 'UserTasks <noreply@usertasks.example>' } }),
}))

import { allowedWorkspaceFrom, emailAddressOf, outboundEmailBudget, resetOutboundEmailBudgetCacheForTests } from '@/lib/email'

let n = 0
const tenant = (ageDays: number) => {
  const id = `t-${++n}-${Math.random().toString(36).slice(2)}`
  db.tenants.set(id, new Date(Date.now() - ageDays * 86_400_000).toISOString())
  return id
}
async function spend(tenantId: string, kind: Parameters<typeof outboundEmailBudget>[1], times: number, options = {}) {
  let ok = 0
  for (let i = 0; i < times; i++) if ((await outboundEmailBudget(tenantId, kind, options)).ok) ok++
  return ok
}

beforeEach(() => {
  resetOutboundEmailBudgetCacheForTests()
  mode.cloud = true
})

describe('outboundEmailBudget', () => {
  it('invitations: a new workspace gets the lower hourly allowance, an established one the normal one', async () => {
    const fresh = tenant(0)
    expect(await spend(fresh, 'invitation', 25)).toBe(20)
    const refused = await outboundEmailBudget(fresh, 'invitation')
    expect(refused).toMatchObject({ ok: false })
    expect(refused.reason).toMatch(/hourly allowance of invitation emails/)
    expect(refused.retryAfterMs).toBeGreaterThan(0)
    const old = tenant(60)
    expect(await spend(old, 'invitation', 105)).toBe(100)
  })

  it('an unknown workspace age counts as new (fails closed)', async () => {
    expect(await spend('t-unknown-' + Math.random(), 'invitation', 25)).toBe(20)
  })

  it('resends share the invitation budget and have a per-invitation cooldown', async () => {
    const t = tenant(60)
    expect((await outboundEmailBudget(t, 'invitation_resend', { invitationId: 'inv-1' })).ok).toBe(true)
    const again = await outboundEmailBudget(t, 'invitation_resend', { invitationId: 'inv-1' })
    expect(again.ok).toBe(false)
    expect(again.reason).toMatch(/resent a moment ago/)
    expect((await outboundEmailBudget(t, 'invitation_resend', { invitationId: 'inv-2' })).ok).toBe(true)
  })

  it('sharing and workflow emails have their own budgets, per workspace', async () => {
    const t = tenant(60)
    expect(await spend(t, 'workflow', 505)).toBe(500)
    expect((await outboundEmailBudget(t, 'share')).ok).toBe(true)
    expect((await outboundEmailBudget(tenant(60), 'workflow')).ok).toBe(true)
  })
})

describe('allowedWorkspaceFrom (workflow Send Email sender)', () => {
  it('allows the platform sender (with a display name) and the default', async () => {
    expect(await allowedWorkspaceFrom('t', undefined)).toEqual({ ok: true, from: undefined })
    expect(await allowedWorkspaceFrom('t', 'noreply@usertasks.example')).toEqual({ ok: true, from: 'noreply@usertasks.example' })
    expect(await allowedWorkspaceFrom('t', 'Acme HR <noreply@usertasks.example>')).toEqual({ ok: true, from: 'Acme HR <noreply@usertasks.example>' })
  })

  it('strips address look-alikes from the display name', async () => {
    expect(await allowedWorkspaceFrom('t', '"security@bank.example" <noreply@usertasks.example>')).toEqual({ ok: true, from: 'securitybank.example <noreply@usertasks.example>' })
  })

  it('refuses another address, even on the platform domain in cloud', async () => {
    for (const from of ['ceo@bank.example', 'Support <support@usertasks.example>', 'not an address']) {
      const r = await allowedWorkspaceFrom('t', from)
      expect(r.ok, from).toBe(false)
    }
  })

  it('self-hosted: the operator\'s own sender domain is fine', async () => {
    mode.cloud = false
    expect(await allowedWorkspaceFrom('t', 'hr@usertasks.example')).toMatchObject({ ok: true })
    expect((await allowedWorkspaceFrom('t', 'ceo@bank.example')).ok).toBe(false)
  })

  it('an email domain the workspace verified is allowed, for that workspace only', async () => {
    db.verified.add('t-acme:acme.example')
    expect(await allowedWorkspaceFrom('t-acme', 'Billing <billing@acme.example>')).toEqual({ ok: true, from: 'Billing <billing@acme.example>' })
    expect((await allowedWorkspaceFrom('t-other', 'billing@acme.example')).ok).toBe(false)
  })

  it('parses addresses strictly', () => {
    expect(emailAddressOf('A <B@X.Example>')).toBe('b@x.example')
    expect(emailAddressOf('a@b.example, c@d.example')).toBeNull()
  })
})

describe('every user-triggered email spends the budget (the class)', () => {
  const ROOT = join(__dirname, '..')
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) return name === 'node_modules' ? [] : files(p)
      return /\.(ts|tsx)$/.test(name) ? [p] : []
    })
  }
  /** Senders whose recipients the caller doesn't pick, or that are the platform's own (each with the reason). */
  const EXEMPT: Record<string, string> = {
    'lib/email.ts': 'the sender itself',
    'lib/contact/chirpme.ts': 'the team inbox (public contact form, rate limited per IP)',
    'lib/providers/auth/builtin/emails.ts': 'auth emails to the account owner (rate limited in the auth actions)',
    'lib/licensing/trial-email.ts': 'platform licensing notices',
    'lib/jobs/licence-check.ts': 'platform licensing notices',
    'lib/jobs/delegations.ts': 'scheduled notices to the delegating member',
    'lib/services/gallery-community.ts': 'platform moderators',
    'lib/services/email-templates.ts': 'test send to the caller\'s own address (own rate limit)',
    'lib/services/instance-admin/actions.ts': 'instance admin support actions (instance admin rate limit, audited)',
  }
  it('each file that sends email either spends the workspace budget or is a listed exemption', () => {
    const senders = [...files(join(ROOT, 'lib')), ...files(join(ROOT, 'app'))]
      .filter((f) => /\bsend(Email|InvitationEmail)\(/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
    const missing = senders.filter((f) => !EXEMPT[f] && f !== 'lib/invitations.ts' && !readFileSync(join(ROOT, f), 'utf8').includes('outboundEmailBudget('))
    expect(missing).toEqual([])
    // lib/invitations.ts: ensureTenantInvitation spends it; sendInvitationEmail's callers do (services/invitations).
    expect(readFileSync(join(ROOT, 'lib/invitations.ts'), 'utf8')).toMatch(/outboundEmailBudget\(params\.tenantId, 'invitation'\)/)
    expect(readFileSync(join(ROOT, 'lib/services/invitations.ts'), 'utf8')).toMatch(/spendInvitationBudget\(ctx, 'invitation_resend', invitationId\)/)
  })

  it('the workflow Send Email step checks the sender, the recipient cap and the budget before sending', () => {
    const engine = readFileSync(join(ROOT, 'lib/workflow-engine.ts'), 'utf8')
    const step = engine.slice(engine.indexOf('case "send_email": {'), engine.indexOf('// ─── File to Base64 ───'))
    const order = ['allowedWorkspaceFrom(tenantId', 'email.workflow_max_recipients', 'outboundEmailBudget(tenantId, "workflow")', 'await sendEmail({']
    const at = order.map((s) => step.indexOf(s))
    expect(at.every((i) => i > 0), JSON.stringify(at)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })
})
