/**
 * Overdue escalation "to the manager" uses the workspace's reporting lines
 * (user_memberships.manager_user_id in the task's workspace), not the legacy
 * global users.manager_id; a manager who is not an active member there is
 * nobody to escalate to.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- fake client rows */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/tasks/queue-rules-server', () => ({ acceptanceForAssignee: async () => 'pending' }))
vi.mock('@/lib/tasks/task-rules-sweep', () => ({ processTaskRuleChecks: async () => ({ ok: true }) }))

import { processTaskEscalations } from '@/lib/jobs/escalations'
import { workspaceManagerOf } from '@/lib/reporting-lines'

const T = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const ASSIGNEE = '33333333-3333-4333-8333-333333333333'
const WS_MANAGER = '44444444-4444-4444-8444-444444444444'
const LEGACY_MANAGER = '55555555-5555-4555-8555-555555555555'

function fakeDb(tables: Record<string, any[]>) {
  const writes: Array<{ table: string; op: string; values: any; where?: Record<string, unknown> }> = []
  const from = (table: string) => {
    const filters: Array<(r: any) => boolean> = []
    let op: { kind: string; values?: any } = { kind: 'select' }
    const where: Record<string, unknown> = {}
    const rows = () => (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
    const q: any = {
      select: () => q, order: () => q, limit: () => q,
      eq: (c: string, v: unknown) => { where[c] = v; filters.push((r) => r[c] === v); return q },
      gt: (c: string, v: any) => { filters.push((r) => String(r[c]) > String(v)); return q },
      in: (c: string, vs: unknown[]) => { filters.push((r) => vs.includes(r[c])); return q },
      update: (values: any) => { op = { kind: 'update', values }; return q },
      insert: (values: any) => { writes.push({ table, op: 'insert', values }); return Promise.resolve({ data: null, error: null }) },
      single: () => Promise.resolve({ data: rows()[0] ?? null, error: rows()[0] ? null : { message: 'none' } }),
      maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      then: (resolve: any, reject: any) => {
        if (op.kind === 'update') { writes.push({ table, op: 'update', values: op.values, where }); return Promise.resolve({ data: null, error: null }).then(resolve, reject) }
        return Promise.resolve({ data: rows(), error: null }).then(resolve, reject)
      },
    }
    return q
  }
  return { from, writes }
}

const seed = (memberships: any[]) => ({
  task_escalations: [{ id: 'e1', is_escalated: false, escalation_type: 'manager', escalate_after_minutes: 0, task: { id: 'task1', tenant_id: T, assignee_id: ASSIGNEE, status: 'todo', due_date: '2026-01-01T00:00:00Z', title: 'Approve' } }],
  // The legacy global column points somewhere else (another workspace's manager).
  users: [{ id: ASSIGNEE, manager_id: LEGACY_MANAGER, display_name: 'Ana' }, { id: WS_MANAGER, display_name: 'Wes' }, { id: LEGACY_MANAGER, display_name: 'Leo' }],
  user_memberships: memberships,
})

describe('escalate to manager', () => {
  it('goes to the assignee\'s manager in the task\'s workspace', async () => {
    const db = fakeDb(seed([
      { tenant_id: T, user_id: ASSIGNEE, manager_user_id: WS_MANAGER, is_active: true },
      { tenant_id: T, user_id: WS_MANAGER, manager_user_id: null, is_active: true },
      { tenant_id: OTHER, user_id: ASSIGNEE, manager_user_id: LEGACY_MANAGER, is_active: true },
    ]))
    const result = await processTaskEscalations({ supabase: db as any })
    expect(result.escalated).toBe(1)
    const update = db.writes.find((w) => w.table === 'tasks' && w.op === 'update')
    expect(update?.values.assignee_id).toBe(WS_MANAGER)
    expect(db.writes.find((w) => w.table === 'notifications' && w.values.user_id === ASSIGNEE)?.values.body).toMatch(/escalated to Wes/)
    expect(JSON.stringify(db.writes)).not.toContain(LEGACY_MANAGER)
  })

  it('no workspace manager (or an inactive one): not reassigned to the legacy users.manager_id', async () => {
    for (const memberships of [
      [{ tenant_id: T, user_id: ASSIGNEE, manager_user_id: null, is_active: true }],
      [{ tenant_id: T, user_id: ASSIGNEE, manager_user_id: WS_MANAGER, is_active: true }, { tenant_id: T, user_id: WS_MANAGER, is_active: false }],
    ]) {
      const db = fakeDb(seed(memberships))
      await processTaskEscalations({ supabase: db as any })
      const update = db.writes.find((w) => w.table === 'tasks' && w.op === 'update')
      expect(update?.values.assignee_id).toBeUndefined()
      expect(JSON.stringify(db.writes)).not.toContain(LEGACY_MANAGER)
    }
  })

  it('workspaceManagerOf reads the workspace line and checks the manager is an active member', async () => {
    const db = fakeDb({ user_memberships: [
      { tenant_id: T, user_id: ASSIGNEE, manager_user_id: WS_MANAGER, is_active: true },
      { tenant_id: T, user_id: WS_MANAGER, is_active: true },
    ] })
    expect(await workspaceManagerOf(db, T, ASSIGNEE)).toBe(WS_MANAGER)
    expect(await workspaceManagerOf(db, OTHER, ASSIGNEE)).toBeNull()
    expect(await workspaceManagerOf(db, null, ASSIGNEE)).toBeNull()
    expect(await workspaceManagerOf(db, T, 'not-a-uuid')).toBeNull()
  })
})
