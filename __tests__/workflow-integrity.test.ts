/**
 * The shared integrity checker (lib/workflow-integrity.ts): one regression
 * scenario per class. Each "before" assertion shows the old checker (the
 * wiring validator alone, which every path used) reporting nothing; the
 * "after" assertion shows the shared check catching it.
 */
import { describe, expect, it } from 'vitest'
import { validateWorkflowWiring } from '@/lib/workflow-wiring'
import { checkWorkflowIntegrity, collectWorkflowDependencyIds, integrityErrors, staleOutcomeEdge, workflowFlowWarnings, type IntegrityCatalog } from '@/lib/workflow-integrity'
import { outcomeMatchesLabel } from '@/lib/workflow-outcomes'

/* eslint-disable @typescript-eslint/no-explicit-any */

const FORM = '11111111-1111-4111-8111-111111111111'
const TABLE = '22222222-2222-4222-8222-222222222222'
const DT = '33333333-3333-4333-8333-333333333333'
const USER = '44444444-4444-4444-8444-444444444444'
const TEAM = '55555555-5555-4555-8555-555555555555'
const GHOST = '99999999-9999-4999-8999-999999999999'

const trigger = { id: 't', type: 'form_submitted', label: 'Claim submitted', config: { form_id: FORM, form_name: 'Expense claim' } }
const approval = (outcomes = ['Approve', 'Decline']) => ({ id: 'ap', type: 'user_task', label: 'Manager approval', config: { task_title: 'Approve {{form.title}}', outcomes, assignment_type: 'individual', assignee_id: USER } })
const email = (id: string, label: string) => ({ id, type: 'send_email', label, config: { to: '{{submitted_by_email}}', subject: label, body: 'x' } })
const insert = (columnValues: Record<string, string>) => ({ id: 'ins', type: 'update_data_table', label: 'Record claim', config: { table_id: TABLE, operation: 'insert', column_values: columnValues } })

function catalog(extra: Partial<IntegrityCatalog> = {}): IntegrityCatalog {
  return {
    checked: new Set(['form', 'data_table', 'decision_table', 'email_template', 'workflow', 'agent', 'reference', 'workflow_activity', 'retention_policy', 'team', 'user', 'role']),
    items: {
      form: new Map([[FORM, { name: 'Expense claim', fields: [{ key: 'title', type: 'text', label: 'Title' }, { key: 'amount', type: 'currency', label: 'Amount' }, { key: 'notes', type: 'text', label: 'Notes' }, { key: 'category', type: 'choice', label: 'Category', options: ['Travel', 'Meals', 'Other'] }] }]]),
      data_table: new Map([[TABLE, { name: 'Claims', columns: [{ key: 'title', type: 'text' }, { key: 'amount', type: 'number' }, { key: 'status', type: 'select', options: ['Submitted', 'Approved', 'Declined'] }, { key: 'category', type: 'select', options: ['Travel', 'Meals'] }] }]]),
      decision_table: new Map([[DT, { name: 'Approval level', inputs: [{ key: 'total' }], outputs: [{ key: 'approval_level' }] }]]),
      user: new Map([[USER, { name: 'Pat' }]]),
      team: new Map([[TEAM, { name: 'Finance', members: 0 }]]),
    },
    ...extra,
  }
}

const messages = (ws: Array<{ message: string }>) => ws.map((w) => w.message).join('\n')

describe('flow (regression: approval with a "Decline" outcome and no edge)', () => {
  const nodes = [trigger, approval(['Approve', 'Decline']), email('ok', 'Approved notice')]
  const edges = [{ source: 't', target: 'ap' }, { source: 'ap', target: 'ok', label: 'Approve' }]

  it('before: the wiring validator says nothing', () => {
    expect(validateWorkflowWiring({ nodes, edges }).filter((w) => w.kind !== 'assigned_for_testing')).toEqual([])
  })
  it('after: the shared check reports the outcome with no path', () => {
    const w = checkWorkflowIntegrity({ nodes, edges, triggerType: 'form_submitted' })
    expect(messages(w)).toMatch(/outcome "Decline" has no edge/)
    expect(w.find((x) => /Decline/.test(x.message))?.kind).toBe('flow')
  })
  it('an edge label that matches no outcome, with the closest outcome suggested', () => {
    const w = workflowFlowWarnings({ nodes: [trigger, approval(['Approve', 'Send back']), email('ok', 'A'), email('no', 'B')], edges: [{ source: 't', target: 'ap' }, { source: 'ap', target: 'ok', label: 'Approved' }, { source: 'ap', target: 'no', label: 'Rework' }] })
    expect(messages(w)).toMatch(/labelled "Rework" matches none of the outcomes/)
    expect(messages(w)).not.toMatch(/"Approved" matches none/) // "Approved" routes "Approve" (same word)
    expect(messages(w)).toMatch(/outcome "Send back" has no edge/)
  })
  it('no edges at all is blocking; unreachable steps, branches and loops are flagged', () => {
    expect(integrityErrors(workflowFlowWarnings({ nodes: [trigger, approval()], edges: [] }))[0].message).toMatch(/no edges/)
    const cond = { id: 'c', type: 'condition', label: 'Over limit?', config: { branches: [{ label: 'High', rules: [] }], has_else: true } }
    const loop = { id: 'l', type: 'loop', label: 'Each line', config: { items: '{{form.lines}}' } }
    const w = workflowFlowWarnings({
      nodes: [trigger, cond, loop, email('a', 'A'), email('b', 'B'), email('orphan', 'Orphan')],
      edges: [{ source: 't', target: 'c' }, { source: 'c', target: 'l', label: 'Large' }, { source: 'l', target: 'a', label: 'Next' }, { source: 'l', target: 'b', label: 'Done' }],
    })
    const text = messages(w)
    expect(text).toMatch(/labelled "Large" matches no branch/)
    expect(text).toMatch(/branch "High" has no path/)
    expect(text).toMatch(/neither "Each Item" nor "Done"/)
    expect(text).toMatch(/no "Each Item" edge/)
    expect(text).toMatch(/"Orphan" is not connected to the trigger/)
  })
  it('a correct approval flow is clean', () => {
    const w = workflowFlowWarnings({ nodes: [trigger, approval(), email('ok', 'A'), email('no', 'B')], edges: [{ source: 't', target: 'ap' }, { source: 'ap', target: 'ok', label: 'Approve' }, { source: 'ap', target: 'no', label: 'Decline' }] })
    expect(w).toEqual([])
  })
})

describe('run-time routing (the engine shares the matcher)', () => {
  it('never routes by position: "Decline" does not follow the second edge when its label is another outcome', () => {
    const edges = [{ label: 'Approved' }, { label: 'Rework' }]
    // Old fallback: outcomes[1] ("Decline") → edges[1] ("Rework"). Now: two outcomes lack an edge → nothing safe.
    expect(staleOutcomeEdge(['Approve', 'Decline', 'Send back'], edges, 'Decline')).toBeNull()
  })
  it('follows the one stale edge when exactly one outcome was renamed', () => {
    const edges = [{ label: 'Approve' }, { label: 'Reject' }]
    expect(staleOutcomeEdge(['Approve', 'Decline'], edges, 'Decline')).toEqual({ label: 'Reject' })
    expect(outcomeMatchesLabel('Declined', 'Decline')).toBe(true)
  })
})

describe('references (regression: an insert into a column that does not exist)', () => {
  const nodes = [trigger, insert({ title: '{{form.title}}', descr: '{{form.notes}}' })]
  const edges = [{ source: 't', target: 'ins' }]

  it('before: nothing', () => {
    expect(validateWorkflowWiring({ nodes, edges })).toEqual([])
  })
  it('after: the unknown column is reported with the table\'s columns', () => {
    const w = checkWorkflowIntegrity({ nodes, edges, triggerType: 'form_submitted', catalog: catalog() })
    expect(messages(w)).toMatch(/writes "descr", which "Claims" does not have/)
  })
  it('unknown ids, placeholders and {{ref:…}} outside a plan are blocking', () => {
    const w = checkWorkflowIntegrity({
      nodes: [
        { ...trigger, config: { form_id: '<form id>' } },
        { id: 'ins', type: 'update_data_table', label: 'Insert', config: { table_id: GHOST, operation: 'insert', column_values: { a: '1' } } },
        { id: 'dt', type: 'decision_table', label: 'Level', config: { decision_table_id: '{{ref:rules.id}}' } },
      ],
      edges: [{ source: 't', target: 'ins' }, { source: 'ins', target: 'dt' }],
      triggerType: 'form_submitted',
      catalog: catalog(),
    })
    const errors = integrityErrors(w).map((x) => x.message).join('\n')
    expect(errors).toMatch(/placeholder "<form id>"/)
    expect(errors).toMatch(/data table 9999.* does not exist/)
    expect(errors).toMatch(/\{\{ref:…\}\} is only filled in inside build_plan/)
  })
  it('a planned (not yet created) item is checked like a real one, never "missing"', () => {
    const planned = catalog({ planned: new Set([GHOST]) })
    planned.items.data_table!.set(GHOST, { name: 'Lines', columns: [{ key: 'description' }] })
    const w = checkWorkflowIntegrity({ nodes: [trigger, { id: 'ins', type: 'update_data_table', label: 'Insert', config: { table_id: GHOST, operation: 'insert', column_values: { descr: '{{form.notes}}' } } }], edges: [{ source: 't', target: 'ins' }], catalog: planned })
    expect(messages(w)).not.toMatch(/does not exist/)
    expect(messages(w)).toMatch(/"descr", which "Lines" does not have/)
  })
  it('decision tables: unmapped inputs; its outputs are variables, not "form fields"', () => {
    const w = checkWorkflowIntegrity({
      nodes: [trigger, { id: 'dt', type: 'decision_table', label: 'Level', config: { decision_table_id: DT, input_mappings: { totl: '{{form.amount}}' } } }, { id: 'e', type: 'send_email', label: 'Tell', config: { to: 'a@example.com', subject: 'Level {{approval_level}}', body: 'x' } }],
      edges: [{ source: 't', target: 'dt' }, { source: 'dt', target: 'e' }],
      catalog: catalog(),
    })
    const text = messages(w)
    expect(text).toMatch(/input_mappings names "totl"/)
    expect(text).toMatch(/decision input "total" is not mapped/)
    expect(text).not.toMatch(/approval_level/)
  })
  it('the dependency collector covers forms and email templates (shared with workflows_preflight)', () => {
    const refs = collectWorkflowDependencyIds([trigger, { id: 'e', type: 'send_email', config: { email_template_id: GHOST } }], 'form_submitted', {})
    expect([...refs.form.keys()]).toEqual([FORM])
    expect([...refs.email_template.keys()]).toEqual([GHOST])
  })
})

describe('types (regression: a form text field written to a number column)', () => {
  const nodes = [trigger, insert({ amount: '{{form.notes}}', status: 'Pending', category: '{{form.category}}' })]
  const edges = [{ source: 't', target: 'ins' }]
  it('before: nothing', () => {
    expect(validateWorkflowWiring({ nodes, edges })).toEqual([])
  })
  it('after: text → number, a literal that is not an option, choice options the column lacks', () => {
    const text = messages(checkWorkflowIntegrity({ nodes, edges, catalog: catalog() }))
    expect(text).toMatch(/"Notes" is a text field but "amount" in "Claims" is a number column/)
    expect(text).toMatch(/"Pending" is not one of the "status" column's options/)
    expect(text).toMatch(/"Category" offers "Other", which the "category" column's options/)
  })
  it('matching types are clean', () => {
    const text = messages(checkWorkflowIntegrity({ nodes: [trigger, insert({ amount: '{{form.amount}}', status: 'Submitted' })], edges, catalog: catalog() }))
    expect(text).not.toMatch(/column —|not one of/)
  })
})

describe('types (regression 2026-11-29: Map to data event put a Date & time field in a Date column and a text list in a Text column)', () => {
  const SUBS = '66666666-6666-4666-8666-666666666666'
  const FORM2 = '77777777-7777-4777-8777-777777777777'
  const trig = { id: 't', type: 'form_submitted', label: 'Submitted', config: { form_id: FORM2 } }
  const cat = (dateType: string, itemsType: string) => catalog({
    items: {
      ...catalog().items,
      form: new Map([[FORM2, { name: 'Untitled form', fields: [{ key: 'checkbox', type: 'boolean', label: 'Checkbox' }, { key: 'date_time', type: 'datetime', label: 'Date & time' }, { key: 'items', type: 'text_list', label: 'Items' }, { key: 'files', type: 'attachments', label: 'Files' }] }]]),
      data_table: new Map([[SUBS, { name: 'Untitled form submissions', columns: [{ key: 'checkbox', type: 'boolean' }, { key: 'date_time', type: dateType, name: 'Date & time' }, { key: 'items', type: itemsType, name: 'Items' }, { key: 'files', type: 'text', name: 'Files' }] }]]),
    },
  })
  const node = { id: 'ins', type: 'update_data_table', label: 'Save', config: { table_id: SUBS, operation: 'insert', column_values: { checkbox: '{{form.checkbox}}', date_time: '{{form.date_time}}', items: '{{form.items}}', files: '{{form.files}}' } } }
  it('the existing (wrongly typed) table is flagged without re-saving anything', () => {
    const text = messages(checkWorkflowIntegrity({ nodes: [trig, node], edges: [{ source: 't', target: 'ins' }], catalog: cat('date', 'text') }))
    expect(text).toMatch(/"Date & time" is a Date & time field mapped to the Date column "Date & time" in "Untitled form submissions": the column shows and filters by the day only/)
    expect(text).toMatch(/"Items" holds a list of values but "Items" in "Untitled form submissions" is a text column/)
    expect(text).toMatch(/"Files" holds files but "Files" in "Untitled form submissions" is a text column/)
  })
  it('the columns Map to data event now makes are clean', () => {
    const text = messages(checkWorkflowIntegrity({ nodes: [trig, { ...node, config: { ...node.config, column_values: { checkbox: '{{form.checkbox}}', date_time: '{{form.date_time}}', items: '{{form.items}}' } } }], edges: [{ source: 't', target: 'ins' }], catalog: cat('datetime', 'multiselect') }))
    expect(text).not.toMatch(/Date & time|Items/)
  })
})

describe('assignees', () => {
  it('a person who is not a member, an unknown team (blocking) and an empty team', () => {
    const w = checkWorkflowIntegrity({
      nodes: [trigger, { ...approval(), config: { ...approval().config, assignee_id: GHOST } }, { id: 'tm', type: 'user_task', label: 'Finance review', config: { task_title: 'x', outcomes: ['Done'], assignment_type: 'team', team_id: TEAM } }],
      edges: [{ source: 't', target: 'ap' }, { source: 'ap', target: 'tm', label: 'Approve' }],
      catalog: catalog(),
    })
    expect(integrityErrors(w).map((x) => x.message).join('\n')).toMatch(/not a member of this workspace/)
    expect(messages(w)).toMatch(/"Finance" has no members/)
  })
  it('manager assignment without reporting lines', () => {
    const node = { id: 'ap', type: 'user_task', label: 'Manager approval', config: { task_title: 'x', outcomes: ['Approve'], assignee_variable: '{{submitted_by_manager_id}}' } }
    const none = checkWorkflowIntegrity({ nodes: [trigger, node], edges: [{ source: 't', target: 'ap' }], catalog: catalog({ people: { members: 12, without_manager: 12 } }) })
    expect(messages(none)).toMatch(/nobody in this workspace has a manager set/)
    const some = checkWorkflowIntegrity({ nodes: [trigger, node], edges: [{ source: 't', target: 'ap' }], catalog: catalog({ people: { members: 40, without_manager: 7 } }) })
    expect(messages(some)).toMatch(/7 of 40 people have no manager/)
  })
})
