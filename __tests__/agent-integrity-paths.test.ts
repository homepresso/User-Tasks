/**
 * The shared integrity checker on the Agent's paths and publish:
 *  - build_plan checks every workflow BEFORE the card through
 *    workflows_validate, with the plan's forms / tables standing in
 *    (`{{form.titel}}` is caught), blocking problems always come back,
 *    advisory ones get rounds while their count falls, then show on the card;
 *  - the build result keeps the service's warnings (ISSUE for errors);
 *  - the single workflows_create self-check: blocking never reaches a card;
 *  - publish refuses what cannot work.
 */
import { describe, expect, it, vi } from 'vitest'
import { buildPlanTools } from '@/lib/assistants/tools/build-plan'
import { designerTools, draftOnlyArgs, SELF_CHECK_PREFIX } from '@/lib/assistants/tools/designer'
import { workflowWiringWarnings } from '@/lib/services/workflow-wiring'
import { publishIntegrity } from '@/lib/services/workflows'
import { fakeDb } from './helpers/integrity-fake-db'

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'tenant-1'
const USER = '44444444-4444-4444-8444-444444444444'
const db = () => fakeDb({ user_memberships: [{ user_id: USER, tenant_id: T, is_active: true }] })

/** The plan's call: workflows_validate runs the real service check (planned items included); creates return ids. */
function planCall(extra: (tool: string, args: any) => any = () => undefined) {
  const calls: string[] = []
  let n = 0
  const call = vi.fn(async (tool: string, args: any) => {
    calls.push(tool)
    const special = extra(tool, args)
    if (special) return special
    if (tool === 'workflows_validate') {
      return { warnings: await workflowWiringWarnings(db(), T, { nodes: JSON.parse(args.nodes), edges: JSON.parse(args.edges), trigger_type: args.trigger_type }, { planned: args.planned ? JSON.parse(args.planned) : null }) }
    }
    n++
    return tool === 'forms_create' ? { form: { id: `00000000-0000-4000-8000-0000000000a${n}`, name: args.name } } : tool === 'workflows_create' ? { workflow: { id: `wf-${n}`, name: args.name } } : { created: true, table: { id: `00000000-0000-4000-8000-0000000000b${n}`, name: args.name } }
  })
  return { call, calls }
}

const form = { key: 'claim_form', kind: 'form', name: 'Expense claim', args: { fields: [{ key: 'title', label: 'Title', type: 'text', required: true }, { key: 'amount', label: 'Amount', type: 'currency', required: true }] } }
const table = { key: 'claims', kind: 'data_table', name: 'Claims', args: { columns: [{ name: 'Title', key: 'title', type: 'text' }, { name: 'Amount', key: 'amount', type: 'number' }, { name: 'Status', key: 'status', type: 'select', options: ['Submitted', 'Approved', 'Declined'] }] } }
const workflow = (over: { nodes?: any[]; edges?: any[] } = {}) => ({
  key: 'flow', kind: 'workflow', name: 'Expense approval', args: {
    trigger_type: 'form_submitted',
    nodes: over.nodes ?? [
      { id: 't', type: 'form_submitted', label: 'Claim submitted', config: { form_id: '{{ref:claim_form.id}}' } },
      { id: 'ap', type: 'user_task', label: 'Manager approval', config: { task_title: 'Approve {{form.title}}', outcomes: ['Approve', 'Decline'], assignee_id: USER } },
      { id: 'ok', type: 'update_data_table', label: 'Record approval', config: { table_id: '{{ref:claims.id}}', operation: 'insert', column_values: { title: '{{form.title}}', amount: '{{form.amount}}', status: 'Approved' } } },
      { id: 'no', type: 'update_data_table', label: 'Record decline', config: { table_id: '{{ref:claims.id}}', operation: 'insert', column_values: { title: '{{form.title}}', amount: '{{form.amount}}', status: 'Declined' } } },
    ],
    edges: over.edges ?? [{ source: 't', target: 'ap' }, { source: 'ap', target: 'ok', label: 'Approve' }, { source: 'ap', target: 'no', label: 'Decline' }],
  },
})
const ALL = new Set(['data_tables_create', 'forms_create', 'workflows_create'])

describe('build_plan: workflows checked before the card', () => {
  it('a clean plan reaches the card (workflows_validate was asked, nothing created)', async () => {
    const { call, calls } = planCall()
    const [plan] = buildPlanTools({ call, allowedTools: ALL, draftOnly: draftOnlyArgs })
    const card = await plan.confirm!({ title: 'Expenses', items: [form, table, workflow()] })
    expect(card.confirm_label).toBe('Build all')
    expect(calls).toEqual(['workflows_validate'])
  })
  it('a typo in {{form.x}} against the plan\'s own form, and a column the plan table lacks, come back before the card', async () => {
    const { call } = planCall()
    const [plan] = buildPlanTools({ call, allowedTools: ALL, draftOnly: draftOnlyArgs })
    const bad = workflow()
    bad.args.nodes[2] = { ...bad.args.nodes[2], config: { ...bad.args.nodes[2].config, column_values: { title: '{{form.titel}}', descr: 'x', status: 'Approved' } } }
    const err = await plan.confirm!({ title: 'Expenses', items: [form, table, bad] }).catch((e: Error) => e.message)
    expect(err).toMatch(/titel/)
    expect(err).toMatch(/"descr", which "Claims" does not have/)
  })
  it('regression: a "Decline" outcome with no edge comes back; unchanged, it is shown on the card after the round', async () => {
    const { call } = planCall()
    const [plan] = buildPlanTools({ call, allowedTools: ALL, draftOnly: draftOnlyArgs })
    const items = [form, table, workflow({ edges: [{ source: 't', target: 'ap' }, { source: 'ap', target: 'ok', label: 'Approve' }, { source: 'ap', target: 'no', label: 'Approve' }] })]
    await expect(plan.confirm!({ title: 'Expenses', items })).rejects.toThrow(/outcome "Decline" has no edge/)
    const card = await plan.confirm!({ title: 'Expenses', items })
    expect(card.warnings.join('\n')).toMatch(/outcome "Decline" has no edge/)
  })
  it('a blocking problem (no edges) never reaches the card', async () => {
    const { call } = planCall()
    const [plan] = buildPlanTools({ call, allowedTools: ALL, draftOnly: draftOnlyArgs })
    const items = [form, table, workflow({ edges: [] })]
    for (let i = 0; i < 4; i++) await expect(plan.confirm!({ title: 'Expenses', items })).rejects.toThrow(/BLOCKING — .*no edges/)
  })
  it('the build result keeps the service\'s warnings for what was saved (errors as ISSUE)', async () => {
    const { call } = planCall((tool) => tool === 'workflows_create' ? { workflow: { id: 'wf-x', name: 'Expense approval' }, warnings: [{ node_id: 'ap', node_label: 'Manager approval', kind: 'assignee', severity: 'error', message: 'the assignee is not a member' }] } : undefined)
    const [plan] = buildPlanTools({ call, allowedTools: ALL, draftOnly: draftOnlyArgs })
    const out: any = (await plan.run({ title: 'Expenses', items: [form, table, workflow()] }, { emit: () => undefined, toolCallId: 'p1' })).result
    expect(out.status).toBe('completed')
    expect(out.warnings).toContain('Expense approval: ISSUE — Manager approval: the assignee is not a member')
    expect(out.note).toMatch(/First fix every ISSUE/)
  })
})

describe('single workflow writes', () => {
  const server = (warnings: any[]) => ({
    getHandler: (name: string) => vi.fn(async () => ({ content: [{ type: 'text', text: JSON.stringify(name === 'workflows_validate' ? { valid: true, warnings } : { workflow: { id: 'w1', name: 'x' } }) }] })),
  })
  const args = { name: 'Expense approval', trigger_type: 'manual', nodes: [{ id: 't', type: 'manual', label: 'Start', config: {} }, { id: 'l', type: 'log', label: 'Log', config: { message: 'hi' } }], edges: [{ source: 't', target: 'l' }] }
  it('a blocking problem from workflows_validate never reaches a card', async () => {
    const tool = designerTools({ server: server([{ node_id: 'l', node_label: 'Log', kind: 'reference', severity: 'error', message: 'table_id: data table x does not exist' }]) as any, permissions: new Set(['workflows.view', 'workflows.create']), allTools: true }).find((t) => t.name === 'workflows_create')!
    for (let i = 0; i < 3; i++) await expect(tool.confirm!(args)).rejects.toThrow(new RegExp(`${SELF_CHECK_PREFIX}.*BLOCKING`, 's'))
  })
  it('advisory warnings: a round, then the card shows them', async () => {
    const tool = designerTools({ server: server([{ node_id: 'l', node_label: 'Log', kind: 'flow', severity: 'warning', message: 'outcome "Decline" has no edge' }]) as any, permissions: new Set(['workflows.view', 'workflows.create']), allTools: true }).find((t) => t.name === 'workflows_create')!
    await expect(tool.confirm!(args)).rejects.toThrow(/outcome "Decline" has no edge/)
    const card = await tool.confirm!(args)
    expect(card.warnings[0]).toMatch(/1 possible issue: Log: outcome "Decline" has no edge/)
  })
})

describe('publish', () => {
  it('refuses a placeholder id or a workflow with no edges; returns the advisory warnings', async () => {
    const ctx: any = { supabase: db(), tenantId: T, actorId: USER, permissions: null, authKind: 'api_key' }
    await expect(publishIntegrity(ctx, { trigger_type: 'form_submitted', nodes: [{ id: 't', type: 'form_submitted', label: 'Start', config: { form_id: '<form id>' } }, { id: 'l', type: 'log', label: 'Log', config: { message: 'x' } }], edges: [{ source: 't', target: 'l' }] }))
      .rejects.toMatchObject({ code: 'validation_error', message: expect.stringContaining('placeholder "<form id>"') })
    await expect(publishIntegrity(ctx, { trigger_type: 'manual', nodes: [{ id: 't', type: 'manual', label: 'Start', config: {} }, { id: 'l', type: 'log', label: 'Log', config: { message: 'x' } }], edges: [] }))
      .rejects.toMatchObject({ message: expect.stringContaining('no edges') })
    const ok = await publishIntegrity(ctx, { trigger_type: 'manual', nodes: [{ id: 't', type: 'manual', label: 'Start', config: {} }, { id: 'l', type: 'log', label: 'Log', config: { message: 'x' } }, { id: 'o', type: 'log', label: 'Orphan', config: { message: 'x' } }], edges: [{ source: 't', target: 'l' }] })
    expect(ok.map((w) => w.message).join('\n')).toMatch(/"Orphan" is not connected/)
  })
})
