import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkDomainTxt, domainOfEmail, normalizeDomain, txtRecordName, txtRecordValue } from '@/lib/workspace-domains'
import { createMemorySupabase } from './fixtures/supabase-memory'

/**
 * Verified email domains (lib/workspace-domains, lib/services/workspace-domains):
 * normalising, the DNS TXT check, permissions, public mail domains refused in
 * the cloud edition, one verified owner per domain, audit rows.
 */

describe('domain names and the TXT record', () => {
  it('normalises and refuses what is not a domain', () => {
    expect(normalizeDomain(' @Acme.COM. ')).toBe('acme.com')
    for (const bad of ['', 'acme', 'acme..com', '-acme.com', 'http://acme.com', 'acme.com/x', 'a b.com']) expect(normalizeDomain(bad), bad).toBeNull()
    expect(domainOfEmail('Pat@Sub.Acme.com')).toBe('sub.acme.com')
    expect(txtRecordName('acme.com')).toBe('_usertasks-verification.acme.com')
  })

  it('verifies only the exact value (chunked TXT strings joined); DNS failures are reported', async () => {
    const value = txtRecordValue('tok123')
    expect(await checkDomainTxt('acme.com', 'tok123', async (name) => { expect(name).toBe('_usertasks-verification.acme.com'); return [['v=spf1 -all'], [value.slice(0, 10), value.slice(10)]] })).toEqual({ ok: true })
    expect(await checkDomainTxt('acme.com', 'tok123', async () => [[txtRecordValue('other')]])).toMatchObject({ ok: false })
    expect(await checkDomainTxt('acme.com', 'tok123', async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }) })).toMatchObject({ ok: false, error: expect.stringMatching(/No TXT record/) })
  })
})

describe('workspace domains service', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules() })

  async function setup(permissions: string[] | null = ['settings.view', 'settings.edit']) {
    const db = createMemorySupabase({ workspace_domains: [], object_audit_log: [] }, { uuids: true })
    const svc = await import('@/lib/services/workspace-domains')
    const ctx = (tenantId = 't1') => ({ db, supabase: db, tenantId, actorId: 'u1', permissions: permissions ? new Set(permissions) : null, authKind: 'api_key', source: 'api' }) as never
    return { db, svc, ctx }
  }

  it('claim → TXT record → verify; audited; read needs settings.view, changes settings.edit', async () => {
    const { db, svc, ctx } = await setup()
    const added = await svc.addWorkspaceDomain(ctx(), { domain: 'Acme.com' })
    expect(added).toMatchObject({ domain: 'acme.com', status: 'pending', record: { type: 'TXT', name: '_usertasks-verification.acme.com' } })
    const value = added.record.value
    expect((await svc.verifyWorkspaceDomain(ctx(), added.id, { resolveTxt: async () => [] })).status).toBe('pending')
    const verified = await svc.verifyWorkspaceDomain(ctx(), added.id, { resolveTxt: async () => [[value]] })
    expect(verified.status).toBe('verified')
    const { data: audit } = await (db as any).from('object_audit_log').select('*')
    expect(audit.map((r: any) => r.summary)).toEqual(['Claimed the email domain acme.com (verification pending)', 'Verified the email domain acme.com (DNS TXT)'])
    // Another workspace can't see or verify it.
    await expect(svc.verifyWorkspaceDomain(ctx('t2'), added.id, { resolveTxt: async () => [[value]] })).rejects.toMatchObject({ code: 'not_found' })
    expect(await svc.listWorkspaceDomains(ctx('t2'))).toEqual([])
    await svc.removeWorkspaceDomain(ctx(), added.id)
    expect(await svc.listWorkspaceDomains(ctx())).toEqual([])

    const viewer = await setup(['settings.view'])
    await expect(viewer.svc.addWorkspaceDomain(viewer.ctx(), { domain: 'acme.com' })).rejects.toMatchObject({ code: 'forbidden' })
    const none = await setup(['tasks.view_own'])
    await expect(none.svc.listWorkspaceDomains(none.ctx())).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('cloud edition: public mail domains can\'t be claimed; self-hosted may', async () => {
    vi.stubEnv('DEPLOYMENT_MODE', 'cloud')
    const cloud = await setup()
    await expect(cloud.svc.addWorkspaceDomain(cloud.ctx(), { domain: 'gmail.com' })).rejects.toMatchObject({ code: 'validation_error' })
    await expect(cloud.svc.addWorkspaceDomain(cloud.ctx(), { domain: 'mail.yahoo.com' })).rejects.toMatchObject({ code: 'validation_error' })
    vi.unstubAllEnvs()
    vi.resetModules()
    vi.stubEnv('DEPLOYMENT_MODE', 'self_hosted')
    const selfHosted = await setup()
    expect((await selfHosted.svc.addWorkspaceDomain(selfHosted.ctx(), { domain: 'gmail.com' })).domain).toBe('gmail.com')
  })
})
