/**
 * Phase 3 without a database: the deterministic build report (read back and
 * checked on the saved version), the "Not live yet" tools behind their
 * cards and tickets, the engine's sandbox list, apps_plan's inactive
 * workflow warning, and build_plan carrying the report.
 */
import { describe, expect, it, vi } from 'vitest'
import { buildReport, renderBuildReport } from '@/lib/assistants/tools/build-report'
import { goLiveTools } from '@/lib/assistants/tools/go-live'
import { buildPlanTools } from '@/lib/assistants/tools/build-plan'
import { draftOnlyArgs } from '@/lib/assistants/tools/designer'
import { SANDBOX_RUN_TYPES } from '@/lib/workflow-engine'
import { inactiveWorkflowStarts } from '@/lib/services/app-spec'
import { STARTED_VIA_VALUES } from '@/lib/workflow-initiator'
import { fakeDb } from './helpers/integrity-fake-db'

/* eslint-disable @typescript-eslint/no-explicit-any */

process.env.WORKFLOW_SIGNING_SECRET ||= 'test-signing-secret-for-agent-build-report-0123456789'

const WF = '11111111-1111-4111-8111-111111111111'
const FORM = '22222222-2222-4222-8222-222222222222'
const TEAM = '33333333-3333-4333-8333-333333333333'

const formFields = [{ key: 'title', label: 'Title', type: 'text' }, { key: 'amount', label: 'Amount', type: 'currency' }]
const reader = (over: Record<string, any> = {}) => async (name: string) => over[name] ?? ({
  forms_get: { form: { id: FORM, name: 'Expense claim', fields: formFields, layout: null, available_in_menu: true } },
  workflows_get: { workflow: { id: WF, name: 'Expense approval', is_active: false } },
  workflows_validate: { valid: true, node_errors: [], warnings: [{ node_id: 'ap', node_label: 'Manager approval', kind: 'assigned_for_testing', severity: 'info', message: 'assigned for testing' }] },
  agents_get: { agent: { id: 'a1', name: 'Triage', is_active: false } },
} as any)[name]

describe('build report', () => {
  const items = [
    { key: 'form', kind: 'form', id: FORM, name: 'Expense claim', href: '/forms/x' },
    { key: 'flow', kind: 'workflow', id: WF, name: 'Expense approval', href: `/automations/${WF}` },
    { key: 'agent', kind: 'agent', id: 'a1', name: 'Triage', href: '/agents/a1' },
  ]
  const passing = async () => ({ run_id: 'r1', status: 'completed', steps: [{ id: 'ap', label: 'Manager approval', type: 'user_task', status: 'success' }, { id: 'ok', label: 'Record approval', type: 'update_data_table', status: 'success', simulated: true }], path: [{ step: 'Manager approval', outcome: 'Approve' }], errors: [], warnings: [], simulated: ['Record approval'], not_reached: ['Record decline'], variables: {} })

  it('a clean build: nothing needs attention; tests passed; the Not live yet checklist says what is left', async () => {
    const r = await buildReport(items, { read: reader(), testRun: passing, trySubmit: async () => ({ valid: true }), formGrants: async () => 0 }, { form: { fields: formFields } })
    expect(r.attention).toEqual([])
    expect(r.tests.map((t) => t.status)).toEqual(['passed', 'passed'])
    expect(r.tests[1].summary).toMatch(/sandbox — nothing sent or written.*Manager approval → Approve.*simulated: Record approval/)
    expect(r.not_live.map((n) => n.what)).toEqual([
      'nobody has been given access: it is in no one\'s Forms menu',
      '“Manager approval” is assigned to you for testing',
      'an inactive draft: nothing starts it yet',
      'the agent is off: Run agent steps that use it fail',
    ])
    const text = renderBuildReport(r)
    expect(text).toMatch(/What I built:\n- Form: Expense claim/)
    expect(text).toMatch(/What needs your attention: nothing — every check passed/)
    expect(text).toMatch(/Not live yet:\n- \[ \] Expense claim/)
  })
  it('what was sent but not stored, refused sample submissions, warnings and failed tests need attention', async () => {
    const read = reader({
      workflows_validate: { valid: false, node_errors: [], warnings: [{ node_id: 'ap', node_label: 'Manager approval', kind: 'flow', severity: 'warning', message: 'outcome "Decline" has no edge', suggestion: undefined }] },
    })
    const failing = async () => ({ ...(await passing()), errors: ['Record approval: Insert failed'] })
    const r = await buildReport(items.slice(0, 2), { read, testRun: failing as any, trySubmit: async () => ({ valid: false, message: 'Some fields need attention', field_errors: { amount: 'Required' } }) }, {
      form: { fields: [...formFields, { key: 'notes', label: 'Notes', type: 'text' }], layout: { rules: [{ id: 'r1', event: 'button_click', target: 'add', then: [{ type: 'set_values', assign: { title: 'x' } }] }] } },
    })
    const text = r.attention.map((a) => `${a.item}: ${a.issue}`).join('\n')
    expect(text).toMatch(/1 field was not saved: notes/)
    expect(text).toMatch(/1 of 1 rules were not saved/)
    expect(text).toMatch(/sample submission is refused.*amount: Required/)
    expect(text).toMatch(/outcome "Decline" has no edge/)
    expect(text).toMatch(/test run: Record approval: Insert failed/)
  })
  it('a workflow with a blocking problem is not test-run', async () => {
    const testRun = vi.fn(passing)
    await buildReport([items[1]], { read: reader({ workflows_validate: { warnings: [{ node_label: 'X', kind: 'reference', severity: 'error', message: 'missing table' }] } }), testRun: testRun as any })
    expect(testRun).not.toHaveBeenCalled()
  })
})

describe('Not live yet tools', () => {
  const svc: any = { tenantId: 't', actorId: 'u1', supabase: {}, permissions: null }
  const perms = new Set(['workflows.activate', 'workflows.view', 'workflows.edit', 'team.change_roles', 'agents.edit', 'agents.view', 'forms.view'])
  const def = { name: 'Expense approval', trigger_type: 'form_submitted', nodes: [{ id: 't' }], edges: [] }
  function calls(validate: any = { node_errors: [], warnings: [] }) {
    const log: Array<{ name: string; args: any }> = []
    let nodes = def.nodes
    const call = vi.fn(async (name: string, args: any) => {
      log.push({ name, args })
      if (name === 'workflows_get_definition') return { definition: { ...def, nodes } }
      if (name === 'workflows_validate') return validate
      if (name === 'workflows_publish') return { published: true, version: 1 }
      if (name === 'forms_get') return { form: { id: FORM, name: 'Expense claim', available_in_menu: true } }
      if (name === 'teams_get') return { id: TEAM, name: 'Finance' }
      if (name === 'object_permissions_set') return { permission: { id: 'p1' } }
      return {}
    })
    return { call, log, change: () => { nodes = [{ id: 't' }, { id: 'new' }] } }
  }
  const tool = (c: ReturnType<typeof calls>, name: string) => goLiveTools({ call: c.call, permissions: perms, svc }).find((t) => t.name === name)!

  it('workflows_publish: refused before the card while a problem blocks it', async () => {
    const c = calls({ node_errors: [], warnings: [{ node_label: 'Start', kind: 'placeholder', severity: 'error', message: 'form_id is the placeholder "<form id>"' }] })
    await expect(tool(c, 'workflows_publish').confirm!({ workflow_id: WF }, { toolCallId: 'p1' })).rejects.toThrow(/can't be published until[\s\S]*placeholder/)
  })
  it('workflows_publish: the card names the trigger; the ticket binds it to the draft it showed', async () => {
    const c = calls()
    const t = tool(c, 'workflows_publish')
    const card = await t.confirm!({ workflow_id: WF }, { toolCallId: 'p1' })
    expect(card.lines.join('\n')).toMatch(/every time its form is submitted/)
    const events: any[] = []
    const ok = await t.run({ workflow_id: WF }, { emit: (e) => events.push(e), toolCallId: 'p1', ticket: card.ticket })
    expect(ok.ok).not.toBe(false)
    expect(c.log.some((l) => l.name === 'workflows_publish')).toBe(true)
    expect(events[0]).toMatchObject({ type: 'changed', kind: 'workflow_published' })
    // The draft changed after the card: refused, nothing published.
    const c2 = calls()
    const t2 = tool(c2, 'workflows_publish')
    const card2 = await t2.confirm!({ workflow_id: WF }, { toolCallId: 'p2' })
    c2.change()
    const refused = await t2.run({ workflow_id: WF }, { emit: () => undefined, toolCallId: 'p2', ticket: card2.ticket })
    expect(refused.ok).toBe(false)
    expect(c2.log.some((l) => l.name === 'workflows_publish')).toBe(false)
  })
  it('forms_access_grant: the card lists who gets access; run gives View + Submit', async () => {
    const c = calls()
    const t = tool(c, 'forms_access_grant')
    const args = { form_id: FORM, grantees: [{ type: 'team', id: TEAM }] }
    const card = await t.confirm!(args, { toolCallId: 'g1' })
    expect(card.lines[0]).toBe('Can open and submit it: Team Finance')
    await t.run(args, { emit: () => undefined, toolCallId: 'g1', ticket: card.ticket })
    expect(c.log.find((l) => l.name === 'object_permissions_set')!.args).toEqual({ object_type: 'form', object_id: FORM, team_id: TEAM, can_view: true, can_execute: true })
  })
  it('tools follow the person\'s permissions', () => {
    const names = goLiveTools({ call: vi.fn(), permissions: new Set(['workflows.view', 'workflows.edit']), svc }).map((t) => t.name)
    expect(names).not.toContain('workflows_publish')
    expect(names).not.toContain('forms_access_grant')
    expect(names).toContain('workflows_test_run')
    expect(goLiveTools({ call: vi.fn(), permissions: perms }).map((t) => t.name)).toEqual([]) // no service context: nothing offered
  })
})

describe('sandbox and liveness', () => {
  it('the engine runs only logic, reads, decisions and User Task prompts for real in an Agent test run', () => {
    for (const t of ['condition', 'decision_table', 'user_task', 'set_variable']) expect(SANDBOX_RUN_TYPES.has(t)).toBe(true)
    for (const t of ['send_email', 'http_request', 'update_data_table', 'run_agent', 'call_sub_workflow', 'call_reference', 'delay', 'add_user_to_role', 'custom_activity']) expect(SANDBOX_RUN_TYPES.has(t)).toBe(false)
    expect(STARTED_VIA_VALUES).toContain('agent_test')
  })
  it('apps_plan: a button that starts an inactive workflow is flagged', async () => {
    const db = fakeDb({ workflows: [{ id: WF, tenant_id: 't', name: 'Expense approval', is_active: false }] })
    const doc: any = { pages: [{ slug: 'home', title: 'Home', layout: { widgets: [], rules: [{ id: 'r1', name: 'New claim', when: { type: 'button_clicked' }, then: [{ type: 'start_workflow', workflow_id: WF }] }] } }] }
    const warnings = await inactiveWorkflowStarts(db as any, 't', doc)
    expect(warnings.join('\n')).toMatch(/starts the workflow “Expense approval”, which is not active/)
  })
  it('build_plan carries the build report and emits it for the panel', async () => {
    const report = vi.fn(async () => ({ built: [{ kind: 'Form', name: 'Expense claim', href: null }], attention: [], not_live: [], tests: [] }))
    const call = vi.fn(async (tool: string, args: any) => tool === 'forms_create' ? { form: { id: FORM, name: args.name } } : {})
    const [plan] = buildPlanTools({ call, allowedTools: new Set(['forms_create']), draftOnly: draftOnlyArgs, report })
    const events: any[] = []
    const out: any = (await plan.run({ items: [{ key: 'f', kind: 'form', name: 'Expense claim', args: { fields: formFields } }] }, { emit: (e) => events.push(e), toolCallId: 'p1' })).result
    expect(out.report_text).toMatch(/What I built:/)
    expect(out.note).toMatch(/Relay report_text/)
    expect(events.find((e) => e.type === 'build_report')).toBeTruthy()
  })
})
