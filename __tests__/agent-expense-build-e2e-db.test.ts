/**
 * End to end against a real database (DB_PROVIDER=postgres): the Agent
 * builds the expense claim app through build_plan with the REAL services —
 * MCP tools as the person, the form / table / workflow services, the
 * integrity check before the card, the build report read back from the
 * database, the sandboxed test run through the real engine. Only the model
 * is scripted (no provider is ever called).
 *
 * Asserts: one card, the build completes, the build report shows nothing
 * needing attention, the form's "Add expense" button got its rule and a
 * sample submission passes, the workflow's test run walks both paths with
 * the writes simulated (no rows, no tasks), and "Not live yet" lists the
 * inactive workflow and the form nobody can open yet.
 *
 * Runs only when EVENT_STREAM_DB_URL is set (a migrated throwaway database).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Client } from 'pg'

/* eslint-disable @typescript-eslint/no-explicit-any */

vi.mock('@/lib/process-queue', async (importOriginal) => ({ ...(await importOriginal<object>()), kickQueueProcessor: vi.fn() }))

import { getServiceDb } from '@/lib/providers/db'
import { expandPermissions } from '@/lib/permissions'
import { createMcpServer } from '@/lib/mcp/server'
import { fromMcpContext } from '@/lib/services/context'
import { runAssistantTurn } from '@/lib/assistants/engine'
import { designerTools, personMcpContext } from '@/lib/assistants/tools/designer'
import type { AssistantEvent } from '@/lib/assistants/types'
import { EXPENSE_CLAIM_FIELDS } from './fixtures/expense-claim-form'

let serviceClient: unknown
vi.mock('@/lib/cron-auth', async (orig) => ({ ...(await orig() as object), createServiceClient: () => serviceClient }))

const DB_URL = process.env.EVENT_STREAM_DB_URL
const TENANT = 'e7e00000-0000-4000-8000-00000000000a'
const BUILDER = 'e7e00000-0000-4000-8000-0000000000b1'

const conn = { provider: 'openai' as const, model: 'gpt-4.1', url: 'https://llm.test/v1/chat/completions', headers: {}, baseUrl: 'https://llm.test' }
function provider(...replies: Array<{ content?: string | null; tool_calls?: any[] }>) {
  let n = 0
  return vi.fn(async () => {
    const msg = replies[Math.min(n++, replies.length - 1)]
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: msg.content ?? null, tool_calls: msg.tool_calls }, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200 })
  }) as unknown as typeof fetch
}

/** The expense claim app: categories, claims, the claim form (List + Add button), the approval workflow. */
function expensePlan() {
  const ref = (f: any) => JSON.parse(JSON.stringify(f).replaceAll('00000000-0000-4000-8000-000000000001', '{{ref:categories.id}}'))
  const startFields = [
    { key: 'title', label: 'Claim title', type: 'text', required: true },
    { key: 'total', label: 'Total (USD)', type: 'currency', currency: 'USD', required: true },
    ...EXPENSE_CLAIM_FIELDS.map(ref),
  ]
  return {
    title: 'Expense claims',
    items: [
      { key: 'categories', kind: 'data_table', role: 'config', name: 'Expense categories', summary: 'name', args: { columns: [{ name: 'Name', key: 'name', type: 'text' }] } },
      { key: 'claims', kind: 'data_table', role: 'main', name: 'Expense claims', summary: 'title, total, status', args: { columns: [
        { name: 'Title', key: 'title', type: 'text' }, { name: 'Total', key: 'total', type: 'number' },
        { name: 'Status', key: 'status', type: 'select', options: ['Approved', 'Declined'] },
      ] } },
      { key: 'claim_form', kind: 'form', role: 'start', name: 'Expense claim', summary: 'title, total, lines', args: { fields: startFields, available_in_menu: true } },
      { key: 'flow', kind: 'workflow', role: 'process', name: 'Expense approval', summary: 'approve → record', args: {
        trigger_type: 'form_submitted',
        nodes: [
          { id: 't', type: 'form_submitted', label: 'Claim submitted', position: { x: 0, y: 0 }, config: { form_id: '{{ref:claim_form.id}}', form_name: 'Expense claim' } },
          { id: 'ap', type: 'user_task', label: 'Manager approval', position: { x: 0, y: 120 }, config: { task_title: 'Approve {{form.title}}', outcomes: ['Approve', 'Decline'], assignee_variable: '{{submitted_by}}' } },
          { id: 'ok', type: 'update_data_table', label: 'Record approval', position: { x: -150, y: 240 }, config: { table_id: '{{ref:claims.id}}', operation: 'insert', column_values: { title: '{{form.title}}', total: '{{form.total}}', status: 'Approved' } } },
          { id: 'no', type: 'update_data_table', label: 'Record decline', position: { x: 150, y: 240 }, config: { table_id: '{{ref:claims.id}}', operation: 'insert', column_values: { title: '{{form.title}}', total: '{{form.total}}', status: 'Declined' } } },
        ],
        edges: [{ id: 'e1', source: 't', target: 'ap' }, { id: 'e2', source: 'ap', target: 'ok', label: 'Approve' }, { id: 'e3', source: 'ap', target: 'no', label: 'Decline' }],
      } },
    ],
  }
}

describe.skipIf(!DB_URL)('the Agent builds the expense claim app (real services, scripted model)', () => {
  const db = new Client({ connectionString: DB_URL })
  const q = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows
  let tools: ReturnType<typeof designerTools>

  async function cleanup() {
    for (const t of ['tasks', 'workflow_logs', 'workflow_runs', 'workflow_versions', 'workflows', 'form_versions', 'forms', 'custom_table_rows', 'custom_tables', 'object_permissions', 'audit_log']) await db.query(`DELETE FROM public.${t} WHERE tenant_id = $1`, [TENANT]).catch(() => undefined)
    const personal = (await q('SELECT tenant_id FROM public.users WHERE id = $1', [BUILDER]).catch(() => [])).map((r: any) => r.tenant_id)
    await db.query('DELETE FROM auth.users WHERE id = $1', [BUILDER]).catch(() => undefined)
    await db.query('DELETE FROM public.tenants WHERE id = ANY($1::uuid[])', [[TENANT, ...personal.filter((t: string | null) => t && t !== TENANT)]]).catch(() => undefined)
  }

  beforeAll(async () => {
    await db.connect()
    await cleanup()
    await q(`INSERT INTO public.tenants (id, name, slug) VALUES ($1, 'Expense e2e', 'expense-e2e-test')`, [TENANT])
    await q(`INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, 'builder.e2e@example.test', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`, [BUILDER])
    await q(`INSERT INTO public.user_memberships (user_id, tenant_id, role) VALUES ($1, $2, 'admin') ON CONFLICT (user_id, tenant_id) DO NOTHING`, [BUILDER, TENANT])
    await q('UPDATE public.users SET current_tenant_id = $2, display_name = $3 WHERE id = $1', [BUILDER, TENANT, 'Bea Builder'])
    serviceClient = getServiceDb()
    const permissions = new Set(expandPermissions(['workflows.view', 'workflows.create', 'workflows.edit', 'forms.view', 'forms.edit', 'forms.submit', 'data.view', 'data.create', 'data.edit_schema', 'data.manage_rows']))
    const mcpCtx = personMcpContext({ tenantId: TENANT, userId: BUILDER, permissions, serviceDb: serviceClient })
    tools = designerTools({ server: createMcpServer(mcpCtx), permissions, allTools: true, svc: fromMcpContext(mcpCtx) })
  }, 60_000)
  afterAll(async () => { await cleanup(); await db.end() })

  it('one card; Build all; a clean build report; the button and both paths work', async () => {
    const plan = expensePlan()
    const events: AssistantEvent[] = []
    const r = await runAssistantTurn({ connection: conn, instructions: 'I', context: null, history: [{ role: 'user', content: 'Build an expense claim app with manager approval' }], tools, onEvent: (e) => events.push(e), fetchImpl: provider({ content: null, tool_calls: [{ id: 'b1', type: 'function', function: { name: 'build_plan', arguments: JSON.stringify(plan) } }] }) })
    const card = (events.find((e) => e.type === 'confirm') as any)?.card
    expect(card, JSON.stringify(events.filter((e) => e.type !== 'delta')).slice(0, 3000)).toBeTruthy()
    expect(r.status).toBe('awaiting_confirmation')
    expect(card.confirm_label).toBe('Build all')
    expect(card.warnings).toEqual([])

    const built: any[] = []
    const out: any = (await tools.find((t) => t.name === 'build_plan')!.run(plan, { emit: (e) => built.push(e), toolCallId: 'b1' })).result
    expect(out.status, JSON.stringify(out).slice(0, 2000)).toBe('completed')
    expect(out.report.attention, out.report_text).toEqual([])
    // The categories table is new and empty: no fair sample yet (a made-up category is refused) — said so, not an issue.
    expect(out.report.tests.map((t: any) => `${t.item}: ${t.status}`)).toEqual(['Expense claim: skipped', 'Expense approval: skipped'])
    const notLive = out.report.not_live.map((n: any) => `${n.item}: ${n.what}`)
    expect(notLive).toContain('Expense approval: an inactive draft: nothing starts it yet')
    expect(notLive.some((l: string) => l.startsWith('Expense categories: has no rows yet'))).toBe(true)
    expect(built.some((e) => e.type === 'build_report')).toBe(true)

    // The Add expense button got its rule (auto-wired by the form service).
    const formId = out.created.find((c: any) => c.key === 'claim_form').id
    const [{ layout }] = await q('SELECT layout FROM public.forms WHERE id = $1', [formId])
    const addRule = (layout.rules as any[]).find((r) => r.event === 'button_click' && r.target === 'add_item')
    expect(JSON.stringify(layout.rules)).toMatch(/add_list_row/)
    expect(addRule && JSON.stringify(addRule.then), JSON.stringify(layout.rules)).toMatch(/"type":"add_list_row".*"list_field":"lines"|"list_field":"lines".*"type":"add_list_row"/)

    // With a category in place: a sample submission passes, and both paths run (writes simulated, nothing written, no task).
    const categoriesId = out.created.find((c: any) => c.key === 'categories').id
    await q(`INSERT INTO public.custom_table_rows (table_id, tenant_id, data) VALUES ($1, $2, '{"name":"Travel"}'::jsonb)`, [categoriesId, TENANT])
    const submission: any = (await tools.find((t) => t.name === 'forms_test_submission')!.run({ form_id: formId }, { emit: () => undefined, toolCallId: 's1' })).result
    expect(submission, JSON.stringify(submission)).toMatchObject({ valid: true })
    const flowId = out.created.find((c: any) => c.key === 'flow').id
    const approve: any = (await tools.find((t) => t.name === 'workflows_test_run')!.run({ workflow_id: flowId }, { emit: () => undefined, toolCallId: 't1' })).result
    expect(approve.errors, JSON.stringify(approve)).toEqual([])
    expect(approve.path).toEqual([{ step: 'Manager approval', outcome: 'Approve' }])
    expect(approve.simulated).toEqual(['Record approval'])
    const decline: any = (await tools.find((t) => t.name === 'workflows_test_run')!.run({ workflow_id: flowId, outcomes: { 'Manager approval': 'Decline' } }, { emit: () => undefined, toolCallId: 't2' })).result
    expect(decline.errors, JSON.stringify(decline)).toEqual([])
    expect(decline.path).toEqual([{ step: 'Manager approval', outcome: 'Decline' }])
    expect(decline.simulated).toEqual(['Record decline'])
    expect(decline.not_reached).toContain('Record approval')
    expect(await q('SELECT count(*)::int AS n FROM public.custom_table_rows WHERE tenant_id = $1 AND table_id <> $2', [TENANT, categoriesId])).toEqual([{ n: 0 }])
    expect(await q('SELECT count(*)::int AS n FROM public.tasks WHERE tenant_id = $1', [TENANT])).toEqual([{ n: 0 }])
  }, 120_000)

  it('regression: a "Decline" with no edge never reaches a clean card; a text field into the number column is flagged', async () => {
    const plan = expensePlan()
    const flow: any = plan.items[3]
    flow.args.edges = flow.args.edges.filter((e: any) => e.label !== 'Decline')
    flow.args.nodes[2].config.column_values.total = '{{form.title}}'
    const err = await tools.find((t) => t.name === 'build_plan')!.confirm!({ ...plan, title: 'Expense claims 2' }).catch((e: Error) => e.message)
    expect(err).toMatch(/outcome "Decline" has no edge/)
    expect(err).toMatch(/"Claim title" is a text field but "Total" in "Expense claims" is a number column/)
  })
})
