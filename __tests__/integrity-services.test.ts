/**
 * The integrity checker on the service paths: the catalog loader behind
 * every caller's `warnings` (REST, MCP create / update / validate, publish,
 * the Agent through workflows_validate), form data references, where-used
 * for removed columns / fields, and the confirmation card's removal lines.
 */
import { describe, expect, it } from 'vitest'
import { fakeDb } from './helpers/integrity-fake-db'
import { loadIntegrityCatalog, workflowWiringWarnings } from '@/lib/services/workflow-wiring'
import { formReferenceProblems } from '@/lib/services/form-integrity'
import { formFieldDependents, tableColumnDependents } from '@/lib/services/dependents'
import { layoutReplacement, removalChecks } from '@/lib/assistants/tools/removal-checks'

/* eslint-disable @typescript-eslint/no-explicit-any */

const T = 'tenant-1'
const FORM = '11111111-1111-4111-8111-111111111111'
const TABLE = '22222222-2222-4222-8222-222222222222'
const USER = '44444444-4444-4444-8444-444444444444'
const GHOST = '99999999-9999-4999-8999-999999999999'
const PLAN_TABLE = '00000000-0000-4000-8000-000000000001'

const db = () => fakeDb({
  forms: [{ id: FORM, tenant_id: T, name: 'Expense claim', version: 1, fields: [{ key: 'title', type: 'text', label: 'Title' }, { key: 'amount', type: 'currency', label: 'Amount' }], layout: null }],
  custom_tables: [{ id: TABLE, tenant_id: T, name: 'Claims', columns: [{ key: 'title', type: 'text' }, { key: 'amount', type: 'number' }] }],
  user_memberships: [{ user_id: USER, tenant_id: T, is_active: true, manager_user_id: null }],
  workflows: [{
    id: 'w1', tenant_id: T, name: 'Expense approval', trigger_type: 'form_submitted', trigger_config: {},
    nodes: [
      { id: 't', type: 'form_submitted', label: 'Submitted', config: { form_id: FORM } },
      { id: 'ins', type: 'update_data_table', label: 'Record claim', config: { table_id: TABLE, operation: 'insert', column_values: { amount: '{{form.amount}}', title: '{{form.title}}' } } },
    ],
  }],
  reports: [{ id: 'r1', tenant_id: T, name: 'Claims by month', config: { data_source: `custom_table_${TABLE}`, columns: ['data_amount'] } }],
})

const workflow = {
  trigger_type: 'form_submitted',
  nodes: [
    { id: 't', type: 'form_submitted', label: 'Submitted', config: { form_id: FORM } },
    { id: 'ins', type: 'update_data_table', label: 'Record claim', config: { table_id: TABLE, operation: 'insert', column_values: { amount: '{{form.title}}', descr: '{{form.titel}}' } } },
    { id: 'ap', type: 'user_task', label: 'Approve', config: { task_title: 'x', outcomes: ['Approve', 'Decline'], assignee_id: GHOST } },
    { id: 'ok', type: 'send_email', label: 'Approved', config: { to: 'a@example.com', subject: 'ok', body: 'ok' } },
  ],
  edges: [{ source: 't', target: 'ins' }, { source: 'ins', target: 'ap' }, { source: 'ap', target: 'ok', label: 'Approve' }],
}

describe('service warnings (every caller)', () => {
  it('flow, unknown column, type, typo in {{form.x}} and an assignee who is not a member — from the real catalog', async () => {
    const w = await workflowWiringWarnings(db(), T, workflow)
    const text = w.map((x) => `${x.severity ?? 'warning'} ${x.kind}: ${x.message}`).join('\n')
    expect(text).toMatch(/flow: outcome "Decline" has no edge/)
    expect(text).toMatch(/column: column_values writes "descr"/)
    expect(text).toMatch(/type: "Title" is a text field but "amount"/)
    expect(text).toMatch(/titel/)
    expect(text).toMatch(/error assignee: .*not a member/)
  })
  it('planned items stand in for what a build has not created yet', async () => {
    const nodes = [workflow.nodes[0], { id: 'ins', type: 'update_data_table', label: 'Insert', config: { table_id: PLAN_TABLE, operation: 'insert', column_values: { nope: '1' } } }]
    const catalog = await loadIntegrityCatalog(db(), T, { nodes, triggerType: 'form_submitted' }, { tables: [{ id: PLAN_TABLE, name: 'Lines', columns: [{ key: 'description', name: 'Description' }] }] })
    expect(catalog.planned?.has(PLAN_TABLE)).toBe(true)
    const w = await workflowWiringWarnings(db(), T, { nodes, edges: [{ source: 't', target: 'ins' }], trigger_type: 'form_submitted' }, { planned: { tables: [{ id: PLAN_TABLE, name: 'Lines', columns: [{ key: 'description' }] }] } })
    expect(w.map((x) => x.message).join('\n')).toMatch(/"nope", which "Lines" does not have/)
    expect(w.some((x) => /does not exist/.test(x.message))).toBe(false)
  })
  it('a failed read leaves that kind unchecked (nothing is reported missing)', async () => {
    const broken = { from: (t: string) => (t === 'custom_tables' ? { select: () => ({ eq: () => ({ in: async () => ({ data: null, error: { message: 'boom' } }) }) }) } : db().from(t)) }
    const w = await workflowWiringWarnings(broken, T, { ...workflow, nodes: [workflow.nodes[0], { id: 'ins', type: 'update_data_table', label: 'X', config: { table_id: GHOST, operation: 'insert', column_values: { a: '1' } } }], edges: [{ source: 't', target: 'ins' }] })
    expect(w.some((x) => /does not exist/.test(x.message))).toBe(false)
  })
})

describe('forms: data references', () => {
  it('a new lookup on a missing table is refused; columns it lacks are warnings; {{ref:…}} is refused', async () => {
    const r = await formReferenceProblems(db(), T, { fields: [
      { key: 'cat', type: 'lookup', label: 'Category', lookup: { source: 'table', table_id: GHOST, display_columns: ['name'] } },
      { key: 'claim', type: 'lookup', label: 'Claim', lookup: { source: 'table', table_id: TABLE, display_columns: ['titl'], search_columns: ['title'] } },
      { key: 'other', type: 'lookup', label: 'Other', lookup: { source: 'table', table_id: '{{ref:categories.id}}' } },
    ] }, null)
    expect(r.errors.join('\n')).toMatch(/reads data table 9999.*not in this workspace/)
    expect(r.errors.join('\n')).toMatch(/\{\{ref:…\}\} is only filled in inside build_plan/)
    expect(r.warnings.join('\n')).toMatch(/"Claims" has no column "titl"/)
  })
  it('an unchanged lookup on a since-deleted table is only a warning (the edit still saves)', async () => {
    const fields = [{ key: 'cat', type: 'lookup', label: 'Category', lookup: { source: 'table', table_id: GHOST, display_columns: ['name'] } }]
    const r = await formReferenceProblems(db(), T, { fields }, { fields })
    expect(r.errors).toEqual([])
    expect(r.warnings[0]).toMatch(/deleted/)
  })
})

describe('where-used before a removal', () => {
  it('table columns: workflows that write them and reports that show them', async () => {
    const deps = await tableColumnDependents(db(), T, TABLE, ['amount'])
    expect(deps.map((d) => `${d.kind}:${d.name}:${d.uses.join(',')}`).sort()).toEqual(['report:Claims by month:amount', 'workflow:Expense approval:amount'])
  })
  it('form fields: workflows that read {{form.<key>}}', async () => {
    const deps = await formFieldDependents(db(), T, FORM, ['amount', 'unused'])
    expect(deps).toEqual([expect.objectContaining({ kind: 'workflow', name: 'Expense approval', where: 'Record claim', uses: ['amount'] })])
  })
  it('the card says a layout is replaced whole and which rules it drops', () => {
    const r = layoutReplacement({ rules: [{ id: 'r1', name: 'Add line' }, { id: 'r2', name: 'Show notes' }], pages: [{ id: 'p1', title: 'One' }, { id: 'p2', title: 'Two' }] }, { rules: [{ id: 'r3', name: 'New rule' }] })
    expect(r.lines[0]).toMatch(/Replaces the whole layout \(rules 2 → 1, pages 2 → 0\)/)
    expect(r.warnings.join('\n')).toMatch(/drops 2 rules: “Add line”, “Show notes”/)
  })
  it('the card warns when a removed column / field is still used', async () => {
    const read = async (name: string, a: any) => name === 'data_tables_usages'
      ? { dependents: await tableColumnDependents(db(), T, a.table_id, a.columns) }
      : { field_usages: await formFieldDependents(db(), T, a.form_id, a.field_keys) }
    const cols = await removalChecks('data_tables_update_schema', { table_id: TABLE, columns: [{ name: 'Title', key: 'title', type: 'text' }] }, { columns: [{ key: 'title' }, { key: 'amount' }] }, read)
    expect(cols.warnings[0]).toMatch(/Removing column “amount” breaks.*workflow “Expense approval”.*report “Claims by month”/)
    const fields = await removalChecks('forms_update', { form_id: FORM, fields: [{ key: 'title' }] }, { fields: [{ key: 'title' }, { key: 'amount' }] }, read)
    expect(fields.warnings[0]).toMatch(/Removing field “amount” breaks.*Expense approval/)
  })
})
