/**
 * Renaming an app (the App builder's in-place header title / subtitle, App
 * settings, apps_update): app edit access only, the slug (its address) stays
 * unless it is passed, audited, part of the draft, and after publishing the
 * new name is what the Apps menu, Favourites and search read. Plus the
 * header-only title (nav.header_title) and the inline editor's markup.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- memory rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))
vi.mock('@/lib/github-sync/enqueue', () => ({ recordAssetChange: vi.fn(async () => {}) }))

import { writeAudit } from '@/lib/audit-log'
import type { ServiceContext } from '@/lib/services/context'
import * as apps from '@/lib/services/apps'
import { publishApp } from '@/lib/services/app-versions'
import { appUpdateSchema, normaliseNav } from '@/lib/apps/schema'
import { MCP_CORE_TOOL_DESCRIPTIONS } from '@/lib/mcp/descriptions'
import { InlineTextEdit } from '@/components/apps/inline-text-edit'
import { createMemorySupabase } from './fixtures/supabase-memory'
import { publishSeededApps } from './fixtures/app-drafts'

const T = 'tenant-a'
const BUILDER = '0a000000-0000-4000-8000-000000000001'
const MEMBER = '0a000000-0000-4000-8000-000000000002'
const OUTSIDER = '0a000000-0000-4000-8000-000000000003'
const EDITOR = '0a000000-0000-4000-8000-000000000004'
const TEAM = '0b000000-0000-4000-8000-000000000001'
const APP = '0d000000-0000-4000-8000-000000000001'
const STAMP = '2026-11-20T10:00:00.000Z'

function seed() {
  return createMemorySupabase({
    apps: [{ id: APP, tenant_id: T, slug: 'people', name: 'People', subtitle: 'Users and hosts', description: 'Support desk', icon: 'Users', color: null, menu: [], created_by: BUILDER, created_at: STAMP, updated_at: STAMP }],
    app_pages: [{ id: 'p1', tenant_id: T, app_id: APP, slug: 'home', title: 'Home', icon: null, position: 0, layout: { widgets: [] }, filters: [], created_at: STAMP, updated_at: STAMP }],
    app_audience: [{ id: 'a1', tenant_id: T, app_id: APP, principal_type: 'team', principal_id: TEAM }],
    app_editors: [{ id: 'e1', tenant_id: T, app_id: APP, user_id: EDITOR }],
    user_teams: [{ id: 'ut1', user_id: MEMBER, team_id: TEAM, 'team.tenant_id': T }],
    users: [{ id: MEMBER, team_id: null }, { id: OUTSIDER, team_id: null }, { id: BUILDER, team_id: null }, { id: EDITOR, team_id: null }],
    user_memberships: [MEMBER, OUTSIDER, BUILDER, EDITOR].map((user_id) => ({ user_id, tenant_id: T, is_active: true })),
    teams: [{ id: TEAM, tenant_id: T, name: 'Support' }],
  }, { uuids: true })
}

let db: ReturnType<typeof seed>
const ctx = (actorId: string, permissions: string[]): ServiceContext => ({
  db: db as any, supabase: db as any, tenantId: T, actorId, permissions: new Set(permissions),
  resourceScopes: { workflow_ids: [], table_ids: [] }, authKind: 'api_key', source: 'api',
})
const VIEW = ['apps.view']

beforeEach(() => { db = seed(); publishSeededApps(db); vi.mocked(writeAudit).mockClear() })

describe('renaming an app', () => {
  it('an editor renames the title and subtitle; the slug stays; it is audited', async () => {
    const updated = await apps.updateApp(ctx(EDITOR, VIEW), APP, { name: 'Northwind People', subtitle: 'Members, hosts and support' })
    expect(updated).toMatchObject({ name: 'Northwind People', subtitle: 'Members, hosts and support', slug: 'people' })
    expect(db.tables.apps[0].slug).toBe('people')
    const call = vi.mocked(writeAudit).mock.calls.map((c) => c[0] as any).find((e) => e.action === 'update')
    expect(call).toBeTruthy()
    expect(JSON.stringify(call)).toContain('Northwind People')
    expect(JSON.stringify(call)).toMatch(/"name".*"subtitle"|"subtitle".*"name"/)
  })
  it('a null subtitle clears it; an empty name is refused', async () => {
    expect((await apps.updateApp(ctx(EDITOR, VIEW), APP, { subtitle: null })).subtitle).toBeNull()
    await expect(apps.updateApp(ctx(EDITOR, VIEW), APP, { name: '' })).rejects.toMatchObject({ code: 'validation_error' })
  })
  it('only app edit access: an audience member is forbidden, someone outside it never finds the app', async () => {
    await expect(apps.updateApp(ctx(MEMBER, VIEW), APP, { name: 'Mine' })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(apps.updateApp(ctx(OUTSIDER, VIEW), APP, { name: 'Mine' })).rejects.toMatchObject({ code: expect.stringMatching(/not_found|forbidden/) })
    expect(db.tables.apps[0].name).toBe('People')
  })
  it('a rename is a draft change: the audience reads the new name everywhere once it is published', async () => {
    await apps.updateApp(ctx(EDITOR, VIEW), APP, { name: 'Northwind People' })
    // Before publishing: the Apps menu / Favourites / search show the published name.
    expect((await apps.listApps(ctx(MEMBER, VIEW))).map((a) => a.name)).toEqual(['People'])
    await publishApp(ctx(EDITOR, VIEW), APP)
    expect((await apps.listApps(ctx(MEMBER, VIEW))).map((a) => a.name)).toEqual(['Northwind People'])
    expect((await apps.listAppsByIds(ctx(MEMBER, VIEW), [APP])).map((a) => [a.name, a.slug])).toEqual([['Northwind People', 'people']])
    const nav = await apps.listAppsWithNavigation(ctx(MEMBER, VIEW))
    expect(nav.map((n) => n.app.name)).toEqual(['Northwind People'])
  })
  it('the slug changes only when it is passed', async () => {
    await apps.updateApp(ctx(EDITOR, VIEW), APP, { name: 'Renamed' })
    expect(db.tables.apps[0].slug).toBe('people')
    await apps.updateApp(ctx(EDITOR, VIEW), APP, { slug: 'members' })
    expect(db.tables.apps[0].slug).toBe('members')
  })
  it('nav.header_title: a header-only title; the name stays', async () => {
    const nav = { ...normaliseNav({}), header_title: 'People desk' }
    const updated = await apps.updateApp(ctx(EDITOR, VIEW), APP, { nav })
    expect(updated.name).toBe('People')
    expect(updated.nav.header_title).toBe('People desk')
    expect(normaliseNav({}).header_title).toBeUndefined()
    expect(appUpdateSchema.safeParse({ nav: { header_title: 'x'.repeat(121) } }).success).toBe(false)
  })
  it('apps_update says how to rename (name / subtitle) and that the slug stays', () => {
    const d = MCP_CORE_TOOL_DESCRIPTIONS.apps_update
    expect(d).toContain('name')
    expect(d).toContain('subtitle')
    expect(d).toMatch(/slug.*stays/)
    expect(d).toContain('header_title')
    expect(appUpdateSchema.shape.subtitle).toBeTruthy()
  })
})

describe('in-place rename (App builder header)', () => {
  it('shows the value as a button that opens the editor (Enter saves, Esc cancels)', () => {
    const html = renderToStaticMarkup(createElement(InlineTextEdit, { value: 'Northwind People', label: 'App name', required: true, onSave: async () => null }))
    expect(html).toContain('data-inline-edit="view"')
    expect(html).toContain('<button')
    expect(html).toContain('Northwind People')
    expect(html).toContain('aria-label="App name: Northwind People. Click to edit"')
    expect(html).toMatch(/Enter to save, Esc to cancel/)
  })
  it('an empty value shows its placeholder', () => {
    const html = renderToStaticMarkup(createElement(InlineTextEdit, { value: '', label: 'Subtitle', placeholder: 'Add a subtitle', onSave: async () => null }))
    expect(html).toContain('Add a subtitle')
  })
})
