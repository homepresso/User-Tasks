/**
 * Scheduler sweeps (2026-11-27 final reliability review; the same against a
 * real database with more than 1,000 rows: sweeps-over-1000-db.test.ts):
 *  - the sweeps' paging helper (lib/jobs/keyset-pages, the one helper kept
 *    when this branch met the performance review's) reads every row in keyset pages (one select is cut at the
 *    API's 1,000 max rows without saying so);
 *  - a schedule occurrence that could not be queued is handed back, not
 *    counted as fired;
 *  - an SLA event's handler workflow is queued and awaited (it used to be an
 *    unawaited run inside the tick), once per event.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const startRunMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/processing/dispatch', () => ({ startRun: startRunMock }))
const kickMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/process-queue', () => ({ kickQueueProcessor: kickMock }))

import { keysetAll } from '@/lib/jobs/keyset-pages'
import { processScheduledWorkflows } from '@/lib/jobs/schedules'
import { processTaskReminders } from '@/lib/jobs/reminders'
import { processWorkflowSlaTriggers } from '@/lib/workflow-sla'
import { createFakeSupabase } from './helpers/fake-supabase'

/* eslint-disable @typescript-eslint/no-explicit-any -- fake rows */

const TENANT = '0e7d0000-0000-4000-8000-00000000000a'
const id = (n: number) => `0e7d0000-0000-4000-8000-${String(n).padStart(12, '0')}`

beforeEach(() => {
  startRunMock.mockReset()
  kickMock.mockReset()
})

describe('keysetAll', () => {
  it('reads past the first page, in id order, with the caller\'s filters on every page', async () => {
    const fake = createFakeSupabase({
      things: Array.from({ length: 2500 }, (_, i) => ({ id: id(i + 1), keep: i % 5 !== 0 })),
    })
    const rows = await keysetAll<{ id: string }>(() => fake.client.from('things').select('id').eq('keep', true), 1000)
    expect(rows).toHaveLength(2000)
    expect(new Set(rows.map((r) => r.id)).size).toBe(2000)
    expect(fake.count('things', 'select')).toBe(3)
  })

  it('throws the database error instead of returning a partial list', async () => {
    const fake = createFakeSupabase({ things: [] })
    fake.errors.things = { message: 'statement timeout' }
    await expect(keysetAll(() => fake.client.from('things').select('id'))).rejects.toThrow('statement timeout')
  })

  it('stops at maxRows', async () => {
    const fake = createFakeSupabase({ things: Array.from({ length: 50 }, (_, i) => ({ id: id(i + 1) })) })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rows = await keysetAll(() => fake.client.from('things').select('id'), 10, 30)
    warn.mockRestore()
    expect(rows).toHaveLength(30)
  })
})

describe('schedule sweep', () => {
  const workflow = {
    id: id(1), tenant_id: TENANT, name: 'Every minute', trigger_type: 'schedule', is_active: true,
    nodes: [{ id: 't', type: 'schedule', config: { schedule_mode: 'every_minutes', interval_minutes: 1 } }],
    published_version_id: null, schedule_last_fired_at: '2030-01-01T09:59:00.000Z',
  }
  const now = new Date('2030-01-01T10:00:30Z')

  it('an occurrence that could not be queued is handed back and not counted as fired', async () => {
    const fake = createFakeSupabase({ workflows: [workflow] })
    fake.rpcs.enqueue_workflow = () => ({ error: { message: 'fetch failed' } })
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const result = await processScheduledWorkflows({ supabase: fake.client, now })
    expect(error).toHaveBeenCalledWith(expect.stringContaining(workflow.id), expect.stringContaining('could not queue'))
    error.mockRestore()
    expect(result).toMatchObject({ fired: 0, skipped: 1 })
    expect(fake.tables.workflows[0].schedule_last_fired_at).toBe('2030-01-01T09:59:00.000Z')
    expect(kickMock).not.toHaveBeenCalled()
  })

  it('a queued occurrence is recorded once', async () => {
    const fake = createFakeSupabase({ workflows: [workflow] })
    fake.rpcs.enqueue_workflow = () => ({ data: 'job-1' })
    const result = await processScheduledWorkflows({ supabase: fake.client, now })
    expect(result.fired).toBe(1)
    expect(fake.tables.workflows[0].schedule_last_fired_at).toBe('2030-01-01T10:00:00.000Z')
    expect((await processScheduledWorkflows({ supabase: fake.client, now })).fired).toBe(0)
  })
})

describe('reminder sweep', () => {
  it('notifies an assignee who is also in the assigned team once', async () => {
    const fake = createFakeSupabase({
      task_reminders: [{ id: id(1), task_id: id(2), tenant_id: TENANT, offset_minutes: 60, is_sent: false,
        task: { id: id(2), title: 'T', assignee_id: 'u1', assigned_team_id: 'team', tenant_id: TENANT, due_date: new Date(Date.now() - 3_600_000).toISOString(), status: 'todo' } }],
      user_teams: [{ id: id(3), team_id: 'team', user_id: 'u1' }, { id: id(4), team_id: 'team', user_id: 'u2' }],
    })
    const result = await processTaskReminders({ supabase: fake.client })
    expect(result.sent).toBe(1)
    expect(fake.tables.notifications.map((n) => n.user_id).sort()).toEqual(['u1', 'u2'])
  })
})

describe('SLA sweep', () => {
  function seeded() {
    return createFakeSupabase({
      workflow_runs: [{ id: id(10), tenant_id: TENANT, workflow_id: id(1), status: 'waiting_for_event', sla_due_at: new Date(Date.now() - 60_000).toISOString(), sla_status: 'on_track', sla_warning_triggered_at: null, sla_breached_triggered_at: null }],
      workflows: [
        { id: id(1), tenant_id: TENANT, name: 'Source', trigger_type: 'manual', is_active: true },
        { id: id(2), tenant_id: TENANT, name: 'Handler', trigger_type: 'workflow_sla', is_active: true, published_version_id: null, nodes: [{ id: 't', type: 'workflow_sla', config: {} }] },
      ],
    })
  }

  it('queues the handler workflow (awaited) and fires a breach once', async () => {
    const fake = seeded()
    fake.rpcs.enqueue_workflow = () => ({ data: 'job-1' })
    const first = await processWorkflowSlaTriggers({ supabase: fake.client })
    expect(first).toMatchObject({ evaluated: 1, triggered: 1, breaches: 1 })
    const enqueued = fake.calls.filter((c) => c.rpc === 'enqueue_workflow')
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0].args).toMatchObject({ p_workflow_id: id(2), p_tenant_id: TENANT, p_trigger_type: 'workflow_sla', p_trigger_data: { workflow_sla_event: 'breached', workflow_sla_run_id: id(10) } })
    expect(startRunMock).not.toHaveBeenCalled()
    expect(kickMock).toHaveBeenCalledTimes(1)
    const second = await processWorkflowSlaTriggers({ supabase: fake.client })
    expect(second.triggered).toBe(0)
    expect(fake.calls.filter((c) => c.rpc === 'enqueue_workflow')).toHaveLength(1)
  })

  it('a sweep that lost the event to another sweep does not fire it', async () => {
    const fake = seeded()
    fake.rpcs.enqueue_workflow = () => ({ data: 'job-1' })
    // Both sweeps read the run before either wrote: the other one marks it first.
    const client = fake.client as any
    const from = client.from.bind(client)
    let stolen = false
    client.from = (table: string) => {
      const builder = from(table)
      if (table !== 'workflow_runs') return builder
      const update = builder.update.bind(builder)
      builder.update = (patch: Record<string, unknown>) => {
        if (!stolen && patch.sla_breached_triggered_at) {
          stolen = true
          fake.tables.workflow_runs[0].sla_breached_triggered_at = '2030-01-01T00:00:00.000Z'
        }
        return update(patch)
      }
      return builder
    }
    const result = await processWorkflowSlaTriggers({ supabase: fake.client })
    expect(result.triggered).toBe(0)
    expect(fake.calls.filter((c) => c.rpc === 'enqueue_workflow')).toHaveLength(0)
  })

  it('runs the handler here, awaited, only when the queue refuses the job', async () => {
    const fake = seeded()
    fake.rpcs.enqueue_workflow = () => ({ error: { message: 'queue down' } })
    let finished = false
    startRunMock.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 20)); finished = true; return { status: 'completed', node_results: {} } })
    const result = await processWorkflowSlaTriggers({ supabase: fake.client })
    expect(finished).toBe(true)
    expect(result.triggered).toBe(1)
  })
})
