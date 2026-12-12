/**
 * Two gaps from the F1 review, closed:
 *  - agents_get include_runs (and agents_runs_list) apply the agent-run
 *    visibility rule (lib/services/run-visibility filterVisibleAgentRuns):
 *    agents.view or the person's own runs, and a workflow step's runs only
 *    when that workflow run is in the caller's run scope;
 *  - forms_test_submission / dryRunFormSubmission needs design access to
 *    THAT form (forms.edit, or an Edit grant on it), not forms.view.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))

import { createMcpServer } from '@/lib/mcp/server'
import { personMcpContext } from '@/lib/assistants/tools/designer'
import { filterVisibleAgentRuns } from '@/lib/services/run-visibility'
import { dryRunFormSubmission } from '@/lib/services/workflow-agent-test'
import { fromMcpContext, type ServiceContext } from '@/lib/services/context'
import { goLiveTools } from '@/lib/assistants/tools/go-live'
import { toolRequirementProblem } from '@/lib/assistants/engine'
import { createMemorySupabase } from './fixtures/supabase-memory'

const T = 'tenant-a'
const ME = '0a000000-0000-4000-8000-000000000001'
const OTHER = '0a000000-0000-4000-8000-000000000002'
const AG = '0b000000-0000-4000-8000-000000000001'
const WF = '0f000000-0000-4000-8000-000000000001'
const RUN_IN = '0e000000-0000-4000-8000-000000000001'
const RUN_OUT = '0e000000-0000-4000-8000-000000000002'
const FORM = '0c000000-0000-4000-8000-000000000001'
const FORM2 = '0c000000-0000-4000-8000-000000000002'

function seed() {
  return createMemorySupabase({
    agents: [{ id: AG, tenant_id: T, name: 'Triage', is_active: true }],
    agent_runs: [
      { id: 'r-mine', tenant_id: T, agent_id: AG, status: 'completed', input_message: 'my question', output_response: 'x', actor_id: ME, initiated_by: ME, workflow_run_id: null, created_at: '2026-12-01T03:00:00Z' },
      { id: 'r-manual', tenant_id: T, agent_id: AG, status: 'completed', input_message: 'someone else asked', output_response: 'x', actor_id: OTHER, initiated_by: OTHER, workflow_run_id: null, created_at: '2026-12-01T02:00:00Z' },
      { id: 'r-wf-in', tenant_id: T, agent_id: AG, status: 'completed', input_message: 'step in my run', output_response: 'x', actor_id: null, initiated_by: null, workflow_run_id: RUN_IN, created_at: '2026-12-01T01:00:00Z' },
      { id: 'r-wf-out', tenant_id: T, agent_id: AG, status: 'completed', input_message: 'Salary review for Dana', output_response: 'x', actor_id: null, initiated_by: null, workflow_run_id: RUN_OUT, created_at: '2026-12-01T00:00:00Z' },
    ],
    workflow_runs: [
      { id: RUN_IN, tenant_id: T, workflow_id: WF, started_by: ME, started_at: '2026-12-01T00:00:00Z' },
      { id: RUN_OUT, tenant_id: T, workflow_id: WF, started_by: OTHER, started_at: '2026-12-01T00:00:00Z' },
    ],
    form_submissions: [], tasks: [], task_assignees: [],
    object_permissions: [{ tenant_id: T, object_type: 'form', object_id: FORM, user_id: ME, role_id: null, team_id: null, can_view: true, can_edit: true }],
    user_roles: [], user_teams: [], teams: [],
    forms: [
      { id: FORM, tenant_id: T, name: 'Granted', fields: [{ key: 'a', label: 'A', type: 'text' }], layout: {} },
      { id: FORM2, tenant_id: T, name: 'Not granted', fields: [{ key: 'a', label: 'A', type: 'text' }], layout: {} },
    ],
  }, { uuids: true })
}

const ctxFor = (db: any, perms: string[]): ServiceContext => fromMcpContext(personMcpContext({ tenantId: T, userId: ME, permissions: new Set(perms), serviceDb: db }))

describe('agent run visibility', () => {
  it('agents.view + workflows.view_queue: own and manual runs, a workflow step\'s run only when that run is in scope', async () => {
    const db = seed()
    const visible = await filterVisibleAgentRuns(ctxFor(db, ['agents.view', 'workflows.view_queue']), db.tables.agent_runs as any[])
    expect(visible.map((r: any) => r.id)).toEqual(['r-mine', 'r-manual', 'r-wf-in'])
  })

  it('without run visibility, no workflow step runs; with workflows.view_runs, all', async () => {
    const db = seed()
    expect((await filterVisibleAgentRuns(ctxFor(db, ['agents.view']), db.tables.agent_runs as any[])).map((r: any) => r.id)).toEqual(['r-mine', 'r-manual'])
    expect((await filterVisibleAgentRuns(ctxFor(db, ['agents.view', 'workflows.view_runs']), db.tables.agent_runs as any[])).map((r: any) => r.id)).toEqual(['r-mine', 'r-manual', 'r-wf-in', 'r-wf-out'])
  })

  it('without agents.view: only the person\'s own runs', async () => {
    const db = seed()
    expect((await filterVisibleAgentRuns(ctxFor(db, ['workflows.view_runs']), db.tables.agent_runs as any[])).map((r: any) => r.id)).toEqual(['r-mine'])
  })

  it('agents_get include_runs and agents_runs_list apply it (no other person\'s workflow data)', async () => {
    const db = seed()
    const server = createMcpServer(personMcpContext({ tenantId: T, userId: ME, permissions: new Set(['agents.view', 'workflows.view_queue']), serviceDb: db }))
    const got: any = await server.getHandler('agents_get')!({ agent_id: AG, include_runs: true })
    const body = JSON.parse(got.content[0].text)
    expect(body.recent_runs.map((r: any) => r.id).sort()).toEqual(['r-manual', 'r-mine', 'r-wf-in'])
    expect(JSON.stringify(body)).not.toContain('Dana')
    const list: any = await server.getHandler('agents_runs_list')!({ agent_id: AG })
    expect(JSON.stringify(JSON.parse(list.content[0].text))).not.toContain('Dana')
  })
})

describe('forms_test_submission needs access to that form', () => {
  it('forms.view alone is refused; an Edit grant on that form (through the Agent) or forms.edit is allowed', async () => {
    const db = seed()
    await expect(dryRunFormSubmission(ctxFor(db, ['forms.view', 'forms.submit']), FORM2, { a: 'x' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(dryRunFormSubmission(ctxFor(db, ['forms.view', 'forms.submit']), FORM, { a: 'x' })).resolves.toBeTruthy()
  })

  it('the Agent tool needs forms.edit or a form grant', () => {
    const db = seed()
    const tool = goLiveTools({ call: async () => ({}), permissions: new Set(['forms.view']), svc: ctxFor(db, ['forms.view']) }).find((t) => t.name === 'forms_test_submission')!
    expect(toolRequirementProblem(tool, { permissions: new Set(['forms.view']) })).toMatch(/forms\.edit/)
    expect(toolRequirementProblem(tool, { permissions: new Set(['forms.view']), grants: new Set(['form']) })).toBeNull()
    expect(toolRequirementProblem(tool, { permissions: new Set(['forms.edit']) })).toBeNull()
  })
})
