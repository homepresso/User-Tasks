/**
 * Object grants on the objects workflow steps and forms use
 * (lib/services/object-access.ts, lib/services/object-access-forms.ts):
 *
 *  - Engine steps act as the WORKFLOW: the publisher of the running version
 *    must have access to a restricted table / integration / agent; test runs
 *    check the person testing. Objects without grants behave as before.
 *  - Form reads the form authorises itself (task lookups, open access,
 *    anonymous read): the person if granted, else who vouches (workflow
 *    publisher / form author); anonymous visitors need a voucher.
 *  - The data.view path, designer previews, form-source binding and app rule
 *    actions use the person's own grant.
 *  - Grants or memberships of another workspace never count.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fakes */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const service = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/cron-auth', () => ({ createServiceClient: () => service.client }))
vi.mock('@/lib/process-queue', () => ({ kickQueueProcessor: vi.fn() }))

import { createFakeSupabase } from './helpers/fake-supabase'
import { __testing } from '@/lib/workflow-engine'
import { readClient, requireFormSourceAccess } from '@/lib/services/form-data-table'
import { requireDelegatedSourceAccess, requireOwnSourceAccess, sourceObject, taskVouchers, formAuthors } from '@/lib/services/object-access-forms'
import type { ServiceContext } from '@/lib/services/context'

process.env.WORKFLOW_SIGNING_SECRET ??= 'object-access-engine-forms-signing-secret-0123'

const T = '0a000000-0000-4000-8000-000000000001'
const OTHER_T = '0a000000-0000-4000-8000-000000000002'
const PUBLISHER = '0b000000-0000-4000-8000-000000000001'
const OUTSIDER = '0b000000-0000-4000-8000-000000000002'
const TESTER = '0b000000-0000-4000-8000-000000000003'
const TBL = '0c000000-0000-4000-8000-000000000001'
const OPEN_TBL = '0c000000-0000-4000-8000-000000000002'
const INTEG = '0d000000-0000-4000-8000-000000000001'
const REF = '0d000000-0000-4000-8000-000000000002'
const AGENT = '0e000000-0000-4000-8000-000000000001'
const ROLE = '0f000000-0000-4000-8000-000000000001'
const TEAM = '0f000000-0000-4000-8000-000000000002'
const FORM = '10000000-0000-4000-8000-000000000001'
const TASK = '10000000-0000-4000-8000-000000000002'
const VERSION = '10000000-0000-4000-8000-000000000003'

let runSeq = 0
const nextRun = () => `11000000-0000-4000-8000-${String(++runSeq).padStart(12, '0')}`

function grant(type: string, id: string, who: Record<string, string>, caps: Record<string, boolean> = {}) {
  return { tenant_id: T, object_type: type, object_id: id, user_id: null, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false, ...who, ...caps }
}

function base(extra: Record<string, any[]> = {}) {
  return {
    user_memberships: [PUBLISHER, OUTSIDER, TESTER].map((u) => ({ tenant_id: T, user_id: u, is_active: true })),
    user_roles: [], user_teams: [], teams: [],
    custom_tables: [{ id: TBL, tenant_id: T, name: 'Payroll', columns: [{ key: 'amount', label: 'Amount' }] }, { id: OPEN_TBL, tenant_id: T, name: 'Open', columns: [] }],
    custom_table_rows: [],
    integration_references: [{ id: REF, tenant_id: T, integration_id: INTEG, name: 'Lookup', inputs: [], request_config: {} }],
    forms: [{ id: FORM, tenant_id: T, created_by: OUTSIDER, updated_by: PUBLISHER }],
    tasks: [{ id: TASK, tenant_id: T, workflow_run_id: null, created_by: null }],
    workflow_versions: [{ id: VERSION, tenant_id: T, published_by: PUBLISHER }],
    object_permissions: [],
    ...extra,
  }
}

/* ── Engine steps ────────────────────────────────────────────────────── */

async function runStep(fake: ReturnType<typeof createFakeSupabase>, node: any, opts: { test?: boolean; testerId?: string } = {}) {
  const runId = nextRun()
  fake.tables.workflow_runs = [...(fake.tables.workflow_runs ?? []), { id: runId, tenant_id: T, started_by: OUTSIDER, started_via: opts.test ? 'test' : 'form', version_id: opts.test ? null : VERSION }]
  const ctx: any = {
    supabase: fake.client, tenantId: T, runId, workflowId: 'wf', variables: {}, isTest: Boolean(opts.test), testerId: opts.testerId ?? null,
    liveBindings: {}, nodeResults: {}, executedNodes: new Set<string>(), executionTrace: [], logs: [], onEvent: () => {},
  }
  try { await __testing.executeNode(node, [node], [], ctx) } catch (e) { return { status: 'thrown', error: String((e as Error)?.message ?? e) } }
  const r = ctx.nodeResults[node.id] ?? {}
  return { status: r.status, error: String(r.error ?? '') }
}

const insertNode = { id: 'ins', type: 'update_data_table', label: 'Add pay', position: { x: 0, y: 0 }, config: { table_id: TBL, operation: 'insert', column_values: { amount: '5' } } }
const listNode = { id: 'lst', type: 'update_data_table', label: 'List pay', position: { x: 0, y: 0 }, config: { table_id: TBL, operation: 'list' } }
const refNode = { id: 'ref', type: 'call_reference', label: 'Call', position: { x: 0, y: 0 }, config: { reference_id: REF } }
const agentNode = { id: 'agt', type: 'run_agent', label: 'Agent', position: { x: 0, y: 0 }, config: { agent_id: AGENT } }
const GRANT_REFUSAL = /restricted/

describe('engine steps act as the workflow (publisher; tests: the tester)', () => {
  beforeEach(() => { service.client = null })

  it('Update Data Table: publisher granted Edit → runs; View only → insert refused, list allowed; outsider-only grant → refused', async () => {
    const granted = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: PUBLISHER }, { can_edit: true })] }))
    expect(await runStep(granted, insertNode)).toMatchObject({ status: 'success' })

    const viewOnly = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: PUBLISHER })] }))
    const refused = await runStep(viewOnly, insertNode)
    expect(refused.status).not.toBe('success')
    expect(refused.error).toMatch(GRANT_REFUSAL)
    expect(viewOnly.tables.custom_table_rows).toHaveLength(0)
    expect((await runStep(viewOnly, listNode)).status).toBe('success')

    const outsider = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: OUTSIDER }, { can_edit: true })] }))
    const r = await runStep(outsider, insertNode)
    expect(r.error).toMatch(/person who published this workflow/)
    expect(outsider.tables.custom_table_rows).toHaveLength(0)
  })

  it('a grant to the publisher\'s role or team counts; one in another workspace does not', async () => {
    const viaRole = createFakeSupabase(base({ user_roles: [{ tenant_id: T, user_id: PUBLISHER, role_id: ROLE }], object_permissions: [grant('data_table', TBL, { role_id: ROLE }, { can_edit: true })] }))
    expect((await runStep(viaRole, insertNode)).status).toBe('success')
    const viaTeam = createFakeSupabase(base({ user_teams: [{ user_id: PUBLISHER, team_id: TEAM }], teams: [{ id: TEAM, tenant_id: T }], object_permissions: [grant('data_table', TBL, { team_id: TEAM }, { can_edit: true })] }))
    expect((await runStep(viaTeam, insertNode)).status).toBe('success')
    const foreignTeam = createFakeSupabase(base({
      user_teams: [{ user_id: PUBLISHER, team_id: TEAM }], teams: [{ id: TEAM, tenant_id: OTHER_T }],
      object_permissions: [grant('data_table', TBL, { team_id: TEAM }, { can_edit: true })],
    }))
    expect((await runStep(foreignTeam, insertNode)).error).toMatch(GRANT_REFUSAL)
  })

  it('test runs check the person testing, not the publisher', async () => {
    const fake = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: TESTER }, { can_edit: true })] }))
    expect((await runStep(fake, insertNode, { test: true, testerId: TESTER })).status).toBe('success')
    expect((await runStep(fake, insertNode, { test: true, testerId: OUTSIDER })).error).toMatch(/person testing/)
  })

  it('no grants on the table: unchanged (anyone\'s published workflow runs)', async () => {
    const fake = createFakeSupabase(base({ object_permissions: [grant('data_table', OPEN_TBL, { user_id: OUTSIDER })] }))
    expect((await runStep(fake, insertNode)).status).toBe('success')
  })

  it('Call Reference: Execute on the reference\'s integration', async () => {
    const denied = createFakeSupabase(base({ object_permissions: [grant('integration', INTEG, { user_id: PUBLISHER })] }))
    expect((await runStep(denied, refNode)).error).toMatch(GRANT_REFUSAL)
    const allowed = createFakeSupabase(base({ object_permissions: [grant('integration', INTEG, { user_id: PUBLISHER }, { can_execute: true })] }))
    expect((await runStep(allowed, refNode)).error).not.toMatch(GRANT_REFUSAL)
  })

  it('Run Agent: Execute on the agent', async () => {
    const denied = createFakeSupabase(base({ object_permissions: [grant('agent', AGENT, { user_id: OUTSIDER }, { can_execute: true })] }))
    expect((await runStep(denied, agentNode)).error).toMatch(GRANT_REFUSAL)
    const allowed = createFakeSupabase(base({ object_permissions: [grant('agent', AGENT, { user_id: PUBLISHER }, { can_execute: true })] }))
    // Past the grant check (the fake has no agent row, so it fails later for another reason).
    expect((await runStep(allowed, agentNode)).error).not.toMatch(GRANT_REFUSAL)
  })
})

/* ── Forms ───────────────────────────────────────────────────────────── */

function ctx(db: unknown, over: Partial<ServiceContext> = {}): ServiceContext {
  return { supabase: db, db, tenantId: T, actorId: OUTSIDER, permissions: new Set(['data.view', 'forms.submit', 'tasks.complete', 'integrations.view']), authKind: 'session', source: 'ui', ...over } as unknown as ServiceContext
}
const anon = (db: unknown) => ctx(db, { actorId: null, authKind: 'anonymous', source: 'anonymous', permissions: new Set(['forms.submit']), anonymous: { formId: FORM, ipHash: 'x', uploads: { enabled: false, maxBytes: 0, maxFiles: 0 } } } as any)

describe('form reads the form authorises (lookups, open access, anonymous read)', () => {
  const tableSrc = { source: 'table', table_id: TBL }

  it('the person granted → allowed; not granted but the author (forms.updated_by) granted → allowed; neither → refused', async () => {
    const own = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: OUTSIDER })] })).client
    await expect(requireDelegatedSourceAccess(ctx(own), own as any, tableSrc, () => formAuthors(own as any, T, FORM))).resolves.toBeUndefined()

    const author = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: PUBLISHER })] })).client
    await expect(requireDelegatedSourceAccess(ctx(author), author as any, tableSrc, () => formAuthors(author as any, T, FORM))).resolves.toBeUndefined()

    const neither = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: TESTER })] })).client
    await expect(requireDelegatedSourceAccess(ctx(neither), neither as any, tableSrc, () => formAuthors(neither as any, T, FORM))).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('anonymous visitors: only through the author', async () => {
    const author = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: PUBLISHER })] })).client
    await expect(requireDelegatedSourceAccess(anon(author), author as any, tableSrc, () => formAuthors(author as any, T, FORM))).resolves.toBeUndefined()
    const other = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: TESTER })] })).client
    await expect(requireDelegatedSourceAccess(anon(other), other as any, tableSrc, () => formAuthors(other as any, T, FORM))).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('task forms: the workflow publisher vouches', async () => {
    const run = nextRun()
    const fake = createFakeSupabase(base({
      tasks: [{ id: TASK, tenant_id: T, workflow_run_id: run, created_by: null }],
      workflow_runs: [{ id: run, tenant_id: T, version_id: VERSION, started_by: OUTSIDER }],
      object_permissions: [grant('integration', INTEG, { user_id: PUBLISHER }, { can_execute: true })],
    }))
    expect(await taskVouchers(fake.client as any, T, { id: TASK })).toEqual([PUBLISHER])
    await expect(requireDelegatedSourceAccess(ctx(fake.client), fake.client as any, { source: 'reference', reference_id: REF }, () => taskVouchers(fake.client as any, T, { id: TASK }))).resolves.toBeUndefined()
    // A task of another workspace names no voucher.
    expect(await taskVouchers(fake.client as any, OTHER_T, { id: TASK })).toEqual([])
  })

  it('a reference resolves to its integration from the database (another workspace\'s reference → nothing)', async () => {
    const db = createFakeSupabase(base()).client as any
    expect(await sourceObject(db, T, { source: 'reference', reference_id: REF })).toEqual({ type: 'integration', id: INTEG })
    expect(await sourceObject(db, OTHER_T, { source: 'reference', reference_id: REF })).toBeNull()
    expect(await sourceObject(db, T, { source: 'extension' })).toBeNull()
  })

  it('Data table field: open access and anonymous read go through the author; the data.view path needs the person\'s own grant', async () => {
    const fake = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: PUBLISHER })] }))
    service.client = fake.client
    const c = ctx(fake.client)
    await expect(requireFormSourceAccess(c, fake.client as any, { source: 'table', table_id: TBL, open_access: true }, { form_id: FORM }, false)).resolves.toBeUndefined()
    await expect(requireFormSourceAccess(anon(fake.client), fake.client as any, { source: 'table', table_id: TBL, anonymous_read: true }, { form_id: FORM }, false)).resolves.toBeUndefined()
    // data.view path: the person (OUTSIDER) has no grant → refused even though the author has one.
    await expect(readClient(c, { source: 'table', mode: 'display', columns: [], table_id: TBL } as any, false)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(readClient(ctx(fake.client, { actorId: PUBLISHER }), { source: 'table', mode: 'display', columns: [], table_id: TBL } as any, false)).resolves.toBeTruthy()
    // Designer preview: the designer's own grant.
    await expect(requireFormSourceAccess(c, fake.client as any, { source: 'table', table_id: TBL }, { preview_field: {} }, true)).rejects.toMatchObject({ code: 'forbidden' })
    // Owners / admins (Manage roles) always can.
    const admin = ctx(fake.client, { permissions: new Set(['data.view', 'team.change_roles']) })
    await expect(readClient(admin, { source: 'table', mode: 'display', columns: [], table_id: TBL } as any, false)).resolves.toBeTruthy()
  })

  it('no grants: unchanged for everyone, including anonymous visitors', async () => {
    const fake = createFakeSupabase(base())
    await expect(requireDelegatedSourceAccess(anon(fake.client), fake.client as any, { source: 'table', table_id: TBL }, async () => [])).resolves.toBeUndefined()
    await expect(readClient(ctx(fake.client), { source: 'table', mode: 'display', columns: [], table_id: TBL } as any, false)).resolves.toBeTruthy()
  })
})

describe('the person\'s own access (rule-action writes, app rules, source binding)', () => {
  it('writes need Edit; View only is refused; a grant in another workspace does not count', async () => {
    const view = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: OUTSIDER })] })).client
    await expect(requireOwnSourceAccess(ctx(view), view as any, { source: 'table', table_id: TBL })).resolves.toBeUndefined()
    await expect(requireOwnSourceAccess(ctx(view), view as any, { source: 'table', table_id: TBL }, true)).rejects.toMatchObject({ code: 'forbidden' })
    const edit = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: OUTSIDER }, { can_edit: true })] })).client
    await expect(requireOwnSourceAccess(ctx(edit), edit as any, { source: 'table', table_id: TBL }, true)).resolves.toBeUndefined()
    // The grant row sits in another workspace; this workspace's table also has a grant to someone else.
    const foreign = createFakeSupabase(base({ object_permissions: [{ ...grant('data_table', TBL, { user_id: OUTSIDER }, { can_edit: true }), tenant_id: OTHER_T }, grant('data_table', TBL, { user_id: TESTER })] })).client
    await expect(requireOwnSourceAccess(ctx(foreign), foreign as any, { source: 'table', table_id: TBL })).rejects.toMatchObject({ code: 'forbidden' })
  })
})

describe('app rule actions use the viewer\'s own grants', () => {
  it('table_create needs an Edit grant on a restricted table; a granted viewer passes the check', async () => {
    const mod = await import('@/lib/services/app-rule-actions')
    const { appRuleSchema } = await import('@/lib/apps/rules')
    const rule = appRuleSchema.parse({ id: 'r1', when: { type: 'row_click' }, then: [{ type: 'table_create', table_id: TBL, values: { amount: '5' } }] })
    Object.assign(mod.appActionDeps, {
      loadRule: async () => ({ db: {}, app: { id: 'app-1', name: 'Pay' }, page: null, role: 'contributor', viewer: { userId: OUTSIDER, teamIds: [], roleIds: [] }, rule }),
      facts: async () => ({ can: () => true, formGrants: new Set(), visibleReports: new Set(), exists: { form: new Set(), workflow: new Set(), data_table: new Set([TBL]), report: new Set(), reference: new Set() } }),
      rateLimit: async () => ({ ok: true }),
      cache: async () => null,
    })
    const perms = new Set(['data.view', 'data.manage_rows', 'apps.view'])
    const fake = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: PUBLISHER }, { can_edit: true })] }))
    const input = { rule_id: 'r1', path: 'then.0', values: {}, idempotency_key: 'key-12345' }
    await expect(mod.runAppRuleAction(ctx(fake.client, { permissions: perms }), 'app-1', input)).rejects.toMatchObject({ code: 'not_found' })
    // View only: seen but not writable.
    const view = createFakeSupabase(base({ object_permissions: [grant('data_table', TBL, { user_id: OUTSIDER })] }))
    await expect(mod.runAppRuleAction(ctx(view.client, { permissions: perms }), 'app-1', { ...input, idempotency_key: 'key-23456' })).rejects.toMatchObject({ code: 'forbidden' })
    expect(fake.tables.custom_table_rows).toHaveLength(0)
    expect(view.tables.custom_table_rows).toHaveLength(0)
  })
})
