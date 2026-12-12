/**
 * People's email addresses in the run views (lib/services/member-emails.ts):
 * the Process view's tasks (lib/services/run-tasks loadRunTasks), the
 * Timeline (lib/services/run-timeline getRunTimeline) and its text copy carry
 * an address only for a viewer who may see members' details (View members),
 * plus the viewer's own; anyone else gets names only — the address is never
 * in the payload.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ServiceContext } from '@/lib/services/context'
import { createMemorySupabase } from './fixtures/supabase-memory'

/* eslint-disable @typescript-eslint/no-explicit-any -- fixtures */

const memory = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/services/_shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/_shared')>()
  return { ...actual, serviceRoleClient: async () => memory.db }
})
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/', useSearchParams: () => new URLSearchParams() }))

import { loadRunTasks, labelsOf } from '@/lib/services/run-tasks'
import { getRunTimeline } from '@/lib/services/run-timeline'
import { memberEmailVisibility } from '@/lib/services/member-emails'
import { timelineAsText } from '@/lib/run-timeline'
import { RunTaskPeople, RunWaitingChip } from '@/components/automations/run-task-links'

const T = 'ta'
const RUN = '0b000000-0000-4000-8000-0000000000a1'
const NODES = [{ id: 'review', type: 'user_task', label: 'Self review' }, { id: 'approve', type: 'user_task', label: 'Approve' }]

function seed() {
  return {
    workflows: [{ id: 'wf1', tenant_id: T, name: 'Expense claim', nodes: NODES }],
    workflow_runs: [{ id: RUN, tenant_id: T, workflow_id: 'wf1', version_id: null, status: 'waiting_for_event', started_by: 'ivan', started_via: 'ui', started_at: '2026-12-01T00:00:00Z', execution_trace: [], node_results: {} }],
    tasks: [
      // Waiting for Andy to accept.
      { id: 'tk-review', tenant_id: T, workflow_run_id: RUN, workflow_id: 'wf1', workflow_step_id: 'review', title: 'Self review', status: 'todo', is_workflow_task: true,
        assignee_id: 'andy', acceptance_status: 'pending', created_at: '2026-12-01T01:00:00Z', metadata: {}, deleted_at: null },
      // Completed by Mia on behalf of Ben, after Tom redirected it to Ben.
      { id: 'tk-approve', tenant_id: T, workflow_run_id: RUN, workflow_id: 'wf1', workflow_step_id: 'approve', title: 'Approve', status: 'completed', is_workflow_task: true,
        assignee_id: 'ben', acceptance_status: 'accepted', created_at: '2026-12-01T00:30:00Z', completed_at: '2026-12-01T00:50:00Z',
        outcome: 'approved', actioned_by: 'mia', actioned_on_behalf_of: 'ben', actioned_at: '2026-12-01T00:50:00Z', metadata: {}, deleted_at: null },
    ],
    task_assignees: [],
    task_responses: [],
    lifecycle_events: [
      { id: 'le1', tenant_id: T, task_id: 'tk-approve', event_type: 'task_redirected', actor_id: 'tom', created_at: '2026-12-01T00:40:00Z', metadata: { to_user_ids: ['ben'], comment: 'Ben owns it' } },
    ],
    users: [
      { id: 'andy', display_name: 'Sam Taylor', email: 'sam@example.com', avatar_url: null },
      { id: 'ben', display_name: 'Ben Ode', email: 'ben@example.com' },
      { id: 'mia', display_name: 'Mia Park', email: 'mia@example.com' },
      { id: 'tom', display_name: 'Tom Lee', email: 'tom@example.com' },
      { id: 'ivan', display_name: 'Ivan Starter', email: 'ivan@example.com' },
    ],
    teams: [], user_teams: [], user_roles: [], user_memberships: [], object_permissions: [], object_audit_log: [], task_viewers: [], form_submissions: [],
  }
}

function ctx(actorId: string, permissions: string[]): ServiceContext {
  return { db: memory.db, supabase: memory.db, tenantId: T, actorId, permissions: new Set(permissions), authKind: 'session', source: 'ui' } as unknown as ServiceContext
}
const ADMIN = ['tasks.view_own', 'tasks.view_all', 'tasks.complete', 'workflows.view_runs', 'team.view_members']
const NO_MEMBERS = ['tasks.view_own', 'tasks.view_all', 'tasks.complete', 'workflows.view_runs']

/** Every `email` value anywhere in a payload. */
function emailsIn(value: unknown): string[] {
  const out: string[] = []
  const walk = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (k === 'email' && typeof x === 'string') out.push(x); else walk(x) }
  }
  walk(value)
  return [...new Set(out)].sort()
}

beforeEach(() => { memory.db = createMemorySupabase(seed()) })

describe('the rule', () => {
  it('View members sees everyone\'s address; otherwise only their own', () => {
    expect(memberEmailVisibility({ actorId: 'zoe', permissions: new Set(['team.view_members']) } as any)('ben', 'ben@example.com')).toBe('ben@example.com')
    const limited = memberEmailVisibility({ actorId: 'zoe', permissions: new Set(['tasks.view_own']) } as any)
    expect(limited('ben', 'ben@example.com')).toBeNull()
    expect(limited('zoe', 'zoe@example.com')).toBe('zoe@example.com')
    expect(limited('zoe', '  ')).toBeNull()
  })
})

describe('Process view tasks (loadRunTasks)', () => {
  const load = (actor: string, perms: string[]) => loadRunTasks(ctx(actor, perms), { id: RUN, workflow_id: 'wf1' }, { labels: labelsOf(NODES), db: memory.db })

  it('an allowed viewer gets assignees, completed-by, on-behalf-of and redirect targets with emails', async () => {
    const tasks = await load('zoe', ADMIN)
    const review = tasks.find((t) => t.id === 'tk-review')!
    const approve = tasks.find((t) => t.id === 'tk-approve')!
    expect(review.assignees[0]).toMatchObject({ name: 'Sam Taylor', email: 'sam@example.com', status: 'queued' })
    expect(approve.completed_by).toMatchObject({ name: 'Mia Park', email: 'mia@example.com' })
    expect(approve.completed_on_behalf_of).toMatchObject({ name: 'Ben Ode', email: 'ben@example.com' })
    const redirect = approve.history.find((h) => h.kind === 'redirected')!
    expect(redirect.actor).toMatchObject({ email: 'tom@example.com' })
    expect(redirect.to_people).toEqual([expect.objectContaining({ id: 'ben', email: 'ben@example.com' })])
  })

  it('a viewer without View members gets no addresses (not even empty keys)', async () => {
    const tasks = await load('zoe', NO_MEMBERS)
    expect(emailsIn(tasks)).toEqual([])
    expect('email' in tasks.find((t) => t.id === 'tk-review')!.assignees[0]).toBe(false)
    expect(tasks.find((t) => t.id === 'tk-approve')!.completed_by?.name).toBe('Mia Park')
  })

  it('…except their own', async () => {
    const tasks = await load('andy', NO_MEMBERS)
    expect(emailsIn(tasks)).toEqual(['sam@example.com'])
  })
})

describe('Timeline (getRunTimeline) and its text copy', () => {
  it('an allowed viewer: the starter, actors, on-behalf-of and the people a line names carry emails', async () => {
    const tl = await getRunTimeline(ctx('zoe', ADMIN), RUN)
    expect(tl.header.started_by).toMatchObject({ name: 'Ivan Starter', email: 'ivan@example.com' })
    expect(emailsIn(tl)).toEqual(['ben@example.com', 'ivan@example.com', 'mia@example.com', 'sam@example.com', 'tom@example.com'])
    const now = tl.events.find((e) => e.kind === 'now')!
    expect(now.people).toEqual([expect.objectContaining({ name: 'Sam Taylor', email: 'sam@example.com' })])
    const text = timelineAsText(tl)
    expect(text).toContain('started by Ivan Starter <ivan@example.com>')
    expect(text).toContain('Sam Taylor <sam@example.com>')
  })

  it('a viewer without View members: names only, no address anywhere (payload or copy)', async () => {
    const tl = await getRunTimeline(ctx('zoe', NO_MEMBERS), RUN)
    expect(tl.header.started_by?.name).toBe('Ivan Starter')
    expect(emailsIn(tl)).toEqual([])
    expect(tl.events.every((e) => !e.people?.length)).toBe(true)
    expect(timelineAsText(tl)).not.toMatch(/@example\.com/)
    expect(JSON.stringify(tl)).not.toMatch(/@example\.com/)
  })
})

describe('rendering', () => {
  const task = (email?: string) => ({
    id: 'tk1', node_id: 'review', step_name: 'Self review', title: 'Self review', status: 'waiting' as const, open: true, has_form: false, team: null,
    assignees: [{ id: 'andy', name: 'Sam Taylor', avatar_url: null, ...(email ? { email } : {}), role: 'assignee' as const, status: 'queued' as const }],
    waiting_since: null, due_date: null, completed_at: null, completed_by: null, completed_on_behalf_of: null, outcome: null,
    can_open: true, can_act: 'assignee' as const, access: 'assignee' as const, on_behalf_of: null, href: '/tasks/tk1', history: [],
  })

  it('the people chip and the header chip show the address (and the copy button) when the payload has it', () => {
    const out = renderToStaticMarkup(createElement(RunTaskPeople, { task: task('sam@example.com') }))
    expect(out).toContain('Waiting to accept')
    expect(out).toContain('sam@example.com')
    expect(out).toContain('data-person-email-button')
    expect(renderToStaticMarkup(createElement(RunWaitingChip, { tasks: [task('sam@example.com')] }))).toContain('sam@example.com')
  })

  it('nothing when it doesn\'t', () => {
    const out = renderToStaticMarkup(createElement(RunTaskPeople, { task: task() }))
    expect(out).not.toContain('@')
    expect(out).not.toContain('data-person-email')
  })
})
