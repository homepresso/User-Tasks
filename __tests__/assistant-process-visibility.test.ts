/**
 * get_process_context at `progress` access (security review 2026-11-29
 * finding 3): someone who may only see a run's progress (a
 * downstream assignee, an invited viewer) gets steps and people, never run
 * values, other people's decision notes or decision-table rules; user names
 * come from this workspace's members only.
 */
import { describe, expect, it } from 'vitest'
import { processContext } from '@/lib/assistants/tools/process'

/* eslint-disable @typescript-eslint/no-explicit-any */

const RUN = '11111111-1111-4111-8111-111111111111', WF = '22222222-2222-4222-8222-222222222222', TASK = '33333333-3333-4333-8333-333333333333'
const MGR = '44444444-4444-4444-8444-444444444444', VIEWER = '55555555-5555-4555-8555-555555555555', OUTSIDER = '66666666-6666-4666-8666-666666666666'
const DT = '77777777-7777-4777-8777-777777777777'

function db() {
  const rows: Record<string, any[]> = {
    tasks: [
      { id: TASK, tenant_id: 't1', workflow_id: WF, workflow_step_id: 'hr', workflow_run_id: RUN },
      { tenant_id: 't1', title: 'Approve offer for Dana Smith', workflow_step_id: 'mgr', outcome: 'approve', outcome_notes: 'Private: she is on a PIP, approve only at band 3', actioned_by: MGR, completed_at: '2026-11-20T00:00:00Z', status: 'completed', workflow_run_id: RUN },
      { tenant_id: 't1', title: 'Viewer step', workflow_step_id: 'mgr', outcome: 'approve', outcome_notes: 'my own note', actioned_by: VIEWER, completed_at: '2026-11-21T00:00:00Z', status: 'completed', workflow_run_id: RUN },
    ],
    workflow_runs: [{ id: RUN, tenant_id: 't1', workflow_id: WF, version_id: null, variables: { form: { employee: 'Dana Smith', salary: 185000, buddy: OUTSIDER } }, paused_node_id: 'hr', status: 'paused' }],
    workflows: [{ id: WF, tenant_id: 't1', name: 'Offer approval', description: null, nodes: [
      { id: 't', type: 'form_submitted', label: 'Start' },
      { id: 'mgr', type: 'user_task', label: 'Manager approval', config: { task_title: 'Approve offer for {{form.employee}}' } },
      { id: 'hr', type: 'user_task', label: 'HR records it', config: { task_title: 'Record offer' } },
      { id: 'd', type: 'decision_table', label: 'Band', config: { decision_table_id: DT } },
      { id: 'c', type: 'condition', label: 'Big offer?', config: { rules: [{ field: '{{form.salary}}', operator: 'greater_than', value: '150000' }] } },
      { id: 'x', type: 'user_task', label: 'Buddy check', config: { task_title: 'Check', assignee_type: 'user', assignee_id: OUTSIDER } },
      { id: 'e', type: 'send_email', label: 'Tell CFO', config: { to: 'cfo@example.com', subject: 'Offer {{form.salary}} USD for {{form.employee}}' } },
    ], edges: [{ source: 't', target: 'mgr' }, { source: 'mgr', target: 'hr' }, { source: 'hr', target: 'd' }, { source: 'd', target: 'c' }, { source: 'c', target: 'x' }, { source: 'x', target: 'e' }], published_version_id: null }],
    users: [{ id: MGR, display_name: 'Morgan Manager' }, { id: VIEWER, display_name: 'Val Viewer' }, { id: OUTSIDER, display_name: 'Other Workspace Person' }],
    user_memberships: [{ tenant_id: 't1', user_id: MGR }, { tenant_id: 't1', user_id: VIEWER }, { tenant_id: 't2', user_id: OUTSIDER }],
    decision_tables: [{ id: DT, tenant_id: 't1', name: 'Offer bands', rules: [{ conditions: [{ inputKey: 'salary', operator: 'greater_than', value: '180000' }], outputs: { band: 'exec' } }] }],
    teams: [], custom_tables: [],
  }
  const from = (table: string) => {
    let data = [...(rows[table] ?? [])]
    const b: any = {
      select: () => b,
      eq: (k: string, v: any) => { data = data.filter((r) => r[k] === undefined || r[k] === v); return b },
      in: (k: string, vs: any[]) => { data = data.filter((r) => vs.includes(r[k])); return b },
      not: () => { data = data.filter((r) => r.completed_at); return b }, order: () => b, limit: () => b,
      maybeSingle: async () => ({ data: data[0] ?? null }), then: (res: any) => res({ data }),
    }
    return b
  }
  return { from, rpc: async () => ({ data: true, error: null }) } as any
}

const text = (r: unknown) => JSON.stringify(r)

describe('get_process_context visibility', () => {
  it('progress access: no run values, no one else\'s notes, no decision rules', async () => {
    const r = await processContext({ db: db(), tenantId: 't1', userId: VIEWER, permissions: new Set(['tasks.view_own', 'tasks.complete']) }, { kind: 'task', taskId: TASK })
    const out = text(r)
    expect(out).toContain('Manager approval')
    expect(out).not.toContain('185000')
    expect(out).not.toContain('Dana Smith')
    expect(out).not.toContain('PIP')
    expect(out).not.toContain('180000')
    expect(out).toContain('my own note')
    expect(out).toContain('Morgan Manager')
  })

  it('full access (view_runs) still resolves values and shows notes', async () => {
    const r = await processContext({ db: db(), tenantId: 't1', userId: VIEWER, permissions: new Set(['workflows.view', 'workflows.view_runs']) }, { kind: 'task', taskId: TASK })
    const out = text(r)
    expect(out).toContain('185000')
    expect(out).toContain('PIP')
  })

  it('names only people of this workspace (finding 9)', async () => {
    const r = await processContext({ db: db(), tenantId: 't1', userId: VIEWER, permissions: new Set(['workflows.view', 'workflows.view_runs']) }, { kind: 'task', taskId: TASK })
    expect(text(r)).not.toContain('Other Workspace Person')
  })
})
