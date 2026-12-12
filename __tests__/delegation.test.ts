/**
 * Out of office / delegation (F4), the pure resolver (lib/tasks/delegation.ts):
 * date windows, out-of-office vs window delegations, routing-rule conditions
 * through the queue-rule grammar, ordering (rules before the main delegate),
 * chains up to 5 hops, loops and long chains staying with the original,
 * blocked people (starter / requester / task-rule exclusions), the step
 * switch (allow_delegate) and unavailable delegates.
 */
import { describe, expect, it } from 'vitest'
import {
  delegationActive, delegationInputSchema, describeWindow, isOutOfOffice, MAX_DELEGATION_HOPS, orderDelegations,
  outOfOfficeInputSchema, routeAssignee, windowActive, type DelegationRow,
} from '@/lib/tasks/delegation'
import type { QueueTaskFacts } from '@/lib/tasks/queue-rules'

const NOW = Date.parse('2026-12-10T12:00:00Z')
const iso = (offsetHours: number) => new Date(NOW + offsetHours * 3_600_000).toISOString()

let n = 0
function d(from: string, to: string, extra: Partial<DelegationRow> = {}): DelegationRow {
  n++
  return { id: `d${n}`, delegator_id: from, delegate_id: to, applies: 'window', starts_at: null, ends_at: null, match: 'all', conditions: [], position: 0, enabled: true, created_at: iso(-100 + n), ...extra }
}

const facts: QueueTaskFacts = { source: 'workflow', workflow_id: 'wf-x', form_id: null, priority: 'medium', assigned_by_user_id: null, origins: ['workflow'] }

function route(rows: DelegationRow[], input: Partial<Parameters<typeof routeAssignee>[0]> = {}) {
  const byUser = new Map<string, DelegationRow[]>()
  for (const r of rows) byUser.set(r.delegator_id, [...(byUser.get(r.delegator_id) ?? []), r])
  return routeAssignee({ assigneeId: 'A', facts, delegationsByUser: byUser, away: new Set(), now: NOW, ...input })
}

describe('date windows', () => {
  it('start inclusive, end exclusive, open ends', () => {
    expect(windowActive(null, null, NOW)).toBe(true)
    expect(windowActive(iso(0), null, NOW)).toBe(true)
    expect(windowActive(iso(1), null, NOW)).toBe(false)
    expect(windowActive(null, iso(0), NOW)).toBe(false)
    expect(windowActive(iso(-1), iso(1), NOW)).toBe(true)
    expect(windowActive(iso(-3), iso(-1), NOW)).toBe(false)
  })

  it('out of office is on only when enabled and inside its dates', () => {
    expect(isOutOfOffice({ enabled: true, starts_at: null, ends_at: null }, NOW)).toBe(true)
    expect(isOutOfOffice({ enabled: false, starts_at: null, ends_at: null }, NOW)).toBe(false)
    expect(isOutOfOffice({ enabled: true, starts_at: iso(24), ends_at: null }, NOW)).toBe(false)
    expect(isOutOfOffice({ enabled: true, starts_at: iso(-48), ends_at: iso(-24) }, NOW)).toBe(false)
    expect(isOutOfOffice(null, NOW)).toBe(false)
  })

  it('an out-of-office delegation follows out of office; a window one its own dates; disabled never', () => {
    expect(delegationActive(d('A', 'B', { applies: 'out_of_office' }), true, NOW)).toBe(true)
    expect(delegationActive(d('A', 'B', { applies: 'out_of_office', starts_at: iso(100) }), true, NOW)).toBe(true)
    expect(delegationActive(d('A', 'B', { applies: 'out_of_office' }), false, NOW)).toBe(false)
    expect(delegationActive(d('A', 'B', { applies: 'window', starts_at: iso(-1), ends_at: iso(1) }), false, NOW)).toBe(true)
    expect(delegationActive(d('A', 'B', { applies: 'window', ends_at: null }), false, NOW)).toBe(true)
    expect(delegationActive(d('A', 'B', { enabled: false }), true, NOW)).toBe(false)
  })

  it('routing respects the window', () => {
    expect(route([d('A', 'B', { starts_at: iso(2) })]).userId).toBe('A')
    expect(route([d('A', 'B', { starts_at: iso(-2), ends_at: iso(2) })]).userId).toBe('B')
    expect(route([d('A', 'B', { ends_at: iso(-1) })]).userId).toBe('A')
    expect(route([d('A', 'B', { applies: 'out_of_office' })]).userId).toBe('A')
    expect(route([d('A', 'B', { applies: 'out_of_office' })], { away: new Set(['A']) }).userId).toBe('B')
  })

  it('describes windows', () => {
    expect(describeWindow(null, null, { now: NOW })).toBe('until turned off')
    expect(describeWindow(null, '2026-12-12T12:00:00Z', { now: NOW, timeZone: 'UTC' })).toBe('until Dec 12')
    expect(describeWindow('2026-12-11T12:00:00Z', '2026-12-12T12:00:00Z', { now: NOW, timeZone: 'UTC' })).toBe('from Dec 11 until Dec 12')
  })
})

describe('routing rules (queue-rule conditions), order, fallback', () => {
  it('tasks from workflow X go to Y; others to the main delegate', () => {
    const rows = [
      d('A', 'MAIN', { position: 0 }),
      d('A', 'Y', { position: 5, conditions: [{ field: 'workflow', op: 'is', value: ['wf-x'] }] }),
    ]
    expect(route(rows)).toMatchObject({ userId: 'Y', chain: [{ from: 'A', to: 'Y' }] })
    expect(route(rows, { facts: { ...facts, workflow_id: 'wf-other' } }).userId).toBe('MAIN')
  })

  it('first matching rule wins (by position); conditions on form, priority and source', () => {
    const rows = [
      d('A', 'P', { position: 2, conditions: [{ field: 'priority', op: 'at_least', value: 'high' }] }),
      d('A', 'F', { position: 1, conditions: [{ field: 'form', op: 'is', value: ['form-1'] }] }),
      d('A', 'S', { position: 3, conditions: [{ field: 'source', op: 'is', value: ['manual'] }] }),
    ]
    expect(route(rows, { facts: { ...facts, form_id: 'form-1', priority: 'critical' } }).userId).toBe('F')
    expect(route(rows, { facts: { ...facts, priority: 'critical' } }).userId).toBe('P')
    expect(route(rows, { facts: { ...facts, source: 'manual', origins: ['manual'] } }).userId).toBe('S')
    expect(route(rows).userId).toBe('A')
  })

  it('team conditions use the assigned team; unknown facts never match', () => {
    const rows = [d('A', 'T', { conditions: [{ field: 'assigned_team', op: 'in', value: ['team-1'] }] })]
    expect(route(rows, { facts: { ...facts, assigned_team_id: 'team-1' } }).userId).toBe('T')
    expect(route(rows).userId).toBe('A')
  })

  it('match any', () => {
    const rows = [d('A', 'B', { match: 'any', conditions: [{ field: 'workflow', op: 'is', value: ['nope'] }, { field: 'priority', op: 'is', value: 'medium' }] })]
    expect(route(rows).userId).toBe('B')
  })

  it('orders conditional rules before every-task rules', () => {
    const rows = orderDelegations([d('A', 'ALL', { position: 0 }), d('A', 'R2', { position: 9, conditions: [{ field: 'priority', op: 'is', value: 'high' }] }), d('A', 'R1', { position: 1, conditions: [{ field: 'priority', op: 'is', value: 'low' }] })])
    expect(rows.map((r) => r.delegate_id)).toEqual(['R1', 'R2', 'ALL'])
  })
})

describe('chains, loops and hops', () => {
  it('follows chains (A → B → C)', () => {
    const result = route([d('A', 'B'), d('B', 'C')])
    expect(result.userId).toBe('C')
    expect(result.chain.map((h) => h.to)).toEqual(['B', 'C'])
  })

  it('a loop stays with the ORIGINAL person', () => {
    expect(route([d('A', 'B'), d('B', 'A')])).toMatchObject({ userId: 'A', chain: [], skipped: 'loop' })
    expect(route([d('A', 'B'), d('B', 'C'), d('C', 'B')])).toMatchObject({ userId: 'A', skipped: 'loop' })
  })

  it(`up to ${MAX_DELEGATION_HOPS} hops; a longer chain stays with the original`, () => {
    const people = ['A', 'B', 'C', 'D', 'E', 'F', 'G']
    const five = people.slice(0, 6).slice(0, -1).map((p, i) => d(p, people[i + 1]))
    expect(five).toHaveLength(5)
    expect(route(five)).toMatchObject({ userId: 'F' })
    const six = people.slice(0, 6).map((p, i) => d(p, people[i + 1]))
    expect(route(six)).toMatchObject({ userId: 'A', chain: [], skipped: 'too_many_hops' })
  })
})

describe('safeguards', () => {
  it('never to the run\'s starter / requester or people task rules exclude: that rule is skipped, the next tried', () => {
    const rows = [d('A', 'STARTER', { conditions: [{ field: 'workflow', op: 'is', value: ['wf-x'] }] }), d('A', 'MAIN')]
    const result = route(rows, { blocked: new Set(['STARTER']) })
    expect(result.userId).toBe('MAIN')
    expect(result.passedOver).toEqual([expect.objectContaining({ delegate_id: 'STARTER', reason: 'blocked' })])
    expect(route([d('A', 'STARTER')], { blocked: new Set(['STARTER']) }).userId).toBe('A')
  })

  it('a blocked person further down a chain stops the chain there', () => {
    expect(route([d('A', 'B'), d('B', 'REQ')], { blocked: new Set(['REQ']) }).userId).toBe('B')
  })

  it('the step disallowing delegation keeps the task with the original (and says so)', () => {
    expect(route([d('A', 'B')], { allowDelegate: false })).toEqual({ userId: 'A', chain: [], skipped: 'not_allowed' })
    expect(route([], { allowDelegate: false })).toEqual({ userId: 'A', chain: [] })
  })

  it('an unavailable delegate (not an active member) is skipped', () => {
    const result = route([d('A', 'GONE', { position: 0, conditions: [{ field: 'priority', op: 'is', value: 'medium' }] }), d('A', 'B')], { activeMembers: new Set(['B']) })
    expect(result.userId).toBe('B')
    expect(result.passedOver?.[0]).toMatchObject({ delegate_id: 'GONE', reason: 'unavailable' })
  })

  it('share-mode rows (a later phase) are ignored', () => {
    expect(route([d('A', 'B', { mode: 'share' })]).userId).toBe('A')
  })
})

describe('validation', () => {
  it('delegations: delegate required, end after start, conditions in the queue grammar', () => {
    expect(delegationInputSchema.safeParse({ delegate_id: '8b0f1e1e-0000-4000-8000-000000000001' }).success).toBe(true)
    expect(delegationInputSchema.safeParse({}).success).toBe(false)
    expect(delegationInputSchema.safeParse({ delegate_id: '8b0f1e1e-0000-4000-8000-000000000001', starts_at: iso(2), ends_at: iso(1) }).success).toBe(false)
    expect(delegationInputSchema.safeParse({ delegate_id: '8b0f1e1e-0000-4000-8000-000000000001', conditions: [{ field: 'workflow', op: 'at_least', value: 'x' }] }).success).toBe(false)
    expect(delegationInputSchema.safeParse({ delegate_id: '8b0f1e1e-0000-4000-8000-000000000001', conditions: [{ field: 'workflow', op: 'is', value: ['8b0f1e1e-0000-4000-8000-000000000002'] }] }).success).toBe(true)
  })

  it('out of office: message length and dates', () => {
    expect(outOfOfficeInputSchema.safeParse({ enabled: true }).success).toBe(true)
    expect(outOfOfficeInputSchema.safeParse({ enabled: true, message: 'x'.repeat(501) }).success).toBe(false)
    expect(outOfOfficeInputSchema.safeParse({ enabled: true, starts_at: iso(5), ends_at: iso(1) }).success).toBe(false)
  })
})
