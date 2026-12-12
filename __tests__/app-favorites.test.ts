/**
 * Favourite apps (F2): lib/apps/favorites.ts (pure order / cap / display
 * rules) and lib/services/app-favorites.ts (the side menu's Favourites,
 * REST /home/favorite-apps*, MCP home_favorite_apps*):
 *  - add / remove / reorder / expanded, per person per workspace;
 *  - no favourite for an app the person can't open (404), and a favourite
 *    disappears (silently) when access is lost — and comes back with it;
 *  - another workspace's favourites and apps are never shown;
 *  - an expanded favourite's navigation is the access-filtered entries.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import type { ServiceContext } from '@/lib/services/context'
import * as favorites from '@/lib/services/app-favorites'
import {
  MAX_FAVORITE_APPS, dropFavorite, entryIsActive, groupEntries, moveFavorite, nextFavoritePosition, reorderedIds, visibleFavorites,
} from '@/lib/apps/favorites'
import { createMemorySupabase } from './fixtures/supabase-memory'
import { publishSeededApps } from './fixtures/app-drafts'

const T = 'tenant-a'
const B = 'tenant-b'
const MEMBER = '0a000000-0000-4000-8000-000000000002'
const OUTSIDER = '0a000000-0000-4000-8000-000000000003'
const TEAM = '0b000000-0000-4000-8000-000000000001'
const CLAIMS = '0d000000-0000-4000-8000-000000000001'
const HR = '0d000000-0000-4000-8000-000000000002'
const SECRET = '0d000000-0000-4000-8000-000000000003'
const OTHER_WS = '0d000000-0000-4000-8000-000000000004'
const REPORT = '0f000000-0000-4000-8000-000000000001'
const PRIVATE_REPORT = '0f000000-0000-4000-8000-000000000002'
const STAMP = '2026-11-20T10:00:00.000Z'

const page = (id: string, app: string, slug: string, title: string, position: number, options?: Record<string, unknown>, tenant = T) => ({
  id, tenant_id: tenant, app_id: app, slug, title, icon: null, position, layout: { widgets: [], ...(options ? { options } : {}) }, filters: [], created_at: STAMP, updated_at: STAMP,
})
const app = (id: string, slug: string, name: string, menu: unknown[] = [], tenant = T) => ({
  id, tenant_id: tenant, slug, name, subtitle: null, description: null, icon: 'Briefcase', color: null, menu, settings: {}, created_by: MEMBER, created_at: STAMP, updated_at: STAMP,
})

function seed() {
  const db = createMemorySupabase({
    apps: [
      app(CLAIMS, 'claims', 'Claims', [
        { kind: 'group', label: 'Reporting', items: [
          { kind: 'report', label: 'Ageing report', report_id: REPORT },
          { kind: 'report', label: 'Private ageing', report_id: PRIVATE_REPORT },
        ] },
        { kind: 'page', label: 'Admin shortcut', page_slug: 'admin' },
      ]),
      app(HR, 'hr', 'HR'),
      app(SECRET, 'secret', 'Secret'),
      app(OTHER_WS, 'claims-b', 'Claims elsewhere', [], B),
    ],
    app_pages: [
      page('0e000000-0000-4000-8000-0000000000a1', CLAIMS, 'overview', 'Overview', 0),
      page('0e000000-0000-4000-8000-0000000000a2', CLAIMS, 'admin', 'Admin settings', 1, { hidden: false, min_role: 'contributor' }),
      page('0e000000-0000-4000-8000-0000000000a3', CLAIMS, 'detail', 'Claim detail', 2, { hidden: true, min_role: 'viewer' }),
      page('0e000000-0000-4000-8000-0000000000a4', HR, 'home', 'HR home', 0),
      page('0e000000-0000-4000-8000-0000000000a5', SECRET, 'home', 'Secret home', 0),
      page('0e000000-0000-4000-8000-0000000000a6', OTHER_WS, 'home', 'Elsewhere', 0, undefined, B),
    ],
    app_audience: [
      { id: 'a1', tenant_id: T, app_id: CLAIMS, principal_type: 'team', principal_id: TEAM, app_role: 'viewer' },
      { id: 'a2', tenant_id: T, app_id: HR, principal_type: 'user', principal_id: MEMBER, app_role: 'viewer' },
      { id: 'a3', tenant_id: T, app_id: SECRET, principal_type: 'user', principal_id: OUTSIDER, app_role: 'viewer' },
      { id: 'a4', tenant_id: B, app_id: OTHER_WS, principal_type: 'user', principal_id: MEMBER, app_role: 'viewer' },
    ],
    app_editors: [],
    app_favorites: [],
    user_teams: [{ id: 'ut1', user_id: MEMBER, team_id: TEAM, 'team.tenant_id': T }],
    user_roles: [],
    users: [MEMBER, OUTSIDER].map((id) => ({ id, team_id: null, display_name: `User ${id.slice(-1)}`, email: `${id.slice(-1)}@example.com` })),
    user_memberships: [MEMBER, OUTSIDER].map((user_id) => ({ user_id, tenant_id: T, is_active: true })),
    teams: [{ id: TEAM, tenant_id: T, name: 'Claims team' }],
    reports: [
      { id: REPORT, tenant_id: T, name: 'Ageing', is_shared: true, created_by: OUTSIDER },
      { id: PRIVATE_REPORT, tenant_id: T, name: 'Private', is_shared: false, created_by: OUTSIDER },
    ],
    roles: [], forms: [], workflows: [], custom_tables: [], agents: [], integration_references: [], object_permissions: [], tenants: [{ id: T, settings: {} }, { id: B, settings: {} }],
  }, { uuids: true })
  publishSeededApps(db)
  return db
}

let db: ReturnType<typeof seed>
const ctx = (actorId: string | null, permissions: string[] = ['apps.view', 'reports.view'], tenantId = T): ServiceContext => ({
  db: db as any, supabase: db as any, tenantId, actorId, permissions: new Set(permissions),
  resourceScopes: { workflow_ids: [], table_ids: [] }, authKind: 'api_key', source: 'api',
}) as ServiceContext

const shown = async (c = ctx(MEMBER)) => (await favorites.listFavoriteApps(c)).apps.map((a) => a.slug)

beforeEach(() => { db = seed() })

describe('favourite apps: pure rules', () => {
  const rows = [
    { app_id: 'c', position: 2, expanded: false },
    { app_id: 'a', position: 0, expanded: true },
    { app_id: 'b', position: 1, expanded: false },
  ]
  const summary = (id: string) => ({ id, slug: id, name: id.toUpperCase(), subtitle: null, icon: null, color: null, home_page: null })

  it('shows the stored order, only apps the person can open', () => {
    expect(visibleFavorites(rows, [summary('c'), summary('a')]).map((f) => [f.id, f.position, f.expanded])).toEqual([['a', 0, true], ['c', 2, false]])
  })

  it('caps what is shown', () => {
    const many = Array.from({ length: MAX_FAVORITE_APPS + 5 }, (_, i) => ({ app_id: `x${i}`, position: i, expanded: false }))
    expect(visibleFavorites(many, many.map((r) => summary(r.app_id)))).toHaveLength(MAX_FAVORITE_APPS)
  })

  it('reorders: requested first, the rest (hidden ones too) keep their order; unknown ids ignored', () => {
    expect(reorderedIds(rows, ['c', 'zzz', 'c'])).toEqual(['c', 'a', 'b'])
    expect(reorderedIds(rows, [])).toEqual(['a', 'b', 'c'])
  })

  it('moves up / down and drops onto another favourite', () => {
    expect(moveFavorite(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b'])
    expect(moveFavorite(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c'])
    expect(moveFavorite(['a', 'b', 'c'], 'c', 1)).toEqual(['a', 'b', 'c'])
    expect(dropFavorite(['a', 'b', 'c'], 'a', 'c')).toEqual(['b', 'c', 'a'])
    expect(dropFavorite(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b'])
  })

  it('a new favourite goes last; renumbering is needed past the position cap', () => {
    expect(nextFavoritePosition([])).toBe(0)
    expect(nextFavoritePosition(rows)).toBe(3)
    expect(nextFavoritePosition([{ app_id: 'a', position: 1000, expanded: false }])).toBeNull()
  })

  it('marks the page you are on and groups entries by menu group', () => {
    expect(entryIsActive('/apps/claims/overview', '/apps/claims/overview')).toBe(true)
    expect(entryIsActive('/apps/claims/overview?f.region=emea', '/apps/claims/overview')).toBe(true)
    expect(entryIsActive('/apps/claims/overview?panel=x', '/apps/claims/overview')).toBe(false)
    expect(entryIsActive('https://example.com/apps/claims/overview', '/apps/claims/overview')).toBe(false)
    expect(groupEntries([{ group: null, k: 1 }, { group: 'R', k: 2 }, { group: 'R', k: 3 }, { group: null, k: 4 }]).map((g) => [g.group, g.items.length]))
      .toEqual([[null, 1], ['R', 2], [null, 1]])
  })
})

describe('favourite apps: service', () => {
  it('adds, lists in order, removes (by id or slug); idempotent', async () => {
    expect(await favorites.setAppFavorite(ctx(MEMBER), 'hr', true)).toEqual({ app_id: HR, favorite: true })
    await favorites.setAppFavorite(ctx(MEMBER), CLAIMS, true)
    await favorites.setAppFavorite(ctx(MEMBER), CLAIMS, true)
    expect(await shown()).toEqual(['hr', 'claims'])
    const list = await favorites.listFavoriteApps(ctx(MEMBER))
    expect(list).toMatchObject({ total: 2, max: MAX_FAVORITE_APPS })
    expect(list.apps[0]).toMatchObject({ id: HR, name: 'HR', icon: 'Briefcase', home_page: 'home', position: 0, expanded: false })
    expect(db.tables.app_favorites).toHaveLength(2)
    expect(db.tables.app_favorites.every((r: any) => r.tenant_id === T && r.user_id === MEMBER)).toBe(true)
    expect(await favorites.setAppFavorite(ctx(MEMBER), 'hr', false)).toEqual({ app_id: HR, favorite: false })
    await favorites.setAppFavorite(ctx(MEMBER), HR, false)
    expect(await shown()).toEqual(['claims'])
  })

  it('reorders, and keeps the expanded state per favourite', async () => {
    await favorites.setAppFavorite(ctx(MEMBER), HR, true)
    await favorites.setAppFavorite(ctx(MEMBER), CLAIMS, true)
    const list = await favorites.reorderFavoriteApps(ctx(MEMBER), [CLAIMS, HR])
    expect(list.apps.map((a) => [a.slug, a.position])).toEqual([['claims', 0], ['hr', 1]])
    expect(await favorites.setFavoriteAppExpanded(ctx(MEMBER), 'claims', true)).toEqual({ app_id: CLAIMS, expanded: true })
    expect((await favorites.listFavoriteApps(ctx(MEMBER))).apps.map((a) => a.expanded)).toEqual([true, false])
    // Not a favourite: 404.
    await expect(favorites.setFavoriteAppExpanded(ctx(MEMBER), SECRET, true)).rejects.toMatchObject({ status: 404 })
  })

  it('no favourite for an app the person cannot open (404), nor another workspace\'s app', async () => {
    await expect(favorites.setAppFavorite(ctx(MEMBER), SECRET, true)).rejects.toMatchObject({ status: 404 })
    await expect(favorites.setAppFavorite(ctx(MEMBER), OTHER_WS, true)).rejects.toMatchObject({ status: 404 })
    await expect(favorites.setAppFavorite(ctx(MEMBER), 'claims-b', true)).rejects.toMatchObject({ status: 404 })
    expect(db.tables.app_favorites).toHaveLength(0)
  })

  it('a favourite disappears silently when access is lost, and comes back with it', async () => {
    await favorites.setAppFavorite(ctx(MEMBER), HR, true)
    await favorites.setAppFavorite(ctx(MEMBER), CLAIMS, true)
    const audience = db.tables.app_audience.find((a: any) => a.id === 'a2')!
    db.tables.app_audience.splice(db.tables.app_audience.indexOf(audience), 1)
    expect(await shown()).toEqual(['claims'])
    // Without Use apps at all: nothing.
    expect(await shown(ctx(MEMBER, ['reports.view']))).toEqual([])
    db.tables.app_audience.push(audience)
    expect(await shown()).toEqual(['hr', 'claims'])
  })

  it('other workspaces: their rows are never shown here, and this workspace\'s rows never there', async () => {
    await favorites.setAppFavorite(ctx(MEMBER), HR, true)
    // A row for the other workspace's app (as added there).
    db.tables.app_favorites.push({ tenant_id: B, user_id: MEMBER, app_id: OTHER_WS, position: 0, expanded: false, created_at: STAMP })
    expect(await shown()).toEqual(['hr'])
    expect(await shown(ctx(MEMBER, ['apps.view'], B))).toEqual(['claims-b'])
    // A forged row claiming this workspace for the other workspace's app is still not shown (access rules).
    db.tables.app_favorites.push({ tenant_id: T, user_id: MEMBER, app_id: OTHER_WS, position: 9, expanded: false, created_at: STAMP })
    expect(await shown()).toEqual(['hr'])
  })

  it('another person\'s favourites are not mine', async () => {
    await favorites.setAppFavorite(ctx(MEMBER), CLAIMS, true)
    expect(await shown(ctx(OUTSIDER))).toEqual([])
  })

  it('caps favourites at the maximum (counting the ones shown)', async () => {
    for (let i = 0; i < MAX_FAVORITE_APPS; i++) {
      const id = `0d000000-0000-4000-8000-1000000000${String(i).padStart(2, '0')}`
      db.tables.apps.push({ ...app(id, `app-${i}`, `App ${i}`), published_version: null })
      db.tables.app_audience.push({ id: `cap${i}`, tenant_id: T, app_id: id, principal_type: 'user', principal_id: MEMBER, app_role: 'viewer' })
      db.tables.app_favorites.push({ tenant_id: T, user_id: MEMBER, app_id: id, position: i, expanded: false, created_at: STAMP })
    }
    // Never published apps are hidden from their audience: these don't count yet.
    await favorites.setAppFavorite(ctx(MEMBER), HR, true)
    for (const a of db.tables.apps as any[]) if (a.slug.startsWith('app-')) { a.published_version = 1 }
    publishSeededApps(db)
    await expect(favorites.setAppFavorite(ctx(MEMBER), CLAIMS, true)).rejects.toMatchObject({ status: 400 })
  })

  it('needs a person (a tenant-wide key gets 403)', async () => {
    await expect(favorites.listFavoriteApps(ctx(null))).rejects.toMatchObject({ status: 403 })
    await expect(favorites.setAppFavorite(ctx(null), HR, true)).rejects.toMatchObject({ status: 403 })
  })

  it('an expanded favourite\'s navigation: only entries the person may open', async () => {
    const nav = await favorites.getFavoriteAppNavigation(ctx(MEMBER), 'claims')
    expect(nav.slug).toBe('claims')
    const labels = nav.entries.map((e) => e.label)
    // Hidden pages, pages above their app role and reports they can't see are left out.
    expect(labels).toEqual(['Overview', 'Ageing report'])
    expect(nav.entries[0]).toMatchObject({ href: '/apps/claims/overview', kind: 'page', group: null })
    expect(nav.entries[1]).toMatchObject({ group: 'Reporting', kind: 'report' })
    expect(nav.entries[1].href).toMatch(/^\/apps\/claims\/overview\?panel=/)
    // Not an app they can open: 404.
    await expect(favorites.getFavoriteAppNavigation(ctx(MEMBER), 'secret')).rejects.toMatchObject({ status: 404 })
    await expect(favorites.getFavoriteAppNavigation(ctx(MEMBER), OTHER_WS)).rejects.toMatchObject({ status: 404 })
  })
})
