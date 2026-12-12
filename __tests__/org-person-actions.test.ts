/**
 * The org chart's person panel: manager actions (components/org/person-sheet.tsx).
 *
 *  - getPersonActions (lib/services/org.ts, read org.personActions): a
 *    manager (direct or up the reporting line) gets out of office and their
 *    tasks; an admin with tasks.manage_delegations gets out of office only;
 *    a peer, yourself or someone without task permissions gets none;
 *  - out of office for a report goes through the delegations service: it
 *    is saved, audited as made for someone else (basis manager) and the
 *    person is told; a non-manager is refused server-side and nothing is
 *    written; the My team read refuses a person outside the reporting line;
 *  - the panel renders the actions only when the read grants some, and
 *    reuses the shared out-of-office dialog and My team link.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))
vi.mock('@/lib/email', () => ({ outboundEmailBudget: async () => ({ ok: true, retryAfterMs: 0 }), allowedWorkspaceFrom: async (_t: string, f?: string | null) => ({ ok: true, from: f || undefined }), sendEmail: vi.fn(async () => ({ ok: true })) }))
vi.mock('@/lib/jobs/delegations', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/jobs/delegations')>()
  return { ...actual, syncDelegationsForPerson: vi.fn(async () => ({ moved: 0, returned: 0, kept: 0, more: false })), endDelegationNow: vi.fn(async () => {}) }
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { writeAudit } from '@/lib/audit-log'
import { getPersonActions } from '@/lib/services/org'
import { getOutOfOffice, setOutOfOffice } from '@/lib/services/delegations'
import { listReportTasks } from '@/lib/services/manager-tasks'
import type { ServiceContext } from '@/lib/services/context'
import { UI_READS } from '@/lib/services/ui-reads'
import { outOfOfficeKey } from '@/hooks/use-out-of-office'
import { PersonDetails } from '@/components/org/person-sheet'
import { createMemorySupabase } from './fixtures/supabase-memory'

/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
// ceo → olivia → sofia → james; olivia → noah (sofia's peer); adm (admin, outside the line)
const U = { ceo: id(1), olivia: id(2), sofia: id(3), james: id(4), noah: id(5), adm: id(6) }
const T = id(100)

let db: ReturnType<typeof createMemorySupabase>
function seed() {
  const m = (user_id: string, manager_user_id: string | null) => ({ tenant_id: T, user_id, manager_user_id, is_active: true })
  return createMemorySupabase({
    user_memberships: [m(U.ceo, null), m(U.olivia, U.ceo), m(U.sofia, U.olivia), m(U.james, U.sofia), m(U.noah, U.olivia), m(U.adm, null)],
    users: Object.entries(U).map(([name, uid]) => ({ id: uid, tenant_id: T, display_name: name[0].toUpperCase() + name.slice(1), email: `${name}@example.test` })),
    out_of_office: [], task_delegations: [], task_delegation_log: [], notifications: [], tasks: [], workflow_runs: [], task_escalations: [], workflows: [],
  })
}
const MEMBER = ['tasks.view_own', 'tasks.assign', 'team.view_members']
const ctxAs = (actorId: string | null, perms: string[] = MEMBER): ServiceContext => ({
  supabase: db as any, db: db as any, tenantId: T, actorId, permissions: new Set(perms), authKind: 'api_key', source: 'api',
})

beforeEach(() => { db = seed(); vi.mocked(writeAudit).mockClear() })

describe('getPersonActions (org.personActions)', () => {
  it('a direct manager: out of office and their tasks (direct)', async () => {
    expect(await getPersonActions(ctxAs(U.olivia), U.sofia)).toEqual({ user_id: U.sofia, basis: 'manager', out_of_office: true, tasks: { indirect: false } })
  })
  it('a manager further up the line: tasks as an indirect report', async () => {
    expect(await getPersonActions(ctxAs(U.ceo), U.james)).toMatchObject({ basis: 'manager', out_of_office: true, tasks: { indirect: true } })
  })
  it('an admin (tasks.manage_delegations) outside the line: out of office only', async () => {
    expect(await getPersonActions(ctxAs(U.adm, [...MEMBER, 'tasks.manage_delegations']), U.sofia)).toMatchObject({ basis: 'admin', out_of_office: true, tasks: null })
  })
  it('an admin who is also their manager reads as manager', async () => {
    expect(await getPersonActions(ctxAs(U.olivia, [...MEMBER, 'tasks.manage_delegations']), U.sofia)).toMatchObject({ basis: 'manager', tasks: { indirect: false } })
  })
  it('no actions: a peer, a report looking up, yourself, no task permissions', async () => {
    const none = { basis: null, out_of_office: false, tasks: null }
    expect(await getPersonActions(ctxAs(U.noah), U.sofia)).toMatchObject(none)
    expect(await getPersonActions(ctxAs(U.james), U.sofia)).toMatchObject(none)
    expect(await getPersonActions(ctxAs(U.sofia), U.sofia)).toMatchObject(none)
    expect(await getPersonActions(ctxAs(U.sofia), 'me')).toMatchObject(none)
    expect(await getPersonActions(ctxAs(U.olivia, ['org.view']), U.sofia)).toMatchObject(none)
  })
  it('someone outside the workspace is not found (nothing echoed back)', async () => {
    await expect(getPersonActions(ctxAs(U.olivia, [...MEMBER, 'tasks.manage_delegations']), id(999))).rejects.toMatchObject({ code: 'not_found' })
    await expect(getPersonActions(ctxAs(U.noah), id(999))).rejects.toMatchObject({ code: 'not_found' })
  })
  it('is a permissioned UI read (task permissions)', () => {
    expect((UI_READS as any)['org.personActions'].perm).toEqual(['tasks.view_own', 'tasks.view_all'])
  })
})

describe('out of office for a report goes through the delegations service', () => {
  it('a manager sets it: saved, audited for someone else (basis manager), the person told', async () => {
    const view = await setOutOfOffice(ctxAs(U.olivia), { user_id: U.sofia, enabled: true, message: 'On leave' })
    expect(view).toMatchObject({ enabled: true, active: true, basis: 'manager', message: 'On leave', user: { id: U.sofia } })
    expect(db.tables.out_of_office).toEqual([expect.objectContaining({ user_id: U.sofia, enabled: true, set_by: U.olivia })])
    const entry = vi.mocked(writeAudit).mock.calls.map(([e]) => e).find((e: any) => e.objectType === 'out_of_office') as any
    expect(entry).toMatchObject({ objectId: U.sofia, action: 'toggle', summary: 'Turned on out of office for Sofia', actorId: U.olivia })
    expect(entry.metadata).toMatchObject({ subject_id: U.sofia, basis: 'manager' })
    expect(db.tables.notifications).toEqual([expect.objectContaining({ user_id: U.sofia, type: 'delegation', title: 'Olivia changed your out of office / delegations' })])
  })

  it('a non-manager is refused server-side and nothing is written', async () => {
    await expect(setOutOfOffice(ctxAs(U.noah), { user_id: U.sofia, enabled: true })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(getOutOfOffice(ctxAs(U.james), { user_id: U.sofia })).rejects.toMatchObject({ code: 'forbidden' })
    expect(db.tables.out_of_office).toEqual([])
    expect(db.tables.notifications).toEqual([])
    expect(vi.mocked(writeAudit)).not.toHaveBeenCalled()
  })

  it('the My team read (View tasks) refuses a person outside the reporting line', async () => {
    await expect(listReportTasks(ctxAs(U.sofia), { person: U.noah })).rejects.toMatchObject({ message: 'That person is not one of your reports' })
    // Nobody reports to them: nothing at all.
    expect((await listReportTasks(ctxAs(U.noah), { person: U.sofia })).tasks).toEqual([])
    await expect(listReportTasks(ctxAs(U.ceo), { person: U.james })).rejects.toThrow()
    expect((await listReportTasks(ctxAs(U.ceo), { person: U.james, indirect: true })).reports.map((r) => r.user.id)).toContain(U.james)
  })
})

describe('the person panel', () => {
  const person = {
    id: U.sofia, display_name: 'Sofia Rossi', email: 'sofia@example.test', avatar_url: null, job_title: 'Finance Manager', department: 'Finance', location: null,
    employee_id: null, cost_center: null, profile_source: 'manual', manager_user_id: U.olivia, manager_source: 'manual', direct_report_count: 1, total_report_count: 1,
    manager_chain: [{ id: U.olivia, display_name: 'Olivia Chen', email: null, avatar_url: null, job_title: 'COO', department: null, location: null }],
    direct_reports: [], peers: [], teams: [], org_units: [], projects: null,
  } as any
  const render = (actions: any) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })
    qc.setQueryData(outOfOfficeKey(U.sofia), { user: { id: U.sofia }, enabled: true, active: true, ends_at: '2026-12-12T12:00:00Z', starts_at: null, delegate: { id: U.james, display_name: 'James', email: null }, delegations: [], basis: 'manager' })
    qc.setQueryData(['out-of-office', 'away', U.sofia], {})
    return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(PersonDetails, { person, actions, onNavigate: () => {} })))
  }

  it('shows the actions to a manager, with the out-of-office status', () => {
    const html = render({ user_id: U.sofia, basis: 'manager', out_of_office: true, tasks: { indirect: true } })
    expect(html).toContain('data-person-actions="manager"')
    expect(html).toContain('As their manager')
    expect(html).toContain('data-person-action="out-of-office"')
    expect(html).toContain('Change out of office')
    expect(html).toMatch(/Out of office until [^<]*12[^<]* · tasks go to James/)
    expect(html).toContain(`href="/tasks/team?person=${U.sofia}&amp;indirect=1"`)
    expect(html).toContain(`href="/settings/out-of-office?user=${U.sofia}"`)
  })

  it('an admin outside the line: out of office, no View tasks', () => {
    const html = render({ user_id: U.sofia, basis: 'admin', out_of_office: true, tasks: null })
    expect(html).toContain('As an administrator')
    expect(html).toContain('data-person-action="out-of-office"')
    expect(html).not.toContain('data-person-action="tasks"')
  })

  it('no actions for anyone else (and the name is not repeated in the body)', () => {
    for (const actions of [null, { user_id: U.sofia, basis: null, out_of_office: false, tasks: null }]) {
      const html = render(actions)
      expect(html).not.toContain('data-person-actions')
      expect(html).not.toContain('data-person-action=')
      expect(html).not.toContain('>Sofia Rossi<')
      expect(html).toContain('Not set')
    }
  })

  it('reuses the shared out-of-office dialog (target person) and the sheet body', () => {
    const src = readFileSync(join(process.cwd(), 'components/org/person-sheet.tsx'), 'utf8')
    expect(src).toContain("import { OutOfOfficeDialog } from '@/components/out-of-office/out-of-office-button'")
    expect(src).toMatch(/<OutOfOfficeDialog [^>]*user=\{\{ id: person\.id, name \}\}/)
    expect(src).toContain('<DialogBody')
    expect(readFileSync(join(process.cwd(), 'components/org/unit-sheet.tsx'), 'utf8')).toContain('<DialogBody')
    expect(readFileSync(join(process.cwd(), 'app/(dashboard)/tasks/team/page.tsx'), 'utf8')).toMatch(/params\.get\("person"\)/)
  })
})
