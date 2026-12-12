/**
 * Out of office / delegation (F4) against the real schema (migration
 * 20270208100000, applied idempotently) through the app's own service
 * client (DB_PROVIDER=postgres):
 *
 *  - RLS: members read their workspace's out_of_office rows, never another
 *    workspace's; delegations and log rows only for the people in them; no
 *    client writes; seed_tenant_roles gives tasks.manage_delegations to
 *    Owner and Admin only;
 *  - permissions: the person, their manager (reporting lines) and
 *    tasks.manage_delegations may change it, anyone else is refused; changes
 *    for someone else are audited with the basis and notify them;
 *  - turning out of office on moves open tasks to the delegate (log, viewer
 *    invite, 'delegated' event); the original still sees the task, the
 *    delegate is its assignee; routing at assignment (routeAssignees) with
 *    safeguards (step off, starter blocked) and routing rules;
 *  - turning it off returns the untouched tasks, a started one stays;
 *  - the job starts a window delegation and returns its tasks at its end;
 *  - a delegate deactivated (the members service / SCIM / directory sync
 *    path) switches their delegations off with a reason, returns the
 *    untouched tasks and tells the delegator; the job does the same as a
 *    safety net for a delegate who left by another path.
 *
 * Runs only against a LOCAL database — set EVENT_STREAM_DB_URL, e.g.
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npx vitest run __tests__/delegations-db.test.ts
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'

vi.mock('@/lib/email', () => ({ outboundEmailBudget: async () => ({ ok: true, retryAfterMs: 0 }), allowedWorkspaceFrom: async (_t: string, f?: string | null) => ({ ok: true, from: f || undefined }), sendEmail: vi.fn(async () => ({ ok: true })) }))

/* eslint-disable @typescript-eslint/no-explicit-any -- fixture rows */

const DB_URL = process.env.EVENT_STREAM_DB_URL
const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/20270208100000_out_of_office_delegations.sql'), 'utf8')

function uid(key: string): string {
  const h = createHash('md5').update(`delegations-db:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const T = { A: uid('tenant:A'), B: uid('tenant:B') }
const U = { a: uid('u:a'), b: uid('u:b'), c: uid('u:c'), m: uid('u:m'), x: uid('u:x'), adm: uid('u:adm'), starter: uid('u:starter'), other: uid('u:other'), d: uid('u:d'), e: uid('u:e') }
const ROLE = { member: uid('role:member'), admin: uid('role:admin'), bMember: uid('role:b') }
const WF = uid('workflow:x')
const ENV_KEYS = ['DB_PROVIDER', 'DATABASE_URL'] as const
const savedEnv: Record<string, string | undefined> = {}

describe.skipIf(!DB_URL)('out of office and delegations (local DB)', () => {
  const db = new Client({ connectionString: DB_URL })
  let svc: typeof import('@/lib/services/delegations')
  let server: typeof import('@/lib/tasks/delegation-server')
  let job: typeof import('@/lib/jobs/delegations')
  let client: any

  const ctx = (actor: string, permissions: string[]) => ({
    db: client, supabase: client, tenantId: T.A, actorId: actor, permissions: new Set(permissions),
    authKind: 'api_key' as const, source: 'api' as const,
  }) as any
  const MEMBER = ['tasks.view_own', 'tasks.complete', 'tasks.create']
  const ADMIN = [...MEMBER, 'tasks.view_all', 'tasks.manage_delegations']

  async function as(user: string | null, sql: string, params: unknown[] = []): Promise<{ rows: any[]; error: string | null }> {
    await db.query('BEGIN')
    try {
      if (user) {
        await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: user, role: 'authenticated', aud: 'authenticated' })])
        await db.query('SET LOCAL ROLE authenticated')
      } else {
        await db.query(`SELECT set_config('request.jwt.claims', '{"role":"anon"}', true)`)
        await db.query('SET LOCAL ROLE anon')
      }
      const { rows } = await db.query(sql, params)
      await db.query('ROLLBACK')
      return { rows, error: null }
    } catch (error) {
      await db.query('ROLLBACK')
      return { rows: [], error: (error as Error).message }
    }
  }

  async function cleanup() {
    // The auth trigger gives each test user a personal workspace (personal-<id prefix>): those go too.
    const { rows: personal } = await db.query(`SELECT id FROM public.tenants WHERE slug = ANY($1)`, [Object.values(U).map((u) => `personal-${u.slice(0, 8)}`)])
    for (const t of [T.A, T.B, ...personal.map((r) => String(r.id))]) {
      await db.query('DELETE FROM public.task_delegation_log WHERE tenant_id = $1', [t]).catch(() => {})
      await db.query('DELETE FROM public.task_delegations WHERE tenant_id = $1', [t]).catch(() => {})
      await db.query('DELETE FROM public.out_of_office WHERE tenant_id = $1', [t]).catch(() => {})
      await db.query('DELETE FROM public.lifecycle_events WHERE tenant_id = $1', [t])
      await db.query('DELETE FROM public.notifications WHERE tenant_id = $1', [t])
      await db.query('DELETE FROM public.task_viewers WHERE tenant_id = $1', [t])
      await db.query('DELETE FROM public.tasks WHERE tenant_id = $1', [t])
      await db.query('DELETE FROM public.workflows WHERE tenant_id = $1', [t])
      await db.query('DELETE FROM public.object_audit_log WHERE tenant_id = $1', [t]).catch(() => {})
      await db.query('DELETE FROM public.user_roles WHERE tenant_id = $1', [t])
      await db.query('DELETE FROM public.user_memberships WHERE tenant_id = $1', [t])
      await db.query('DELETE FROM public.roles WHERE tenant_id = $1', [t])
    }
    await db.query('DELETE FROM public.users WHERE id = ANY($1)', [Object.values(U)])
    await db.query('DELETE FROM auth.users WHERE id = ANY($1)', [Object.values(U)])
    await db.query('DELETE FROM public.tenants WHERE id = ANY($1)', [[T.A, T.B, ...personal.map((r) => String(r.id))]])
  }

  async function task(title: string, assignee: string, extra: Record<string, unknown> = {}): Promise<string> {
    const cols = ['tenant_id', 'title', 'assignee_id', 'status', 'assignment_mode', ...Object.keys(extra)]
    const vals = [T.A, title, assignee, 'todo', 'single', ...Object.values(extra)]
    const { rows } = await db.query(`INSERT INTO public.tasks (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, vals)
    return rows[0].id
  }
  const assigneeOf = async (id: string) => (await db.query('SELECT assignee_id FROM public.tasks WHERE id = $1', [id])).rows[0]?.assignee_id

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    process.env.DB_PROVIDER = 'postgres'
    process.env.DATABASE_URL = DB_URL
    await db.connect()
    await db.query(MIGRATION)
    await cleanup()
    await db.query('INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3), ($4, $5, $6)', [T.A, 'deleg A', 'delegations-db-a', T.B, 'deleg B', 'delegations-db-b'])
    const people: Array<[string, string]> = [[U.a, T.A], [U.b, T.A], [U.c, T.A], [U.m, T.A], [U.x, T.A], [U.adm, T.A], [U.starter, T.A], [U.other, T.B], [U.d, T.A], [U.e, T.A]]
    for (const [user, tenant] of people) {
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [user, `${user.slice(0, 8)}@delegations-db.test`])
      await db.query(`INSERT INTO public.users (id, email, display_name, tenant_id, current_tenant_id) VALUES ($1, $2, $3, $4, $4)
        ON CONFLICT (id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, current_tenant_id = EXCLUDED.current_tenant_id, display_name = EXCLUDED.display_name`, [user, `${user.slice(0, 8)}@delegations-db.test`, `P-${user.slice(0, 4)}`, tenant])
      await db.query('DELETE FROM public.user_memberships WHERE user_id = $1', [user])
      await db.query('DELETE FROM public.user_roles WHERE user_id = $1', [user])
      await db.query('INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home) VALUES ($1, $2, $3, true)', [user, tenant, 'member'])
    }
    await db.query('UPDATE public.user_memberships SET manager_user_id = $1 WHERE user_id = $2 AND tenant_id = $3', [U.m, U.a, T.A])
    await db.query('INSERT INTO public.roles (id, tenant_id, name, slug, permissions) VALUES ($1, $2, $3, $4, $5), ($6, $2, $7, $8, $9), ($10, $11, $12, $13, $5)', [
      ROLE.member, T.A, 'Members', 'delegations-db-member', MEMBER,
      ROLE.admin, 'Admins', 'delegations-db-admin', ADMIN,
      ROLE.bMember, T.B, 'B members', 'delegations-db-b',
    ])
    for (const u of [U.a, U.b, U.c, U.m, U.x, U.starter, U.d, U.e]) await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)', [T.A, u, ROLE.member])
    await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3), ($4, $5, $6)', [T.A, U.adm, ROLE.admin, T.B, U.other, ROLE.bMember])
    await db.query(`INSERT INTO public.workflows (id, tenant_id, name) VALUES ($1, $2, 'Expenses')`, [WF, T.A])

    svc = await import('@/lib/services/delegations')
    server = await import('@/lib/tasks/delegation-server')
    job = await import('@/lib/jobs/delegations')
    const { createServiceClient } = await import('@/lib/cron-auth')
    client = createServiceClient()
  }, 60_000)

  afterAll(async () => {
    await cleanup().catch(() => {})
    await db.end()
    const { closePostgresDb } = await import('@/lib/providers/db/postgres')
    await closePostgresDb()
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedEnv[key]
    }
  }, 60_000)

  it('seed_tenant_roles gives tasks.manage_delegations to Owner and Admin only', async () => {
    const tenant = uid('tenant:seed')
    await db.query('BEGIN')
    try {
      await db.query('INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $3)', [tenant, 'seed', 'delegations-db-seed'])
      await db.query('DELETE FROM public.roles WHERE tenant_id = $1', [tenant])
      await db.query('SELECT public.seed_tenant_roles($1)', [tenant])
      const { rows } = await db.query(`SELECT slug, 'tasks.manage_delegations' = ANY (permissions) AS has FROM public.roles WHERE tenant_id = $1 AND is_system ORDER BY slug`, [tenant])
      expect(Object.fromEntries(rows.map((r) => [r.slug, r.has]))).toEqual({ admin: true, manager: false, member: false, owner: true, viewer: false })
    } finally {
      await db.query('ROLLBACK')
    }
  })

  it('people below them: a stranger is refused, the manager and an admin may; the person is notified and it is audited', async () => {
    await expect(svc.setOutOfOffice(ctx(U.x, MEMBER), { user_id: U.a, enabled: true })).rejects.toMatchObject({ status: 403 })
    await expect(svc.createDelegation(ctx(U.x, MEMBER), { delegator_id: U.a, delegate_id: U.x })).rejects.toMatchObject({ status: 403 })
    const byManager = await svc.setOutOfOffice(ctx(U.m, MEMBER), { user_id: U.a, enabled: false, message: 'Back Monday' })
    expect(byManager.basis).toBe('manager')
    const byAdmin = await svc.getOutOfOffice(ctx(U.adm, ADMIN), { user_id: U.a })
    expect(byAdmin.basis).toBe('admin')
    const { rows: notes } = await db.query(`SELECT title FROM public.notifications WHERE tenant_id = $1 AND user_id = $2 AND type = 'delegation'`, [T.A, U.a])
    expect(notes.some((n) => /changed your out of office/.test(n.title))).toBe(true)
    const { rows: audits } = await db.query(`SELECT object_type, metadata FROM public.object_audit_log WHERE tenant_id = $1 AND object_type = 'out_of_office'`, [T.A])
    expect(audits.some((a) => a.metadata?.basis === 'manager' && a.metadata?.subject_id === U.a)).toBe(true)
  })

  it('a delegate must be an active member who can complete tasks, and not the person', async () => {
    await expect(svc.setOutOfOffice(ctx(U.a, MEMBER), { enabled: true, delegate_id: U.a })).rejects.toMatchObject({ status: 400 })
    await expect(svc.setOutOfOffice(ctx(U.a, MEMBER), { enabled: true, delegate_id: U.other })).rejects.toMatchObject({ status: 400 })
  })

  let open1 = ''
  let open2 = ''
  it('turning out of office on moves open tasks to the delegate (log, invite, event); both still see it', async () => {
    open1 = await task('Open one', U.a)
    open2 = await task('Open two', U.a)
    const noDelegate = await task('Step says no', U.a, { allow_delegate: false })
    const result = await svc.setOutOfOffice(ctx(U.a, MEMBER), { enabled: true, message: 'On leave', delegate_id: U.b })
    expect(result.active).toBe(true)
    expect(result.delegate?.id).toBe(U.b)
    expect(result.sync?.moved).toBe(2)
    expect(await assigneeOf(open1)).toBe(U.b)
    expect(await assigneeOf(noDelegate)).toBe(U.a)
    const { rows: logs } = await db.query('SELECT from_user, to_user, status, viewer_added, kind FROM public.task_delegation_log WHERE task_id = $1', [open1])
    expect(logs).toEqual([expect.objectContaining({ from_user: U.a, to_user: U.b, status: 'active', viewer_added: true, kind: 'moved' })])
    const { rows: events } = await db.query(`SELECT metadata FROM public.lifecycle_events WHERE task_id = $1 AND event_type = 'delegated'`, [open1])
    expect(events[0].metadata).toMatchObject({ from: U.a, to: U.b })
    const original = await as(U.a, 'SELECT id FROM public.tasks WHERE id = $1', [open1])
    expect(original.error).toBeNull()
    expect(original.rows).toHaveLength(1)
    const delegate = await as(U.b, 'SELECT id, assignee_id FROM public.tasks WHERE id = $1', [open1])
    expect(delegate.rows[0]?.assignee_id).toBe(U.b)
    const stranger = await as(U.x, 'SELECT id FROM public.tasks WHERE id = $1', [open1])
    expect(stranger.rows).toEqual([])
    const { rows: summary } = await db.query(`SELECT user_id, title FROM public.notifications WHERE tenant_id = $1 AND type = 'delegation' AND title LIKE '%moved%'`, [T.A])
    expect(summary.map((n) => n.user_id)).toContain(U.a)
  })

  it('RLS: members read their workspace\'s out of office; delegations / log only for the people in them; no client writes', async () => {
    const member = await as(U.x, 'SELECT user_id, message FROM public.out_of_office WHERE tenant_id = $1', [T.A])
    expect(member.rows.find((r) => r.user_id === U.a)?.message).toBe('On leave')
    const otherWorkspace = await as(U.other, 'SELECT user_id FROM public.out_of_office')
    expect(otherWorkspace.rows.filter((r) => r.user_id === U.a)).toEqual([])
    expect((await as(U.a, 'SELECT id FROM public.task_delegations')).rows).toHaveLength(1)
    expect((await as(U.b, 'SELECT id FROM public.task_delegations')).rows).toHaveLength(1)
    expect((await as(U.x, 'SELECT id FROM public.task_delegations')).rows).toHaveLength(0)
    expect((await as(U.x, 'SELECT id FROM public.task_delegation_log')).rows).toHaveLength(0)
    expect((await as(U.a, 'SELECT id FROM public.task_delegation_log')).rows.length).toBeGreaterThan(0)
    expect((await as(U.a, `INSERT INTO public.out_of_office (tenant_id, user_id, enabled) VALUES ($1, $2, true)`, [T.A, U.x])).error).toMatch(/permission denied/)
    expect((await as(U.a, `UPDATE public.task_delegations SET delegate_id = $1`, [U.x])).error).toMatch(/permission denied/)
    expect((await as(null, 'SELECT * FROM public.out_of_office')).rows).toEqual([])
  })

  it('routes new assignments; never when the step disallows it or to the starter; routing rules first', async () => {
    const facts = { source: 'workflow' as const, workflow_id: null, origins: ['workflow'], assigned_by_user_id: null }
    expect((await server.routeAssignees(client, { tenantId: T.A, userIds: [U.a], facts })).ids).toEqual([U.b])
    expect((await server.routeAssignees(client, { tenantId: T.A, userIds: [U.a], facts, allowDelegate: false })).ids).toEqual([U.a])
    expect((await server.routeAssignees(client, { tenantId: T.A, userIds: [U.a], facts, blockedIds: [U.b] })).ids).toEqual([U.a])
    expect((await server.routeAssignees(client, { tenantId: T.A, userIds: [U.a], facts, actorId: U.a })).ids).toEqual([U.a])
    const rule = await svc.createDelegation(ctx(U.a, MEMBER), { delegate_id: U.c, conditions: [{ field: 'workflow', op: 'is', value: [WF] }] })
    expect(rule.status).toBe('active')
    expect((await server.routeAssignees(client, { tenantId: T.A, userIds: [U.a], facts: { ...facts, workflow_id: WF } })).ids).toEqual([U.c])
    expect((await server.routeAssignees(client, { tenantId: T.A, userIds: [U.a], facts: { ...facts, workflow_id: uid('wf:other') } })).ids).toEqual([U.b])
    // A loop (B delegates back to A) leaves the task with A.
    await db.query(`INSERT INTO public.task_delegations (tenant_id, delegator_id, delegate_id, applies) VALUES ($1, $2, $3, 'window')`, [T.A, U.b, U.a])
    const looped = await server.routeAssignees(client, { tenantId: T.A, userIds: [U.a], facts })
    expect(looped.ids).toEqual([U.a])
    expect(looped.skipped[0]?.reason).toBe('loop')
    await db.query('DELETE FROM public.task_delegations WHERE tenant_id = $1 AND delegator_id = $2', [T.A, U.b])
    await svc.deleteDelegation(ctx(U.a, MEMBER), rule.id)
  })

  it('turning it off returns the untouched tasks; a started one stays with the delegate', async () => {
    await db.query(`UPDATE public.tasks SET status = 'in_progress', started_at = now() + interval '1 minute' WHERE id = $1`, [open2])
    const off = await svc.clearOutOfOffice(ctx(U.a, MEMBER))
    expect(off.active).toBe(false)
    expect(await assigneeOf(open1)).toBe(U.a)
    expect(await assigneeOf(open2)).toBe(U.b)
    const { rows } = await db.query('SELECT task_id, status FROM public.task_delegation_log WHERE tenant_id = $1 ORDER BY created_at', [T.A])
    expect(Object.fromEntries(rows.map((r) => [r.task_id, r.status]))).toMatchObject({ [open1]: 'returned', [open2]: 'kept' })
    const invites = await db.query('SELECT 1 FROM public.task_viewers WHERE task_id = $1 AND principal_id = $2', [open1, U.a])
    expect(invites.rows).toEqual([])
    // Settings stay for next time.
    expect(off.delegate?.id).toBe(U.b)
    expect(off.message).toBe('On leave')
  })

  it('the job starts a window delegation and returns its tasks when it ends', async () => {
    const t = await task('For the window', U.c)
    const { rows: [d] } = await db.query(`INSERT INTO public.task_delegations (tenant_id, delegator_id, delegate_id, applies, starts_at) VALUES ($1, $2, $3, 'window', now() - interval '1 hour') RETURNING id`, [T.A, U.c, U.m])
    const started = await job.processDelegations({ supabase: client })
    expect(started.moved).toBeGreaterThanOrEqual(1)
    expect(await assigneeOf(t)).toBe(U.m)
    const { rows: [state] } = await db.query('SELECT activated_at FROM public.task_delegations WHERE id = $1', [d.id])
    expect(state.activated_at).not.toBeNull()
    // The move happened a few minutes ago; then the window ends.
    await db.query(`UPDATE public.task_delegation_log SET created_at = now() - interval '10 minutes' WHERE task_id = $1`, [t])
    await db.query(`UPDATE public.task_delegations SET starts_at = now() - interval '2 hours', ends_at = now() - interval '1 minute' WHERE id = $1`, [d.id])
    const ended = await job.processDelegations({ supabase: client })
    expect(ended.returned).toBeGreaterThanOrEqual(1)
    expect(await assigneeOf(t)).toBe(U.c)
    const { rows: [after] } = await db.query('SELECT activated_at, ended_at FROM public.task_delegations WHERE id = $1', [d.id])
    expect(after.activated_at).toBeNull()
    expect(after.ended_at).not.toBeNull()
  })

  it('a manager lists their reports\' delegations; a stranger sees only their own', async () => {
    await svc.createDelegation(ctx(U.a, MEMBER), { delegate_id: U.c, applies: 'window', ends_at: new Date(Date.now() + 86_400_000).toISOString() })
    const manager = await svc.listDelegations(ctx(U.m, MEMBER))
    expect(manager.delegations.some((d) => d.delegator_id === U.a)).toBe(true)
    const stranger = await svc.listDelegations(ctx(U.x, MEMBER))
    expect(stranger.delegations.some((d) => d.delegator_id === U.a)).toBe(false)
    const admin = await svc.listDelegations(ctx(U.adm, ADMIN), { delegator_id: U.a })
    expect(admin.delegations.length).toBeGreaterThan(0)
  })

  it('deactivating a delegate switches their delegations off (reason shown), returns the tasks and tells the delegator', async () => {
    const t = await task('For D', U.x)
    const created = await svc.createDelegation(ctx(U.x, MEMBER), { delegate_id: U.d, applies: 'window' })
    expect(created.status).toBe('active')
    expect(await assigneeOf(t)).toBe(U.d)
    await db.query(`UPDATE public.task_delegation_log SET created_at = now() - interval '10 minutes' WHERE task_id = $1`, [t])
    const { revokeDirectoryAccess } = await import('@/lib/directory-sync/sync')
    await revokeDirectoryAccess(client, T.A, [U.d])
    const { rows: [row] } = await db.query('SELECT enabled, disabled_reason, disabled_at, activated_at FROM public.task_delegations WHERE id = $1', [created.id])
    expect(row).toMatchObject({ enabled: false, activated_at: null })
    expect(row.disabled_reason).toMatch(/deactivated or removed/)
    expect(row.disabled_at).not.toBeNull()
    expect(await assigneeOf(t)).toBe(U.x)
    const { rows: notes } = await db.query(`SELECT title FROM public.notifications WHERE tenant_id = $1 AND user_id = $2 AND title LIKE '%was switched off%'`, [T.A, U.x])
    expect(notes).toHaveLength(1)
    const view = await svc.getOutOfOffice(ctx(U.x, MEMBER))
    expect(view.delegations.find((d) => d.id === created.id)).toMatchObject({ enabled: false, status: 'disabled', disabled_reason: expect.stringMatching(/deactivated/) })
    // Switching it back on needs an eligible delegate.
    await expect(svc.updateDelegation(ctx(U.x, MEMBER), created.id, { enabled: true })).rejects.toMatchObject({ status: 400 })
    const facts = { source: 'workflow' as const, origins: ['workflow'], assigned_by_user_id: null }
    expect((await server.routeAssignees(client, { tenantId: T.A, userIds: [U.x], facts })).ids).toEqual([U.x])
  })

  it('the job switches off delegations whose delegate left by another path (safety net)', async () => {
    const created = await svc.createDelegation(ctx(U.starter, MEMBER), { delegate_id: U.e, applies: 'out_of_office' })
    await db.query('UPDATE public.user_memberships SET is_active = false WHERE tenant_id = $1 AND user_id = $2', [T.A, U.e])
    const result = await job.processDelegations({ supabase: client })
    expect(result.switched_off).toBeGreaterThanOrEqual(1)
    const { rows: [row] } = await db.query('SELECT enabled, disabled_reason FROM public.task_delegations WHERE id = $1', [created.id])
    expect(row.enabled).toBe(false)
    expect(row.disabled_reason).toMatch(/deactivated or removed/)
    const { rows: notes } = await db.query(`SELECT 1 FROM public.notifications WHERE tenant_id = $1 AND user_id = $2 AND title LIKE '%was switched off%'`, [T.A, U.starter])
    expect(notes).toHaveLength(1)
    const { rows: audits } = await db.query(`SELECT metadata FROM public.object_audit_log WHERE tenant_id = $1 AND object_type = 'delegation' AND object_id = $2 AND action = 'toggle'`, [T.A, created.id])
    expect(audits[0]?.metadata).toMatchObject({ automatic: true, delegate_id: U.e })
  })
})
