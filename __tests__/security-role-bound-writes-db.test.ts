/**
 * Migration 20270201090000_security_role_bound_writes against the real schema
 * and RLS: what a signed-in person can write straight through the REST API
 * (their own session, role `authenticated`) must not exceed what the app lets
 * them do.
 *  - invitations: a Manager (team.invite, no team.change_roles) cannot insert
 *    an Owner / Admin invitation or raise a pending one (Manager -> Owner);
 *  - deletion_queue: a job needs the delete permission of its target type
 *    (someone with reports.delete cannot queue a workflow or data table for
 *    the service-role worker to delete), jobs cannot be retargeted or removed;
 *  - create_task_with_subtasks needs tasks.create, add_task_dependency
 *    tasks.assign (a Viewer could call both).
 *
 * Runs only against a local database — set EVENT_STREAM_DB_URL, e.g.
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npx vitest run __tests__/security-role-bound-writes-db.test.ts
 * Everything runs in one transaction that is rolled back (the migration too).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270201090000_security_role_bound_writes.sql'), 'utf8')

function uid(key: string): string {
  const h = createHash('md5').update(`final-sec-role-bound:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const A = uid('tenant:A')
const ROLES = { owner: 'owner', manager: 'manager', member: 'member', viewer: 'viewer', cleaner: 'report-cleaner' } as const
type Who = keyof typeof ROLES
const U = Object.fromEntries(Object.keys(ROLES).map((k) => [k, uid(`user:${k}`)])) as Record<Who, string>
const T1 = uid('task:1')
const T2 = uid('task:2')

describe.skipIf(!DB_URL)('role-bound REST writes: invitations, deletion queue, task RPCs (local DB)', () => {
  const db = new Client({ connectionString: DB_URL })

  /** Run `sql` as a signed-in user through the REST role; 'ok' or the SQLSTATE. Always rolled back. */
  async function attempt(who: Who, sql: string, params: unknown[] = []): Promise<string> {
    await db.query('SAVEPOINT attempt')
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U[who], role: 'authenticated', aud: 'authenticated' })])
      const result = await db.query(sql, params)
      return result.command === 'SELECT' || (result.rowCount ?? 0) > 0 ? 'ok' : 'no rows'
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
    await db.query(MIGRATION)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Role bound A', 'final-sec-role-bound-a')`, [A])
    await db.query(
      `INSERT INTO public.roles (tenant_id, name, slug, permissions) VALUES ($1, 'Report cleaner', 'report-cleaner', ARRAY['reports.view', 'reports.delete'])`,
      [A],
    )
    for (const who of Object.keys(ROLES) as Who[]) {
      await db.query(
        `INSERT INTO public.users (id, tenant_id, current_tenant_id, email, display_name) VALUES ($1, $2, $2, $3, $4)`,
        [U[who], A, `${who}@final-sec.test`, who],
      )
      await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'member', true) ON CONFLICT DO NOTHING`, [U[who], A])
      const { rowCount } = await db.query(
        `INSERT INTO public.user_roles (tenant_id, user_id, role_id) SELECT tenant_id, $1, id FROM public.roles WHERE tenant_id = $2 AND slug = $3`,
        [U[who], A, ROLES[who]],
      )
      expect(rowCount).toBe(1)
    }
    await db.query(`INSERT INTO public.tasks (id, tenant_id, title, assigner_id) VALUES ($1, $3, 'one', $4), ($2, $3, 'two', $4)`, [T1, T2, A, U.owner])
  })

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => undefined)
    await db.end()
  })

  const invite = (who: Who, role: string) => attempt(
    who,
    `INSERT INTO public.invitations (tenant_id, email, role, invited_by, token) VALUES ($1, $2, $3::public.user_role, $4, $5) RETURNING id`,
    [A, `${who}-${role}@final-sec.test`, role, U[who], `tok-${who}-${role}`],
  )

  it('invitations: a Manager invites members, never an Owner or Admin; an Owner may', async () => {
    expect(await invite('manager', 'member')).toBe('ok')
    expect(await invite('manager', 'manager')).toBe('ok')
    expect(await invite('manager', 'owner')).toBe('42501')
    expect(await invite('manager', 'admin')).toBe('42501')
    expect(await invite('owner', 'owner')).toBe('ok')
    expect(await invite('owner', 'admin')).toBe('ok')
    expect(await invite('member', 'viewer')).toBe('42501')
  })

  it('invitations: a Manager cannot raise a pending invitation to Owner', async () => {
    await db.query(`INSERT INTO public.invitations (tenant_id, email, role, invited_by, token) VALUES ($1, 'pending@final-sec.test', 'member', $2, 'tok-pending')`, [A, U.owner])
    expect(await attempt('manager', `UPDATE public.invitations SET role = 'owner' WHERE token = 'tok-pending' RETURNING id`)).toBe('42501')
    expect(await attempt('manager', `UPDATE public.invitations SET role = 'viewer' WHERE token = 'tok-pending' RETURNING id`)).toBe('ok')
    expect(await attempt('owner', `UPDATE public.invitations SET role = 'owner' WHERE token = 'tok-pending' RETURNING id`)).toBe('ok')
  })

  const queue = (who: Who, type: string, createdBy: string | null = U[who]) => attempt(
    who,
    `INSERT INTO public.deletion_queue (tenant_id, target_type, target_id, created_by) VALUES ($1, $2, gen_random_uuid(), $3) RETURNING id`,
    [A, type, createdBy],
  )

  it('deletion_queue: a job needs the permission of its target type', async () => {
    expect(await queue('cleaner', 'report')).toBe('ok')
    for (const type of ['workflow', 'data_table', 'data_row', 'decision_table', 'integration', 'agent', 'workflow_activity', 'retention_policy']) {
      expect(await queue('cleaner', type), type).toBe('42501')
    }
    // Members manage rows (data.manage_rows) but delete no tables; Managers delete both.
    expect(await queue('member', 'data_row')).toBe('ok')
    expect(await queue('member', 'data_table')).toBe('42501')
    expect(await queue('manager', 'data_table')).toBe('ok')
    expect(await queue('manager', 'workflow')).toBe('ok')
    expect(await queue('manager', 'retention_policy')).toBe('42501')
    expect(await queue('owner', 'retention_policy')).toBe('ok')
    expect(await queue('viewer', 'report')).toBe('42501')
    // Not in someone else's name.
    expect(await queue('cleaner', 'report', U.owner)).toBe('42501')
  })

  it('deletion_queue: a queued job cannot be retargeted or removed by an end user', async () => {
    const { rows } = await db.query(`INSERT INTO public.deletion_queue (tenant_id, target_type, target_id, created_by) VALUES ($1, 'report', gen_random_uuid(), $2) RETURNING id`, [A, U.cleaner])
    const id = rows[0].id
    for (const who of ['cleaner', 'owner'] as const) {
      expect(await attempt(who, `UPDATE public.deletion_queue SET target_type = 'workflow' WHERE id = $1 RETURNING id`, [id])).toBe('42501')
      expect(await attempt(who, `DELETE FROM public.deletion_queue WHERE id = $1 RETURNING id`, [id])).toBe('42501')
    }
  })

  it('create_task_with_subtasks needs tasks.create', async () => {
    const create = (who: Who) => attempt(who, `SELECT public.create_task_with_subtasks('T', NULL, 'medium', NULL, $1, NULL, '[]'::jsonb)`, [U.member])
    expect(await create('viewer')).toBe('42501')
    expect(await create('cleaner')).toBe('42501')
    expect(await create('member')).toBe('ok')
    expect(await create('owner')).toBe('ok')
  })

  it('add_task_dependency needs tasks.assign', async () => {
    const link = (who: Who) => attempt(who, `SELECT public.add_task_dependency($1, $2)`, [T1, T2])
    expect(await link('viewer')).toBe('42501')
    expect(await link('cleaner')).toBe('42501')
    expect(await link('member')).toBe('ok')
  })

  it('the service role and direct database sessions are unchanged', async () => {
    // This session (no REST role, no JWT) is a trusted caller.
    await db.query('SAVEPOINT trusted')
    await db.query(`INSERT INTO public.invitations (tenant_id, email, role, invited_by, token) VALUES ($1, 'svc@final-sec.test', 'owner', $2, 'tok-svc')`, [A, U.manager])
    await db.query(`INSERT INTO public.deletion_queue (tenant_id, target_type, target_id) VALUES ($1, 'workflow', gen_random_uuid())`, [A])
    await db.query(`SELECT public.add_task_dependency($1, $2)`, [T1, T2])
    await db.query('ROLLBACK TO SAVEPOINT trusted')
  })
})
