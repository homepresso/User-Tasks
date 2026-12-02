/**
 * Object grants in the database (20270206120000_object_grants_rls.sql),
 * against a local Postgres (EVENT_STREAM_DB_URL). End users are simulated the
 * way PostgREST does it (SET ROLE authenticated + request.jwt.claims);
 * everything runs in one transaction that is rolled back.
 *
 * A data table / agent / integration (and its references) / report / API key
 * with grants is visible only to the people granted (directly, a role, a team
 * of the workspace) and to owners / admins (team.change_roles); objects
 * without grants are unchanged; another workspace's members still see
 * nothing; the unified view (no current workspace) judges each grant in its
 * own workspace. The app layer (lib/services/object-access.ts) enforces the
 * same rule without this migration.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { SYSTEM_ROLES } from '@/lib/tenant-provisioning'

const DB_URL = process.env.EVENT_STREAM_DB_URL

function uid(key: string): string {
  const h = createHash('md5').update(`object-grants-rls:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const permsOf = (slug: string) => SYSTEM_ROLES.find((r) => r.slug === slug)!.permissions as string[]
const A = uid('tenant:A')
const B = uid('tenant:B')
const USERS = {
  outsider: { tenant: A, role: 'manager' },
  person: { tenant: A, role: 'member' },
  byRole: { tenant: A, role: 'member' },
  byTeam: { tenant: A, role: 'member' },
  admin: { tenant: A, role: 'admin' },
  otherAdmin: { tenant: B, role: 'admin' },
} as const
type UserKey = keyof typeof USERS
const U = Object.fromEntries(Object.keys(USERS).map((k) => [k, uid(`user:${k}`)])) as Record<UserKey, string>
const ROLE = Object.fromEntries(Object.keys(USERS).map((k) => [k, uid(`role:${k}`)])) as Record<UserKey, string>
const TEAM = uid('team:finance')
const PAYROLL = uid('table:payroll')
const OPEN = uid('table:open')
const AGENT = uid('agent:restricted')
const INTEGRATION = uid('integration:restricted')
const REPORT = uid('report:restricted')
const KEY = uid('key:restricted')

describe.skipIf(!DB_URL)('object grants RLS', () => {
  const db = new Client({ connectionString: DB_URL })

  async function as<T>(user: UserKey, fn: () => Promise<T>, unified = false): Promise<T> {
    await db.query('SAVEPOINT probe')
    try {
      if (unified) await db.query('UPDATE public.users SET current_tenant_id = NULL WHERE id = $1', [U[user]])
      await db.query('SET LOCAL ROLE authenticated')
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U[user], role: 'authenticated', aud: 'authenticated' })])
      return await fn()
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT probe')
    }
  }

  async function ids(sql: string): Promise<string[]> {
    return (await db.query(sql)).rows.map((r) => String(r.id))
  }

  async function seen(user: UserKey, unified = false) {
    return as(user, async () => ({
      tables: (await ids(`SELECT id FROM public.custom_tables WHERE id IN ('${PAYROLL}', '${OPEN}') ORDER BY name`)),
      rows: (await ids(`SELECT table_id AS id FROM public.custom_table_rows WHERE table_id IN ('${PAYROLL}', '${OPEN}') ORDER BY 1`)).length,
      agent: (await ids(`SELECT id FROM public.agents WHERE id = '${AGENT}'`)).length,
      integration: (await ids(`SELECT id FROM public.integrations WHERE id = '${INTEGRATION}'`)).length,
      references: (await ids(`SELECT id FROM public.integration_references WHERE integration_id = '${INTEGRATION}'`)).length,
      report: (await ids(`SELECT id FROM public.reports WHERE id = '${REPORT}'`)).length,
      key: (await ids(`SELECT id FROM public.api_keys WHERE id = '${KEY}'`)).length,
    }), unified)
  }

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    for (const [t, slug] of [[A, 'og-rls-a'], [B, 'og-rls-b']]) await db.query('INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $2)', [t, slug])
    const all = Object.values(U)
    for (const id of all) {
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [id, `${id}@og-rls.test`])
    }
    await db.query('DELETE FROM public.user_memberships WHERE user_id = ANY($1)', [all])
    for (const [k, user] of Object.entries(USERS) as Array<[UserKey, (typeof USERS)[UserKey]]>) {
      await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [U[k], user.tenant])
      await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'member', true)`, [U[k], user.tenant])
      await db.query('INSERT INTO public.roles (id, tenant_id, name, slug, permissions) VALUES ($1, $2, $3, $3, $4)', [ROLE[k], user.tenant, `og-${k}`, permsOf(user.role)])
      await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)', [user.tenant, U[k], ROLE[k]])
    }
    await db.query(`INSERT INTO public.teams (id, tenant_id, name) VALUES ($1, $2, 'Finance')`, [TEAM, A])
    await db.query('INSERT INTO public.user_teams (user_id, team_id) VALUES ($1, $2)', [U.byTeam, TEAM])
    await db.query(`INSERT INTO public.custom_tables (id, tenant_id, name, slug) VALUES ($1, $3, 'Payroll', 'og-payroll'), ($2, $3, 'Zopen', 'og-open')`, [PAYROLL, OPEN, A])
    await db.query(`INSERT INTO public.custom_table_rows (table_id, tenant_id, data) VALUES ($1, $3, '{}'), ($1, $3, '{}'), ($2, $3, '{}')`, [PAYROLL, OPEN, A])
    await db.query(`INSERT INTO public.agents (id, tenant_id, name) VALUES ($1, $2, 'Payroll agent')`, [AGENT, A])
    await db.query(`INSERT INTO public.integrations (id, tenant_id, name, type) VALUES ($1, $2, 'Payroll API', 'rest')`, [INTEGRATION, A])
    await db.query(`INSERT INTO public.integration_references (tenant_id, integration_id, name) VALUES ($1, $2, 'Get pay')`, [A, INTEGRATION])
    await db.query(`INSERT INTO public.reports (id, tenant_id, name, created_by, is_shared, config) VALUES ($1, $2, 'Payroll report', $3, true, '{}')`, [REPORT, A, U.admin])
    await db.query(`INSERT INTO public.api_keys (id, tenant_id, name, key_prefix, key_hash, key_type, created_by) VALUES ($1, $2, 'payroll key', 'ut_og00', 'h', 'tenant', $3)`, [KEY, A, U.admin])
    for (const [type, id] of [['data_table', PAYROLL], ['agent', AGENT], ['integration', INTEGRATION], ['report', REPORT], ['api_key', KEY]]) {
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, user_id, can_view) VALUES ($1, $2, $3, $4, true)`, [A, type, id, U.person])
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, role_id, can_view) VALUES ($1, $2, $3, $4, true)`, [A, type, id, ROLE.byRole])
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, team_id, can_view) VALUES ($1, $2, $3, $4, true)`, [A, type, id, TEAM])
    }
  }, 60_000)

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => {})
    await db.end()
  })

  it('someone outside the grants sees only the unrestricted table and its rows', async () => {
    expect(await seen('outsider')).toEqual({ tables: [OPEN], rows: 1, agent: 0, integration: 0, references: 0, report: 0, key: 0 })
  })

  it('a person, role or team granted sees the restricted objects', async () => {
    for (const user of ['person', 'byRole', 'byTeam'] as const) {
      const s = await seen(user)
      expect(s.tables, user).toEqual([PAYROLL, OPEN])
      expect(s.rows, user).toBe(3)
      expect(s.agent + s.integration + s.references + s.report, user).toBe(4)
    }
  })

  it('an admin (team.change_roles) always sees them', async () => {
    expect(await seen('admin')).toEqual({ tables: [PAYROLL, OPEN], rows: 3, agent: 1, integration: 1, references: 1, report: 1, key: 1 })
  })

  it('another workspace sees nothing of this one', async () => {
    expect(await seen('otherAdmin')).toEqual({ tables: [], rows: 0, agent: 0, integration: 0, references: 0, report: 0, key: 0 })
  })

  it('the unified view judges grants in their own workspace', async () => {
    expect((await seen('outsider', true)).tables).toEqual([OPEN])
    expect((await seen('person', true)).tables).toEqual([PAYROLL, OPEN])
  })

  it('a grant with no capability grants nothing; removing every grant makes the object unrestricted again', async () => {
    await db.query('SAVEPOINT caps')
    try {
      await db.query(`UPDATE public.object_permissions SET can_view = false, can_edit = false, can_delete = false, can_execute = false WHERE object_id = $1 AND user_id = $2`, [PAYROLL, U.person])
      expect((await seen('person')).tables).toEqual([OPEN])
      await db.query(`DELETE FROM public.object_permissions WHERE object_id = $1`, [PAYROLL])
      expect((await seen('outsider')).tables).toEqual([PAYROLL, OPEN])
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT caps')
    }
  })
})
