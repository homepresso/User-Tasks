/**
 * LDAP bind login (built-in auth) is configured per workspace by anyone with
 * settings.edit there, and it signs in "the account with the entry's email".
 * The directory (its mail attribute) and directory_links are workspace data,
 * so a workspace admin could point the connector at their own LDAP server,
 * create an entry with a victim's address and sign in as that account —
 * any account of the instance, an owner of another workspace or an instance
 * admin included. Bind login may only sign in accounts whose home workspace
 * (users.tenant_id) is the workspace the directory belongs to.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  db: null as any,
  entry: null as any,
  session: vi.fn(async () => undefined),
  claim: vi.fn(async () => ({ tenants: [], refused: 0 })),
  provision: vi.fn(async () => 'new-user'),
  grant: vi.fn(async () => undefined),
}))

vi.mock('@/lib/rate-limit', () => ({ rateLimit: vi.fn(async () => ({ ok: true, retryAfterMs: 0 })) }))
vi.mock('@/lib/providers/db', () => ({ getServiceDb: () => h.db.client }))
vi.mock('@/lib/providers/auth', () => ({ activeAuthProviderId: vi.fn(async () => 'builtin') }))
vi.mock('@/lib/providers/auth/builtin', () => ({ startBuiltinSession: h.session }))
vi.mock('@/lib/providers/auth/builtin/store', () => ({ findCredentialById: vi.fn(async () => ({ user_id: 'x' })), insertCredential: vi.fn(async () => undefined) }))
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => undefined) }))
vi.mock('@/lib/directory-sync/connection', () => ({
  getDirectoryConnection: vi.fn(async () => ({ id: 'conn-a', isEnabled: true, autoProvision: true, settings: { bind_login: true }, credentials: {} })),
  resolveCredentialRefs: vi.fn(async () => ({ bind_password: 'svc' })),
}))
vi.mock('@/lib/directory-sync/ldap', () => ({
  LdapError: class LdapError extends Error {},
  createLdapClient: () => ({ findLoginUser: async () => h.entry, close: async () => undefined }),
  verifyLdapPassword: vi.fn(async () => true),
}))
vi.mock('@/lib/directory-sync/sources', () => ({ hasPendingDirectoryEntry: vi.fn(async () => false), claimDirectoryEntries: h.claim }))
vi.mock('@/lib/directory-sync/sync', () => ({
  findLocalUserByEmail: async (db: any, email: string) => {
    const { data } = await db.from('users').select('id, email, display_name').eq('email', email.toLowerCase()).limit(1)
    return data?.[0] ? { id: data[0].id, display_name: data[0].display_name ?? null } : null
  },
  grantDirectoryAccess: h.grant,
  provisionDirectoryUser: h.provision,
  resolveProvisionRoleId: vi.fn(async () => 'role-member'),
}))

import { tryLdapLogin } from '@/lib/directory-sync/ldap-login'
import { createFakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */

const A = 'tenant-a'
const B = 'tenant-b'

function seed(links: any[] = []) {
  h.db = createFakeSupabase({
    tenants: [{ id: A, slug: 'attacker' }, { id: B, slug: 'victim' }],
    users: [
      { id: 'victim-owner', tenant_id: B, email: 'owner@victim.example', display_name: 'Victim Owner', deleted_at: null },
      { id: 'local-a', tenant_id: A, email: 'ada@attacker.example', display_name: 'Ada', deleted_at: null },
    ],
    directory_links: links,
    user_memberships: [], user_roles: [],
  } as any)
}
const entry = (email: string, externalId = 'dn-1') => ({ dn: 'uid=x,dc=evil', externalId, email, displayName: 'X', active: true })

describe('LDAP bind login: only accounts of the workspace', () => {
  beforeEach(() => { h.session.mockClear(); h.claim.mockClear(); h.provision.mockClear(); h.grant.mockClear() })

  it('an entry carrying the email of another workspace\'s account does not sign in as it', async () => {
    seed()
    h.entry = entry('owner@victim.example')
    const result = await tryLdapLogin('attacker', 'x', 'attacker-known-password')
    expect(result).toMatchObject({ status: 'failed', code: 'sso_failed' })
    expect(h.session).not.toHaveBeenCalled()
    expect(h.grant).not.toHaveBeenCalled()
    expect(h.db.tables.directory_links).toHaveLength(0)
  })

  it('a directory link to another workspace\'s account (links are writable with settings.edit) does not sign in as it', async () => {
    seed([{ tenant_id: A, provider: 'ldap', object_type: 'user', external_id: 'dn-1', local_id: 'victim-owner' }])
    h.entry = entry('whoever@attacker.example')
    const result = await tryLdapLogin('attacker', 'x', 'attacker-known-password')
    expect(result).toMatchObject({ status: 'failed', code: 'sso_failed' })
    expect(h.session).not.toHaveBeenCalled()
  })

  it('an account of the workspace signs in by email and is linked; only this workspace\'s pending entries are claimed', async () => {
    seed()
    h.entry = entry('ada@attacker.example')
    expect(await tryLdapLogin('attacker', 'ada', 'pw')).toEqual({ status: 'signed_in', userId: 'local-a' })
    expect(h.session).toHaveBeenCalledWith('local-a', 'ldap', expect.anything())
    expect(h.db.tables.directory_links).toMatchObject([{ tenant_id: A, external_id: 'dn-1', local_id: 'local-a' }])
    expect(h.claim).toHaveBeenCalledWith(expect.anything(), { userId: 'local-a', keys: ['ada@attacker.example'], tenantId: A })
  })

  it('an unknown address is still provisioned (auto_provision)', async () => {
    seed()
    h.entry = entry('new@attacker.example')
    expect(await tryLdapLogin('attacker', 'new', 'pw')).toEqual({ status: 'signed_in', userId: 'new-user' })
    expect(h.provision).toHaveBeenCalledTimes(1)
  })
})
