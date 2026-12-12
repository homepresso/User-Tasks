/** {{run_id}} / {{workflow_run_id}} hold the run's id while it runs (they were listed but empty). */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const createClientMock = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: createClientMock }))

import { executeWorkflow } from '@/lib/workflow-engine'
import { createFakeSupabase } from './helpers/fake-supabase'

const TENANT = '0e8d0000-0000-4000-8000-00000000000b'
const WF = '0e8d0000-0000-4000-8000-0000000000b1'

function seeded() {
  const nodes = [
    { id: 'start', type: 'manual', label: 'Start', config: {} },
    { id: 'ids', type: 'set_variable', label: 'Ids', config: { assignments: [{ name: 'log_id', expression: 'log-{{run_id}}' }, { name: 'same', expression: '{{=workflow_run_id == run_id}}' }] } },
  ]
  return createFakeSupabase({
    workflows: [{ id: WF, tenant_id: TENANT, name: 'Ids', trigger_type: 'manual', nodes, edges: [{ id: 'e1', source: 'start', target: 'ids' }], run_count: 0, published_version_id: null }],
  })
}

describe('run id variables', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test'
  })

  it('{{run_id}} and {{workflow_run_id}} are the run row id', async () => {
    const fake = seeded()
    const result: any = await executeWorkflow(WF, undefined, false, {}, undefined, undefined, undefined, { supabase: fake.client })
    expect(result.status).toBe('completed')
    const runId = String(result.run_id)
    expect(runId).toMatch(/\S/)
    const run = (fake.tables.workflow_runs ?? []).find((r: any) => r.id === runId) as any
    const vars = run?.variables ?? run?.output ?? result.variables ?? {}
    const logId = vars.log_id ?? result.variables?.log_id
    expect(logId).toBe(`log-${runId}`)
    expect(vars.same ?? result.variables?.same).toBe(true)
  })

  it('a run_id the start data brings is kept; workflow_run_id is always the run', async () => {
    const fake = seeded()
    const result: any = await executeWorkflow(WF, undefined, false, { run_id: 'gh-123' }, undefined, undefined, undefined, { supabase: fake.client })
    const run = (fake.tables.workflow_runs ?? []).find((r: any) => r.id === result.run_id) as any
    const vars = run?.variables ?? result.variables ?? {}
    expect(vars.log_id).toBe('log-gh-123')
    expect(vars.same).toBe(false)
  })
})
