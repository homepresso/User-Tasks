/**
 * The Agent's "send a task to everyone in my team" flow against a LOCAL
 * Supabase stack, end to end (lib/assistants/tools/workflow-run.ts): only
 * the model is scripted. Real: the chat engine and its confirmation, the
 * designer's workflows_create (the MCP tool, as the person), the assignment
 * card lines, the ticket, publishWorkflow with the person's OWN session
 * (PostgREST + row-level security, a signed-in JWT), startWorkflow, the
 * workflow engine, the tasks, the audit log.
 *
 *  - create → confirm → published → run started → a task each for the two
 *    direct reports, who read their own task with their own sessions;
 *  - the run is the manager's, through the Agent (started_by / started_via,
 *    audit rows with the manager as actor and agent: true);
 *  - a builder without workflows.activate gets no run tool, and the
 *    services refuse them with their own session;
 *  - someone from another workspace cannot run it.
 *
 * Runs only when EVENT_STREAM_DB_URL is set, with the stack's API as
 * ENGINE_SMOKE_SUPABASE_URL / ENGINE_SMOKE_SERVICE_ROLE_KEY /
 * ENGINE_SMOKE_ANON_KEY. Rows are committed under their own workspaces and
 * deleted afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createClient } from './helpers/db-test-client'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows / tool payloads */

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import type { ServiceContext } from '@/lib/services/context'
import { expandPermissions } from '@/lib/permissions'
import { createMcpServer } from '@/lib/mcp/server'
import { publishWorkflow } from '@/lib/services/workflows'
import { startWorkflow } from '@/lib/services/workflow-start'
import type { AssistantConnection } from '@/lib/assistants/settings'
import type { AssistantEvent, ChatMessage } from '@/lib/assistants/types'
import { runAssistantTurn, type AssistantToolDef } from '@/lib/assistants/engine'
import { withAssignmentTools } from '@/lib/assistants/assignment'
import { assistantInstructions } from '@/lib/assistants/prompts'
import { designerTools, personMcpContext } from '@/lib/assistants/tools/designer'
import { STARTED_BY_LINE, WORKFLOW_RUN_TOOL, withWorkflowRunTools } from '@/lib/assistants/tools/workflow-run'

const DB_URL = process.env.EVENT_STREAM_DB_URL
const API_URL = process.env.ENGINE_SMOKE_SUPABASE_URL ?? 'http://127.0.0.1:54321'
const SERVICE_KEY = process.env.ENGINE_SMOKE_SERVICE_ROLE_KEY ?? ''
const ANON_KEY = process.env.ENGINE_SMOKE_ANON_KEY ?? ''

const TENANT = '0a7e0000-0000-4000-8000-00000000000a'
const OTHER = '0a7e0000-0000-4000-8000-00000000000b'
const BUILDER_ROLE = '0a7e0000-0000-4000-8000-0000000000c1'
const PASSWORD = `Qa-arw-${Math.random().toString(36).slice(2)}-9!`
const PEOPLE = {
  dana: { email: 'qa-arw-dana@example.test', name: 'Dana Whitlock' },
  olivia: { email: 'qa-arw-olivia@example.test', name: 'Olivia Chen' },
  marcus: { email: 'qa-arw-marcus@example.test', name: 'Marcus Reid' },
  vic: { email: 'qa-arw-vic@example.test', name: 'Vic Builder' },
  otto: { email: 'qa-arw-otto@example.test', name: 'Otto Outsider' },
} as const
type Who = keyof typeof PEOPLE

const conn: AssistantConnection = { provider: 'openai', model: 'gpt-4.1', url: 'https://llm.test/v1/chat/completions', headers: { 'Content-Type': 'application/json' }, baseUrl: 'https://llm.test' }
function provider(...replies: Array<{ content?: string | null; tool_calls?: any[] }>) {
  let n = 0
  return vi.fn(async () => {
    const msg = replies[Math.min(n++, replies.length - 1)]
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls }, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
}

describe.skipIf(!DB_URL || !SERVICE_KEY || !ANON_KEY)('the Agent sends the team their tasks (local stack, real sessions)', () => {
  const db = new Client({ connectionString: DB_URL })
  let service: SupabaseClient
  const ids = {} as Record<Who, string>
  const sessions = {} as Record<Who, SupabaseClient>
  let savedEnv: Record<string, string | undefined> = {}
  /** The personal workspaces the sign-up trigger made for the test people (removed with them). */
  const personal: string[] = []

  async function cleanup() {
    const tenants = [TENANT, OTHER]
    for (const t of ['workflow_logs', 'workflow_queue', 'task_assignees', 'lifecycle_events', 'notifications', 'tasks', 'workflow_runs', 'workflow_versions', 'workflows', 'object_audit_log', 'user_roles', 'user_memberships']) {
      await db.query(`DELETE FROM public.${t} WHERE tenant_id = ANY($1::uuid[])`, [tenants]).catch(() => undefined)
    }
    const emails = Object.values(PEOPLE).map((p) => p.email)
    const { rows } = await db.query('SELECT id FROM auth.users WHERE email = ANY($1)', [emails])
    const userIds = rows.map((r) => r.id)
    if (userIds.length) {
      await db.query('UPDATE public.users SET tenant_id = NULL, current_tenant_id = NULL WHERE id = ANY($1::uuid[])', [userIds]).catch(() => undefined)
      await db.query('DELETE FROM public.user_roles WHERE user_id = ANY($1::uuid[])', [userIds]).catch(() => undefined)
      await db.query('DELETE FROM public.user_memberships WHERE user_id = ANY($1::uuid[])', [userIds]).catch(() => undefined)
      for (const id of userIds) await service.auth.admin.deleteUser(id).catch(() => undefined)
      await db.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [userIds]).catch(() => undefined)
    }
    // Their personal workspaces, once nobody is a member of them.
    for (const id of personal.splice(0)) {
      for (const t of ['user_roles', 'roles']) await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [id]).catch(() => undefined)
      await db.query('DELETE FROM public.tenants WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM public.user_memberships m WHERE m.tenant_id = $1)', [id]).catch(() => undefined)
    }
    await db.query('DELETE FROM public.roles WHERE tenant_id = ANY($1::uuid[])', [tenants]).catch(() => undefined)
    await db.query('DELETE FROM public.tenants WHERE id = ANY($1::uuid[])', [tenants]).catch(() => undefined)
  }

  /** What fromSession() builds for a signed-in person: their cookie client (here: their JWT) and their permissions in the workspace. */
  async function sessionContext(who: Who, tenantId = TENANT): Promise<ServiceContext> {
    const client = sessions[who]
    const { data: perms, error } = await (client.rpc as any)('get_user_permissions', { p_tenant_id: tenantId })
    expect(error).toBeNull()
    return { db: client, supabase: client, tenantId, actorId: ids[who], permissions: new Set(expandPermissions((perms as string[] | null) ?? [])), authKind: 'session', source: 'ui' }
  }

  /** The request's tools as lib/assistants/chat.ts builds them: the designer's MCP tools as the person, assignment help, the run tools. */
  function requestTools(ctx: ServiceContext): AssistantToolDef[] {
    const server = createMcpServer(personMcpContext({ tenantId: ctx.tenantId, userId: ctx.actorId!, permissions: ctx.permissions!, serviceDb: service }))
    const designer = designerTools({ server, permissions: ctx.permissions!, allTools: true })
    return withWorkflowRunTools(withAssignmentTools(designer, { db: service, tenantId: ctx.tenantId, meId: ctx.actorId! }), { ctx, db: service })
  }

  beforeAll(async () => {
    savedEnv = { NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY, NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY }
    // The engine and the services' service-role client read these.
    process.env.NEXT_PUBLIC_SUPABASE_URL = API_URL
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE_KEY
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = ANON_KEY
    service = createClient(API_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    await db.connect()
    await cleanup()
    await db.query(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'qa-arw Team', 'qa-arw-team'), ($2, 'qa-arw Other', 'qa-arw-other')`, [TENANT, OTHER])
    for (const who of Object.keys(PEOPLE) as Who[]) {
      const { data, error } = await service.auth.admin.createUser({ email: PEOPLE[who].email, password: PASSWORD, email_confirm: true, user_metadata: { display_name: PEOPLE[who].name, full_name: PEOPLE[who].name } })
      expect(error).toBeNull()
      ids[who] = data.user!.id
    }
    const all = Object.values(ids)
    personal.push(...(await db.query('SELECT DISTINCT tenant_id FROM public.user_memberships WHERE user_id = ANY($1::uuid[])', [all])).rows.map((r) => r.tenant_id).filter((t) => t !== TENANT && t !== OTHER))
    await db.query('DELETE FROM public.user_roles WHERE user_id = ANY($1::uuid[])', [all])
    await db.query('DELETE FROM public.user_memberships WHERE user_id = ANY($1::uuid[])', [all])
    const role = async (tenant: string, slug: string) => (await db.query('SELECT id FROM public.roles WHERE tenant_id = $1 AND slug = $2', [tenant, slug])).rows[0].id as string
    // A builder who may create and edit workflows but not publish or run them.
    await db.query(`INSERT INTO public.roles (id, tenant_id, name, slug, permissions) VALUES ($1, $2, 'qa-arw builder', 'qa-arw-builder', ARRAY['workflows.view','workflows.create','workflows.edit','tasks.view_own','tasks.complete'])`, [BUILDER_ROLE, TENANT])
    const place: Array<[Who, string, string, string | null]> = [
      ['dana', TENANT, await role(TENANT, 'manager'), null],
      ['olivia', TENANT, await role(TENANT, 'member'), 'dana'],
      ['marcus', TENANT, await role(TENANT, 'member'), 'dana'],
      ['vic', TENANT, BUILDER_ROLE, null],
      ['otto', OTHER, await role(OTHER, 'admin'), null],
    ]
    for (const [who, tenant, roleId, manager] of place) {
      await db.query('UPDATE public.users SET tenant_id = $2, current_tenant_id = $2, display_name = $3 WHERE id = $1', [ids[who], tenant, PEOPLE[who].name])
      await db.query(`INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home, is_active, manager_user_id) VALUES ($1, $2, 'member', true, true, $3)`, [ids[who], tenant, manager ? ids[manager as Who] : null])
      await db.query('INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES ($1, $2, $3)', [tenant, ids[who], roleId])
    }
    for (const who of Object.keys(PEOPLE) as Who[]) {
      const client = createClient(API_URL, ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
      const { error } = await client.auth.signInWithPassword({ email: PEOPLE[who].email, password: PASSWORD })
      expect(error).toBeNull()
      sessions[who] = client
    }
  }, 120_000)

  afterAll(async () => {
    await cleanup().catch(() => undefined)
    await db.end().catch(() => undefined)
    for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }, 120_000)

  const training = () => {
    const task = (nodeId: string, who: Who) => ({
      id: nodeId, type: 'user_task', label: `Confirm training (${PEOPLE[who].name.split(' ')[0]})`,
      config: { task_title: 'Confirm you have done the latest security training', outcomes: ['Approve', 'Decline'], assignment_type: 'individual', assignee_id: ids[who] },
    })
    return {
      name: 'Security training confirmation',
      trigger_type: 'manual',
      // The MCP create tool takes nodes and edges as JSON text.
      nodes: JSON.stringify([
        { id: 'trigger', type: 'manual', label: 'Manual Trigger', config: {} },
        { id: 'fan', type: 'parallel', label: 'Everyone at once', config: { mode: 'parallel', branches: ['Olivia', 'Marcus'] } },
        task('olivia', 'olivia'),
        task('marcus', 'marcus'),
        { id: 'end', type: 'end_workflow', label: 'Done', config: {} },
      ]),
      edges: JSON.stringify([
        { id: 'e1', source: 'trigger', target: 'fan' },
        { id: 'e2', source: 'fan', target: 'olivia', label: 'Olivia' },
        { id: 'e3', source: 'fan', target: 'marcus', label: 'Marcus' },
        { id: 'e4', source: 'olivia', target: 'end' },
        { id: 'e5', source: 'marcus', target: 'end' },
      ]),
    }
  }

  it('create → confirm → published with the manager\'s own session → run started → a task each for Olivia and Marcus', async () => {
    const ctx = await sessionContext('dana')
    expect(ctx.permissions!.has('workflows.activate')).toBe(true)
    const tools = requestTools(ctx)
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['workflows_create', WORKFLOW_RUN_TOOL, 'assignees_lookup']))
    const model = provider(
      { tool_calls: [{ id: 'c1', type: 'function', function: { name: 'workflows_create', arguments: JSON.stringify({ ...training(), run_now: true }) } }] },
      { content: 'Done.' },
    )
    const instructions = assistantInstructions({ groups: ['designer'], canBuild: true, runWorkflows: 'yes' })
    const history: ChatMessage[] = [{ role: 'user', content: 'Can you send out a task to everyone in my team for them to approve or decline that theyve done the latest security training.' }]

    // Turn 1: the card only.
    const events1: AssistantEvent[] = []
    const asked = await runAssistantTurn({ connection: conn, instructions, context: null, history, tools, onEvent: (e) => events1.push(e), fetchImpl: model, sleep: async () => {} })
    const reply1 = asked.newMessages.find((m) => m.role === 'tool')?.content
    expect(reply1, String(reply1)).toBeUndefined()
    expect(asked.status).toBe('awaiting_confirmation')
    const card = (events1.find((e) => e.type === 'confirm') as any).card
    expect(card.title).toBe('Create, publish and run workflow “Security training confirmation” now')
    expect(card.confirm_label).toBe('Create, publish and run')
    expect(card.lines).toEqual([
      'Trigger: manual',
      '5 steps: “Manual Trigger”, “Everyone at once”, “Confirm training (Olivia)”, “Confirm training (Marcus)”, “Done”',
      'Assignee of “Confirm training (Olivia)”: Olivia Chen · redirect allowed',
      'Assignee of “Confirm training (Marcus)”: Marcus Reid · redirect allowed',
      'Published and started as soon as you confirm: one run, and its tasks go out now to the assignees above',
      STARTED_BY_LINE,
    ])
    expect((await db.query('SELECT count(*)::int AS n FROM public.workflows WHERE tenant_id = $1', [TENANT])).rows[0].n).toBe(0)

    // Turn 2: the manager's click (the card's ticket comes back with it).
    const events2: AssistantEvent[] = []
    const done = await runAssistantTurn({ connection: conn, instructions, context: null, history: [...history, ...asked.newMessages], tools, decision: { tool_call_id: 'c1', approved: true, ticket: card.ticket }, onEvent: (e) => events2.push(e), fetchImpl: model, sleep: async () => {} })
    expect(done.status).toBe('completed')
    const outer = JSON.parse(String(done.newMessages.find((m) => m.role === 'tool')!.content))
    const result = typeof outer.result === 'string' ? JSON.parse(outer.result) : outer.result
    expect(result.run?.error, JSON.stringify(result).slice(0, 1500)).toBeUndefined()
    expect(result.run).toMatchObject({ published: { version_number: 1 }, started: true, tasks_not_created: [] })

    const { rows: [wf] } = await db.query('SELECT id, is_active, published_version_id, has_unpublished_changes, trigger_type, created_by FROM public.workflows WHERE tenant_id = $1', [TENANT])
    expect(wf).toMatchObject({ is_active: true, has_unpublished_changes: false, trigger_type: 'manual' })
    const { rows: [version] } = await db.query('SELECT version_number, published_by, is_active FROM public.workflow_versions WHERE id = $1', [wf.published_version_id])
    expect(version).toMatchObject({ version_number: 1, published_by: ids.dana, is_active: true })

    const { rows: runs } = await db.query('SELECT id, status, started_by, started_via, version_id, error FROM public.workflow_runs WHERE workflow_id = $1', [wf.id])
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ status: 'waiting_for_event', started_by: ids.dana, started_via: 'agent', version_id: wf.published_version_id, error: null })
    expect(result.run.run).toMatchObject({ id: runs[0].id, status: 'waiting_for_event', started_by: ids.dana, started_via: 'agent' })

    const { rows: tasks } = await db.query(`SELECT id, title, assignee_id, status FROM public.tasks WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY created_at`, [TENANT])
    expect(tasks.map((t) => t.assignee_id).sort()).toEqual([ids.olivia, ids.marcus].sort())
    for (const t of tasks) expect(t.title).toBe('Confirm you have done the latest security training')
    expect(result.run.tasks.map((t: any) => [t.step, t.assigned_to]).sort()).toEqual([
      ['Confirm training (Marcus)', ['Marcus Reid']],
      ['Confirm training (Olivia)', ['Olivia Chen']],
    ])

    // Each direct report reads their own task with their own session (it is really theirs to open).
    for (const who of ['olivia', 'marcus'] as const) {
      const { data } = await sessions[who].from('tasks').select('id, assignee_id').eq('tenant_id', TENANT).eq('assignee_id', ids[who])
      expect((data ?? []).map((t: any) => t.assignee_id)).toEqual([ids[who]])
    }

    // The audit log: the manager is the actor, marked as made through the Agent.
    const { rows: audits } = await db.query(`SELECT action, actor_id, metadata FROM public.object_audit_log WHERE tenant_id = $1 AND object_id = $2 ORDER BY created_at`, [TENANT, wf.id])
    const publish = audits.find((a) => a.action === 'publish')
    expect(publish).toMatchObject({ actor_id: ids.dana })
    expect(publish.metadata).toMatchObject({ agent: true, version_number: 1 })
    const start = audits.find((a) => a.action === 'execute')
    expect(start).toMatchObject({ actor_id: ids.dana })
    expect(start.metadata).toMatchObject({ agent: true, run_id: runs[0].id, started_via: 'agent' })
    expect(events2.filter((e) => e.type === 'changed').map((e: any) => [e.kind, e.action])).toEqual([['workflow_published', 'created'], ['workflow_run', 'created']])
  }, 120_000)

  it('the same workflow again by name: its card is a plain run of version 1, and a second run starts', async () => {
    const ctx = await sessionContext('dana')
    const run = requestTools(ctx).find((t) => t.name === WORKFLOW_RUN_TOOL)!
    const { rows: [wf] } = await db.query('SELECT id FROM public.workflows WHERE tenant_id = $1', [TENANT])
    const card = await run.confirm!({ workflow_id: wf.id }, { toolCallId: 'again' })
    expect(card.title).toBe('Run “Security training confirmation” now')
    expect(card.lines[0]).toBe('Runs published version 1')
    const out: any = await run.run({ workflow_id: wf.id }, { emit: () => {}, toolCallId: 'again', ticket: card.ticket })
    expect(out.result.error).toBeUndefined()
    expect(out.result.tasks).toHaveLength(2)
    expect((await db.query('SELECT count(*)::int AS n FROM public.workflow_runs WHERE workflow_id = $1', [wf.id])).rows[0].n).toBe(2)
    // Without the card's ticket nothing starts.
    const bare: any = await run.run({ workflow_id: wf.id }, { emit: () => {}, toolCallId: 'again', ticket: null })
    expect(bare.result).toMatchObject({ started: false, failed_at: 'confirmation' })
    expect((await db.query('SELECT count(*)::int AS n FROM public.workflow_runs WHERE workflow_id = $1', [wf.id])).rows[0].n).toBe(2)
  }, 120_000)

  it('a builder without workflows.activate: no run tool, no run_now, and the services refuse their session', async () => {
    const ctx = await sessionContext('vic')
    expect(ctx.permissions!.has('workflows.create')).toBe(true)
    expect(ctx.permissions!.has('workflows.activate')).toBe(false)
    const tools = requestTools(ctx)
    expect(tools.map((t) => t.name)).not.toContain(WORKFLOW_RUN_TOOL)
    expect((tools.find((t) => t.name === 'workflows_create')!.parameters as any).properties.run_now).toBeUndefined()
    const { rows: [wf] } = await db.query('SELECT id FROM public.workflows WHERE tenant_id = $1', [TENANT])
    await expect(publishWorkflow({ ...ctx, via: 'agent' }, wf.id)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(startWorkflow({ ...ctx, via: 'agent' }, { workflow_id: wf.id }, { via: 'agent' })).rejects.toMatchObject({ code: 'forbidden' })
    expect((await db.query('SELECT count(*)::int AS n FROM public.workflow_runs WHERE workflow_id = $1', [wf.id])).rows[0].n).toBe(2)
  }, 60_000)

  it('an admin of another workspace cannot see or run it', async () => {
    const ctx = await sessionContext('otto', OTHER)
    expect(ctx.permissions!.has('workflows.activate')).toBe(true)
    const run = requestTools(ctx).find((t) => t.name === WORKFLOW_RUN_TOOL)!
    const { rows: [wf] } = await db.query('SELECT id FROM public.workflows WHERE tenant_id = $1', [TENANT])
    await expect(run.confirm!({ workflow_id: wf.id }, { toolCallId: 'x' })).rejects.toThrow(/Can't find that workflow/)
    // Even claiming the other workspace as theirs, their session reads nothing of it.
    const { data } = await sessions.otto.from('workflows').select('id').eq('id', wf.id)
    expect(data ?? []).toEqual([])
    expect((await db.query('SELECT count(*)::int AS n FROM public.workflow_runs WHERE workflow_id = $1', [wf.id])).rows[0].n).toBe(2)
  }, 60_000)
})
