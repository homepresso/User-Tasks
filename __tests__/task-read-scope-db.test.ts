/**
 * Task visibility in the database (supabase/migrations/20270202110000_task_read_scope.sql;
 * the rule is documented as TASK VISIBILITY in lib/task-authz.ts):
 *  - a peer (same workspace, same manager, not related to the task) can no
 *    longer read a peer's task through PostgREST — nor its collaborators,
 *    comments / history, effort, dependencies or responses;
 *  - each allowed relationship can: assignee, assigner, manager chain
 *    (direct and indirect), collaborator, assigned team member, invited
 *    viewer, workflow manager (Edit grant; a View grant is not enough),
 *    parent task, task oversight (Admin / Manager roles);
 *  - task_view_access and task_visible_ids give exactly the RLS answer;
 *  - get_task_tree and search_visible_tasks apply the rule;
 *  - giving the Member role tasks.view_all opens every task (the explicit
 *    "everyone sees all tasks" setting);
 *  - the manager chain is per workspace (unified view).
 *
 * Runs only when EVENT_STREAM_DB_URL is set (a database migrated with every
 * migration), e.g.
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npx vitest run __tests__/task-read-scope-db.test.ts
 * Every test runs in a transaction that is rolled back.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Client } from 'pg'

const DB_URL = process.env.EVENT_STREAM_DB_URL

const tid = (n: number) => `7d0e0000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const uid = (n: number) => `7d${n.toString(16).padStart(6, '0')}-0000-4000-8000-0000000000d7`
const T = tid(0x1)
const O = tid(0x2)
const P = {
  boss: uid(0x101), mgr: uid(0x102), a: uid(0x103), b: uid(0x104), c: uid(0x105), teammate: uid(0x106),
  wfm: uid(0x107), wfv: uid(0x108), admin: uid(0x109), mgrrole: uid(0x10a), viewer: uid(0x10b), outsider: uid(0x10c),
} as const
type Person = keyof typeof P
const TEAM = tid(0x201)
const WF = tid(0x301)
const TASK = {
  Ta: tid(0x401),      // a's, workflow WF
  Tb: tid(0x402),      // b's (the peer's task)
  Tsub: tid(0x403),    // subtask of Ta, assigned to c (b's report), assigned by a
  Tteam: tid(0x404),   // team task, unclaimed
  Tun: tid(0x405),     // nobody on it
  Tcollab: tid(0x406), // b's, a collaborates
  Tbyb: tid(0x407),    // unassigned, b assigned it
} as const
type TaskKey = keyof typeof TASK
const ALL_TASKS = Object.keys(TASK).sort() as TaskKey[]

/** Who sees which fixture task (the rule). */
const EXPECTED: Record<Person, TaskKey[]> = {
  a: ['Ta', 'Tcollab', 'Tsub'],                  // assignee, collaborator, assigner (and parent)
  b: ['Tb', 'Tbyb', 'Tcollab', 'Tsub'],          // assignee, assigner, manager of c — NOT Ta (peer)
  c: ['Tsub'],
  mgr: ['Ta', 'Tb', 'Tcollab', 'Tsub'],          // manager chain (c is two levels down)
  boss: ['Ta', 'Tb', 'Tcollab', 'Tsub'],         // indirect manager
  teammate: ['Tteam'],
  wfm: ['Ta', 'Tsub'],                           // manages WF; Tsub through its parent
  wfv: [],                                       // View grant only
  admin: ALL_TASKS,
  mgrrole: ALL_TASKS,                            // Manager role holds tasks.view_all
  viewer: ['Tb'],                                // invited
  outsider: [],
}

describe.skipIf(!DB_URL)('task visibility (RLS + helpers, local DB)', () => {
  const db = new Client({ connectionString: DB_URL })

  beforeAll(async () => { await db.connect() })
  afterAll(async () => { await db.end() })

  beforeEach(async () => {
    await db.query('BEGIN')
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Scope T', 'scope-t'), ($2, 'Scope O', 'scope-o')`, [T, O])
    const manager: Partial<Record<Person, Person>> = { mgr: 'boss', a: 'mgr', b: 'mgr', c: 'b' }
    const role: Partial<Record<Person, string>> = { admin: 'admin', mgrrole: 'manager', viewer: 'viewer' }
    for (const [key, id] of Object.entries(P) as [Person, string][]) {
      const home = key === 'outsider' ? O : T
      await db.query(
        `INSERT INTO auth.users (id, email, instance_id, aud, role)
         VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
        [id, `${key}@scope.test`],
      )
      await db.query(`DELETE FROM public.user_memberships WHERE user_id = $1`, [id])
      await db.query(`UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1`, [id, home])
    }
    // Managers first (the chain references them).
    for (const key of Object.keys(P) as Person[]) {
      const home = key === 'outsider' ? O : T
      await db.query(
        `INSERT INTO public.user_memberships (user_id, tenant_id, role, manager_user_id) VALUES ($1, $2, 'member', $3)`,
        [P[key], home, manager[key] ? P[manager[key]!] : null],
      )
      await db.query(
        `INSERT INTO public.user_roles (tenant_id, user_id, role_id) SELECT tenant_id, $1, id FROM public.roles WHERE tenant_id = $2 AND slug = $3`,
        [P[key], home, role[key] ?? 'member'],
      )
    }
    await db.query(`INSERT INTO public.teams (id, tenant_id, name) VALUES ($1, $2, 'Scope team')`, [TEAM, T])
    await db.query(`INSERT INTO public.user_teams (user_id, team_id) VALUES ($1, $2)`, [P.teammate, TEAM])
    await db.query(`INSERT INTO public.workflows (id, tenant_id, name) VALUES ($1, $2, 'Scope WF')`, [WF, T])
    await db.query(
      `INSERT INTO public.object_permissions (tenant_id, object_type, object_id, user_id, can_view, can_edit)
       VALUES ($1, 'workflow', $2, $3, true, true), ($1, 'workflow', $2, $4, true, false)`,
      [T, WF, P.wfm, P.wfv],
    )
    const tasks: Array<[TaskKey, string | null, string | null, string | null, string | null, string | null]> = [
      // key, assignee, assigner, team, parent, workflow
      ['Ta', P.a, null, null, null, WF],
      ['Tb', P.b, null, null, null, null],
      ['Tsub', P.c, P.a, null, TASK.Ta, null],
      ['Tteam', null, null, TEAM, null, null],
      ['Tun', null, null, null, null, null],
      ['Tcollab', P.b, null, null, null, null],
      ['Tbyb', null, P.b, null, null, null],
    ]
    for (const [key, assignee, assigner, team, parent, wf] of tasks) {
      await db.query(
        `INSERT INTO public.tasks (id, tenant_id, title, assignee_id, assigner_id, assigned_team_id, parent_task_id, workflow_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [TASK[key], T, key, assignee, assigner, team, parent, wf],
      )
    }
    await db.query(`INSERT INTO public.task_assignees (tenant_id, task_id, user_id) VALUES ($1, $2, $3)`, [T, TASK.Tcollab, P.a])
    await db.query(`INSERT INTO public.task_viewers (tenant_id, task_id, principal_type, principal_id) VALUES ($1, $2, 'user', $3)`, [T, TASK.Tb, P.viewer])
    await db.query(`INSERT INTO public.lifecycle_events (tenant_id, task_id, event_type) VALUES ($1, $2, 'comment_added'), ($1, $3, 'comment_added')`, [T, TASK.Ta, TASK.Tb])
    await db.query(`INSERT INTO public.effort_records (tenant_id, task_id, user_id, record_type, minutes) VALUES ($1, $2, $3, 'actual', 5)`, [T, TASK.Tb, P.b])
    await db.query(`INSERT INTO public.task_dependencies (tenant_id, task_id, depends_on_task_id) VALUES ($1, $2, $3)`, [T, TASK.Tb, TASK.Tbyb])
    await db.query(`INSERT INTO public.task_responses (tenant_id, task_id, user_id, outcome) VALUES ($1, $2, $3, 'approved')`, [T, TASK.Tb, P.b])
  })
  afterEach(async () => { await db.query('ROLLBACK') })

  /** Run `sql` as `who` the way PostgREST does (SET ROLE + JWT claims), in a savepoint. */
  async function as<R = any>(who: string, sql: string, params: unknown[] = []): Promise<R[]> {
    await db.query('SAVEPOINT caller')
    try {
      await db.query('SET LOCAL ROLE authenticated')
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: who, role: 'authenticated' })])
      const { rows } = await db.query(sql, params)
      return rows as R[]
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT caller')
      await db.query('RESET ROLE')
    }
  }

  const visibleTitles = async (who: Person) =>
    (await as<{ title: TaskKey }>(P[who], `SELECT title FROM public.tasks WHERE id = ANY ($1::uuid[]) ORDER BY title`, [Object.values(TASK)])).map((r) => r.title)

  it('a peer cannot read a peer\'s task; each relationship can (REST / RLS)', async () => {
    const seen: Record<string, TaskKey[]> = {}
    for (const who of Object.keys(P) as Person[]) seen[who] = await visibleTitles(who)
    expect(seen).toEqual(Object.fromEntries(Object.entries(EXPECTED).map(([k, v]) => [k, [...v].sort()])))
    // The observed QA case, spelled out: two direct reports of the same manager.
    expect(seen.a).not.toContain('Tb')
    expect(seen.b).not.toContain('Ta')
  })

  it('child tables follow the task: the peer sees none of the peer task\'s rows', async () => {
    const rowsOf = async (who: Person, table: string) =>
      (await as<{ n: number }>(P[who], `SELECT count(*)::int AS n FROM public.${table} WHERE task_id = $1`, [TASK.Tb]))[0].n
    for (const table of ['lifecycle_events', 'effort_records', 'task_dependencies', 'task_responses', 'task_viewers']) {
      expect(await rowsOf('a', table), `${table} as the peer`).toBe(0)
      expect(await rowsOf('mgr', table), `${table} as the manager`).toBe(1)
      expect(await rowsOf('admin', table), `${table} as an admin`).toBe(1)
    }
    // Collaborators of Tcollab: a (collaborator) and b (assignee) see them, the team member doesn't.
    const collab = async (who: Person) =>
      (await as<{ n: number }>(P[who], `SELECT count(*)::int AS n FROM public.task_assignees WHERE task_id = $1`, [TASK.Tcollab]))[0].n
    expect(await collab('a')).toBe(1)
    expect(await collab('b')).toBe(1)
    expect(await collab('teammate')).toBe(0)
    // The invited viewer reads the task's history.
    expect(await rowsOf('viewer', 'lifecycle_events')).toBe(1)
  })

  it('task_view_access and task_visible_ids give exactly the RLS answer', async () => {
    for (const who of Object.keys(P) as Person[]) {
      const expected = [...EXPECTED[who]].sort()
      const single: TaskKey[] = []
      for (const key of ALL_TASKS) {
        const [{ ok }] = await as<{ ok: boolean }>(P[who], `SELECT public.task_view_access($1, $2) AS ok`, [TASK[key], P[who]])
        if (ok) single.push(key)
      }
      expect(single, `task_view_access for ${who}`).toEqual(expected)
      // Service role (no JWT): asks about anyone.
      const { rows } = await db.query(
        `SELECT t.title FROM public.task_visible_ids($1, $2::uuid[]) v JOIN public.tasks t ON t.id = v ORDER BY t.title`,
        [P[who], Object.values(TASK)],
      )
      expect(rows.map((r) => r.title), `task_visible_ids for ${who}`).toEqual(expected)
    }
  })

  it('a signed-in caller can only ask about themselves', async () => {
    const [{ ok }] = await as<{ ok: boolean }>(P.a, `SELECT public.task_view_access($1, $2) AS ok`, [TASK.Tb, P.b])
    expect(ok).toBe(false)
    expect(await as(P.a, `SELECT * FROM public.task_visible_ids($1, $2::uuid[])`, [P.admin, Object.values(TASK)])).toEqual([])
    expect(await as(P.a, `SELECT * FROM public.task_view_reports($1)`, [P.boss])).toEqual([])
  })

  it('get_task_tree applies the rule (root and subtasks)', async () => {
    const tree = async (who: Person, task: TaskKey) =>
      (await as<{ tree: any }>(P[who], `SELECT public.get_task_tree($1) AS tree`, [TASK[task]]))[0].tree
    expect((await tree('a', 'Tb')).task).toBeNull()
    expect((await tree('b', 'Tb')).task.id).toBe(TASK.Tb)
    // wfm sees Ta (workflow) and its subtask through the parent.
    const t = await tree('wfm', 'Ta')
    expect(t.task.id).toBe(TASK.Ta)
    expect(t.subtasks.map((s: any) => s.id)).toEqual([TASK.Tsub])
    // The peer b gets nothing of Ta.
    expect((await tree('b', 'Ta')).task).toBeNull()
  })

  it('search_visible_tasks (dependency picker) only offers visible tasks', async () => {
    const titles = async (who: Person) =>
      (await as<{ title: string }>(P[who], `SELECT title FROM public.search_visible_tasks($1, $2, NULL, NULL, 50)`, [P[who], T])).map((r) => r.title).sort()
    expect(await titles('a')).toEqual(['Ta', 'Tcollab', 'Tsub'])
    expect(await titles('admin')).toEqual([...ALL_TASKS])
  })

  it('giving the Member role tasks.view_all opens every task (the explicit "everyone sees all tasks" setting)', async () => {
    await db.query(
      `UPDATE public.roles SET permissions = array_append(permissions, 'tasks.view_all') WHERE tenant_id = $1 AND slug = 'member'`,
      [T],
    )
    expect(await visibleTitles('a')).toEqual([...ALL_TASKS])
  })

  it('the manager chain is per workspace (unified view)', async () => {
    // mgr is also a member of O, where b has a task but mgr is not b's manager there.
    const tO = tid(0x501)
    await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role) VALUES ($1, $3, 'member'), ($2, $3, 'member')`, [P.mgr, P.b, O])
    await db.query(`INSERT INTO public.tasks (id, tenant_id, title, assignee_id) VALUES ($1, $2, 'TbO', $3)`, [tO, O, P.b])
    await db.query(`UPDATE public.users SET current_tenant_id = NULL WHERE id = $1`, [P.mgr])
    const titles = (await as<{ title: string }>(P.mgr, `SELECT title FROM public.tasks WHERE tenant_id IN ($1, $2) ORDER BY title`, [T, O])).map((r) => r.title)
    expect(titles).toContain('Tb')
    expect(titles).not.toContain('TbO')
  })

  it('a deactivated member loses the tasks of that workspace', async () => {
    await db.query(`UPDATE public.user_memberships SET is_active = false WHERE user_id = $1 AND tenant_id = $2`, [P.mgr, T])
    const { rows } = await db.query(`SELECT * FROM public.task_visible_ids($1, $2::uuid[])`, [P.mgr, Object.values(TASK)])
    expect(rows).toEqual([])
  })
})
