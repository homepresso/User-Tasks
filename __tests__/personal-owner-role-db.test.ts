/**
 * Personal-workspace owners get the Owner role (migration
 * 20270219100000_personal_owner_role): provision_auth_user (the auth trigger's
 * path for a new account) gives the owner of the new personal workspace its
 * Owner system role, so get_user_permissions() returns the owner set; and the
 * backfill gives a role-less active member the system role named by their
 * membership. Plain PostgreSQL or the Supabase stack; one transaction, rolled
 * back.
 *   EVENT_STREAM_DB_URL=postgresql://... npx vitest run __tests__/personal-owner-role-db.test.ts
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270219100000_personal_owner_role.sql'), 'utf8')
const uid = (key: string) => {
  const h = createHash('md5').update(`personal-owner-role:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const NEWBIE = uid('user:newbie')
const OWNER = uid('user:owner')
const ROLELESS = uid('user:roleless')
const TEAM = uid('tenant:team')

describe.skipIf(!DB_URL)('personal workspace owners get the Owner role (local DB)', () => {
  const db = new Client({ connectionString: DB_URL })
  const signUp = (id: string, email: string) => db.query(
    `INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [id, email])
  const permissionsOf = async (user: string, tenant: string): Promise<string[]> => {
    await db.query('SAVEPOINT caller')
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: user, role: 'authenticated', aud: 'authenticated' })])
      const { rows } = await db.query('SELECT public.get_user_permissions($1) AS p', [tenant])
      return [...(rows[0].p ?? [])].sort()
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT caller')
    }
  }

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    // The function as this migration defines it (a no-op where it is already applied).
    await db.query(MIGRATION)
  })

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => undefined)
    await db.end()
  })

  it('a new sign-up owns their personal workspace with the Owner role and its permissions', async () => {
    await signUp(NEWBIE, `newbie-${NEWBIE.slice(0, 8)}@por.test`)
    const { rows: [u] } = await db.query('SELECT tenant_id FROM public.users WHERE id = $1', [NEWBIE])
    expect(u?.tenant_id).toBeTruthy()
    const { rows: roles } = await db.query(
      `SELECT r.slug, r.permissions FROM public.user_roles ur JOIN public.roles r ON r.id = ur.role_id WHERE ur.user_id = $1 AND ur.tenant_id = $2`, [NEWBIE, u.tenant_id])
    expect(roles.map((r) => r.slug)).toEqual(['owner'])
    const ownerSet = [...new Set<string>(roles[0].permissions)].sort()
    expect(ownerSet.length).toBeGreaterThan(10)
    expect(await permissionsOf(NEWBIE, u.tenant_id)).toEqual(ownerSet)
    // Calling it again (trigger and app racing) changes nothing.
    const again = await db.query('SELECT public.provision_auth_user($1, $2) AS made', [NEWBIE, 'x@por.test'])
    expect(again.rows[0].made).toBe(false)
    const { rows: count } = await db.query('SELECT count(*)::int AS n FROM public.user_roles WHERE user_id = $1', [NEWBIE])
    expect(count[0].n).toBe(1)
  })

  it('the backfill gives a role-less active member the system role of their membership, and only them', async () => {
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Por team', $2)`, [TEAM, `por-team-${TEAM.slice(0, 8)}`])
    for (const [id, who] of [[OWNER, 'owner'], [ROLELESS, 'roleless']] as const) await signUp(id, `${who}-${id.slice(0, 8)}@por.test`)
    // OWNER already holds the team's Admin role; ROLELESS is an active member with no role (the bug).
    await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $3, 'admin', true), ($2, $3, 'member', true)`, [OWNER, ROLELESS, TEAM])
    await db.query(`INSERT INTO public.user_roles (tenant_id, user_id, role_id) SELECT $1, $2, id FROM public.roles WHERE tenant_id = $1 AND slug = 'admin' AND is_system`, [TEAM, OWNER])
    expect(await permissionsOf(ROLELESS, TEAM)).toEqual([])

    await db.query(MIGRATION)

    const slugs = async (user: string) => (await db.query(
      `SELECT r.slug FROM public.user_roles ur JOIN public.roles r ON r.id = ur.role_id WHERE ur.user_id = $1 AND ur.tenant_id = $2 ORDER BY r.slug`, [user, TEAM])).rows.map((r) => r.slug)
    expect(await slugs(ROLELESS)).toEqual(['member'])
    expect(await slugs(OWNER)).toEqual(['admin']) // had a role: untouched
    const { rows: [member] } = await db.query(`SELECT permissions FROM public.roles WHERE tenant_id = $1 AND slug = 'member' AND is_system`, [TEAM])
    expect(await permissionsOf(ROLELESS, TEAM)).toEqual([...new Set<string>(member.permissions)].sort())
  })
})
