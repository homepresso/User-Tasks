/**
 * User Task priority and due offsets from {{variables}} (Northwind gap 5): a
 * decision-table-driven priority ("URGENT", "High") is resolved and
 * normalised instead of reaching the task_priority enum as "{{priority}}";
 * anything else falls back to medium with a warning. The engine runs on the
 * engine tests' fake database.
 */
import { describe, expect, it, vi } from 'vitest'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */

const createClientMock = vi.hoisted(() => vi.fn())
vi.mock('@supabase/supabase-js', () => ({ createClient: createClientMock }))
vi.mock('@/lib/process-queue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/process-queue')>()),
  kickQueueProcessor: () => {},
}))

import { executeWorkflow } from '@/lib/workflow-engine'
import { normalizeTaskPriority } from '@/lib/task-fields'
import { validateNode } from '@/lib/workflow-validation'
import { createFakeSupabase } from './helpers/fake-supabase'

const TENANT = '0a5e0000-0000-4000-8000-000000000001'
const WF = '0a5e0000-0000-4000-8000-000000000002'

describe('normalizeTaskPriority', () => {
  it('accepts the enum values in any case, reads urgent as critical, falls back to medium', () => {
    expect(normalizeTaskPriority(' High ')).toEqual({ priority: 'high', valid: true })
    expect(normalizeTaskPriority('URGENT')).toEqual({ priority: 'critical', valid: true })
    expect(normalizeTaskPriority('low')).toEqual({ priority: 'low', valid: true })
    expect(normalizeTaskPriority('critical')).toEqual({ priority: 'critical', valid: true })
    expect(normalizeTaskPriority('{{p}}')).toEqual({ priority: 'medium', valid: false })
    expect(normalizeTaskPriority('')).toEqual({ priority: 'medium', valid: false })
    expect(normalizeTaskPriority(null)).toEqual({ priority: 'medium', valid: false })
  })
})

describe('user_task priority and due offset from variables', () => {
  async function run(config: Record<string, unknown>, vars: Record<string, unknown>) {
    createClientMock.mockImplementation(() => { throw new Error('engine must reuse the caller\'s client') })
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://127.0.0.1:54321'
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test'
    const nodes = [
      { id: 'trigger', type: 'manual', label: 'Start', position: { x: 0, y: 0 }, config: {} },
      { id: 'vars', type: 'set_variable', label: 'Vars', position: { x: 0, y: 100 }, config: { assignments: Object.entries(vars).map(([name, expression]) => ({ name, expression })) } },
      { id: 'task', type: 'user_task', label: 'Review', position: { x: 0, y: 200 }, config: { task_title: 'Review ticket', outcomes: ['Done'], ...config } },
    ]
    const edges = [{ id: 'a', source: 'trigger', target: 'vars' }, { id: 'b', source: 'vars', target: 'task' }]
    const fake = createFakeSupabase({
      workflows: [{ id: WF, tenant_id: TENANT, name: 'Priority', trigger_type: 'manual', nodes, edges, user_variables: [], run_count: 0, published_version_id: null }],
    })
    fake.rpcs.record_workflow_run = () => ({})
    fake.rpcs.enqueue_workflow = () => ({ data: crypto.randomUUID() })
    const before = Date.now()
    const result: any = await executeWorkflow(WF, undefined, false, {}, undefined, undefined, undefined, { supabase: fake.client, initiator: { userId: null, via: 'test' } })
    const task = (fake.tables.tasks as any[] ?? []).find((t) => t.title === 'Review ticket')
    const logs = (fake.tables.workflow_logs as any[] ?? []).map((l) => String(l.message ?? ''))
    return { result, task, logs, before, warnings: [...logs, ...((result?.logs ?? []) as any[]).map((l: any) => String(l.message ?? ''))] }
  }

  it('resolves and normalises a {{variable}} priority and due offset', async () => {
    const { result, task, before } = await run({ task_priority: '{{priority}}', due_offset_amount: '{{sla_days}}', due_offset_unit: '{{sla_unit}}' }, { priority: 'URGENT', sla_days: '2', sla_unit: 'Hour' })
    expect(result.status).toBe('waiting_for_event')
    expect(task.priority).toBe('critical')
    expect(task.due_date_offset).toEqual({ amount: 2, unit: 'hours' })
    const dueMs = new Date(task.due_date).getTime() - before
    expect(dueMs).toBeGreaterThan(2 * 3_600_000 - 60_000)
    expect(dueMs).toBeLessThan(2 * 3_600_000 + 60_000)
  }, 30_000)

  it('an unknown priority is medium with a warning, not an enum error', async () => {
    const { result, task, warnings } = await run({ task_priority: '{{priority}}' }, { priority: 'whenever' })
    expect(result.status).toBe('waiting_for_event')
    expect(task.priority).toBe('medium')
    expect(warnings.some((m) => /priority "whenever" is not one of/.test(m))).toBe(true)
  }, 30_000)

  it('static priorities and the defaults are unchanged', async () => {
    expect((await run({ task_priority: 'high' }, { x: '1' })).task.priority).toBe('high')
    const { task } = await run({}, { x: '1' })
    expect(task.priority).toBe('medium')
    expect(task.due_date_offset).toEqual({ amount: 3, unit: 'days' })
  }, 30_000)

  it('validation accepts a {{variable}} priority', () => {
    const errors = validateNode({ id: 't', type: 'user_task', label: 'Review', position: { x: 0, y: 0 }, config: { task_title: 'x', assignee_id: 'u1', task_priority: '{{priority}}', due_offset_amount: '{{days}}' } } as any)
    expect(errors.filter((e: string) => /priority|due/i.test(e))).toEqual([])
  })
})
