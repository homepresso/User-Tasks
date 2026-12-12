/**
 * read_screen (lib/assistants/tools/read-screen.ts): the Agent reads what the
 * app page on screen shows — through the page's own services, as the person
 * (the real getWidgetData here, with the page service mocked per app role),
 * never more than they can see, never a write reference, a hidden widget or
 * a non-data widget, and always within its token budget.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- recorded query chains and widget data */
import { describe, expect, it, vi } from 'vitest'

const ME = '0a000000-0000-4000-8000-000000000001'
const OTHER = '0a000000-0000-4000-8000-000000000002'
const TEAM = '0e000000-0000-4000-8000-000000000001'

const TASKS_WIDGET = { id: 'my_tasks', type: 'task_list', title: 'Open tasks', w: 6, h: 8, config: { scope: 'all', status: 'open', limit: 10 } }
const NOTIFS = { id: 'u_notifs', type: 'data_grid', title: 'Notifications for user', w: 12, h: 6, config: { source: 'reference', reference_id: 'ref-notifs', reference_inputs: { user: { filter: 'user' } } } }
const TABS = { id: 'u_tabs', type: 'tabs', title: 'Details', w: 12, h: 8, config: { tabs: [{ label: 'Overview', widgets: ['my_tasks'] }, { label: 'Notifications', widgets: ['u_notifs'] }], style: 'underline', lazy: true, remember: true } }

// The page as each person may see it: the manager's app role sees the task list; others' role doesn't (it is removed).
vi.mock('@/lib/services/apps', () => ({
  getPresentedPage: vi.fn(async (ctx: any) => ({
    id: 'p-user', slug: 'user', title: 'User', filters: [{ id: 'user', kind: 'text', label: 'User' }],
    layout: { widgets: ctx.actorId === ME ? [TABS, TASKS_WIDGET, NOTIFS] : [TABS, NOTIFS] },
  })),
  getAppAccess: vi.fn(async () => 'view'),
  getViewerAppRole: vi.fn(async () => 'viewer'),
}))
vi.mock('@/lib/services/home', () => ({
  TASK_COLUMNS: 'id, title',
  myTeams: vi.fn(async () => [TEAM]),
  shapeTasks: vi.fn(async (_db: unknown, _t: string, rows: any[]) => rows.map((r) => ({ id: r.id, title: r.title, overdue: false, due_date: null, sla_status: null }))),
}))

import type { ServiceContext } from '@/lib/services/context'
import type { AppScreenContext } from '@/lib/assistants/types'
import { READ_SCREEN_LIMITS, readScreenTool, rowWindow, summarizeWidgetData } from '@/lib/assistants/tools/read-screen'

function recorder(rows: any[] = []) {
  const calls: Array<[string, string, ...unknown[]]> = []
  const from = (table: string) => {
    const chain: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') return (resolve: any) => resolve({ data: rows, count: rows.length, error: null })
        return (...args: unknown[]) => { calls.push([table, prop, ...args]); return chain }
      },
    })
    return chain
  }
  return { client: { from, rpc: async () => ({ data: null, error: null }) } as any, calls }
}

const ctxFor = (client: any, actorId: string, perms: string[]): ServiceContext => ({
  db: client, supabase: client, tenantId: 'tenant-a', actorId, permissions: new Set(perms), authKind: 'session', source: 'ui',
})

const SCREEN: AppScreenContext = {
  page: {
    app_id: 'a-people', app_name: 'Northwind People', app_slug: 'people', page_id: 'p-user', page_slug: 'user', page_title: 'User',
    filters: { user: 'tS5wwQx81' }, filter_labels: { user: 'User' }, bindings: {}, tabs: [{ widget_id: 'u_tabs', index: 0, label: 'Overview' }], hidden: [],
  },
}

const env = { emit: () => {}, toolCallId: 'c1' }

describe('read_screen: the page\'s own reads, as the person', () => {
  it('an allowed person reads a widget through getWidgetData (their task scope, their workspace)', async () => {
    const { client, calls } = recorder([{ id: 't1', title: 'Call Andy back', assignee_id: ME, assigned_team_id: null }])
    const tool = readScreenTool(ctxFor(client, ME, ['apps.view', 'tasks.view_own']), SCREEN, { referenceRow: async () => null })
    expect(tool.requires).toEqual({ anyOf: ['apps.view', 'apps.manage'] })
    expect(tool.mode).toBe('read')
    const out: any = (await tool.run({ widget_ids: ['my_tasks'] }, env)).result
    const w = out.widgets[0]
    expect(w).toMatchObject({ id: 'my_tasks', type: 'task_list', in: 'Details › tab “Overview”' })
    expect(w.data.rows).toEqual([{ title: 'Call Andy back' }])
    expect(calls).toContainEqual(['tasks', 'eq', 'tenant_id', 'tenant-a'])
    expect(calls).toContainEqual(['tasks', 'or', `assignee_id.eq.${ME},assigned_team_id.in.(${TEAM})`])
    expect(out.filter_values).toEqual({ user: 'tS5wwQx81' })
  })

  it('a person whose app role can\'t see the widget gets nothing from it (not on their page)', async () => {
    const { client, calls } = recorder([{ id: 't1', title: 'Secret task', assignee_id: ME }])
    const tool = readScreenTool(ctxFor(client, OTHER, ['apps.view', 'tasks.view_all']), SCREEN, { referenceRow: async () => null })
    const out: any = (await tool.run({ widget_ids: ['my_tasks'] }, env)).result
    expect(out.widgets[0]).toEqual({ id: 'my_tasks', error: 'Not on this page, or not available to you' })
    expect(JSON.stringify(out)).not.toContain('Secret task')
    expect(calls.some(([t]) => t === 'tasks')).toBe(false)
    // Its catalogue doesn't list it either.
    const list: any = (await tool.run({}, env)).result
    expect(list.widgets_on_page.map((w: any) => w.id)).not.toContain('my_tasks')
  })

  it('only signed-in sessions: an API-key context is refused by the widget service', async () => {
    const { client } = recorder()
    const ctx = { ...ctxFor(client, ME, ['apps.view', 'tasks.view_all']), authKind: 'api_key' as const }
    const out: any = (await readScreenTool(ctx, SCREEN, { referenceRow: async () => null }).run({ widget_ids: ['my_tasks'] }, env)).result
    expect(out.widgets[0].error).toMatch(/signed-in person/)
  })
})

describe('read_screen: only reads, only what is on screen', () => {
  const page = { id: 'p-user', slug: 'user', title: 'User', filters: [], layout: { widgets: [TABS, NOTIFS, { id: 'act', type: 'actions', w: 4, h: 2, config: { buttons: [] } }, { id: 'f1', type: 'form', w: 6, h: 6, config: {} }] } } as any

  it('refuses a widget bound to an API reference that changes data, before anything is sent', async () => {
    const readWidget = vi.fn(async () => ({ type: 'empty', reason: 'x' }) as any)
    const tool = readScreenTool(ctxFor({}, ME, ['apps.view']), SCREEN, {
      loadPage: async () => page, readWidget,
      referenceRow: async () => ({ request_config: { method: 'POST', risk: 'write' } }),
    })
    const out: any = (await tool.run({ widget_ids: ['u_notifs'] }, env)).result
    expect(out.widgets[0].error).toMatch(/changes data/)
    expect(readWidget).not.toHaveBeenCalled()
  })

  it('never runs action / form widgets; does not read widgets a page rule hid', async () => {
    const readWidget = vi.fn(async () => ({ type: 'empty', reason: 'x' }) as any)
    const screen = { page: { ...SCREEN.page, hidden: ['u_notifs'] } }
    const tool = readScreenTool(ctxFor({}, ME, ['apps.view']), screen, { loadPage: async () => page, readWidget, referenceRow: async () => null })
    const out: any = (await tool.run({ widget_ids: ['act', 'f1', 'u_notifs'] }, env)).result
    expect(out.widgets[0].note).toMatch(/never run/)
    expect(out.widgets[1].note).toMatch(/never run/)
    expect(out.widgets[2].note).toMatch(/Hidden on screen/)
    expect(readWidget).not.toHaveBeenCalled()
  })

  it('reads with the screen\'s filter values (the model may name another value, like changing the filter)', async () => {
    const readWidget = vi.fn(async () => ({ type: 'data_grid', columns: [{ key: 'kind', label: 'Kind' }], rows: [], total: 0, page: 0, page_size: 25 }) as any)
    const tool = readScreenTool(ctxFor({}, ME, ['apps.view']), SCREEN, { loadPage: async () => page, readWidget, referenceRow: async () => ({ request_config: { method: 'GET' } }) })
    await tool.run({ widget_ids: ['u_notifs'] }, env)
    expect(readWidget).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ app: 'a-people', page: 'p-user', widget_id: 'u_notifs', filters: { user: 'tS5wwQx81' } }))
    await tool.run({ widget_ids: ['u_notifs'], filters: { user: 'other-id', 'bad key!': 'x' }, page: 2 }, env)
    expect(readWidget).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ filters: { user: 'other-id' }, params: { page: 2 } }))
    // No preview config or "fresh" refresh can be passed through.
    expect(JSON.stringify(readWidget.mock.calls)).not.toMatch(/"preview"|"fresh"/)
  })

  it('without widget_ids: lists the widgets (with their tab) and reads only those on screen', async () => {
    const readWidget = vi.fn(async () => ({ type: 'kpi', value: 3, unit: '' }) as any)
    const tool = readScreenTool(ctxFor({}, ME, ['apps.view']), SCREEN, { loadPage: async () => page, readWidget, referenceRow: async () => null })
    const out: any = (await tool.run({}, env)).result
    expect(out.widgets_on_page).toEqual(expect.arrayContaining([{ id: 'u_notifs', type: 'data_grid', title: 'Notifications for user', in: 'Details › tab “Notifications”' }]))
    // The Notifications tab is not the open one: not read until asked for.
    expect(readWidget).not.toHaveBeenCalled()
    const tabs: any = (await tool.run({ widget_ids: ['u_tabs'] }, env)).result
    expect(tabs.widgets[0].tabs[1]).toEqual({ tab: 'Notifications', widgets: [{ id: 'u_notifs', title: 'Notifications for user', type: 'data_grid' }] })
  })
})

describe('read_screen: compact, token-bounded answers', () => {
  const bigGrid = {
    type: 'data_grid', columns: [{ key: 'kind', label: 'Kind' }, { key: 'body', label: 'Message' }, { key: 'at', label: 'Sent' }],
    rows: Array.from({ length: 400 }, (_, i) => ({ id: `n${i}`, data: { kind: i % 3 ? 'email' : 'push', body: `Message ${i} `.repeat(30), at: `2026-11-${String((i % 28) + 1).padStart(2, '0')}` } })),
    total: 400, page: 0, page_size: 400,
  }

  it('lists show the first rows with their columns and say how to read more', () => {
    const s: any = summarizeWidgetData(bigGrid, { offset: 0, max: 20 }, 100_000)
    expect(s.columns).toEqual(['Kind', 'Message', 'Sent'])
    expect(s.rows).toHaveLength(20)
    expect(s.rows[0]).toMatchObject({ Kind: 'push', Sent: '2026-11-01' })
    expect(s.rows[0].Message.length).toBeLessThanOrEqual(READ_SCREEN_LIMITS.cellChars)
    expect(s).toMatchObject({ total: 400, next_row_offset: 20, shown: 'rows 1–20 of 400 loaded' })
    const next: any = summarizeWidgetData(bigGrid, { offset: 20, max: 20 }, 100_000)
    expect(next.rows[0].Message).toContain('Message 20')
  })

  it('a row window stops at its budget (cut_for_size) and the whole answer stays under the cap', async () => {
    const w = rowWindow(bigGrid.rows, { offset: 0, max: 50 }, 2_000, (r) => r)
    expect(w.cut_for_size).toBe(true)
    expect(w.rows.length).toBeLessThan(50)
    const page = { id: 'p', slug: 'p', title: 'P', filters: [], layout: { widgets: Array.from({ length: 6 }, (_, i) => ({ ...NOTIFS, id: `g${i}` })) } } as any
    const tool = readScreenTool(ctxFor({}, ME, ['apps.view']), SCREEN, { loadPage: async () => page, readWidget: async () => bigGrid as any, referenceRow: async () => null })
    const out: any = (await tool.run({ widget_ids: ['g0', 'g1', 'g2', 'g3', 'g4', 'g5'], max_rows: 50 }, env)).result
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(READ_SCREEN_LIMITS.maxChars)
    for (const g of out.widgets) expect(g.data.next_row_offset).toBeGreaterThan(0)
  })

  it('records, metrics and charts in a few fields', () => {
    expect(summarizeWidgetData({ type: 'record_details', name: 'User', found: true, title: 'Sam Taylor', badge: 'Active', published: {}, sections: [{ title: null, columns: 2, fields: [{ key: 'email', label: 'Email', value: 'sam@example.com' }, { key: 'credits', label: 'Credits', value: 120 }] }] } as any, { offset: 0, max: 20 }, 5_000))
      .toEqual({ found: true, title: 'Sam Taylor', badge: 'Active', fields: { Email: 'sam@example.com', Credits: '120' } })
    expect(summarizeWidgetData({ type: 'kpi', value: 12, previous: 10, change_pct: 20, points: [], unit: '', truncated: false } as any, { offset: 0, max: 20 }, 5_000)).toEqual({ value: 12, previous: 10, change_pct: 20 })
    expect(summarizeWidgetData({ type: 'empty', reason: 'Choose a user' } as any, { offset: 0, max: 20 }, 5_000)).toEqual({ note: 'Choose a user' })
  })
})
