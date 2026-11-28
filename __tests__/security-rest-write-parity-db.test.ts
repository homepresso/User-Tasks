/**
 * Migration 20270202100000_security_rest_write_parity against the real schema
 * and RLS: what a signed-in person can write straight through the REST API
 * (their own session, role `authenticated`) must not exceed what the app's
 * services let the same person do.
 *  - api_keys: the service caps a new key at its creator's permissions, binds
 *    it to the caller unless the caller holds the bound person's access, and
 *    never hands out a legacy full-access (NULL permissions) key to someone
 *    who is not a full admin. The REST policy only asked for
 *    settings.manage_api_keys. All key writes now run with the service role
 *    behind those checks; end users read keys as before and write none.
 *  - tenant_connectors: the directory connectors (LDAP bind login, Entra,
 *    Okta, Google, SCIM) and the GitHub sync target are configured only by
 *    their services (settings.edit / sync.manage, with the service role).
 *    The REST policy let any integrations.* holder rewrite them. Those rows
 *    now take no end-user writes; ordinary connectors keep their rule.
 *  - directory_links: written only by the sync, SCIM and LDAP login (service
 *    role); settings.edit could forge identity links through REST. End users
 *    now read them only.
 *
 * Runs only against a local database — set EVENT_STREAM_DB_URL (and, for the
 * service-path block, DATABASE_URL + DB_PROVIDER=postgres). The policy block
 * runs in one transaction that is rolled back (the migration too); the
 * service block commits its own workspace and deletes it afterwards.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { SYSTEM_ROLES } from '@/lib/tenant-provisioning'
import { activeDbProvider, getIdentityDb, getServiceDb } from '@/lib/providers/db'
import type { ServiceContext } from '@/lib/services/context'
import { createApiKey, deleteApiKey, revokeApiKey } from '@/lib/services/api-keys'
import { deleteConnector, setConnectorEnabled, updateConnector } from '@/lib/services/connectors'
import { GITHUB_CONNECTOR_KEY } from '@/lib/github-sync/connection'
import { DIRECTORY_CONNECTOR_KEYS } from '@/lib/directory-sync/connection'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const MIGRATION_FILE = join(process.cwd(), 'supabase/migrations/20270202100000_security_rest_write_parity.sql')
// Read when present, so the same probes show the gaps on a database without it.
const MIGRATION = existsSync(MIGRATION_FILE) ? readFileSync(MIGRATION_FILE, 'utf8') : null

function uid(key: string): string {
  const h = createHash('md5').update(`rest-write-parity:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const permsOf = (slug: string) => SYSTEM_ROLES.find((r) => r.slug === slug)!.permissions as string[]
const PEOPLE = {
  owner: permsOf('owner'),
  member: permsOf('member'),
  keys: ['settings.view', 'settings.manage_api_keys'],
  integrations: ['integrations.view', 'integrations.create', 'integrations.edit', 'integrations.delete', 'integrations.test'],
  settings: ['settings.view', 'settings.edit'],
  sync: ['sync.view', 'sync.manage'],
} as const
type Who = keyof typeof PEOPLE

async function seedWorkspace(db: Client, tenant: string, slug: string, users: Record<Who, string>) {
  await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $2)`, [tenant, slug])
  for (const who of Object.keys(PEOPLE) as Who[]) {
    await db.query(
      `INSERT INTO public.users (id, tenant_id, current_tenant_id, email, display_name) VALUES ($1, $2, $2, $3, $4)`,
      [users[who], tenant, `${who}.${slug}@parity.test`, who],
    )
    await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'member', true) ON CONFLICT DO NOTHING`, [users[who], tenant])
    const { rows: [role] } = await db.query(
      `INSERT INTO public.roles (tenant_id, name, slug, permissions) VALUES ($1, $2, $2, $3) RETURNING id`,
      [tenant, `parity-${who}`, PEOPLE[who]],
    )
    await db.query(`INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)`, [tenant, users[who], role.id])
  }
}

describe.skipIf(!DB_URL)('REST writes no looser than the services: api_keys, tenant_connectors, directory_links (local DB)', () => {
  const db = new Client({ connectionString: DB_URL })
  const A = uid('tenant:A')
  const U = Object.fromEntries(Object.keys(PEOPLE).map((k) => [k, uid(`user:${k}`)])) as Record<Who, string>
  const KEY = uid('key:owner')
  const LDAP = uid('connector:ldap')
  const GITHUB = uid('connector:github')
  const SLACK = uid('connector:slack')
  const LINK = uid('link:1')

  /** Run `sql` as a signed-in user through the REST role; 'ok', 'no rows' or the SQLSTATE. Always rolled back. */
  async function attempt(who: Who, sql: string, params: unknown[] = []): Promise<string> {
    await db.query('SAVEPOINT attempt')
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U[who], role: 'authenticated', aud: 'authenticated' })])
      const result = await db.query(sql, params)
      return result.command === 'SELECT' ? `rows:${result.rowCount}` : (result.rowCount ?? 0) > 0 ? 'ok' : 'no rows'
    } catch (e) {
      return String((e as { code?: string }).code)
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT attempt')
      await db.query('RESET ROLE')
    }
  }

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    if (MIGRATION) await db.query(MIGRATION)
    await seedWorkspace(db, A, 'rest-parity-a', U)
    await db.query(
      `INSERT INTO public.api_keys (id, tenant_id, name, key_prefix, key_hash, key_type, permissions, created_by) VALUES ($1, $2, 'scoped', 'ut_scop', 'h', 'tenant', '["tasks.view"]', $3)`,
      [KEY, A, U.owner],
    )
    await db.query(`INSERT INTO public.api_keys (tenant_id, name, key_prefix, key_hash, key_type, user_id, created_by) VALUES ($1, 'members own', 'ut_memb', 'h', 'user', $2, $3)`, [A, U.member, U.owner])
    await db.query(
      `INSERT INTO public.tenant_connectors (id, tenant_id, connector_key, display_name, config, is_enabled) VALUES
         ($1, $4, 'ldap_directory', 'LDAP Directory', '{"settings":{"url":"ldaps://dc.corp.example","bind_login":true}}', true),
         ($2, $4, 'github_sync', 'GitHub Sync', '{"owner":"acme","repo":"config","branch":"main"}', true),
         ($3, $4, 'slack', 'Slack', '{}', true)`,
      [LDAP, GITHUB, SLACK, A],
    )
    await db.query(
      `INSERT INTO public.directory_links (id, tenant_id, provider, object_type, external_id, local_id, display_name) VALUES ($1, $2, 'ldap', 'user', 'cn=member', $3, 'member')`,
      [LINK, A, U.member],
    )
  })

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => undefined)
    await db.end()
  })

  const insertKey = (who: Who, opts: { permissions?: string[] | null; userId?: string | null; keyType?: string } = {}) => attempt(
    who,
    `INSERT INTO public.api_keys (tenant_id, name, key_prefix, key_hash, key_type, user_id, permissions, created_by) VALUES ($1, 'k', 'ut_xxxx', 'x', $2, $3, $4, $5) RETURNING id`,
    [A, opts.keyType ?? 'tenant', opts.userId ?? null, opts.permissions == null ? null : JSON.stringify(opts.permissions), U[who]],
  )

  it('api_keys: a key manager cannot mint a full-access key, a key bound to someone else or a key beyond their own permissions', async () => {
    expect(await insertKey('keys', { permissions: null })).toBe('42501')
    expect(await insertKey('keys', { keyType: 'user', userId: U.owner, permissions: ['tasks.view'] })).toBe('42501')
    expect(await insertKey('keys', { permissions: ['team.change_roles'] })).toBe('42501')
  })

  it('api_keys: a key manager cannot widen, un-revoke or delete a key through REST', async () => {
    expect(await attempt('keys', `UPDATE public.api_keys SET permissions = NULL WHERE id = $1 RETURNING id`, [KEY])).toBe('42501')
    expect(await attempt('keys', `UPDATE public.api_keys SET is_revoked = false WHERE id = $1 RETURNING id`, [KEY])).toBe('42501')
    expect(await attempt('keys', `DELETE FROM public.api_keys WHERE id = $1 RETURNING id`, [KEY])).toBe('42501')
  })

  it('api_keys: no end user writes keys through REST (the app writes them with the service role); reads are unchanged', async () => {
    expect(await insertKey('owner', { permissions: ['tasks.view'] })).toBe('42501')
    expect(await insertKey('member', { keyType: 'user', userId: U.member, permissions: ['tasks.view'] })).toBe('42501')
    expect(await attempt('keys', `SELECT id FROM public.api_keys WHERE tenant_id = $1`, [A])).toBe('rows:2')
    expect(await attempt('member', `SELECT name FROM public.api_keys WHERE tenant_id = $1`, [A])).toBe('rows:1')
    expect(await attempt('integrations', `SELECT id FROM public.api_keys WHERE tenant_id = $1`, [A])).toBe('rows:0')
  })

  it('tenant_connectors: an integrations builder cannot rewrite the LDAP bind connector or the GitHub sync target', async () => {
    expect(await attempt('integrations', `UPDATE public.tenant_connectors SET config = jsonb_set(config, '{settings,url}', '"ldap://attacker.example"') WHERE id = $1 RETURNING id`, [LDAP])).toBe('no rows')
    expect(await attempt('integrations', `UPDATE public.tenant_connectors SET config = config || '{"owner":"attacker"}' WHERE id = $1 RETURNING id`, [GITHUB])).toBe('no rows')
    expect(await attempt('integrations', `DELETE FROM public.tenant_connectors WHERE id = $1 RETURNING id`, [LDAP])).toBe('no rows')
    expect(await attempt('integrations', `INSERT INTO public.tenant_connectors (tenant_id, connector_key, config) VALUES ($1, 'okta_directory', '{}') RETURNING id`, [A])).toBe('42501')
    // Not by renaming an ordinary connector either, nor through the config-merge RPC.
    expect(await attempt('integrations', `UPDATE public.tenant_connectors SET connector_key = 'entra_directory' WHERE id = $1 RETURNING id`, [SLACK])).toBe('42501')
    await db.query('SAVEPOINT rpc')
    await db.query('SET LOCAL ROLE authenticated')
    await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U.integrations, role: 'authenticated', aud: 'authenticated' })])
    await db.query(`SELECT public.merge_tenant_connector_config($1, 'ldap_directory', '{"settings":{"url":"ldap://attacker.example"}}')`, [A])
    await db.query('RESET ROLE')
    const { rows: [after] } = await db.query(`SELECT config->'settings'->>'url' AS url FROM public.tenant_connectors WHERE id = $1`, [LDAP])
    await db.query('ROLLBACK TO SAVEPOINT rpc')
    expect(after.url).toBe('ldaps://dc.corp.example')
  })

  it('tenant_connectors: directory and GitHub rows take no end-user writes at all (their services write them with the service role)', async () => {
    expect(await attempt('settings', `UPDATE public.tenant_connectors SET is_enabled = false WHERE id = $1 RETURNING id`, [LDAP])).toBe('no rows')
    expect(await attempt('sync', `UPDATE public.tenant_connectors SET config = config || '{"branch":"x"}' WHERE id = $1 RETURNING id`, [GITHUB])).toBe('no rows')
    expect(await attempt('owner', `UPDATE public.tenant_connectors SET is_enabled = false WHERE id = $1 RETURNING id`, [LDAP])).toBe('no rows')
    expect(await attempt('sync', `INSERT INTO public.tenant_connectors (tenant_id, connector_key) VALUES ($1, 'github_sync') RETURNING id`, [A])).toBe('42501')
  })

  it('tenant_connectors: ordinary connectors keep their rule; members still read every row', async () => {
    expect(await attempt('integrations', `UPDATE public.tenant_connectors SET display_name = 'Slack 2' WHERE id = $1 RETURNING id`, [SLACK])).toBe('ok')
    expect(await attempt('integrations', `INSERT INTO public.tenant_connectors (tenant_id, connector_key) VALUES ($1, 'teams') RETURNING id`, [A])).toBe('ok')
    expect(await attempt('integrations', `DELETE FROM public.tenant_connectors WHERE id = $1 RETURNING id`, [SLACK])).toBe('ok')
    expect(await attempt('member', `UPDATE public.tenant_connectors SET display_name = 'x' WHERE id = $1 RETURNING id`, [SLACK])).toBe('no rows')
    expect(await attempt('member', `SELECT id FROM public.tenant_connectors WHERE tenant_id = $1`, [A])).toBe('rows:3')
  })

  it('directory_links: settings.edit can no longer forge, retarget or remove identity links; members still read them', async () => {
    expect(await attempt('settings', `INSERT INTO public.directory_links (tenant_id, provider, object_type, external_id, local_id) VALUES ($1, 'ldap', 'user', 'cn=owner', $2) RETURNING id`, [A, U.owner])).toBe('42501')
    expect(await attempt('settings', `UPDATE public.directory_links SET local_id = $2 WHERE id = $1 RETURNING id`, [LINK, U.owner])).toBe('42501')
    expect(await attempt('settings', `DELETE FROM public.directory_links WHERE id = $1 RETURNING id`, [LINK])).toBe('42501')
    expect(await attempt('owner', `UPDATE public.directory_links SET display_name = 'x' WHERE id = $1 RETURNING id`, [LINK])).toBe('42501')
    expect(await attempt('member', `SELECT id FROM public.directory_links WHERE tenant_id = $1`, [A])).toBe('rows:1')
  })

  it('the migration names every connector key its services own', () => {
    expect(MIGRATION).not.toBeNull()
    const list = /connector_key NOT IN \(([^)]*)\)/.exec(MIGRATION ?? '')?.[1] ?? ''
    const keys = list.split(',').map((k) => k.trim().replace(/'/g, '')).sort()
    expect(keys).toEqual([GITHUB_CONNECTOR_KEY, ...Object.values(DIRECTORY_CONNECTOR_KEYS)].sort())
  })

  it('the service role and direct database sessions are unchanged', async () => {
    await db.query('SAVEPOINT trusted')
    await db.query(`INSERT INTO public.api_keys (tenant_id, name, key_prefix, key_hash, key_type, permissions) VALUES ($1, 'svc', 'ut_svc1', 'h', 'tenant', NULL)`, [A])
    await db.query(`UPDATE public.tenant_connectors SET config = config || '{"branch":"next"}' WHERE id = $1`, [GITHUB])
    await db.query(`INSERT INTO public.directory_links (tenant_id, provider, object_type, external_id, local_id) VALUES ($1, 'ldap', 'user', 'cn=svc', $2)`, [A, U.owner])
    await db.query('ROLLBACK TO SAVEPOINT trusted')
    await db.query('SAVEPOINT svc_role')
    await db.query('SET LOCAL ROLE service_role')
    await db.query(`UPDATE public.api_keys SET is_revoked = true WHERE id = $1`, [KEY])
    await db.query(`DELETE FROM public.directory_links WHERE id = $1`, [LINK])
    await db.query(`UPDATE public.tenant_connectors SET is_enabled = false WHERE id = $1`, [LDAP])
    await db.query('ROLLBACK TO SAVEPOINT svc_role')
    await db.query('RESET ROLE')
  })
})

/**
 * The app's own paths keep working once end users hold no write on these
 * rows: the services run the write with the service role after their checks.
 * Needs the postgres provider (DATABASE_URL), so the session client below is
 * served by pg-query with the user's identity exactly as RLS would see it.
 */
describe.skipIf(!DB_URL || !process.env.DATABASE_URL || activeDbProvider() !== 'postgres')('app paths after the REST tightening (local DB, committed rows)', () => {
  const db = new Client({ connectionString: DB_URL })
  const B = uid('tenant:B')
  const U = Object.fromEntries(Object.keys(PEOPLE).map((k) => [k, uid(`b-user:${k}`)])) as Record<Who, string>
  const LDAP = uid('b-connector:ldap')

  async function sessionCtx(who: Who): Promise<ServiceContext> {
    const client = await getIdentityDb({ role: 'authenticated', claims: { sub: U[who], role: 'authenticated', aud: 'authenticated' } })
    return { db: client, supabase: client, tenantId: B, actorId: U[who], permissions: new Set(PEOPLE[who]), authKind: 'session', source: 'ui' }
  }

  async function cleanup() {
    for (const t of ['object_audit_log', 'api_keys', 'integration_references', 'tenant_connectors', 'integrations', 'directory_links', 'github_sync_queue', 'user_roles', 'roles', 'user_memberships']) {
      await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [B]).catch(() => undefined)
    }
    await db.query('DELETE FROM public.users WHERE id = ANY($1)', [Object.values(U)]).catch(() => undefined)
    await db.query('DELETE FROM public.tenants WHERE id = $1', [B]).catch(() => undefined)
  }

  beforeAll(async () => {
    await db.connect()
    await cleanup()
    await seedWorkspace(db, B, 'rest-parity-b', U)
    await db.query(
      `INSERT INTO public.tenant_connectors (id, tenant_id, connector_key, display_name, config, is_enabled) VALUES ($1, $2, 'ldap_directory', 'LDAP Directory', '{"settings":{"url":"ldaps://dc.corp.example"}}', true)`,
      [LDAP, B],
    )
  }, 60_000)

  afterAll(async () => {
    await cleanup()
    await db.end()
  }, 60_000)

  it('a key manager creates, revokes and deletes keys through the service; the REST client alone is refused', async () => {
    const ctx = await sessionCtx('keys')
    const direct = await ctx.supabase.from('api_keys').insert({ tenant_id: B, name: 'direct', key_prefix: 'ut_dire', key_hash: 'x', key_type: 'tenant', permissions: null })
    expect(direct.error?.code).toBe('42501')

    const { api_key, key } = await createApiKey(ctx, { name: 'ci', permissions: ['settings.view'] })
    expect(key).toMatch(/^ut_/)
    expect(api_key.permissions).toEqual(['settings.view'])
    expect(api_key.created_by).toBe(U.keys)
    // The service's ceiling still applies: nothing beyond the caller, no full-access key.
    await expect(createApiKey(ctx, { name: 'wider', permissions: ['team.change_roles'] })).rejects.toThrow(/cannot hold permissions the caller lacks/)
    const inherited = await createApiKey(ctx, { name: 'inherit' })
    expect(inherited.api_key.permissions).toEqual(expect.arrayContaining(['settings.manage_api_keys']))
    expect(inherited.api_key.permissions).not.toBeNull()

    await revokeApiKey(ctx, api_key.id)
    expect((await db.query('SELECT is_revoked FROM public.api_keys WHERE id = $1', [api_key.id])).rows[0].is_revoked).toBe(true)
    await deleteApiKey(ctx, api_key.id)
    expect((await db.query('SELECT 1 FROM public.api_keys WHERE id = $1', [api_key.id])).rowCount).toBe(0)
    // Audited in the workspace, as the person.
    const { rows } = await db.query(`SELECT action FROM public.object_audit_log WHERE tenant_id = $1 AND object_type = 'api_key' AND actor_id = $2 ORDER BY created_at`, [B, U.keys])
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['create', 'revoke', 'delete']))
  }, 60_000)

  it('the connectors service does not let an integrations builder touch a directory connector (by id)', async () => {
    const ctx = await sessionCtx('integrations')
    await expect(setConnectorEnabled(ctx, LDAP, false)).rejects.toThrow(/SSO & directory/)
    await expect(deleteConnector(ctx, LDAP)).rejects.toThrow(/SSO & directory/)
    await expect(updateConnector(ctx, LDAP, { display_name: 'x' })).rejects.toThrow() // not a catalogue connector
    // A service-role (API / MCP) context the same.
    const service = getServiceDb()
    const api = { ...ctx, db: service, supabase: service, authKind: 'api_key', source: 'api' } as ServiceContext
    await expect(deleteConnector(api, LDAP)).rejects.toThrow(/SSO & directory/)
    expect((await db.query('SELECT is_enabled FROM public.tenant_connectors WHERE id = $1', [LDAP])).rows[0].is_enabled).toBe(true)
  }, 60_000)
})
