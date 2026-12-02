/**
 * workflows_get include_runs follows run visibility (security review
 * 2026-11-29 finding 8): run titles ("Leave — Dana Smith") and error text
 * are not shown to someone with workflows.view but no right to see runs.
 */
import { describe, expect, it } from 'vitest'
import { createMcpServer } from '@/lib/mcp/server'
import { createMemorySupabase } from './fixtures/supabase-memory'

function seed() {
  return createMemorySupabase({
    workflows: [{ id: 'wf-a', tenant_id: 'tenant-a', name: 'Leave', is_active: true, trigger_type: 'manual', nodes: [], edges: [] }],
    workflow_runs: [{ id: 'run-1', tenant_id: 'tenant-a', workflow_id: 'wf-a', status: 'failed', title: 'Leave — Dana Smith', error: 'Payroll lookup failed for Dana', started_at: '2026-11-20T00:00:00Z' }],
  })
}

const call = async (permissions: string[]) => {
  const server = createMcpServer({ tenantId: 'tenant-a', supabase: seed(), permissions, scopes: { workflow_ids: [], table_ids: [] } } as never)
  const result: any = await server.callTool('workflows_get', { workflow_id: 'wf-a', include_runs: true })
  expect(result.isError, result.content?.[0]?.text).toBeFalsy()
  return JSON.parse(result.content[0].text)
}

describe('workflows_get include_runs', () => {
  it('no runs without permission to view runs', async () => {
    const out = await call(['workflows.view'])
    expect(out.recent_runs).toEqual([])
    expect(JSON.stringify(out)).not.toContain('Dana')
  })

  it('all runs with workflows.view_runs', async () => {
    const out = await call(['workflows.view', 'workflows.view_runs'])
    expect(out.recent_runs.map((r: any) => r.title)).toEqual(['Leave — Dana Smith'])
  })
})
