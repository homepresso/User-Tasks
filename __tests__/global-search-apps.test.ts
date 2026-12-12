/**
 * Header search: apps and their pages / menu entries (lib/services/search.ts
 * 'apps' + 'app_pages', lib/services/apps.ts listAppsWithNavigation,
 * lib/apps/nav-search.ts):
 *  - apps the person may open appear, with their home page as the link;
 *  - their pages and menu entries appear (by label, and by app name under the app);
 *  - an app or page / menu entry the person can't open never appears;
 *  - never-published drafts only for their editors (linking to the builder);
 *  - another workspace's apps never appear;
 *  - the published version is what is searched (draft changes stay hidden);
 *  - constant reads, whatever the number of apps.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import type { ServiceContext } from '@/lib/services/context'
import * as search from '@/lib/services/search'
import * as apps from '@/lib/services/apps'
import { navSearchEntries } from '@/lib/apps/nav-search'
import { decodePanels } from '@/lib/apps/panels'
import { createMemorySupabase } from './fixtures/supabase-memory'
import { publishSeededApps } from './fixtures/app-drafts'

const T = 'tenant-a'
const B = 'tenant-b'
const BUILDER = '0a000000-0000-4000-8000-000000000001'
const MEMBER = '0a000000-0000-4000-8000-000000000002'
const OUTSIDER = '0a000000-0000-4000-8000-000000000003'
const EDITOR = '0a000000-0000-4000-8000-000000000004'
const CONTRIB = '0a000000-0000-4000-8000-000000000005'
const TEAM = '0b000000-0000-4000-8000-000000000001'
const CLAIMS = '0d000000-0000-4000-8000-000000000001'
const DRAFT = '0d000000-0000-4000-8000-000000000002'
const SECRET = '0d000000-0000-4000-8000-000000000003'
const OTHER_WS = '0d000000-0000-4000-8000-000000000004'
const REPORT = '0f000000-0000-4000-8000-000000000001'
const PRIVATE_REPORT = '0f000000-0000-4000-8000-000000000002'
const STAMP = '2026-11-20T10:00:00.000Z'

const page = (id: string, app: string, slug: string, title: string, position: number, options?: Record<string, unknown>, tenant = T) => ({
  id, tenant_id: tenant, app_id: app, slug, title, icon: null, position, layout: { widgets: [], ...(options ? { options } : {}) }, filters: [], created_at: STAMP, updated_at: STAMP,
})
const app = (id: string, slug: string, name: string, menu: unknown[] = [], tenant = T) => ({
  id, tenant_id: tenant, slug, name, subtitle: null, description: `${name} description`, icon: null, color: null, menu, settings: {}, created_by: BUILDER, created_at: STAMP, updated_at: STAMP,
})

const CLAIMS_MENU = [
  { kind: 'group', label: 'Reporting', items: [
    { kind: 'report', label: 'Ageing report', report_id: REPORT },
    { kind: 'report', label: 'Private ageing', report_id: PRIVATE_REPORT },
  ] },
  { kind: 'url', label: 'Claims handbook', url: 'https://example.com/handbook', new_tab: true },
  { kind: 'page', label: 'Admin shortcut', page_slug: 'admin', filters: { region: 'emea' } },
  { kind: 'tasks', label: 'My claim tasks', view: 'mine' },
]

function seed() {
  const db = createMemorySupabase({
    apps: [
      app(CLAIMS, 'claims', 'Claims', CLAIMS_MENU),
      app(SECRET, 'secret', 'Secret claims'),
      app(OTHER_WS, 'claims-b', 'Claims elsewhere', [], B),
    ],
    app_pages: [
      page('0e000000-0000-4000-8000-0000000000a1', CLAIMS, 'overview', 'Overview', 0),
      page('0e000000-0000-4000-8000-0000000000a2', CLAIMS, 'admin', 'Admin settings', 1, { hidden: false, min_role: 'contributor' }),
      page('0e000000-0000-4000-8000-0000000000a3', CLAIMS, 'detail', 'Claim detail', 2, { hidden: true, min_role: 'viewer' }),
      page('0e000000-0000-4000-8000-0000000000a4', SECRET, 'home', 'Secret overview', 0),
      page('0e000000-0000-4000-8000-0000000000a5', OTHER_WS, 'home', 'Claims overview elsewhere', 0, undefined, B),
    ],
    app_audience: [
      { id: 'a1', tenant_id: T, app_id: CLAIMS, principal_type: 'team', principal_id: TEAM, app_role: 'viewer' },
      { id: 'a2', tenant_id: T, app_id: CLAIMS, principal_type: 'user', principal_id: CONTRIB, app_role: 'contributor' },
      { id: 'a3', tenant_id: T, app_id: SECRET, principal_type: 'user', principal_id: OUTSIDER, app_role: 'viewer' },
      // Same team id in another workspace: never counts here.
      { id: 'a4', tenant_id: B, app_id: OTHER_WS, principal_type: 'team', principal_id: TEAM, app_role: 'viewer' },
    ],
    app_editors: [{ id: 'e1', tenant_id: T, app_id: CLAIMS, user_id: EDITOR }],
    user_teams: [{ id: 'ut1', user_id: MEMBER, team_id: TEAM, 'team.tenant_id': T }],
    user_roles: [],
    users: [BUILDER, MEMBER, OUTSIDER, EDITOR, CONTRIB].map((id) => ({ id, team_id: null, display_name: `User ${id.slice(-1)}`, email: `${id.slice(-1)}@example.com` })),
    user_memberships: [BUILDER, MEMBER, OUTSIDER, EDITOR, CONTRIB].map((user_id) => ({ user_id, tenant_id: T, is_active: true })),
    teams: [{ id: TEAM, tenant_id: T, name: 'Claims team' }],
    reports: [
      { id: REPORT, tenant_id: T, name: 'Ageing', is_shared: true, created_by: BUILDER },
      { id: PRIVATE_REPORT, tenant_id: T, name: 'Private', is_shared: false, created_by: BUILDER },
    ],
    roles: [], forms: [], workflows: [], custom_tables: [], agents: [], integration_references: [], object_permissions: [], tenants: [{ id: T, settings: {} }],
  }, { uuids: true })
  publishSeededApps(db)
  // Never published: exists only for its editor (and apps.manage).
  db.tables.apps.push({ ...app(DRAFT, 'draft-claims', 'Draft claims'), published_version: null, has_draft_changes: true })
  db.tables.app_pages.push(page('0e000000-0000-4000-8000-0000000000b1', DRAFT, 'start', 'Draft start', 0))
  db.tables.app_editors.push({ id: 'e2', tenant_id: T, app_id: DRAFT, user_id: EDITOR })
  db.tables.app_audience.push({ id: 'a5', tenant_id: T, app_id: DRAFT, principal_type: 'team', principal_id: TEAM, app_role: 'viewer' })
  return db
}

let db: ReturnType<typeof seed>
const ctx = (actorId: string, permissions: string[], tenantId = T): ServiceContext => ({
  db: db as any, supabase: db as any, tenantId, actorId, permissions: new Set(permissions),
  resourceScopes: { workflow_ids: [], table_ids: [] }, authKind: 'api_key', source: 'api',
}) as ServiceContext

const sectionOf = (r: search.GlobalSearchResults, key: string) => r.sections.find((s) => s.key === key)
const titles = (r: search.GlobalSearchResults, key: string) => sectionOf(r, key)?.hits.map((h) => h.title) ?? []
const all = async (c: ServiceContext, q: string) => search.globalSearch(c, q, { limit: 25 })

beforeEach(() => { db = seed() })

describe('global search: apps', () => {
  it('lists the apps the person may open, after Forms, linking to the home page', async () => {
    const r = await all(ctx(MEMBER, ['apps.view']), 'claims')
    expect(r.sections.map((s) => s.key).slice(0, 2)).toEqual(['apps', 'app_pages'])
    expect(sectionOf(r, 'apps')!.hits).toEqual([
      expect.objectContaining({ kind: 'app', id: CLAIMS, title: 'Claims', subtitle: 'Claims description', href: '/apps/claims/overview' }),
    ])
  })

  it('an app the person is not in the audience of, a never-published draft and other workspaces never appear', async () => {
    const r = await all(ctx(MEMBER, ['apps.view']), 'claims')
    const text = JSON.stringify(r)
    for (const hidden of ['Secret', 'Draft claims', 'Draft start', 'elsewhere', SECRET, DRAFT, OTHER_WS]) expect(text).not.toContain(hidden)
  })

  it('drafts appear for their editors only, opening in the builder', async () => {
    const r = await all(ctx(EDITOR, ['apps.view']), 'draft')
    expect(sectionOf(r, 'apps')!.hits).toEqual([expect.objectContaining({ id: DRAFT, href: '/apps/draft-claims/start?edit=1', subtitle: expect.stringContaining('Draft, not published') })])
    expect(titles(r, 'app_pages')).toEqual(['Draft start'])
    // Someone in the draft app's audience does not find it.
    expect(sectionOf(await all(ctx(MEMBER, ['apps.view']), 'draft'), 'apps')).toBeUndefined()
  })

  it('needs Use apps or Build apps', async () => {
    const r = await all(ctx(MEMBER, ['forms.view']), 'claims')
    expect(sectionOf(r, 'apps')).toBeUndefined()
    expect(sectionOf(r, 'app_pages')).toBeUndefined()
  })

  it('another workspace: only its own apps, whatever team ids match', async () => {
    const r = await all(ctx(MEMBER, ['apps.view', 'apps.manage'], B), 'claims')
    expect(sectionOf(r, 'apps')!.hits.map((h) => h.id)).toEqual([OTHER_WS])
    expect(JSON.stringify(r)).not.toContain('Overview"')
  })
})

describe('global search: app pages and menu entries', () => {
  it('searching the app name lists its pages and menu entries the person may open, under the app', async () => {
    const r = await all(ctx(MEMBER, ['apps.view', 'reports.view', 'tasks.view_own']), 'claims')
    const hits = sectionOf(r, 'app_pages')!.hits
    // Label matches first ("Claims handbook"), then the rest of the app's entries in menu order.
    expect(hits.map((h) => h.title)).toEqual(['Claims handbook', 'Overview', 'Ageing report', 'My claim tasks'])
    expect(hits.find((h) => h.title === 'Overview')).toMatchObject({ kind: 'app_page', subtitle: 'Claims · Menu', href: '/apps/claims/overview' })
    expect(hits.find((h) => h.title === 'Ageing report')!.subtitle).toBe('Claims · Reporting')
    expect(hits.find((h) => h.title === 'Claims handbook')!.href).toBe('https://example.com/handbook')
    expect(hits.find((h) => h.title === 'My claim tasks')!.href).toBe('/tasks?view=mine')
  })

  it('matches a menu entry by its own label', async () => {
    const r = await all(ctx(MEMBER, ['apps.view', 'reports.view']), 'ageing')
    expect(sectionOf(r, 'apps')).toBeUndefined()
    const [hit] = sectionOf(r, 'app_pages')!.hits
    expect(hit).toMatchObject({ title: 'Ageing report', subtitle: 'Claims · Reporting' })
    // A panel entry opens the app with the panel (as the panel stack restores it).
    const url = new URL(hit.href, 'https://x.test')
    expect(url.pathname).toBe('/apps/claims/overview')
    expect(decodePanels(url.searchParams.get('panel'))[0]).toMatchObject({ target: { t: 'report', id: REPORT }, mode: 'panel_right' })
  })

  it('never lists entries the person cannot open: role-gated and hidden pages, objects they may not see', async () => {
    const viewer = await all(ctx(MEMBER, ['apps.view']), 'claims')
    const shown = titles(viewer, 'app_pages')
    expect(shown).not.toContain('Admin settings')
    expect(shown).not.toContain('Admin shortcut')
    expect(shown).not.toContain('Claim detail')
    // No reports.view: the report entry is governance-filtered; the private report never shows.
    expect(shown).not.toContain('Ageing report')
    expect(shown).not.toContain('Private ageing')
    // No tasks permission: the tasks view entry is filtered too.
    expect(shown).not.toContain('My claim tasks')
    expect(JSON.stringify(viewer)).not.toContain(PRIVATE_REPORT)

    // A contributor opens the contributors' page, and the menu shortcut to it (with its filter value).
    const contributor = await all(ctx(CONTRIB, ['apps.view', 'reports.view']), 'admin')
    const hits = sectionOf(contributor, 'app_pages')!.hits
    expect(hits.map((h) => h.title)).toEqual(['Admin settings', 'Admin shortcut'])
    expect(hits[1].href).toBe('/apps/claims/admin?f.region=emea')
  })

  it('searches the published version: draft changes stay hidden from the audience', async () => {
    await apps.createPage(ctx(EDITOR, ['apps.view']), CLAIMS, { title: 'Unpublished page' })
    expect(sectionOf(await all(ctx(MEMBER, ['apps.view']), 'unpublished'), 'app_pages')).toBeUndefined()
    // Editors use the published version too (the builder is where the draft is).
    expect(sectionOf(await all(ctx(EDITOR, ['apps.view']), 'unpublished'), 'app_pages')).toBeUndefined()
  })

  it('respects the section limit and reports more ("Show more" asks for the section alone)', async () => {
    const c = ctx(MEMBER, ['apps.view', 'reports.view', 'tasks.view_own'])
    const r = await search.globalSearch(c, 'claims', { limit: 2 })
    expect(sectionOf(r, 'app_pages')).toMatchObject({ more: true, hits: [expect.objectContaining({ title: 'Claims handbook' }), expect.objectContaining({ title: 'Overview' })] })
    const more = await search.globalSearch(c, 'claims', { section: 'app_pages' })
    expect(more.sections.map((s) => s.key)).toEqual(['app_pages'])
    expect(more.sections[0].hits).toHaveLength(4)
  })

  it('reads the apps and their navigation in a constant number of queries', async () => {
    for (let i = 0; i < 12; i++) {
      const id = `0d000000-0000-4000-8000-0000000001${String(i).padStart(2, '0')}`
      db.tables.apps.push({ ...app(id, `claims-${i}`, `Claims ${i}`), published_version: 1 })
      db.tables.app_versions.push({ id: `v-${id}`, tenant_id: T, app_id: id, version: 1, snapshot: { format: 1, app: { name: `Claims ${i}`, menu: [], settings: {} }, pages: [{ id: `p${i}`, slug: 'home', title: 'Home', position: 0, layout: { widgets: [] } }] }, summary: { name: `Claims ${i}`, home_page: 'home' }, published_at: STAMP })
      db.tables.app_audience.push({ id: `aa${i}`, tenant_id: T, app_id: id, principal_type: 'team', principal_id: TEAM, app_role: 'viewer' })
    }
    const reads: string[] = []
    const from = db.from.bind(db)
    ;(db as any).from = (table: string) => { reads.push(table); return from(table) }
    const r = await all(ctx(MEMBER, ['apps.view']), 'claims')
    expect(sectionOf(r, 'apps')!.hits).toHaveLength(13)
    // Drafts check, the Apps menu card fields, the navigation: never per app.
    expect(reads.filter((t) => t === 'app_versions').length).toBeLessThanOrEqual(3)
    expect(reads.filter((t) => t === 'apps').length).toBe(1)
    expect(reads.filter((t) => t === 'app_pages').length).toBeLessThanOrEqual(2)
  })
})

describe('navSearchEntries (pure)', () => {
  const base = { slug: 'ops', home_page: 'home', pages: [{ slug: 'home', title: 'Home' }, { slug: 'detail', title: 'Detail', hidden: true }] }

  it('pages in the menu, then menu entries; hidden pages only through a menu entry; duplicates once', () => {
    const entries = navSearchEntries({ ...base, menu: [
      { kind: 'page', label: 'Home again', page_slug: 'home' } as any,
      { kind: 'page', label: 'Open detail', page_slug: 'detail' } as any,
      { kind: 'page', label: 'Gone', page_slug: 'missing' } as any,
      { kind: 'divider', label: '' } as any,
      { kind: 'workflow', label: 'Start onboarding', workflow_id: '0c000000-0000-4000-8000-000000000001' } as any,
      { kind: 'form', label: 'Request', form_id: '0c000000-0000-4000-8000-000000000002', open: 'page' } as any,
    ] })
    expect(entries.map((e) => [e.label, e.href.split('?')[0]])).toEqual([
      ['Home', '/apps/ops/home'],
      ['Open detail', '/apps/ops/detail'],
      ['Start onboarding', '/apps/ops/home'],
      ['Request', '/fill/0c000000-0000-4000-8000-000000000002'],
    ])
    expect(decodePanels(new URL(entries[2].href, 'https://x.test').searchParams.get('panel'))[0].target).toEqual({ t: 'workflow', id: '0c000000-0000-4000-8000-000000000001' })
  })

  it('caps the entries per app', () => {
    const menu = Array.from({ length: 30 }, (_, i) => ({ kind: 'url', label: `Link ${i}`, url: `/x/${i}`, new_tab: false })) as any
    expect(navSearchEntries({ ...base, menu }, 5)).toHaveLength(5)
  })
})
