/**
 * An account created (and email-confirmed) by one workspace's directory —
 * directory sync, LDAP auto-provision, SCIM — joins a DIFFERENT workspace on
 * a pending invitation only with the invitation's token, never by its email
 * address alone (lib/providers/auth/provisioning.ts). The directory vouches
 * for the address in its own workspace only. Ordinary accounts and a
 * workspace's own directory accounts are unaffected; refusals are audited in
 * the workspace that was to be joined.
 *
 * Join paths covered: joinInvitedTenant (/api/auth/verify-tenant, the login /
 * sign-up action, built-in email confirmation) and applyOrgOnSignIn (Supabase
 * OAuth /auth/callback and the OIDC / SAML flow with ?org=).
 *
 * Runs only with EVENT_STREAM_DB_URL, DATABASE_URL and DB_PROVIDER=postgres.
 * Rows are committed and deleted afterwards.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { activeDbProvider, getServiceDb } from '@/lib/providers/db'
import { applyOrgOnSignIn, INVITE_LINK_REQUIRED_MESSAGE, joinInvitedTenant } from '@/lib/providers/auth/provisioning'

function uid(key: string): string {
  const h = createHash('md5').update(`invite-directory-account:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const A = uid('tenant:A') // the directory's workspace
const B = uid('tenant:B') // the inviting workspace
const SLUG_B = 'inv-dir-b'
const INVITER = uid('user:inviter')
const PEOPLE = ['dirA', 'dirA2', 'dirAsso', 'scimA', 'plain', 'plainSso', 'dirB'] as const
type Person = (typeof PEOPLE)[number]
const U = Object.fromEntries(PEOPLE.map((p) => [p, uid(`user:${p}`)])) as Record<Person, string>
const email = (p: Person) => `${p.toLowerCase()}@inv-dir.test`

describe.skipIf(!process.env.EVENT_STREAM_DB_URL || !process.env.DATABASE_URL || activeDbProvider() !== 'postgres')('directory accounts join another workspace only with the invitation link (real database)', () => {
  const db = new Client({ connectionString: process.env.EVENT_STREAM_DB_URL })
  const service = () => getServiceDb()
  const token = (p: Person) => `tok-${p}-${U[p].slice(0, 8)}`

  async function cleanup() {
    for (const t of ['object_audit_log', 'invitations', 'directory_links', 'scim_resources', 'user_roles', 'user_memberships']) {
      await db.query(`DELETE FROM public.${t} WHERE tenant_id = ANY($1)`, [[A, B]]).catch(() => undefined)
    }
    await db.query('DELETE FROM public.user_memberships WHERE user_id = ANY($1)', [[...Object.values(U), INVITER]]).catch(() => undefined)
    await db.query('DELETE FROM public.users WHERE id = ANY($1)', [[...Object.values(U), INVITER]]).catch(() => undefined)
    await db.query('DELETE FROM public.tenants WHERE id = ANY($1)', [[A, B]]).catch(() => undefined)
  }

  const rolesInB = async (p: Person) => (await db.query('SELECT 1 FROM public.user_roles WHERE tenant_id = $1 AND user_id = $2', [B, U[p]])).rowCount

  beforeAll(async () => {
    await db.connect()
    await cleanup()
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Dir A', 'inv-dir-a'), ($2, 'Inviting B', $3)`, [A, B, SLUG_B])
    await db.query(`INSERT INTO public.users (id, tenant_id, current_tenant_id, email, display_name) VALUES ($1, $2, $2, 'inviter@inv-dir.test', 'inviter')`, [INVITER, B])
    for (const p of PEOPLE) {
      const home = A
      await db.query(`INSERT INTO public.users (id, tenant_id, current_tenant_id, email, display_name) VALUES ($1, $2, $2, $3, $4)`, [U[p], home, email(p), p])
      await db.query(`INSERT INTO public.invitations (tenant_id, email, role, invited_by, token) VALUES ($1, $2, 'member', $3, $4)`, [B, email(p), INVITER, token(p)])
    }
    for (const p of ['dirA', 'dirA2', 'dirAsso'] as const) {
      await db.query(`INSERT INTO public.directory_links (tenant_id, provider, object_type, external_id, local_id) VALUES ($1, 'ldap', 'user', $2, $3)`, [A, `cn=${p}`, U[p]])
    }
    await db.query(`INSERT INTO public.scim_resources (tenant_id, resource_type, user_name, local_id) VALUES ($1, 'User', $2, $3)`, [A, email('scimA'), U.scimA])
    // dirB: its only directory link is B's own (the workspace being joined), not "elsewhere"; no access in B yet.
    await db.query(`INSERT INTO public.directory_links (tenant_id, provider, object_type, external_id, local_id) VALUES ($1, 'ldap', 'user', 'cn=dirB', $2)`, [B, U.dirB])
  }, 60_000)

  afterAll(async () => {
    await cleanup()
    await db.end()
  }, 60_000)

  it('a directory account of workspace A cannot join B by its email address alone; the refusal is audited in B', async () => {
    const result = await joinInvitedTenant({ id: U.dirA, email: email('dirA') }, SLUG_B, null, service())
    expect(result).toMatchObject({ ok: false, status: 403, error: INVITE_LINK_REQUIRED_MESSAGE })
    expect(await rolesInB('dirA')).toBe(0)
    const { rows } = await db.query(`SELECT metadata FROM public.object_audit_log WHERE tenant_id = $1 AND object_type = 'member' AND object_id = $2`, [B, U.dirA])
    expect(rows.map((r) => r.metadata)).toEqual([expect.objectContaining({ refused: true, reason: 'directory_account_without_invite_token', via: 'join' })])
    // Still pending: the link from the email works afterwards.
    expect((await db.query('SELECT accepted_at FROM public.invitations WHERE token = $1', [token('dirA')])).rows[0].accepted_at).toBeNull()
  })

  it('…nor with a token that is not its invitation’s', async () => {
    const result = await joinInvitedTenant({ id: U.dirA, email: email('dirA') }, SLUG_B, token('plain'), service())
    expect(result).toMatchObject({ ok: false, status: 403 })
  })

  it('…and joins with the invitation token (the link from the email)', async () => {
    const result = await joinInvitedTenant({ id: U.dirA2, email: email('dirA2') }, SLUG_B, token('dirA2'), service())
    expect(result).toMatchObject({ ok: true, tenantId: B })
    expect(await rolesInB('dirA2')).toBe(1)
  })

  it('a SCIM-provisioned account of A is held to the same rule', async () => {
    expect(await joinInvitedTenant({ id: U.scimA, email: email('scimA') }, SLUG_B, null, service())).toMatchObject({ ok: false, status: 403 })
  })

  it('an ordinary account and a directory account of the joined workspace itself are unaffected', async () => {
    expect(await joinInvitedTenant({ id: U.plain, email: email('plain') }, SLUG_B, null, service())).toMatchObject({ ok: true, tenantId: B })
    expect(await rolesInB('plain')).toBe(1)
    expect(await joinInvitedTenant({ id: U.dirB, email: email('dirB') }, SLUG_B, null, service())).toMatchObject({ ok: true, tenantId: B })
    expect(await rolesInB('dirB')).toBe(1)
  })

  it('SSO sign-in with ?org= (no token): the directory account is sent to its invitation link; an ordinary account joins', async () => {
    expect(await applyOrgOnSignIn({ id: U.dirAsso, email: email('dirAsso') }, SLUG_B, service())).toBe('invite_link_required')
    expect(await rolesInB('dirAsso')).toBe(0)
    const { rows } = await db.query(`SELECT metadata FROM public.object_audit_log WHERE tenant_id = $1 AND object_id = $2`, [B, U.dirAsso])
    expect(rows[0]?.metadata).toMatchObject({ refused: true, via: 'sso' })
    expect(await applyOrgOnSignIn({ id: U.plainSso, email: email('plainSso') }, SLUG_B, service())).toBe('ok')
    expect(await rolesInB('plainSso')).toBe(1)
  })
})
