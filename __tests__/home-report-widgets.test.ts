/**
 * Report widgets on Home (lib/home/report-widgets.ts, lib/services/home-report-widgets.ts):
 *  - adding a personal widget (reference stored, placed last, idempotent);
 *  - rendering through the report data service with the viewer's permissions
 *    and pinned filters; a refresh re-runs it every time;
 *  - the deleted / revoked state (no names, no data);
 *  - admin share (audited) and a non-admin refused;
 *  - shared widgets hidden from people without report access;
 *  - default-on (new and existing people) and locked;
 *  - layout normalisation (removed widgets dropped).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- loose rows */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFakeSupabase, type FakeSupabase } from './helpers/fake-supabase'

const audits: Array<Record<string, any>> = []
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async (p: Record<string, any>) => { audits.push(p) }) }))
const denied = new Set<string>()
vi.mock('@/lib/services/object-access', () => ({
  filterAccessibleIds: vi.fn(async (_ctx: unknown, _type: string, ids: string[]) => ids.filter((id) => !denied.has(id))),
  canAccessObject: vi.fn(async (_ctx: unknown, _type: string, id: string) => !denied.has(id)),
  deniedObjectIds: vi.fn(async () => new Set()),
  requireObjectAccess: vi.fn(async () => undefined),
}))
vi.mock('@/lib/report-object-access', () => ({ reportSourceAccess: vi.fn(async () => ({ deniedTableIds: new Set(), deniedIntegrationIds: new Set() })) }))
vi.mock('@/lib/services/instance-admin/access', () => ({ eligibleCaller: (ctx: any) => ctx.actorId }))
const preview = vi.fn(async (..._args: any[]) => ({ data: [{ status: 'open', COUNT_id: 3 }], total: 1, available_columns: [{ key: 'status', label: 'Status', type: 'text' }] }))
vi.mock('@/lib/mcp/tools/reports', () => ({ executeReportPreview: (...args: any[]) => preview(...args) }))
const charts = vi.fn(async (_db: any, _t: string, config: any) => config.charts.map((c: any) => ({ id: c.id, type: c.type, title: c.title, value: 42, rows: 42, truncated: false, timezone: 'UTC' })))
vi.mock('@/lib/report-charts-server', () => ({ executeReportCharts: (...args: any[]) => (charts as any)(...args) }))

import * as svc from '@/lib/services/home-report-widgets'
import * as home from '@/lib/services/home'
import { defaultHomeLayout, homeLayoutInputSchema, normaliseHomeLayout } from '@/lib/home/layout'
import { MAIN_REPORT_WIDGET, applyReportWidgets, normalisePersonalReportWidgets, resolveReportWidgetKind } from '@/lib/home/report-widgets'
import type { ServiceContext } from '@/lib/services/context'

const T = '11111111-1111-4111-8111-111111111111'
const ME = '22222222-2222-4222-8222-222222222221'
const ADMIN = '22222222-2222-4222-8222-222222222222'
const OTHER = '22222222-2222-4222-8222-222222222223'
const R_SHARED = '33333333-3333-4333-8333-333333333331'
const R_PRIVATE = '33333333-3333-4333-8333-333333333332' // OTHER's, not shared
const R_MINE = '33333333-3333-4333-8333-333333333333' // ME's, not shared

const config = {
  data_source: 'tasks', columns: ['status'], group_by: ['status'], aggregations: [{ fn: 'COUNT', field: 'id' }], visualization: 'bar',
  filters: [{ field: 'priority', operator: 'eq', value: 'high' }],
  charts: [{ id: 'open', title: 'Open tasks', type: 'number', measure: { fn: 'count' } }],
}

let db: FakeSupabase
const VIEWER = ['reports.view', 'tasks.view_own']
const ctx = (actorId: string, permissions: string[] = VIEWER): ServiceContext =>
  ({ supabase: db.client, db: db.client, tenantId: T, actorId, permissions: new Set(permissions), authKind: 'api_key', source: 'api', keyType: 'user' } as ServiceContext)
const ADMIN_PERMS = [...VIEWER, 'settings.edit', 'reports.share']

beforeEach(() => {
  audits.length = 0
  denied.clear()
  preview.mockClear()
  charts.mockClear()
  db = createFakeSupabase({
    users: [{ id: ME, preferences: {} }, { id: ADMIN, preferences: {} }, { id: OTHER, preferences: {} }],
    tenants: [{ id: T, settings: { forms: { keep: true } } }],
    reports: [
      { id: R_SHARED, tenant_id: T, name: 'Pipeline', config, is_shared: true, created_by: ADMIN },
      { id: R_PRIVATE, tenant_id: T, name: 'Salaries', config, is_shared: false, created_by: OTHER },
      { id: R_MINE, tenant_id: T, name: 'Mine', config, is_shared: false, created_by: ME },
    ],
  })
})

const prefsOf = (id: string) => db.tables.users.find((u) => u.id === id)!.preferences as any

describe('pure model', () => {
  it('knows what a report widget draws, and when it is gone', () => {
    expect(resolveReportWidgetKind(config, 'open')).toBe('number')
    expect(resolveReportWidgetKind(config, MAIN_REPORT_WIDGET)).toBe('chart')
    expect(resolveReportWidgetKind({ ...config, visualization: 'table' }, MAIN_REPORT_WIDGET)).toBe('table')
    expect(resolveReportWidgetKind(config, 'deleted-chart')).toBeNull()
  })


  it('drops invalid stored widgets', () => {
    expect(normalisePersonalReportWidgets([{ key: 'abcdef1234', report_id: R_SHARED, widget_id: 'open' }, { key: 'bad key', report_id: R_SHARED, widget_id: 'x' }, { key: 'abcdef1234', report_id: R_MINE, widget_id: 'open' }, 'junk'])).toHaveLength(1)
  })

  it('normalisation keeps well-formed report ids; applyReportWidgets drops removed ones and places new ones last', () => {
    const raw = { items: [{ id: 'report:aaaaaa1111', w: 6, h: 8 }, { id: 'ws:gone000000', w: 6, h: 8 }, { id: 'report:nope', w: 1, h: 1 }, { id: 'tasks', w: 12, h: 13 }], hidden: ['report:removed0000'] }
    const normal = normaliseHomeLayout(raw)
    expect(normal.items.map((i) => i.id)).toContain('report:aaaaaa1111')
    expect(normal.items.map((i) => i.id)).not.toContain('report:nope')
    const applied = applyReportWidgets(normal, { personal: [{ id: 'report:aaaaaa1111', w: 6, h: 8 }, { id: 'report:newnew0000', w: 3, h: 4 }], workspace: [] })
    const ids = applied.items.map((i) => i.id)
    expect(ids).not.toContain('ws:gone000000')
    expect(applied.hidden).toEqual([])
    expect(ids[ids.length - 1]).toBe('report:newnew0000')
  })

  it('the layout PUT schema accepts report widget ids and refuses junk', () => {
    expect(homeLayoutInputSchema.safeParse({ items: [{ id: 'report:abcdef1234', w: 6, h: 8 }], hidden: ['ws:abcdef1234'] }).success).toBe(true)
    expect(homeLayoutInputSchema.safeParse({ items: [{ id: 'report:../../x', w: 6, h: 8 }] }).success).toBe(false)
  })
})

describe('personal widgets', () => {
  it('adds a reference (not a copy) and puts it last on Home; adding again returns the same one', async () => {
    const first = await svc.addPersonalReportWidget(ctx(ME), { report_id: R_SHARED, widget_id: 'open', title: 'My open' })
    expect(first.created).toBe(true)
    expect(first.widget).toMatchObject({ source: 'personal', title: 'My open', kind: 'number', available: true, report_name: 'Pipeline' })
    const stored = prefsOf(ME).home_report_widgets[T]
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ report_id: R_SHARED, widget_id: 'open', title: 'My open' })
    expect(JSON.stringify(stored)).not.toContain('data_source')
    const again = await svc.addPersonalReportWidget(ctx(ME), { report_id: R_SHARED, widget_id: 'open' })
    expect(again.created).toBe(false)

    const layout = await home.getHomeLayout(ctx(ME))
    expect(layout.layout.items[layout.layout.items.length - 1].id).toBe(first.widget.id)
    expect(layout.report_widgets.map((m) => m.id)).toEqual([first.widget.id])
  })

  it('refuses a report the person cannot open, or a widget the report does not have, without naming it', async () => {
    await expect(svc.addPersonalReportWidget(ctx(ME), { report_id: R_PRIVATE, widget_id: 'open' })).rejects.toMatchObject({ code: 'not_found' })
    await expect(svc.addPersonalReportWidget(ctx(ME), { report_id: R_SHARED, widget_id: 'nope' })).rejects.toMatchObject({ code: 'not_found' })
    await expect(svc.addPersonalReportWidget(ctx(ME, ['tasks.view_own']), { report_id: R_SHARED, widget_id: 'open' })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('renders through the report data service with the viewer\'s permissions and pinned filters', async () => {
    const { widget } = await svc.addPersonalReportWidget(ctx(ME), { report_id: R_SHARED, widget_id: MAIN_REPORT_WIDGET, filters: { mode: 'filtered', conditions: [{ field: 'status', operator: 'eq', value: { kind: 'static', value: 'open' } }] } })
    const data = await svc.getReportWidgetData(ctx(ME), widget.id)
    expect(data).toMatchObject({ status: 'ok', report: { id: R_SHARED, name: 'Pipeline', href: `/reports/${R_SHARED}` }, filtered: 1 })
    expect(preview).toHaveBeenCalledTimes(1)
    const [, tenant, runConfig, , perms] = preview.mock.calls[0]
    expect(tenant).toBe(T)
    // The report's own filter stays; the widget's condition is ANDed on (it only narrows).
    expect(runConfig.filters).toEqual([{ field: 'priority', operator: 'eq', value: 'high' }, { field: 'status', operator: 'eq', value: 'open' }])
    expect(runConfig.group_by).toEqual(['status'])
    expect(new Set(perms)).toEqual(new Set(VIEWER))
    expect((data as any).columns.map((c: any) => c.key)).toEqual(['status', 'COUNT_id'])

    const chart = await svc.addPersonalReportWidget(ctx(ME), { report_id: R_SHARED, widget_id: 'open' })
    const chartData = await svc.getReportWidgetData(ctx(ME), chart.widget.id)
    expect(chartData).toMatchObject({ status: 'ok', widget: { kind: 'number' }, chart: { value: 42 } })
    expect(charts.mock.calls[0][2].charts.map((c: any) => c.id)).toEqual(['open'])
  })

  it('a refresh re-runs the widget every time (no cache), with the same permission checks', async () => {
    const { widget } = await svc.addPersonalReportWidget(ctx(ME), { report_id: R_MINE, widget_id: MAIN_REPORT_WIDGET })
    await svc.getReportWidgetData(ctx(ME), widget.id)
    await svc.getReportWidgetData(ctx(ME), widget.id)
    expect(preview).toHaveBeenCalledTimes(2)
    denied.add(R_MINE)
    expect(await svc.getReportWidgetData(ctx(ME), widget.id)).toEqual({ status: 'unavailable', id: widget.id })
    expect(preview).toHaveBeenCalledTimes(2)
  })

  it('deleted report, deleted chart or revoked access: unavailable, with no name or data, and Remove works', async () => {
    const a = await svc.addPersonalReportWidget(ctx(ME), { report_id: R_SHARED, widget_id: 'open' })
    const b = await svc.addPersonalReportWidget(ctx(ME), { report_id: R_MINE, widget_id: 'open' })
    // The shared report stops being shared (access revoked) and ME's own report loses its chart.
    db.tables.reports.find((r) => r.id === R_SHARED)!.is_shared = false
    db.tables.reports.find((r) => r.id === R_MINE)!.config = { ...config, charts: [] }
    for (const w of [a.widget, b.widget]) {
      const data = await svc.getReportWidgetData(ctx(ME), w.id)
      expect(data).toEqual({ status: 'unavailable', id: w.id })
    }
    const layout = await home.getHomeLayout(ctx(ME))
    const metas = layout.report_widgets
    expect(metas.every((m) => !m.available && m.title === 'Widget no longer available')).toBe(true)
    expect(JSON.stringify(metas)).not.toMatch(/Pipeline|Mine|report_id/)
    // Still on the page (so the card can say so), until removed.
    expect(layout.layout.items.map((i) => i.id)).toContain(a.widget.id)
    db.tables.reports = db.tables.reports.filter((r) => r.id !== R_SHARED) // deleted outright
    expect(await svc.getReportWidgetData(ctx(ME), a.widget.id)).toMatchObject({ status: 'unavailable' })
    expect(await svc.removePersonalReportWidget(ctx(ME), a.widget.key)).toEqual({ removed: true })
    expect((await home.getHomeLayout(ctx(ME))).layout.items.map((i) => i.id)).not.toContain(a.widget.id)
  })

  it('a widget of another person is not reachable by key', async () => {
    const { widget } = await svc.addPersonalReportWidget(ctx(ADMIN), { report_id: R_SHARED, widget_id: 'open' })
    expect(await svc.getReportWidgetData(ctx(ME), widget.id)).toEqual({ status: 'unavailable', id: widget.id })
  })
})

describe('workspace widget library', () => {
  it('an admin shares (audited on the report); a non-admin is refused', async () => {
    await expect(svc.shareReportWidgetToWorkspace(ctx(ME), { report_id: R_SHARED, widget_id: 'open' })).rejects.toMatchObject({ code: 'forbidden' })
    const row = await svc.shareReportWidgetToWorkspace(ctx(ADMIN, ADMIN_PERMS), { report_id: R_SHARED, widget_id: 'open', title: 'Open work' })
    expect(row).toMatchObject({ source: 'workspace', title: 'Open work', default_on: false, locked: false })
    expect(audits).toEqual([expect.objectContaining({ objectType: 'report', objectId: R_SHARED, action: 'share' })])
    // Other tenant settings are kept.
    expect(db.tables.tenants[0].settings).toMatchObject({ forms: { keep: true } })
    await expect(svc.shareReportWidgetToWorkspace(ctx(ADMIN, ADMIN_PERMS), { report_id: R_SHARED, widget_id: 'open', title: 'x' })).rejects.toMatchObject({ code: 'conflict' })
    await svc.removeWorkspaceReportWidget(ctx(ADMIN, ADMIN_PERMS), row.key)
    expect(audits[1]).toMatchObject({ objectId: R_SHARED, action: 'unshare' })
    await expect(svc.removeWorkspaceReportWidget(ctx(ME), row.key)).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('refuses a report not shared with the workspace', async () => {
    db.tables.reports.find((r) => r.id === R_SHARED)!.is_shared = false
    db.tables.reports.find((r) => r.id === R_SHARED)!.created_by = ADMIN
    await expect(svc.shareReportWidgetToWorkspace(ctx(ADMIN, ADMIN_PERMS), { report_id: R_SHARED, widget_id: 'open' })).rejects.toMatchObject({ code: 'validation_error' })
  })

  it('people without access to the report are not offered it, and cannot read it', async () => {
    const row = await svc.shareReportWidgetToWorkspace(ctx(ADMIN, ADMIN_PERMS), { report_id: R_SHARED, widget_id: 'open', default_on: true })
    expect((await svc.listMyReportWidgets(ctx(ME))).workspace.map((m) => m.key)).toEqual([row.key])
    denied.add(R_SHARED) // a grant on the report that ME isn't in
    const mine = await svc.listMyReportWidgets(ctx(ME))
    expect(mine.workspace).toEqual([])
    expect((await home.getHomeLayout(ctx(ME))).layout.items.map((i) => i.id)).not.toContain(`ws:${row.key}`)
    expect(await svc.getReportWidgetData(ctx(ME), `ws:${row.key}`)).toEqual({ status: 'unavailable', id: `ws:${row.key}` })
    expect(preview).not.toHaveBeenCalled()
    // No reports.view at all: nothing.
    denied.clear()
    expect((await svc.listMyReportWidgets(ctx(ME, ['tasks.view_own']))).workspace).toEqual([])
  })

  it('default-on reaches new and existing people; they can hide it unless it is locked', async () => {
    // ME already has a saved layout (an existing person).
    await home.setHomeLayout(ctx(ME), defaultHomeLayout())
    const row = await svc.shareReportWidgetToWorkspace(ctx(ADMIN, ADMIN_PERMS), { report_id: R_SHARED, widget_id: 'open', default_on: true })
    const id = `ws:${row.key}` as const
    for (const who of [ME, OTHER]) expect((await home.getHomeLayout(ctx(who))).layout.items.map((i) => i.id)).toContain(id)

    const mine = (await home.getHomeLayout(ctx(ME))).layout
    const hidden = await home.setHomeLayout(ctx(ME), { items: mine.items.filter((i) => i.id !== id), hidden: [id] })
    expect(hidden.layout.hidden).toContain(id)
    expect((await home.getHomeLayout(ctx(ME))).layout.items.map((i) => i.id)).not.toContain(id)

    await svc.updateWorkspaceReportWidget(ctx(ADMIN, ADMIN_PERMS), row.key, { locked: true })
    const locked = (await home.getHomeLayout(ctx(ME))).layout
    expect(locked.items.map((i) => i.id)).toContain(id)
    expect(locked.hidden).not.toContain(id)
    const tryHide = await home.setHomeLayout(ctx(ME), { items: locked.items.filter((i) => i.id !== id), hidden: [id] })
    expect(tryHide.layout.items.map((i) => i.id)).toContain(id)
  })

  it('a workspace widget that is not default-on is only in the gallery; removing it drops it from layouts', async () => {
    const row = await svc.shareReportWidgetToWorkspace(ctx(ADMIN, ADMIN_PERMS), { report_id: R_SHARED, widget_id: 'open' })
    const id = `ws:${row.key}` as const
    const start = await home.getHomeLayout(ctx(ME))
    expect(start.layout.items.map((i) => i.id)).not.toContain(id)
    expect(start.report_widgets.map((m) => m.id)).toContain(id)
    await home.setHomeLayout(ctx(ME), { items: [...start.layout.items, { id, w: 6, h: 8 }], hidden: start.layout.hidden })
    expect((await home.getHomeLayout(ctx(ME))).layout.items.map((i) => i.id)).toContain(id)
    await svc.removeWorkspaceReportWidget(ctx(ADMIN, ADMIN_PERMS), row.key)
    expect((await home.getHomeLayout(ctx(ME))).layout.items.map((i) => i.id)).not.toContain(id)
  })

  it('admins rename and re-order', async () => {
    const a = await svc.shareReportWidgetToWorkspace(ctx(ADMIN, ADMIN_PERMS), { report_id: R_SHARED, widget_id: 'open' })
    const b = await svc.shareReportWidgetToWorkspace(ctx(ADMIN, ADMIN_PERMS), { report_id: R_SHARED, widget_id: MAIN_REPORT_WIDGET })
    expect((await svc.reorderWorkspaceReportWidgets(ctx(ADMIN, ADMIN_PERMS), [b.key])).map((r) => r.key)).toEqual([b.key, a.key])
    expect((await svc.updateWorkspaceReportWidget(ctx(ADMIN, ADMIN_PERMS), a.key, { title: 'Renamed' })).title).toBe('Renamed')
    await expect(svc.reorderWorkspaceReportWidgets(ctx(ME), [a.key])).rejects.toMatchObject({ code: 'forbidden' })
  })
})

describe('app report widget (report_widget)', () => {
  it('renders through the same service with the viewer\'s access, binding page filters and values into its conditions', async () => {
    const { widgetData } = await import('@/lib/services/app-widgets')
    const config = { report_id: R_SHARED, widget_id: MAIN_REPORT_WIDGET, filters: { mode: 'filtered', viewer_override: false, conditions: [
      { field: 'status', operator: 'eq', value: { kind: 'binding', filter: 'status' } },
      { field: 'region', operator: 'eq', value: { kind: 'binding', filter: 'var.region' } },
      { field: 'owner', operator: 'eq', value: { kind: 'me', attr: 'id' } },
    ] } } as any
    const extra = { params: {}, filters: { status: 'open', 'var.region': '' }, role: 'viewer' as const, widgetKey: 'app:page:w1', preview: false }
    const data: any = await widgetData(ctx(ME), 'report_widget', config, extra)
    expect(data.type).toBe('report_widget')
    expect(data.widget).toMatchObject({ status: 'ok', report: { id: R_SHARED, name: 'Pipeline' }, filtered: 3 })
    const runConfig = preview.mock.calls[0][2]
    expect(runConfig.filters).toEqual([
      { field: 'priority', operator: 'eq', value: 'high' },
      { field: 'status', operator: 'eq', value: 'open' },
      { field: 'owner', operator: 'eq', value: ME },
    ])
    expect(new Set(preview.mock.calls[0][4])).toEqual(new Set(VIEWER))
  })

  it('a report the viewer can no longer open: unavailable (no name, no data); without reports.view: unavailable too', async () => {
    const { widgetData } = await import('@/lib/services/app-widgets')
    const extra = { params: {}, filters: {}, role: 'viewer' as const, widgetKey: 'app:page:w2', preview: false }
    const privateOne: any = await widgetData(ctx(ME), 'report_widget', { report_id: R_PRIVATE, widget_id: 'open' } as any, extra)
    expect(privateOne).toEqual({ type: 'report_widget', widget: { status: 'unavailable', id: 'app:page:w2' } })
    const noPerm: any = await widgetData(ctx(ME, ['tasks.view_own']), 'report_widget', { report_id: R_SHARED, widget_id: 'open' } as any, extra)
    expect(noPerm.widget.status).toBe('unavailable')
    const deletedChart: any = await widgetData(ctx(ME), 'report_widget', { report_id: R_SHARED, widget_id: 'gone' } as any, extra)
    expect(deletedChart.widget.status).toBe('unavailable')
    expect(preview).not.toHaveBeenCalled()
    denied.add(R_SHARED)
    await expect(widgetData(ctx(ME), 'report_widget', { report_id: R_SHARED, widget_id: 'open' } as any, extra)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('validates in the app widget schema and declares the report it binds (governance)', async () => {
    const { WIDGET_CONFIG_SCHEMAS } = await import('@/lib/apps/schema')
    const { widgetBindings } = await import('@/lib/apps/governance')
    expect(WIDGET_CONFIG_SCHEMAS.report_widget.safeParse({ report_id: R_SHARED, widget_id: '@main', filters: { mode: 'filtered', conditions: [{ field: 'a', operator: 'eq', value: { kind: 'range', relative: 'this_month' } }] } }).success).toBe(true)
    expect(WIDGET_CONFIG_SCHEMAS.report_widget.safeParse({ report_id: R_SHARED, widget_id: '../x' }).success).toBe(false)
    const bound = widgetBindings({ id: 'w', type: 'report_widget', w: 6, h: 8, config: { report_id: R_SHARED, widget_id: 'open' } } as any)
    expect(bound.objects).toEqual([expect.objectContaining({ kind: 'report', id: R_SHARED, need: 'view' })])
  })
})
