/**
 * Directory consent for pull directories (lib/directory-sync/consent.ts via
 * runDirectorySync): an existing account that belongs to ANOTHER workspace
 * is linked only when this workspace verified its email domain; otherwise it
 * gets an invitation (invitations.source = 'directory:okta') and the
 * workspace gets no membership, role or link. Accounts of this workspace and
 * accounts the directory creates behave as before. Both paths are audited.
 *
 * Runs only against a local database with the migrations applied — set
 * EVENT_STREAM_DB_URL (see __tests__/scim-db.test.ts).
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import { dataApiProvider, dbCapabilities } from './helpers/db-capabilities'

const users = vi.hoisted(() => ({ list: [] as Array<{ externalId: string; displayName: string; email: string; active: boolean }> }))
vi.mock('@/lib/directory-sync/okta', () => ({
  createOktaClient: () => ({
    verify: async () => ({ orgName: 'Fake Okta' }),
    listUsers: async () => users.list,
    listGroups: async () => [],
    listGroupMemberIds: async () => [],
  }),
}))

const DB_URL = process.env.EVENT_STREAM_DB_URL
const DATA_API = dataApiProvider(await dbCapabilities())
const RUN = randomUUID().slice(0, 8)
const OTHER = `dirc-other-${RUN}.test`
const VERIFIED = `dirc-verified-${RUN}.test`
const ENV_KEYS = ['AUTH_PROVIDER', 'DB_PROVIDER', 'DATABASE_URL', 'APP_URL', 'EMAIL_PROVIDER'] as const
const saved: Record<string, string | undefined> = {}

describe.skipIf(!DB_URL || DATA_API !== 'postgres')('directory sync consent (local DB)', () => {
  const pg = new Client({ connectionString: DB_URL })
  let A = ''
  let B = ''
  let G = ''
  const ids: Record<string, string> = {}

  async function account(key: string, email: string, home: string) {
    const auth = await import('@/lib/providers/auth')
    const { id } = await auth.resolveAuthProvider('builtin').admin.createUser({ email, password: `pass-${key}-1`, emailConfirmed: true })
    await pg.query('DELETE FROM public.user_memberships WHERE user_id = $1', [id])
    await pg.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [id, home])
    await pg.query('INSERT INTO public.user_memberships (user_id, tenant_id, is_active) VALUES ($1, $2, true)', [id, home])
    ids[key] = id
    return id
  }
  const member = async (userId: string, tenantId: string) => (await pg.query('SELECT is_active FROM public.user_memberships WHERE user_id = $1 AND tenant_id = $2', [userId, tenantId])).rows[0]?.is_active ?? null
  const linked = async (userId: string) => (await pg.query(`SELECT 1 FROM public.directory_links WHERE tenant_id = $1 AND provider = 'okta' AND local_id = $2`, [A, userId])).rowCount

  beforeAll(async () => {
    for (const key of ENV_KEYS) saved[key] = process.env[key]
    Object.assign(process.env, { AUTH_PROVIDER: 'builtin', DB_PROVIDER: DATA_API, DATABASE_URL: DB_URL, APP_URL: 'https://app.test', EMAIL_PROVIDER: 'console' })
    await pg.connect()
    A = (await pg.query<{ id: string }>(`INSERT INTO public.tenants (name, slug) VALUES ($1, $2) RETURNING id`, [`Dir A ${RUN}`, `dirc-a-${RUN}`])).rows[0].id
    B = (await pg.query<{ id: string }>(`INSERT INTO public.tenants (name, slug) VALUES ($1, $2) RETURNING id`, [`Dir B ${RUN}`, `dirc-b-${RUN}`])).rows[0].id
    await pg.query(`INSERT INTO public.tenant_connectors (tenant_id, connector_key, config, credentials, is_enabled) VALUES ($1, 'okta_directory', $2, '{"org_url":"https://fake.okta.test","api_token":"fake-token"}', true)`,
      [A, JSON.stringify({ auto_provision: true, sync_groups: false, settings: {} })])
    const owner = await account('owner', `owner@${OTHER}`, A)
    await pg.query(`INSERT INTO public.user_roles (tenant_id, user_id, role_id) SELECT $1, $2, id FROM public.roles WHERE tenant_id = $1 AND slug = 'owner' AND is_system`, [A, owner])
    await account('outsider', `outsider@${OTHER}`, B)
    await account('staff', `staff@${VERIFIED}`, B)
    await account('own', `own@${OTHER}`, A)
    // Home workspace deleted: nobody else's account any more.
    const gone = (await pg.query<{ id: string }>(`INSERT INTO public.tenants (name, slug, deleted_at) VALUES ($1, $2, now()) RETURNING id`, [`Dir gone ${RUN}`, `dirc-gone-${RUN}`])).rows[0].id
    G = gone
    await account('loner', `loner@${OTHER}`, gone)
    await pg.query(`INSERT INTO public.workspace_domains (tenant_id, domain, verification_token, verified_at) VALUES ($1, $2, 't', now())`, [A, VERIFIED])
    users.list = [
      { externalId: 'x-outsider', displayName: 'Outsider', email: `outsider@${OTHER}`, active: true },
      { externalId: 'x-staff', displayName: 'Staff', email: `staff@${VERIFIED}`, active: true },
      { externalId: 'x-own', displayName: 'Own', email: `own@${OTHER}`, active: true },
      { externalId: 'x-loner', displayName: 'Loner', email: `loner@${OTHER}`, active: true },
      { externalId: 'x-new', displayName: 'New', email: `new-${RUN}@${OTHER}`, active: true },
    ]
  }, 60_000)

  afterAll(async () => {
    const { rows } = await pg.query<{ id: string }>(`SELECT id FROM public.users WHERE email LIKE $1 OR email LIKE $2`, [`%@${OTHER}`, `%@${VERIFIED}`])
    const userIds = rows.map((r) => r.id)
    for (const table of ['user_roles', 'user_memberships']) await pg.query(`DELETE FROM public.${table} WHERE user_id = ANY($1)`, [userIds]).catch(() => undefined)
    await pg.query(`DELETE FROM app_auth.credentials WHERE user_id = ANY($1)`, [userIds]).catch(() => undefined)
    await pg.query(`DELETE FROM public.users WHERE id = ANY($1)`, [userIds]).catch(() => undefined)
    for (const t of [A, B, G].filter(Boolean)) {
      for (const table of ['directory_sync_runs', 'directory_links', 'tenant_connectors', 'object_audit_log', 'invitations', 'workspace_domains', 'user_roles', 'user_memberships', 'roles', 'workspace_themes']) {
        await pg.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [t]).catch(() => undefined)
      }
      await pg.query('DELETE FROM public.tenants WHERE id = $1', [t]).catch(() => undefined)
    }
    await pg.end()
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }, 60_000)

  it('invites another workspace\'s account, links the rest as before, audits both', async () => {
    const { getServiceDb } = await import('@/lib/providers/db')
    const { runDirectorySync } = await import('@/lib/directory-sync/sync')
    const stats = await runDirectorySync(getServiceDb() as never, A, 'okta', { mode: 'full' })

    // Another workspace's account, unverified domain: an invitation, nothing in A.
    expect(await member(ids.outsider, A)).toBeNull()
    expect(await linked(ids.outsider)).toBe(0)
    const { rows: inv } = await pg.query('SELECT email, source FROM public.invitations WHERE tenant_id = $1', [A])
    expect(inv).toEqual([{ email: `outsider@${OTHER}`, source: 'directory:okta' }])
    expect(stats.users_invited).toBe(1)

    // Verified domain, this workspace's own account, an account of no workspace: linked straight away.
    for (const key of ['staff', 'own', 'loner']) {
      expect(await member(ids[key], A), key).toBe(true)
      expect(await linked(ids[key]), key).toBe(1)
    }
    // A new address: the directory creates the account, as before.
    expect((await pg.query('SELECT 1 FROM public.users WHERE email = $1', [`new-${RUN}@${OTHER}`])).rowCount).toBe(1)

    const { rows: audit } = await pg.query(`SELECT action, object_id, metadata FROM public.object_audit_log WHERE tenant_id = $1 AND object_type = 'member' AND metadata->>'via' = 'directory'`, [A])
    expect(audit.find((r) => r.action === 'create')?.metadata).toMatchObject({ source: 'directory:okta', email: `outsider@${OTHER}` })
    expect(audit.find((r) => r.action === 'grant' && r.object_id === ids.staff)?.metadata).toMatchObject({ reason: 'verified_domain' })
    expect(audit.find((r) => r.action === 'grant' && r.object_id === ids.loner)?.metadata).toMatchObject({ reason: 'no_other_workspace' })
    expect(audit.some((r) => r.object_id === ids.own)).toBe(false)

    // One verified owner per domain (the database refuses a second).
    await expect(pg.query(`INSERT INTO public.workspace_domains (tenant_id, domain, verification_token, verified_at) VALUES ($1, $2, 't2', now())`, [B, VERIFIED])).rejects.toMatchObject({ code: '23505' })
    // A second sync sends no second invitation.
    await runDirectorySync(getServiceDb() as never, A, 'okta', { mode: 'full' })
    expect((await pg.query('SELECT count(*)::int AS n FROM public.invitations WHERE tenant_id = $1', [A])).rows[0].n).toBe(1)
  })
})
