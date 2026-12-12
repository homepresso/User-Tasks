/**
 * Personal builder in the database (20270220100000_personal_builder_scope.sql),
 * against a local Postgres (EVENT_STREAM_DB_URL). End users are simulated the
 * way PostgREST does it (SET ROLE authenticated + request.jwt.claims);
 * everything runs in one transaction that is rolled back.
 *
 * A person holding an own_and_shared role sees only the workflows, forms,
 * agents, data tables (and rows), reports and integrations they created or
 * that are granted to them (directly or through a team); people without such
 * a role, and admins, are unchanged.
 */
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'
import { SYSTEM_ROLES } from '@/lib/tenant-provisioning'
import { personalBuilderPermissions } from '@/lib/asset-scope'

const DB_URL = process.env.EVENT_STREAM_DB_URL

function uid(key: string): string {
  const h = createHash('md5').update(`personal-builder-rls:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const permsOf = (slug: string) => SYSTEM_ROLES.find((r) => r.slug === slug)!.permissions as string[]
const BUILDER_PERMS = personalBuilderPermissions(['workflows', 'forms', 'agents', 'data', 'reports', 'connectors'])

const A = uid('tenant:A')
const B = uid('tenant:B')
const USERS = {
  builder: { tenant: A, perms: BUILDER_PERMS, scope: 'own_and_shared' },
  teamBuilder: { tenant: A, perms: BUILDER_PERMS, scope: 'own_and_shared' },
  other: { tenant: A, perms: permsOf('manager'), scope: 'all' },
  member: { tenant: A, perms: permsOf('member'), scope: 'all' },
  admin: { tenant: A, perms: permsOf('admin'), scope: 'all' },
  otherBuilder: { tenant: B, perms: BUILDER_PERMS, scope: 'own_and_shared' },
} as const
type UserKey = keyof typeof USERS
const U = Object.fromEntries(Object.keys(USERS).map((k) => [k, uid(`user:${k}`)])) as Record<UserKey, string>
const ROLE = Object.fromEntries(Object.keys(USERS).map((k) => [k, uid(`role:${k}`)])) as Record<UserKey, string>
const TEAM = uid('team:design')

// Assets: one created by the builder, one by someone else, one by someone else shared with the builder, one shared with the team.
const KINDS = ['own', 'others', 'sharedUser', 'sharedTeam'] as const
type Kind = (typeof KINDS)[number]
const ID = (type: string, kind: Kind) => uid(`${type}:${kind}`)
const TYPES = [
  { type: 'workflow', table: 'workflows' },
  { type: 'form', table: 'forms' },
  { type: 'agent', table: 'agents' },
  { type: 'data_table', table: 'custom_tables' },
  { type: 'report', table: 'reports' },
  { type: 'integration', table: 'integrations' },
] as const

describe.skipIf(!DB_URL)('personal builder RLS', () => {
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

  async function kindsSeen(table: string, type: string): Promise<Kind[]> {
    const ids = KINDS.map((k) => ID(type, k))
    const { rows } = await db.query(`SELECT id FROM public.${table} WHERE id = ANY($1::uuid[])`, [ids])
    const seen = new Set(rows.map((r) => String(r.id)))
    return KINDS.filter((k) => seen.has(ID(type, k)))
  }

  async function everything(user: UserKey, unified = false) {
    return as(user, async () => {
      const out: Record<string, Kind[]> = {}
      for (const t of TYPES) out[t.type] = await kindsSeen(t.table, t.type)
      const rows = await db.query('SELECT table_id FROM public.custom_table_rows WHERE table_id = ANY($1::uuid[])', [KINDS.map((k) => ID('data_table', k))])
      out.rows = KINDS.filter((k) => rows.rows.some((r) => String(r.table_id) === ID('data_table', k)))
      const versions = await db.query('SELECT workflow_id FROM public.workflow_versions WHERE workflow_id = ANY($1::uuid[])', [KINDS.map((k) => ID('workflow', k))])
      out.workflowVersions = KINDS.filter((k) => versions.rows.some((r) => String(r.workflow_id) === ID('workflow', k)))
      const refs = await db.query('SELECT integration_id FROM public.integration_references WHERE integration_id = ANY($1::uuid[])', [KINDS.map((k) => ID('integration', k))])
      out.references = KINDS.filter((k) => refs.rows.some((r) => String(r.integration_id) === ID('integration', k)))
      return out
    }, unified)
  }

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    for (const [t, slug] of [[A, 'pb-rls-a'], [B, 'pb-rls-b']]) await db.query('INSERT INTO public.tenants (id, name, slug) VALUES ($1, $2, $2)', [t, slug])
    const all = Object.values(U)
    for (const id of all) {
      await db.query(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [id, `${id}@pb-rls.test`])
    }
    await db.query('DELETE FROM public.user_memberships WHERE user_id = ANY($1)', [all])
    for (const [k, user] of Object.entries(USERS) as Array<[UserKey, (typeof USERS)[UserKey]]>) {
      await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2 WHERE id = $1', [U[k], user.tenant])
      await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_active) VALUES ($1, $2, 'member', true)`, [U[k], user.tenant])
      await db.query('INSERT INTO public.roles (id, tenant_id, name, slug, permissions, asset_scope) VALUES ($1, $2, $3, $3, $4, $5)', [ROLE[k], user.tenant, `pb-${k}`, user.perms, user.scope])
      await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)', [user.tenant, U[k], ROLE[k]])
    }
    await db.query(`INSERT INTO public.teams (id, tenant_id, name) VALUES ($1, $2, 'Design')`, [TEAM, A])
    await db.query('INSERT INTO public.user_teams (user_id, team_id) VALUES ($1, $2), ($3, $2)', [U.builder, TEAM, U.teamBuilder])

    for (const kind of KINDS) {
      const creator = kind === 'own' ? U.builder : U.other
      await db.query(`INSERT INTO public.workflows (id, tenant_id, name, created_by) VALUES ($1, $2, $3, $4)`, [ID('workflow', kind), A, `pb wf ${kind}`, creator])
      await db.query(`INSERT INTO public.workflow_versions (workflow_id, tenant_id, version_number, trigger_type) VALUES ($1, $2, 1, 'manual')`, [ID('workflow', kind), A])
      await db.query(`INSERT INTO public.forms (id, tenant_id, name, created_by) VALUES ($1, $2, $3, $4)`, [ID('form', kind), A, `pb form ${kind}`, creator])
      await db.query(`INSERT INTO public.agents (id, tenant_id, name, created_by) VALUES ($1, $2, $3, $4)`, [ID('agent', kind), A, `pb agent ${kind}`, creator])
      await db.query(`INSERT INTO public.custom_tables (id, tenant_id, name, slug, created_by) VALUES ($1, $2, $3, $3, $4)`, [ID('data_table', kind), A, `pb-table-${kind}`, creator])
      await db.query(`INSERT INTO public.custom_table_rows (table_id, tenant_id, data) VALUES ($1, $2, '{}')`, [ID('data_table', kind), A])
      await db.query(`INSERT INTO public.reports (id, tenant_id, name, created_by, is_shared, config) VALUES ($1, $2, $3, $4, true, '{}')`, [ID('report', kind), A, `pb report ${kind}`, creator])
      await db.query(`INSERT INTO public.integrations (id, tenant_id, name, type, created_by) VALUES ($1, $2, $3, 'rest', $4)`, [ID('integration', kind), A, `pb int ${kind}`, creator])
      await db.query(`INSERT INTO public.integration_references (tenant_id, integration_id, name) VALUES ($1, $2, 'ref')`, [A, ID('integration', kind)])
    }
    for (const t of TYPES) {
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, user_id, can_view, can_edit, can_delete, can_execute) VALUES ($1, $2, $3, $4, true, false, false, false)`, [A, t.type, ID(t.type, 'sharedUser'), U.builder])
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, team_id, can_view, can_edit, can_delete, can_execute) VALUES ($1, $2, $3, $4, true, false, false, false)`, [A, t.type, ID(t.type, 'sharedTeam'), TEAM])
    }
  }, 60_000)

  afterAll(async () => {
    await db.query('ROLLBACK').catch(() => {})
    await db.end()
  })

  it('a personal builder sees only their own assets and the ones shared with them (person or team)', async () => {
    const seen = await everything('builder')
    for (const [what, kinds] of Object.entries(seen)) expect(kinds, what).toEqual(['own', 'sharedUser', 'sharedTeam'])
  })

  it('another personal builder in the team sees the team share but not the person share or the first builder\'s own', async () => {
    const seen = await everything('teamBuilder')
    for (const [what, kinds] of Object.entries(seen)) expect(kinds, what).toEqual(['sharedTeam'])
  })

  it('people without a scoped role are unchanged (shares restrict data tables, agents, reports and integrations to the grantees as before)', async () => {
    const seen = await everything('other')
    // Workflows and forms: grants don't restrict. The others: objects with grants are restricted to the grantees.
    expect(seen.workflow).toEqual(['own', 'others', 'sharedUser', 'sharedTeam'])
    expect(seen.form).toEqual(['own', 'others', 'sharedUser', 'sharedTeam'])
    expect(seen.workflowVersions).toEqual(['own', 'others', 'sharedUser', 'sharedTeam'])
    for (const what of ['agent', 'data_table', 'report', 'integration', 'rows', 'references']) expect(seen[what], what).toEqual(['own', 'others'])
  })

  it('an admin sees everything', async () => {
    const seen = await everything('admin')
    for (const [what, kinds] of Object.entries(seen)) expect(kinds, what).toEqual(['own', 'others', 'sharedUser', 'sharedTeam'])
  })

  it('a builder who also holds Manage roles is not scoped', async () => {
    await db.query('SAVEPOINT adm')
    try {
      await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)', [A, U.builder, ROLE.admin])
      const seen = await everything('builder')
      expect(seen.workflow).toEqual(['own', 'others', 'sharedUser', 'sharedTeam'])
      expect(seen.data_table).toEqual(['own', 'others', 'sharedUser', 'sharedTeam'])
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT adm')
    }
  })

  it('a broader role held alongside does not lift the scope', async () => {
    await db.query('SAVEPOINT broader')
    try {
      await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)', [A, U.builder, ROLE.other])
      expect((await everything('builder')).workflow).toEqual(['own', 'sharedUser', 'sharedTeam'])
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT broader')
    }
  })

  it('another workspace\'s builder sees nothing here', async () => {
    const seen = await everything('otherBuilder')
    for (const [what, kinds] of Object.entries(seen)) expect(kinds, what).toEqual([])
  })

  it('the unified view keeps the scope', async () => {
    expect((await everything('builder', true)).workflow).toEqual(['own', 'sharedUser', 'sharedTeam'])
  })

  it('a grant with no capability shares nothing', async () => {
    await db.query('SAVEPOINT caps')
    try {
      await db.query(`UPDATE public.object_permissions SET can_view = false WHERE object_id = $1`, [ID('workflow', 'sharedUser')])
      expect((await everything('builder')).workflow).toEqual(['own', 'sharedTeam'])
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT caps')
    }
  })

  it('the builder keeps their own data table after sharing it (and the share restricts it for others as before)', async () => {
    await db.query('SAVEPOINT share')
    try {
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, team_id, can_view) VALUES ($1, 'data_table', $2, $3, true)`, [A, ID('data_table', 'own'), TEAM])
      expect((await everything('builder')).data_table).toEqual(['own', 'sharedUser', 'sharedTeam'])
      expect((await everything('teamBuilder')).data_table).toEqual(['own', 'sharedTeam'])
      expect((await everything('other')).data_table).toEqual(['others'])
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT share')
    }
  })

  it('updates need an Edit grant and deletes a Delete grant (a View grant reads only) — the creator always', async () => {
    await db.query('SAVEPOINT writes')
    try {
      // An Edit grant on one more workflow and a Delete grant on another (others' workflows).
      await db.query(`INSERT INTO public.workflows (id, tenant_id, name, created_by) VALUES ($1, $2, 'pb wf edit', $4), ($3, $2, 'pb wf del', $4)`, [uid('workflow:edit'), A, uid('workflow:del'), U.other])
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, user_id, can_view, can_edit, can_delete, can_execute) VALUES ($1, 'workflow', $2, $3, true, true, false, false)`, [A, uid('workflow:edit'), U.builder])
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, user_id, can_view, can_edit, can_delete, can_execute) VALUES ($1, 'workflow', $2, $3, true, false, true, false)`, [A, uid('workflow:del'), U.builder])
      const all = [...KINDS.map((k) => ID('workflow', k)), uid('workflow:edit'), uid('workflow:del')]
      const result = await as('builder', async () => {
        const upd = await db.query(`UPDATE public.workflows SET description = 'x' WHERE id = ANY($1::uuid[]) RETURNING id`, [all])
        const del = await db.query(`DELETE FROM public.workflows WHERE id = ANY($1::uuid[]) RETURNING id`, [all])
        const tbl = await db.query(`UPDATE public.custom_tables SET name = name WHERE id = ANY($1::uuid[]) RETURNING id`, [KINDS.map((k) => ID('data_table', k))])
        const intDel = await db.query(`DELETE FROM public.integrations WHERE id = ANY($1::uuid[]) RETURNING id`, [KINDS.map((k) => ID('integration', k)).filter((id) => id !== ID('integration', 'own'))])
        return {
          updated: upd.rows.map((r) => String(r.id)).sort(),
          deleted: del.rows.map((r) => String(r.id)).sort(),
          tables: tbl.rows.map((r) => String(r.id)),
          integrations: intDel.rows.length,
        }
      })
      expect(result.updated).toEqual([ID('workflow', 'own'), uid('workflow:edit')].sort())
      expect(result.deleted).toEqual([ID('workflow', 'own'), uid('workflow:del')].sort())
      expect(result.tables).toEqual([ID('data_table', 'own')])
      expect(result.integrations).toBe(0)
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT writes')
    }
  })

  it('rows and API references: writing needs the parent table / integration to be theirs or granted Edit', async () => {
    const result = await as('builder', async () => {
      const tries: Record<string, boolean> = {}
      for (const kind of KINDS) {
        await db.query('SAVEPOINT row_try')
        try {
          await db.query(`INSERT INTO public.custom_table_rows (table_id, tenant_id, data) VALUES ($1, $2, '{}')`, [ID('data_table', kind), A])
          tries[kind] = true
        } catch {
          tries[kind] = false
        }
        await db.query('ROLLBACK TO SAVEPOINT row_try')
      }
      const del = await db.query('DELETE FROM public.custom_table_rows WHERE table_id = ANY($1::uuid[]) RETURNING table_id', [KINDS.map((k) => ID('data_table', k))])
      const refs = await db.query(`UPDATE public.integration_references SET name = 'x' WHERE integration_id = ANY($1::uuid[]) RETURNING integration_id`, [KINDS.map((k) => ID('integration', k))])
      return { tries, deleted: del.rows.map((r) => String(r.table_id)), refs: refs.rows.map((r) => String(r.integration_id)) }
    })
    expect(result.tries).toEqual({ own: true, others: false, sharedUser: false, sharedTeam: false })
    expect(result.deleted).toEqual([ID('data_table', 'own')])
    expect(result.refs).toEqual([ID('integration', 'own')])
  })

  it('nobody but the service role or an admin can change who created an asset', async () => {
    await db.query('SAVEPOINT owner')
    try {
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, user_id, can_view, can_edit, can_delete, can_execute) VALUES ($1, 'workflow', $2, $3, true, true, false, false)`, [A, ID('workflow', 'others'), U.builder])
      const builderTry = await as('builder', async () => (await db.query(`UPDATE public.workflows SET created_by = $2 WHERE id = $1 RETURNING created_by`, [ID('workflow', 'others'), U.builder])).rows)
      expect(builderTry.map((r) => String(r.created_by))).toEqual([U.other])
      // (Forms and agents have no client UPDATE at all.)
      const managerTry = await as('other', async () => (await db.query(`UPDATE public.workflows SET created_by = $2 WHERE id = $1 RETURNING created_by`, [ID('workflow', 'own'), U.other])).rows)
      expect(managerTry.map((r) => String(r.created_by))).toEqual([U.builder])
      const adminMove = await as('admin', async () => (await db.query(`UPDATE public.workflows SET created_by = $2 WHERE id = $1 RETURNING created_by`, [ID('workflow', 'own'), U.other])).rows)
      expect(adminMove.map((r) => String(r.created_by))).toEqual([U.other])
      // The service role (no signed-in user) keeps what it writes.
      const { rows } = await db.query(`UPDATE public.agents SET created_by = $2 WHERE id = $1 RETURNING created_by`, [ID('agent', 'others'), U.builder])
      expect(String(rows[0].created_by)).toBe(U.builder)
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT owner')
    }
  })

  it('run data: runs, queue, logs and agent runs of workflows / agents they can see, or runs they are involved in', async () => {
    await db.query('SAVEPOINT runs')
    try {
      for (const kind of KINDS) {
        await db.query(`INSERT INTO public.workflow_runs (id, workflow_id, tenant_id) VALUES ($1, $2, $3)`, [uid(`run:${kind}`), ID('workflow', kind), A])
        await db.query(`INSERT INTO public.workflow_logs (workflow_id, tenant_id, run_id, message) VALUES ($1, $2, $3, $4)`, [ID('workflow', kind), A, uid(`run:${kind}`), `pb log ${kind}`])
        await db.query(`INSERT INTO public.workflow_queue (workflow_id, tenant_id, trigger_type, run_id) VALUES ($1, $2, 'manual', $3)`, [ID('workflow', kind), A, uid(`run:${kind}`)])
        await db.query(`INSERT INTO public.agent_runs (id, agent_id, tenant_id) VALUES ($1, $2, $3)`, [uid(`arun:${kind}`), ID('agent', kind), A])
      }
      // Involved in others' runs: one they started, one with a task assigned to them.
      await db.query(`INSERT INTO public.workflow_runs (id, workflow_id, tenant_id, started_by) VALUES ($1, $2, $3, $4)`, [uid('run:started'), ID('workflow', 'others'), A, U.builder])
      await db.query(`INSERT INTO public.workflow_runs (id, workflow_id, tenant_id) VALUES ($1, $2, $3)`, [uid('run:task'), ID('workflow', 'others'), A])
      await db.query(`INSERT INTO public.tasks (tenant_id, title, assignee_id, workflow_run_id) VALUES ($1, 'pb task', $2, $3)`, [A, U.builder, uid('run:task')])
      await db.query(`INSERT INTO public.workflow_logs (workflow_id, tenant_id, run_id, message) VALUES ($1, $2, $3, 'pb log task')`, [ID('workflow', 'others'), A, uid('run:task')])
      const names = [...KINDS, 'started', 'task'] as const
      const read = (user: UserKey) => as(user, async () => {
        const runs = await db.query('SELECT id FROM public.workflow_runs WHERE id = ANY($1::uuid[])', [names.map((k) => uid(`run:${k}`))])
        const logs = await db.query(`SELECT run_id FROM public.workflow_logs WHERE message LIKE 'pb log %'`)
        const queue = await db.query('SELECT run_id FROM public.workflow_queue WHERE run_id = ANY($1::uuid[])', [names.map((k) => uid(`run:${k}`))])
        const agentRuns = await db.query('SELECT id FROM public.agent_runs WHERE id = ANY($1::uuid[])', [KINDS.map((k) => uid(`arun:${k}`))])
        const by = (rows: any[], col: string, prefix: string) => names.filter((k) => rows.some((r) => String(r[col]) === uid(`${prefix}:${k}`)))
        return { runs: by(runs.rows, 'id', 'run'), logs: by(logs.rows, 'run_id', 'run'), queue: by(queue.rows, 'run_id', 'run'), agentRuns: by(agentRuns.rows, 'id', 'arun') }
      })
      expect(await read('builder')).toEqual({
        runs: ['own', 'sharedUser', 'sharedTeam', 'started', 'task'],
        logs: ['own', 'sharedUser', 'sharedTeam', 'task'],
        queue: ['own', 'sharedUser', 'sharedTeam'],
        agentRuns: ['own', 'sharedUser', 'sharedTeam'],
      })
      const admin = await read('admin')
      expect(admin.runs).toEqual([...names])
      expect(admin.logs).toEqual(['own', 'others', 'sharedUser', 'sharedTeam', 'task'])
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT runs')
    }
  })

  it('a creator\'s share lets people in without restricting the object for anyone else', async () => {
    await db.query('SAVEPOINT share')
    try {
      // The builder shares their own data table with the team builder (scope_share): the
      // manager, who reached it before, still does; the team builder now does too.
      await db.query(`INSERT INTO public.object_permissions (tenant_id, object_type, object_id, user_id, can_view, can_edit, can_delete, can_execute, scope_share) VALUES ($1, 'data_table', $2, $3, true, false, false, false, true)`, [A, ID('data_table', 'own'), U.teamBuilder])
      expect((await everything('other')).data_table).toContain('own')
      expect((await everything('teamBuilder')).data_table).toEqual(['own', 'sharedTeam'])
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT share')
    }
  })

  it('a signed-in insert without a creator becomes the inserter\'s', async () => {
    const owner = await as('builder', async () => {
      const { rows } = await db.query(`INSERT INTO public.custom_tables (tenant_id, name, slug) VALUES ($1, 'pb new', 'pb-new') RETURNING created_by`, [A])
      return String(rows[0].created_by)
    })
    expect(owner).toBe(U.builder)
  })

  it('form submissions: a builder with forms.edit reads their own plus those of the forms they can reach', async () => {
    await db.query('SAVEPOINT subs')
    try {
      for (const kind of KINDS) {
        await db.query(`INSERT INTO public.form_submissions (id, tenant_id, form_id, form_name, submitted_by) VALUES ($1, $2, $3, 'f', $4)`, [uid(`sub:${kind}`), A, ID('form', kind), U.other])
      }
      // The builder's own submission to a form they can't see stays theirs.
      await db.query(`INSERT INTO public.form_submissions (id, tenant_id, form_id, form_name, submitted_by) VALUES ($1, $2, $3, 'f', $4)`, [uid('sub:mine'), A, ID('form', 'others'), U.builder])
      const read = (user: UserKey) => as(user, async () => {
        const { rows } = await db.query('SELECT id FROM public.form_submissions WHERE id = ANY($1::uuid[])', [[...KINDS.map((k) => uid(`sub:${k}`)), uid('sub:mine')]])
        const seen = new Set(rows.map((r) => String(r.id)))
        return [...KINDS, 'mine'].filter((k) => seen.has(uid(`sub:${k}`)))
      })
      expect(await read('builder')).toEqual(['own', 'sharedUser', 'sharedTeam', 'mine'])
      // A Submit-only grant shows the form but not other people's submissions to it.
      await db.query(`UPDATE public.object_permissions SET can_view = false, can_execute = true WHERE object_type = 'form' AND object_id = $1`, [ID('form', 'sharedUser')])
      expect(await read('builder')).toEqual(['own', 'sharedTeam', 'mine'])
      expect((await everything('builder')).form).toEqual(['own', 'sharedUser', 'sharedTeam'])
      expect(await read('admin')).toEqual(['own', 'others', 'sharedUser', 'sharedTeam', 'mine'])
    } finally {
      await db.query('ROLLBACK TO SAVEPOINT subs')
    }
  })

  it('can_see_object answers the same rule', async () => {
    const answers = await as('builder', async () => {
      const out: Record<string, boolean> = {}
      for (const kind of KINDS) out[kind] = (await db.query('SELECT public.can_see_object($1, $2) AS ok', ['agent', ID('agent', kind)])).rows[0].ok
      out.unknownType = (await db.query('SELECT public.can_see_object($1, $2) AS ok', ['nope', ID('agent', 'own')])).rows[0].ok
      return out
    })
    expect(answers).toEqual({ own: true, others: false, sharedUser: true, sharedTeam: true, unknownType: false })
    const member = await as('member', async () => (await db.query('SELECT public.can_see_object($1, $2) AS ok', ['workflow', ID('workflow', 'others')])).rows[0].ok)
    expect(member).toBe(true)
  })
})
