/**
 * Favourite reports: lib/favorites/menu.ts (pure merge / order rules),
 * lib/services/report-favorites.ts, lib/services/favorites.ts (the side
 * menu's one list of apps and reports) and the app favourites' share of the
 * combined order:
 *  - add / remove, per person per workspace; idempotent;
 *  - no favourite for a report the person can't see (404: another person's
 *    private report, a restricted one, another workspace's), and a favourite
 *    disappears (silently, its name never sent) when access is lost — and
 *    comes back with it;
 *  - apps and reports in one order: a new favourite goes last across both,
 *    drag across kinds, and the single-kind reorders keep the other kind's
 *    places;
 *  - the migration not applied: report favourites are listed as pending and
 *    favourite apps keep working.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import type { ServiceContext } from '@/lib/services/context'
import * as reportFavorites from '@/lib/services/report-favorites'
import * as appFavorites from '@/lib/services/app-favorites'
import * as menu from '@/lib/services/favorites'
import {
  MAX_FAVORITE_REPORTS, favoriteKey, mergeFavorites, mixedReorder, nextSlotPosition, onReportPage, parseFavoriteKey, replaceKindOrder, reportHref, visibleFavoriteReports,
} from '@/lib/favorites/menu'
import { createMemorySupabase } from './fixtures/supabase-memory'
import { publishSeededApps } from './fixtures/app-drafts'

const T = 'tenant-a'
const B = 'tenant-b'
const MEMBER = '0a000000-0000-4000-8000-000000000002'
const OTHER = '0a000000-0000-4000-8000-000000000003'
const HR = '0d000000-0000-4000-8000-000000000002'
const OWN = '0f000000-0000-4000-8000-000000000001'
const SHARED = '0f000000-0000-4000-8000-000000000002'
const PRIVATE = '0f000000-0000-4000-8000-000000000003'
const ELSEWHERE = '0f000000-0000-4000-8000-000000000004'
const RUNS = '0f000000-0000-4000-8000-000000000005'
const STAMP = '2026-11-20T10:00:00.000Z'

const report = (id: string, name: string, created_by: string, is_shared: boolean, config: Record<string, unknown> = { data_source: 'tasks', visualization: 'bar' }, tenant = T) => ({
  id, tenant_id: tenant, name, created_by, is_shared, config, created_at: STAMP, updated_at: STAMP,
})

function seed() {
  const db = createMemorySupabase({
    apps: [{ id: HR, tenant_id: T, slug: 'hr', name: 'HR', subtitle: null, description: null, icon: 'Briefcase', color: null, menu: [], settings: {}, created_by: OTHER, created_at: STAMP, updated_at: STAMP }],
    app_pages: [{ id: '0e000000-0000-4000-8000-0000000000a4', tenant_id: T, app_id: HR, slug: 'home', title: 'HR home', icon: null, position: 0, layout: { widgets: [] }, filters: [], created_at: STAMP, updated_at: STAMP }],
    app_audience: [{ id: 'a2', tenant_id: T, app_id: HR, principal_type: 'user', principal_id: MEMBER, app_role: 'viewer' }],
    app_editors: [],
    app_favorites: [],
    report_favorites: [],
    reports: [
      report(OWN, 'My pipeline', MEMBER, false, { data_source: 'tasks', visualization: 'pie' }),
      report(SHARED, 'Team ageing', OTHER, true),
      report(PRIVATE, 'Secret salaries', OTHER, false),
      report(ELSEWHERE, 'Elsewhere', MEMBER, true, undefined, B),
      // Needs workflows.view_runs, which the member doesn't hold.
      report(RUNS, 'Run failures', OTHER, true, { data_source: 'workflow_runs', visualization: 'table' }),
    ],
    user_teams: [], user_roles: [],
    users: [MEMBER, OTHER].map((id) => ({ id, team_id: null, display_name: `User ${id.slice(-1)}`, email: `${id.slice(-1)}@example.com` })),
    user_memberships: [MEMBER, OTHER].map((user_id) => ({ user_id, tenant_id: T, is_active: true })),
    teams: [], roles: [], forms: [], workflows: [], custom_tables: [], agents: [], integration_references: [], object_permissions: [],
    tenants: [{ id: T, settings: {} }, { id: B, settings: {} }],
  }, { uuids: true })
  publishSeededApps(db)
  return db
}

let db: ReturnType<typeof seed>
const ctx = (actorId: string | null, permissions: string[] = ['apps.view', 'reports.view', 'tasks.view_all'], tenantId = T): ServiceContext => ({
  db: db as any, supabase: db as any, tenantId, actorId, permissions: new Set(permissions),
  resourceScopes: { workflow_ids: [], table_ids: [] }, authKind: 'api_key', source: 'api',
}) as ServiceContext

const shownReports = async (c = ctx(MEMBER)) => (await reportFavorites.listFavoriteReports(c)).reports.map((r) => r.name)
const shownMenu = async (c = ctx(MEMBER)) => (await menu.listFavorites(c)).items.map((i) => `${i.kind}:${i.name}`)

beforeEach(() => { db = seed() })

describe('favourites menu: pure rules', () => {
  const app = (id: string, position: number, favorited_at = STAMP) => ({ id, slug: id, name: id, subtitle: null, icon: null, color: null, home_page: null, position, expanded: false, favorited_at })
  const rep = (id: string, position: number, favorited_at = STAMP) => ({ id, name: id, visualization: null, position, favorited_at })

  it('merges apps and reports by position (then when added, then kind)', () => {
    const items = mergeFavorites([app('a1', 0), app('a2', 3)], [rep('r1', 1), rep('r2', 2)])
    expect(items.map((i) => `${i.kind}:${i.id}`)).toEqual(['app:a1', 'report:r1', 'report:r2', 'app:a2'])
    expect(mergeFavorites([app('a', 1, '2026-01-02')], [rep('r', 1, '2026-01-01')]).map((i) => i.kind)).toEqual(['report', 'app'])
  })

  it('keys round-trip; anything else is not a key', () => {
    expect(parseFavoriteKey(favoriteKey('report', 'ABC'))).toEqual({ kind: 'report', id: 'abc' })
    expect(parseFavoriteKey('form:1')).toBeNull()
    expect(parseFavoriteKey('')).toBeNull()
  })

  const slots = [
    { kind: 'app' as const, id: 'a1', position: 0 },
    { kind: 'report' as const, id: 'r1', position: 1 },
    { kind: 'app' as const, id: 'a2', position: 2 },
    { kind: 'report' as const, id: 'r2', position: 3 },
  ]

  it('mixed reorder: requested first, the rest keep their order; unknown keys ignored', () => {
    expect(mixedReorder(slots, ['report:r2', 'app:a2', 'app:zzz', 'report:r2']).map((s) => s.id)).toEqual(['r2', 'a2', 'a1', 'r1'])
    expect(mixedReorder(slots, []).map((s) => s.id)).toEqual(['a1', 'r1', 'a2', 'r2'])
  })

  it('a single-kind reorder fills that kind\'s places; the other kind stays put', () => {
    expect(replaceKindOrder(slots, 'app', ['a2', 'a1']).map((s) => s.id)).toEqual(['a2', 'r1', 'a1', 'r2'])
    expect(replaceKindOrder(slots, 'report', ['r2']).map((s) => s.id)).toEqual(['a1', 'r2', 'a2', 'r1'])
  })

  it('a new favourite goes after the last of either kind; renumber past the cap', () => {
    expect(nextSlotPosition(slots)).toBe(4)
    expect(nextSlotPosition([{ kind: 'report', id: 'x', position: 1000 }])).toBeNull()
  })

  it('shows only visible reports, in order, capped', () => {
    const rows = [{ report_id: 'b', position: 2 }, { report_id: 'a', position: 0 }, { report_id: 'gone', position: 1 }]
    expect(visibleFavoriteReports(rows, [{ id: 'a', name: 'A', visualization: 'pie' }, { id: 'b', name: 'B', visualization: null }]).map((r) => [r.id, r.position, r.visualization]))
      .toEqual([['a', 0, 'pie'], ['b', 2, null]])
    const many = Array.from({ length: MAX_FAVORITE_REPORTS + 3 }, (_, i) => ({ report_id: `r${i}`, position: i }))
    expect(visibleFavoriteReports(many, many.map((r) => ({ id: r.report_id, name: r.report_id, visualization: null })))).toHaveLength(MAX_FAVORITE_REPORTS)
  })

  it('report links and the page you are on', () => {
    expect(reportHref(OWN)).toBe(`/reports/${OWN}`)
    expect(onReportPage(OWN, `/reports/${OWN}`)).toBe(true)
    expect(onReportPage(OWN, '/reports')).toBe(false)
    expect(onReportPage(OWN, `/reports/${SHARED}`)).toBe(false)
  })
})

describe('favourite reports: service', () => {
  it('adds own and shared reports, lists in order, removes; idempotent', async () => {
    expect(await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, true)).toEqual({ report_id: SHARED, favorite: true })
    await reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)
    await reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)
    expect(await shownReports()).toEqual(['Team ageing', 'My pipeline'])
    const list = await reportFavorites.listFavoriteReports(ctx(MEMBER))
    expect(list).toMatchObject({ total: 2, max: MAX_FAVORITE_REPORTS })
    expect(list.reports[1]).toMatchObject({ id: OWN, name: 'My pipeline', visualization: 'pie', position: 1 })
    expect(db.tables.report_favorites.every((r: any) => r.tenant_id === T && r.user_id === MEMBER)).toBe(true)
    expect(await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, false)).toEqual({ report_id: SHARED, favorite: false })
    await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, false)
    expect(await shownReports()).toEqual(['My pipeline'])
  })

  it('no favourite for a report the person can\'t see (404, same as a missing one)', async () => {
    for (const id of [PRIVATE, ELSEWHERE, RUNS, '0f000000-0000-4000-8000-0000000000ff', 'not-a-uuid']) {
      await expect(reportFavorites.setReportFavorite(ctx(MEMBER), id, true)).rejects.toMatchObject({ status: 404 })
    }
    // Without reports.view at all.
    await expect(reportFavorites.setReportFavorite(ctx(MEMBER, ['apps.view']), OWN, true)).rejects.toMatchObject({ status: 404 })
    expect(db.tables.report_favorites).toHaveLength(0)
  })

  it('a restricted report (object grants): can\'t be added, and a stored favourite of one is hidden', async () => {
    await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, true)
    // A grant for someone else restricts the report to them.
    db.tables.object_permissions.push({ tenant_id: T, object_type: 'report', object_id: SHARED, user_id: OTHER, role_id: null, team_id: null, can_view: true, can_edit: false, can_delete: false, can_execute: false })
    const restricted = await reportFavorites.listFavoriteReports(ctx(MEMBER))
    expect(restricted.reports).toEqual([])
    expect(JSON.stringify(restricted)).not.toContain('Team ageing')
    await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, false)
    await expect(reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, true)).rejects.toMatchObject({ status: 404 })
  })

  it('a favourite disappears silently (no name) when access is lost, and comes back with it', async () => {
    await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, true)
    await reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)
    const shared = db.tables.reports.find((r: any) => r.id === SHARED)!
    shared.is_shared = false
    const hidden = await reportFavorites.listFavoriteReports(ctx(MEMBER))
    expect(hidden.reports.map((r) => r.name)).toEqual(['My pipeline'])
    expect(JSON.stringify(hidden)).not.toContain('Team ageing')
    expect(JSON.stringify(await menu.listFavorites(ctx(MEMBER)))).not.toContain('Team ageing')
    // The row stays; access back restores it in its place.
    expect(db.tables.report_favorites).toHaveLength(2)
    shared.is_shared = true
    expect(await shownReports()).toEqual(['Team ageing', 'My pipeline'])
    // Without reports.view nothing is listed (and the combined list leaves reports out).
    expect(await shownReports(ctx(MEMBER, ['apps.view']))).toEqual([])
    // Removing works after access is lost.
    shared.is_shared = false
    await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, false)
    expect(db.tables.report_favorites).toHaveLength(1)
  })

  it('a report whose source the person may no longer read is hidden', async () => {
    db.tables.report_favorites.push({ tenant_id: T, user_id: MEMBER, report_id: RUNS, position: 0, created_at: STAMP })
    expect(await shownReports()).toEqual([])
    expect(await shownReports(ctx(MEMBER, ['reports.view', 'workflows.view_runs']))).toEqual(['Run failures'])
  })

  it('other workspaces and other people: never shown', async () => {
    await reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)
    db.tables.report_favorites.push({ tenant_id: B, user_id: MEMBER, report_id: ELSEWHERE, position: 0, created_at: STAMP })
    // A forged row claiming this workspace for the other workspace's report.
    db.tables.report_favorites.push({ tenant_id: T, user_id: MEMBER, report_id: ELSEWHERE, position: 5, created_at: STAMP })
    expect(await shownReports()).toEqual(['My pipeline'])
    expect(await shownReports(ctx(MEMBER, ['reports.view', 'tasks.view_all'], B))).toEqual(['Elsewhere'])
    expect(await shownReports(ctx(OTHER))).toEqual([])
  })

  it('caps favourites at the maximum (counting the ones shown)', async () => {
    for (let i = 0; i < MAX_FAVORITE_REPORTS; i++) {
      const id = `0f000000-0000-4000-8000-1000000000${String(i).padStart(2, '0')}`
      db.tables.reports.push(report(id, `R ${i}`, MEMBER, false))
      db.tables.report_favorites.push({ tenant_id: T, user_id: MEMBER, report_id: id, position: i, created_at: STAMP })
    }
    await expect(reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)).rejects.toMatchObject({ status: 400 })
  })

  it('needs a person (a tenant-wide key gets 403)', async () => {
    await expect(reportFavorites.listFavoriteReports(ctx(null))).rejects.toMatchObject({ status: 403 })
    await expect(reportFavorites.setReportFavorite(ctx(null), OWN, true)).rejects.toMatchObject({ status: 403 })
    await expect(menu.listFavorites(ctx(null))).rejects.toMatchObject({ status: 403 })
  })

  it('migration not applied: reports listed as pending, writes 503, favourite apps unaffected', async () => {
    const original = db.from.bind(db)
    ;(db as any).from = (table: string) => {
      if (table !== 'report_favorites') return original(table)
      const error = { code: '42P01', message: 'relation "public.report_favorites" does not exist' }
      const chain: any = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? (resolve: any) => resolve({ data: null, error }) : () => chain) })
      return chain
    }
    expect(await reportFavorites.listFavoriteReports(ctx(MEMBER))).toMatchObject({ reports: [], migration_pending: true })
    await expect(reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)).rejects.toMatchObject({ status: 503 })
    await appFavorites.setAppFavorite(ctx(MEMBER), HR, true)
    expect((await appFavorites.listFavoriteApps(ctx(MEMBER))).apps.map((a) => a.slug)).toEqual(['hr'])
    expect(await menu.listFavorites(ctx(MEMBER))).toMatchObject({ total: 1, migration_pending: true })
  })
})

describe('favourites menu: apps and reports in one order', () => {
  it('a new favourite goes last across both kinds', async () => {
    await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, true)
    await appFavorites.setAppFavorite(ctx(MEMBER), HR, true)
    await reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)
    expect(await shownMenu()).toEqual(['report:Team ageing', 'app:HR', 'report:My pipeline'])
  })

  it('drag across kinds (mixed reorder) is stored in both tables', async () => {
    await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, true)
    await appFavorites.setAppFavorite(ctx(MEMBER), HR, true)
    await reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)
    const list = await menu.reorderFavorites(ctx(MEMBER), [favoriteKey('report', OWN), favoriteKey('app', HR), 'report:not-a-favourite'])
    expect(list.items.map((i) => `${i.kind}:${i.name}`)).toEqual(['report:My pipeline', 'app:HR', 'report:Team ageing'])
    expect(db.tables.app_favorites.map((r: any) => r.position)).toEqual([1])
    expect(Object.fromEntries(db.tables.report_favorites.map((r: any) => [r.report_id, r.position]))).toEqual({ [OWN]: 0, [SHARED]: 2 })
    expect(await shownMenu()).toEqual(['report:My pipeline', 'app:HR', 'report:Team ageing'])
  })

  it('the app-only and report-only reorders keep the other kind\'s places', async () => {
    const SECOND_APP = '0d000000-0000-4000-8000-000000000009'
    db.tables.apps.push({ ...db.tables.apps[0], id: SECOND_APP, slug: 'ops', name: 'Ops' })
    db.tables.app_pages.push({ ...db.tables.app_pages[0], id: '0e000000-0000-4000-8000-0000000000b1', app_id: SECOND_APP })
    db.tables.app_audience.push({ id: 'a9', tenant_id: T, app_id: SECOND_APP, principal_type: 'user', principal_id: MEMBER, app_role: 'viewer' })
    publishSeededApps(db)
    await appFavorites.setAppFavorite(ctx(MEMBER), HR, true)
    await reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)
    await appFavorites.setAppFavorite(ctx(MEMBER), SECOND_APP, true)
    await reportFavorites.setReportFavorite(ctx(MEMBER), SHARED, true)
    expect(await shownMenu()).toEqual(['app:HR', 'report:My pipeline', 'app:Ops', 'report:Team ageing'])
    await appFavorites.reorderFavoriteApps(ctx(MEMBER), [SECOND_APP])
    expect(await shownMenu()).toEqual(['app:Ops', 'report:My pipeline', 'app:HR', 'report:Team ageing'])
    await reportFavorites.reorderFavoriteReports(ctx(MEMBER), [SHARED])
    expect(await shownMenu()).toEqual(['app:Ops', 'report:Team ageing', 'app:HR', 'report:My pipeline'])
  })

  it('a person without apps access gets only reports, and the reverse', async () => {
    await appFavorites.setAppFavorite(ctx(MEMBER), HR, true)
    await reportFavorites.setReportFavorite(ctx(MEMBER), OWN, true)
    expect(await shownMenu(ctx(MEMBER, ['reports.view', 'tasks.view_all']))).toEqual(['report:My pipeline'])
    expect(await shownMenu(ctx(MEMBER, ['apps.view']))).toEqual(['app:HR'])
  })
})
