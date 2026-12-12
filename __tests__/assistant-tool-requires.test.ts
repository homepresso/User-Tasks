/**
 * F1 — one central permission check for every Agent tool
 * (lib/assistants/engine.ts ToolRequirement / toolRequirementProblem):
 *
 *  - every tool every factory can produce declares `requires`; a tool that
 *    changes something always names a permission;
 *  - prepareAssistantTurn offers only the tools the person may use (and
 *    drops any undeclared tool: fail closed); the engine re-checks before a
 *    card and before a run;
 *  - a viewer can't write anything; without settings.edit there is no theme
 *    tool (create / save) and a call is refused;
 *  - people lookups follow team.view_members and list only this
 *    workspace's active members.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows and payloads */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import { runAssistantTurn, toolRequirementProblem, type AssistantToolDef } from '@/lib/assistants/engine'
import { designerTools, personMcpContext } from '@/lib/assistants/tools/designer'
import { adminTools } from '@/lib/assistants/tools/admin'
import { formTools } from '@/lib/assistants/tools/form'
import { taskTools, type TaskContext } from '@/lib/assistants/tools/task'
import { taskActionTools } from '@/lib/assistants/tools/task-actions'
import { taskAssignTools } from '@/lib/assistants/tools/task-assign'
import { taskSubtaskTools } from '@/lib/assistants/tools/task-subtasks'
import { goLiveTools } from '@/lib/assistants/tools/go-live'
import { processTool } from '@/lib/assistants/tools/process'
import { timelineTool } from '@/lib/assistants/tools/timeline'
import { whereToBuildTool } from '@/lib/assistants/tools/choice'
import { askUserTool } from '@/lib/assistants/tools/ask-user'
import { workflowRunTool } from '@/lib/assistants/tools/workflow-run'
import { infopathTools } from '@/lib/assistants/tools/infopath'
import { assignableDirectory, assigneesLookupTool, withAssignmentTools } from '@/lib/assistants/assignment'
import { apiReferenceTools } from '@/lib/assistants/tools/api-references'
import { parseChatRequest, prepareAssistantTurn } from '@/lib/assistants/chat'
import { createMcpServer } from '@/lib/mcp/server'
import { PERMISSION_KEYS } from '@/lib/permissions'
import type { ServiceContext } from '@/lib/services/context'
import type { AssistantEvent } from '@/lib/assistants/types'
import { createMemorySupabase } from './fixtures/supabase-memory'

const T = 'tenant-a'
const ME = '0a000000-0000-4000-8000-000000000001'
const BOB = '0a000000-0000-4000-8000-000000000002'
const GONE = '0a000000-0000-4000-8000-000000000003'
const STRANGER = '0a000000-0000-4000-8000-000000000004'
const TEAM = '0b000000-0000-4000-8000-000000000001'
const TEAM2 = '0b000000-0000-4000-8000-000000000002'
const OTHER_TEAM = '0b000000-0000-4000-8000-000000000003'
const WF = '0f000000-0000-4000-8000-000000000001'

const OWNER = new Set<string>(PERMISSION_KEYS)
/** Every *.view permission, task reading and form submitting — nothing that changes anything. */
const VIEWER = new Set<string>([...PERMISSION_KEYS.filter((p) => p.endsWith('.view') || p.startsWith('tasks.view')), 'forms.submit'])
const KNOWN = new Set<string>(PERMISSION_KEYS)

const AGENT_ON = { tenant_id: T, provider: 'ollama', key_source: 'key', api_key: null, base_url: null, model: 'llama3.1', capabilities: { version: 2, enabled: true }, limits: {} }

function seed(extra: Record<string, any[]> = {}) {
  return createMemorySupabase({
    assistant_settings: [AGENT_ON],
    users: [
      { id: ME, display_name: 'Grace', email: 'grace@example.com' },
      { id: BOB, display_name: 'Bob', email: 'bob@example.com' },
      { id: GONE, display_name: 'Gone', email: 'gone@example.com' },
      { id: STRANGER, display_name: 'Stranger', email: 'stranger@other.example' },
    ],
    user_memberships: [
      { tenant_id: T, user_id: ME, is_active: true },
      { tenant_id: T, user_id: BOB, is_active: true },
      { tenant_id: T, user_id: GONE, is_active: false },
      { tenant_id: 'tenant-b', user_id: STRANGER, is_active: true },
    ],
    teams: [{ id: TEAM, tenant_id: T, name: 'Finance' }, { id: TEAM2, tenant_id: T, name: 'Legal' }, { id: OTHER_TEAM, tenant_id: 'tenant-b', name: 'Elsewhere' }],
    user_teams: [{ user_id: ME, team_id: TEAM }, { user_id: ME, team_id: OTHER_TEAM }],
    user_roles: [], roles: [], object_permissions: [], app_editors: [], forms: [], workflows: [],
    ...extra,
  }, { uuids: true })
}

const svcFor = (db: any, perms: Set<string>): ServiceContext => ({ tenantId: T, actorId: ME, permissions: perms, supabase: db, db, authKind: 'mcp', source: 'mcp', keyType: 'user', via: 'agent', onBehalfOfSession: true })
const sessionFor = (db: any, perms: Set<string>): ServiceContext => ({ tenantId: T, actorId: ME, permissions: perms, supabase: db, db, authKind: 'session', source: 'ui' })

const TASK: TaskContext = { id: '0c000000-0000-4000-8000-000000000001', title: 'Approve', description: null, status: 'pending', priority: null, due_date: null, outcomes: ['Approve'], assignee: 'Grace', assigner: null, mode: 'assignee', closed: false, on_behalf_of: null, workflow_task: true }

/** Every tool every factory can produce, for the Owner (each factory with all its options on). */
function everyTool(): AssistantToolDef[] {
  const db = seed()
  const svc = svcFor(db, OWNER)
  const server = createMcpServer(personMcpContext({ tenantId: T, userId: ME, permissions: OWNER, serviceDb: db }))
  const snapshot = { fields: [{ key: 'a', label: 'A', type: 'text' }], values: {}, read_only: false } as any
  const designer = designerTools({ server, permissions: OWNER, allTools: true, svc, galleryShare: async () => ({ id: 'g', slug: 'g', version: '1', title: 'g', status: 'pending' }) })
  return [
    ...designer,
    ...adminTools({ server, permissions: OWNER, svc }),
    ...formTools(snapshot, { canEdit: true }),
    ...taskTools(TASK, snapshot, async () => [], { canPropose: true }),
    ...taskActionTools({ ctx: svc, taskId: TASK.id, canAct: true, db: db as any }),
    ...taskAssignTools({ ctx: svc, taskId: TASK.id }),
    ...taskSubtaskTools({ ctx: svc, taskId: TASK.id }),
    ...goLiveTools({ call: async () => ({}), permissions: OWNER, svc }),
    processTool({ db: db as any, tenantId: T, userId: ME, permissions: OWNER, ctx: svc }, { kind: 'workflow', workflowId: WF }),
    timelineTool(svc, { taskId: TASK.id }),
    whereToBuildTool({ kind: 'workflow', noun: 'workflow', id: WF, name: 'W' }),
    askUserTool(),
    workflowRunTool({ ctx: svc, db: db as any }),
    ...infopathTools(svc, [{ role: 'user', content: 'import this', attachments: [{ name: 'form.xsn', type: 'application/octet-stream', size: 4, infopath: { file_base64: 'AAAA' } }] }]),
    assigneesLookupTool({ db: db as any, tenantId: T, meId: ME, permissions: OWNER }),
    ...apiReferenceTools({ ctx: svc, mode: 'read_write' }),
  ]
}

describe('every Agent tool declares what it needs', () => {
  const tools = everyTool()

  it('enumerates a broad set (sanity)', () => {
    const names = new Set(tools.map((t) => t.name))
    for (const n of ['workflows_update', 'invite_member', 'task_complete', 'task_assign', 'workflows_run_now', 'build_plan', 'ask_user', 'get_form', 'workflows_publish', 'assignees_lookup', 'api_references_list', 'api_reference_call', 'api_reference_call_write', 'workspace_theme_update']) {
      expect(names.has(n), n).toBe(true)
    }
    expect(tools.length).toBeGreaterThan(100)
  })

  it('every tool has `requires`; anything that changes something names permissions (known keys)', () => {
    const missing = tools.filter((t) => !t.requires).map((t) => t.name)
    expect(missing).toEqual([])
    for (const t of tools) {
      const r = t.requires!
      if ('none' in r) {
        expect(t.mode, `${t.name} changes something without a permission`).toBe('read')
        expect(r.none.length, t.name).toBeGreaterThan(10)
      } else {
        expect(r.anyOf.length, t.name).toBeGreaterThan(0)
        for (const p of r.anyOf) expect(KNOWN.has(p), `${t.name}: ${p}`).toBe(true)
      }
    }
  })

  it('the Owner may use every tool; a viewer may use no write tool', () => {
    expect(tools.filter((t) => toolRequirementProblem(t, { permissions: OWNER })).map((t) => t.name)).toEqual([])
    const viewerWrites = tools.filter((t) => t.mode === 'write' && !toolRequirementProblem(t, { permissions: VIEWER }))
    expect(viewerWrites.map((t) => t.name)).toEqual([])
  })

  it('no tool that changes something is gated by a view permission alone (e.g. the app writes: apps.manage, not apps.view)', () => {
    const lax = tools.filter((t) => t.mode === 'write' && t.requires && 'anyOf' in t.requires && t.requires.anyOf.every((p) => p.endsWith('.view') || p.startsWith('tasks.view')))
    expect(lax.map((t) => `${t.name}: ${(t.requires as any).anyOf.join('|')}`)).toEqual([])
  })

  it('an undeclared tool is refused (fail closed)', () => {
    expect(toolRequirementProblem({ name: 'x', mode: 'read' }, { permissions: OWNER })).toMatch(/declares no permission/)
    expect(toolRequirementProblem({ name: 'x', mode: 'write', requires: { none: 'because' } }, { permissions: OWNER })).toMatch(/changes something/)
  })
})

describe('prepareAssistantTurn offers only what the person may use', () => {
  const prep = (perms: Set<string>, context: any = {}, db = seed()) => prepareAssistantTurn(sessionFor(db, perms), parseChatRequest({ messages: [{ role: 'user', content: 'hi' }], context }), { serviceDb: db as any, skipBurst: true })

  it('the Owner on a builder and an admin page: nothing left out for want of a declaration', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const p = await prep(OWNER, { designer: { area: 'workflow', item_id: WF, item_name: 'W' }, admin: { area: 'team' } })
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('left out'))).toEqual([])
    warn.mockRestore()
    expect(p.tools.every((t) => t.requires)).toBe(true)
    expect(p.tools.some((t) => t.name === 'workflows_update')).toBe(true)
    expect(p.access?.permissions).toBe(OWNER)
  }, 60_000)

  it('a viewer gets no write tool anywhere (builder, admin, task screens)', async () => {
    for (const context of [{ designer: { area: 'workflow', item_id: WF, item_name: 'W' } }, { admin: { area: 'settings' } }, { screen: { label: 'My tasks', path: '/tasks' } }]) {
      const p = await prep(VIEWER, context)
      expect(p.tools.filter((t) => t.mode === 'write').map((t) => t.name), JSON.stringify(context)).toEqual([])
    }
  }, 60_000)

  it('without settings.edit: no workspace theme tool (create / save), and a call is refused by the engine', async () => {
    const perms = new Set([...OWNER].filter((p) => p !== 'settings.edit'))
    const p = await prep(perms, { admin: { area: 'theme' } })
    const names = p.tools.map((t) => t.name)
    for (const n of ['workspace_theme_update', 'workspace_theme_apply_preset', 'form_sign_in_page_update']) expect(names).not.toContain(n)
    // Even if a tool were in the list, the central check refuses it before a card.
    const theme = everyTool().find((t) => t.name === 'workspace_theme_update')!
    const events: AssistantEvent[] = []
    const replies = [{ tool_calls: [{ id: 'c1', type: 'function', function: { name: 'workspace_theme_update', arguments: '{"theme":{}}' } }] }, { content: 'You need Edit settings.' }]
    let n = 0
    const fetchImpl = (async () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: (replies[n] as any).content ?? null, tool_calls: (replies[n++] as any).tool_calls }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }))) as unknown as typeof fetch
    const r = await runAssistantTurn({ connection: { provider: 'openai', model: 'gpt-4.1', url: 'https://llm.test/v1/chat/completions', headers: {}, baseUrl: 'https://llm.test' } as any, instructions: 'I', context: null, history: [{ role: 'user', content: 'make it blue' }], tools: [theme], onEvent: (e) => events.push(e), fetchImpl, access: { permissions: perms } })
    expect(events.some((e) => e.type === 'confirm')).toBe(false)
    expect(String(r.newMessages.find((m) => m.role === 'tool')?.content)).toMatch(/Not allowed: you lack the 'settings\.edit' permission/)
  }, 60_000)

  it('a grant-only editor gets workflows_update for their granted workflow (and not workflows_create)', async () => {
    const db = seed({ object_permissions: [{ tenant_id: T, object_type: 'workflow', object_id: WF, user_id: ME, role_id: null, team_id: null, can_view: true, can_edit: true }] })
    const perms = new Set(['workflows.view', 'tasks.view_own', 'forms.submit'])
    const p = await prep(perms, { designer: { area: 'workflow', item_id: WF, item_name: 'W' } }, db)
    const names = p.tools.map((t) => t.name)
    expect(names).toContain('workflows_update')
    expect(names).not.toContain('workflows_create')
    expect(p.access?.grants?.has('workflow')).toBe(true)
    // Without the grant: read-only building help.
    const none = await prep(perms, { designer: { area: 'workflow', item_id: WF, item_name: 'W' } })
    expect(none.tools.some((t) => t.name === 'workflows_update')).toBe(false)
  }, 60_000)
})

describe('people lookups follow team.view_members (this workspace\'s active members only)', () => {
  it('with View members: active members of this workspace and its teams, with emails', async () => {
    const dir = await assignableDirectory(seed() as any, { tenantId: T, meId: ME, permissions: new Set(['team.view_members']) })
    expect(dir.people.map((p) => p.name)).toEqual(['Bob', 'Grace'])
    expect(dir.people.find((p) => p.name === 'Bob')?.email).toBe('bob@example.com')
    expect(dir.teams.map((t) => t.name)).toEqual(['Finance', 'Legal'])
    expect(dir.all_members).toBe(true)
  })

  it('without it: only the person and their own teams of this workspace', async () => {
    const dir = await assignableDirectory(seed() as any, { tenantId: T, meId: ME, permissions: new Set(['tasks.complete']) })
    expect(dir.people.map((p) => p.id)).toEqual([ME])
    expect(dir.teams.map((t) => t.name)).toEqual(['Finance'])
    expect(dir.all_members).toBe(false)
  })

  it('assignees_lookup and task_assign_targets apply it', async () => {
    const db = seed()
    const env = { emit: () => {}, toolCallId: 'c' }
    const lookup = assigneesLookupTool({ db: db as any, tenantId: T, meId: ME, permissions: new Set(['workflows.edit']) })
    const out = (await lookup.run({}, env)).result as any
    expect(out.people.map((p: any) => p.id)).toEqual([ME])
    expect(out.note).toMatch(/View members/)
    const targets = taskAssignTools({ ctx: svcFor(db, new Set(['tasks.complete'])) }).find((t) => t.name === 'task_assign_targets')!
    const t = (await targets.run({}, env)).result as any
    expect(t.people.map((p: any) => p.id)).toEqual([ME])
    expect(JSON.stringify(t)).not.toContain('bob@example.com')
    const full = (await taskAssignTools({ ctx: svcFor(db, new Set(['tasks.complete', 'team.view_members'])) }).find((x) => x.name === 'task_assign_targets')!.run({ query: 'bo' }, env)).result as any
    expect(full.people.map((p: any) => p.email)).toEqual(['bob@example.com'])
    // The chat hook passes the person's permissions on.
    const wrapped = withAssignmentTools([{ name: 'workflows_create', mode: 'write', requires: { anyOf: ['workflows.create'] }, description: '', parameters: {}, label: () => '', run: async () => ({ result: {} }) }], { db: db as any, tenantId: T, meId: ME, permissions: new Set(['workflows.create']) })
    const viaHook = (await wrapped.find((x) => x.name === 'assignees_lookup')!.run({ kind: 'people' }, env)).result as any
    expect(viaHook.people.map((p: any) => p.id)).toEqual([ME])
  })
})

describe('AGENT_TOOLS_USER_CLIENT: the Agent\'s own table reads on the person\'s RLS client (default off)', () => {
  it('off by default; on only for a signed-in session (never a background job)', async () => {
    const { agentReadDb, agentToolsUseUserClient } = await import('@/lib/assistants/tool-db')
    const service = { name: 'service' } as any
    const session = { name: 'session' } as any
    const sessionCtx = { ...sessionFor(session, VIEWER) }
    expect(agentToolsUseUserClient({})).toBe(false)
    expect(agentReadDb(sessionCtx, service, {})).toBe(service)
    expect(agentReadDb(sessionCtx, service, { AGENT_TOOLS_USER_CLIENT: '1' })).toBe(session)
    expect(agentReadDb(sessionCtx, service, { AGENT_TOOLS_USER_CLIENT: 'true' })).toBe(session)
    expect(agentReadDb({ ...sessionCtx, authKind: 'job', source: 'job' }, service, { AGENT_TOOLS_USER_CLIENT: '1' })).toBe(service)
    expect(agentReadDb(svcFor(session, VIEWER), service, { AGENT_TOOLS_USER_CLIENT: '1' })).toBe(service)
  })

  it('task_assign_targets reads people through the client it is given', async () => {
    const rls = seed({ user_memberships: [{ tenant_id: T, user_id: ME, is_active: true }] })
    const env = { emit: () => {}, toolCallId: 'c' }
    const tool = taskAssignTools({ ctx: svcFor(seed(), new Set(['tasks.complete', 'team.view_members'])), readDb: rls as any }).find((t) => t.name === 'task_assign_targets')!
    const out = (await tool.run({}, env)).result as any
    // The "RLS" client shows only the person's own membership: Bob is not listed.
    expect(out.people.map((p: any) => p.id)).toEqual([ME])
  })
})
