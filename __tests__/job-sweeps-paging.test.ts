/**
 * The cross-tenant sweeps (reminders, escalations, schedules, SLA) read their
 * work lists through the data API, which never returns more than max_rows
 * (1,000 on Supabase) per request and, without ORDER BY, in no particular
 * order. Unpaged, anything past the cut was silently never processed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemorySupabase } from './fixtures/supabase-memory'

const started = vi.hoisted(() => ({ runs: [] as any[] }))
vi.mock('@/lib/processing/dispatch', () => ({ startRun: vi.fn(async (input: any) => { started.runs.push(input); return {} }) }))
vi.mock('@/lib/process-queue', () => ({ kickQueueProcessor: vi.fn() }))
vi.mock('@/lib/tasks/queue-rules-server', () => ({ acceptanceForAssignee: vi.fn(async () => 'accepted') }))

import { processTaskReminders } from '@/lib/jobs/reminders'
import { processTaskEscalations } from '@/lib/jobs/escalations'
import { processScheduledWorkflows } from '@/lib/jobs/schedules'
import { processWorkflowSlaTriggers } from '@/lib/workflow-sla'
import { keysetAll } from '@/lib/jobs/keyset-pages'

/** A memory client that, like PostgREST, returns at most `maxRows` rows per request; counts requests per table and op. */
function capped(seed: Record<string, any[]>, maxRows = 1000) {
  const db: any = createMemorySupabase(seed)
  const requests: Record<string, number> = {}
  const rpcs: Array<{ fn: string; args: any }> = []
  const from = db.from.bind(db)
  db.from = (table: string) => {
    const q: any = from(table)
    let op = 'select'
    for (const name of ['insert', 'update', 'delete', 'upsert']) {
      const original = q[name].bind(q)
      q[name] = (...args: any[]) => { op = name; return original(...args) }
    }
    const then = q.then.bind(q)
    q.then = (resolve: any, reject: any) => {
      requests[`${table}.${op}`] = (requests[`${table}.${op}`] ?? 0) + 1
      return then((res: any) => resolve(op === 'select' && Array.isArray(res?.data) ? { ...res, data: res.data.slice(0, maxRows) } : res), reject)
    }
    return q
  }
  db.rpc = async (fn: string, args: any) => { rpcs.push({ fn, args }); return { data: null, error: null } }
  return { db, requests, rpcs }
}

const pad = (prefix: string, i: number) => `${prefix}${String(i).padStart(5, '0')}`
const FAR = '2099-01-01T00:00:00.000Z'
const PAST = '2020-01-01T00:00:00.000Z'

beforeEach(() => { started.runs.length = 0 })

describe('keysetAll', () => {
  it('reads every row when the server cap is below the page size', async () => {
    const { db } = capped({ things: Array.from({ length: 950 }, (_, i) => ({ id: pad('t', i) })) }, 300)
    const rows = await keysetAll<{ id: string }>(() => db.from('things').select('id'), 500)
    expect(rows).toHaveLength(950)
    expect(new Set(rows.map((r) => r.id)).size).toBe(950)
  })
})

describe('background sweeps past max_rows', () => {
  it('reminders: due reminders behind 1,200 not-yet-due ones are sent; one notification insert per reminder', async () => {
    const future = Array.from({ length: 1200 }, (_, i) => ({
      id: pad('a', i), is_sent: false, offset_minutes: 60,
      task: { id: pad('ta', i), title: 'Later', assignee_id: 'u1', assigned_team_id: null, tenant_id: 't1', due_date: FAR, status: 'todo' },
    }))
    const due = Array.from({ length: 3 }, (_, i) => ({
      id: pad('z', i), is_sent: false, offset_minutes: 60,
      task: { id: pad('tz', i), title: 'Now', assignee_id: 'u1', assigned_team_id: 'team1', tenant_id: 't1', due_date: PAST, status: 'todo' },
    }))
    const { db, requests } = capped({
      task_reminders: [...future, ...due],
      user_teams: Array.from({ length: 5 }, (_, i) => ({ team_id: 'team1', user_id: `m${i}` })),
    })
    const result = await processTaskReminders({ supabase: db })
    expect(result.total).toBe(1203)
    expect(result.sent).toBe(3)
    expect(db.tables.task_reminders.filter((r: any) => r.is_sent)).toHaveLength(3)
    expect(db.tables.notifications).toHaveLength(18) // 3 reminders × (assignee + 5 team members)
    expect(requests['notifications.insert']).toBe(3)
  })

  it('escalations: due escalations behind 1,200 not-yet-due ones run', async () => {
    const task = (id: string, due: string) => ({ id, title: 'T', assignee_id: 'u1', tenant_id: 't1', status: 'todo', acceptance_status: 'accepted', due_date: due })
    const future = Array.from({ length: 1200 }, (_, i) => ({ id: pad('a', i), is_escalated: false, escalate_after_minutes: 5, escalation_type: 'individual', user_id: 'boss', task: task(pad('ta', i), FAR) }))
    const due = Array.from({ length: 2 }, (_, i) => ({ id: pad('z', i), is_escalated: false, escalate_after_minutes: 5, escalation_type: 'individual', user_id: 'boss', task: task(pad('tz', i), PAST) }))
    const { db } = capped({
      task_escalations: [...future, ...due],
      users: [{ id: 'boss', display_name: 'Boss' }],
      tasks: due.map((d) => ({ ...d.task })),
    })
    const result = await processTaskEscalations({ supabase: db })
    expect(result.total).toBe(1202)
    expect(result.escalated).toBe(2)
    expect(db.tables.tasks.every((t: any) => t.assignee_id === 'boss')).toBe(true)
  })

  it('schedules: all 1,300 due schedule workflows fire, with one version read per 100 (not one per workflow)', async () => {
    const node = { id: 'n1', type: 'schedule', config: { schedule_mode: 'every_minutes', interval_minutes: 1 } }
    const workflows = Array.from({ length: 1300 }, (_, i) => ({
      id: pad('w', i), tenant_id: 't1', name: `S${i}`, nodes: [], published_version_id: pad('v', i),
      schedule_last_fired_at: null, trigger_type: 'schedule', is_active: true,
    }))
    const versions = workflows.map((w) => ({ id: w.published_version_id, nodes: [node] }))
    const { db, requests, rpcs } = capped({ workflows, workflow_versions: versions })
    const result = await processScheduledWorkflows({ supabase: db, now: new Date('2026-11-27T10:00:30.000Z') })
    expect(result.checked).toBe(1300)
    expect(result.fired).toBe(1300)
    expect(new Set(rpcs.filter((r) => r.fn === 'enqueue_workflow').map((r) => r.args.p_workflow_id)).size).toBe(1300)
    expect(requests['workflow_versions.select']).toBeLessThanOrEqual(14) // was 1,300 (1,000 after the cut)
  })

  it('SLA: breaches behind 1,250 on-track runs are detected; unchanged runs are stamped in bulk', async () => {
    const run = (id: string, due: string, status: string) => ({
      id, tenant_id: 't1', workflow_id: 'wf1', task_id: null, title: id, status: 'running',
      sla_label: 'SLA', sla_due_at: due, sla_warning_at: null, sla_status: status,
      sla_warning_triggered_at: null, sla_breached_triggered_at: null, sla_last_evaluated_at: null, sla_metadata: null,
    })
    const onTrack = Array.from({ length: 1250 }, (_, i) => run(pad('a', i), FAR, 'on_track'))
    const breached = [run('z00001', PAST, 'on_track'), run('z00002', PAST, 'on_track')]
    const { db, requests, rpcs } = capped({
      workflow_runs: [...onTrack, ...breached],
      workflows: [
        { id: 'wf1', tenant_id: 't1', name: 'Source' },
        { id: 'sla1', tenant_id: 't1', name: 'On breach', nodes: [{ type: 'workflow_sla', config: {} }], trigger_config: null, published_version_id: null, trigger_type: 'workflow_sla', is_active: true },
      ],
    })
    const result = await processWorkflowSlaTriggers({ supabase: db })
    expect(result.evaluated).toBe(1252)
    expect(result.breaches).toBe(2)
    // The handler workflow is queued for each breach (it used to be started unawaited inside the tick).
    expect(rpcs.filter((r) => r.fn === 'enqueue_workflow' && r.args.p_workflow_id === 'sla1').map((r) => r.args.p_trigger_data.workflow_sla_run_id).sort()).toEqual(['z00001', 'z00002'])
    expect(started.runs).toHaveLength(0)
    expect(db.tables.workflow_runs.filter((r: any) => r.sla_status === 'breached')).toHaveLength(2)
    expect(db.tables.workflow_runs.every((r: any) => r.sla_last_evaluated_at)).toBe(true)
    expect(requests['workflow_runs.update']).toBeLessThanOrEqual(10) // was one per run (1,252)
  })
})
