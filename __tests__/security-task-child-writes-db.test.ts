/**
 * Migration 20270203100000_security_task_child_writes against the real
 * schema and RLS (2026-11-28 pass): REST writes to the task child tables a
 * signed-in person still holds a write grant on must not exceed what the app
 * lets them do.
 *  - effort_records: the app (lib/services/task-effort.ts) records effort only
 *    for the caller (user_id = the actor), on a task the caller can reach
 *    (requireTaskReach), with tasks.complete. The REST policy only asked for a
 *    member workspace: a member could log time as someone else, or on a task
 *    they cannot see.
 *  - task_responses: end-user writes were already revoked (20261118000000);
 *    the leftover write policies (recreated by 20270202110000) are dropped so
 *    a future grant cannot reopen them.
 *
 * Runs only against a local database (EVENT_STREAM_DB_URL). One transaction,
 * rolled back (the migration too).
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { SYSTEM_ROLES } from '@/lib/tenant-provisioning'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const MIGRATION_FILE = join(process.cwd(), 'supabase/migrations/20270203100000_security_task_child_writes.sql')
const MIGRATION = existsSync(MIGRATION_FILE) ? readFileSync(MIGRATION_FILE, 'utf8') : null

function uid(key: string): string {
  const h = createHash('md5').update(`task-child-writes:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const memberPerms = SYSTEM_ROLES.find((r) => r.slug === 'member')!.permissions as string[]
const PEOPLE = {
  alice: memberPerms,
  bob: memberPerms,
  // A custom role without tasks.complete (the app refuses effort for it).
  nocomplete: memberPerms.filter((p) => p !== 'tasks.complete'),
} as const
type Who = keyof typeof PEOPLE

describe.skipIf(!DB_URL)('REST writes to task child tables no looser than the app (local DB)', () => {
  const db = new Client({ connectionString: DB_URL })
  const T = uid('tenant')
  const U = Object.fromEntries(Object.keys(PEOPLE).map((k) => [k, uid(`user:${k}`)])) as Record<Who, string>
  const TASK = { alice: uid('task:alice'), bob: uid('task:bob'), nocomplete: uid('task:nocomplete') }
  const RESPONSE = uid('response:bob')

  async function attempt(who: Who, sql: string, params: unknown[] = []): Promise<string> {
    await db.query('SAVEPOINT attempt')
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: U[who], role: 'authenticated', aud: 'authenticated' })])
      const result = await db.query(sql, params)
      return (result.rowCount ?? 0) > 0 ? 'ok' : 'no rows'
    } catch (e) {
      return String((e as { code?: string }).code)
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT attempt')
      await db.query('RESET ROLE')
    }
  }

  const logEffort = (who: Who, task: string, userId: string) => attempt(
    who,
    `INSERT INTO public.effort_records (tenant_id, task_id, user_id, record_type, minutes) VALUES ($1, $2, $3, 'actual', 30) RETURNING id`,
    [T, task, userId],
  )

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    if (MIGRATION) await db.query(MIGRATION)
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'tcw', 'tcw')`, [T])
    for (const who of Object.keys(PEOPLE) as Who[]) {
      await db.query(`INSERT INTO public.users (id, tenant_id, current_tenant_id, email, display_name) VALUES ($1, $2, $2, $3, $4)`, [U[who], T, `${who}@tcw.test`, who])
      await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'member', true) ON CONFLICT DO NOTHING`, [U[who], T])
      const { rows: [role] } = await db.query(`INSERT INTO public.roles (tenant_id, name, slug, permissions) VALUES ($1, $2, $2, $3) RETURNING id`, [T, `tcw-${who}`, PEOPLE[who]])
      await db.query(`INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)`, [T, U[who], role.id])
      await db.query(`INSERT INTO public.tasks (id, tenant_id, title, assignee_id, assigner_id) VALUES ($1, $2, $3, $4, $4)`, [TASK[who], T, `${who}'s task`, U[who]])
    }
    await db.query(`INSERT INTO public.task_responses (id, tenant_id, task_id, user_id, outcome) VALUES ($1, $2, $3, $4, 'approved')`, [RESPONSE, T, TASK.bob, U.bob])
  })

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => undefined)
    await db.end()
  })

  it('effort_records: a member logs time for themselves on a task they can reach (the app path)', async () => {
    expect(await logEffort('alice', TASK.alice, U.alice)).toBe('ok')
  })

  it('effort_records: a member cannot log time as someone else', async () => {
    expect(await logEffort('alice', TASK.alice, U.bob)).toBe('42501')
  })

  it('effort_records: a member cannot log time on a task they cannot see', async () => {
    expect(await logEffort('alice', TASK.bob, U.alice)).toBe('42501')
  })

  it('effort_records: no time logging without tasks.complete', async () => {
    expect(await logEffort('nocomplete', TASK.nocomplete, U.nocomplete)).toBe('42501')
  })

  it('task_responses: no end-user INSERT / UPDATE / DELETE, and no write policy left to reopen them', async () => {
    expect(await attempt('alice', `INSERT INTO public.task_responses (tenant_id, task_id, user_id, outcome) VALUES ($1, $2, $3, 'approved') RETURNING id`, [T, TASK.alice, U.alice])).toBe('42501')
    expect(await attempt('bob', `UPDATE public.task_responses SET outcome = 'rejected' WHERE id = $1 RETURNING id`, [RESPONSE])).toBe('42501')
    expect(await attempt('bob', `DELETE FROM public.task_responses WHERE id = $1 RETURNING id`, [RESPONSE])).toBe('42501')
    const { rows } = await db.query(`SELECT polname FROM pg_policy WHERE polrelid = 'public.task_responses'::regclass AND polcmd <> 'r' ORDER BY 1`)
    expect(rows.map((r) => r.polname)).toEqual([])
  })
})
