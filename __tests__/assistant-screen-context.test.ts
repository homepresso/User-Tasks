/**
 * The Agent's screen context (lib/assistants/screen-context.ts): an app
 * page's current filter values, the record it is about, selections and tabs
 * go to the model (capped, untrusted); read_screen is offered with it; the
 * "Looking at" chip names the record; and — with a mocked model — the Agent
 * answers "how many push notifications has this user received?" from the
 * screen instead of asking for the user id.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- request bodies */
import { describe, expect, it, vi } from 'vitest'
import { parseChatRequest, prepareAssistantTurn } from '@/lib/assistants/chat'
import { runAssistantTurn, type AssistantToolDef } from '@/lib/assistants/engine'
import { appScreenChip, appScreenForModel, recordSummaryOf, rowSummary, sanitizeAppScreen, screenSubject, widgetFilterKeys, SCREEN_LIMITS } from '@/lib/assistants/screen-context'
import { readScreenTool } from '@/lib/assistants/tools/read-screen'
import { appChipOf, screenLabel } from '@/components/assistants/assistant-host'
import type { AssistantEvent } from '@/lib/assistants/types'
import type { AssistantConnection } from '@/lib/assistants/settings'
import type { ServiceContext } from '@/lib/services/context'

function rowsDb(tables: Record<string, any[]>) {
  const from = (table: string) => {
    const filters: Array<(r: any) => boolean> = []
    let single = false
    const run = () => {
      const list = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      return { data: single ? list[0] ?? null : list, error: null, count: list.length }
    }
    const api: any = {
      select: () => api, eq: (c: string, v: any) => { filters.push((r) => r[c] === v); return api },
      in: (c: string, v: any[]) => { filters.push((r) => v.includes(r[c])); return api },
      gte: () => api, is: () => api, order: () => api, limit: () => api, ilike: () => api, or: () => api,
      maybeSingle: () => { single = true; return Promise.resolve(run()) },
      then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
    }
    return api
  }
  return { from } as any
}

const ON_ROW = { tenant_id: 't1', provider: 'ollama', key_source: 'key', api_key: null, base_url: null, model: 'llama3.1', capabilities: { version: 2, enabled: true }, limits: {} }
const ctx = (perms: string[]): ServiceContext => ({ tenantId: 't1', actorId: 'u1', permissions: new Set(perms), supabase: {} as any, authKind: 'session', source: 'ui' })
const conn: AssistantConnection = { provider: 'openai', model: 'gpt-4.1', url: 'https://llm.test/v1/chat/completions', headers: {}, baseUrl: 'https://llm.test' }

/** The People app's user page, as the browser sends it (components/apps/agent-screen.ts). */
const USER_PAGE = {
  app_id: 'a-people', app_name: 'Northwind People', app_slug: 'people', page_id: 'p-user', page_slug: 'user', page_title: 'User',
  filters: { user: 'tS5wwQx81' }, filter_labels: { user: 'User' },
  params: {}, variables: { user_email: 'sam@example.com' }, bindings: { 'var.user_email': 'sam@example.com' },
  record: { widget_id: 'u_profile', widget_title: 'Profile', key: { user: 'tS5wwQx81' }, title: 'Sam Taylor', subtitle: 'sam@example.com', fields: [{ label: 'City', value: 'Auckland' }, { label: 'Credits', value: '120' }] },
  selected: [],
  tabs: [{ widget_id: 'u_tabs', widget_title: 'Details', index: 0, label: 'Bookings' }],
  hidden: [],
}

async function prepared(perms: string[], context: Record<string, unknown>) {
  return prepareAssistantTurn(ctx(perms), parseChatRequest({ messages: [{ role: 'user', content: 'How many push notifications has this user received?' }], context }), { serviceDb: rowsDb({ assistant_settings: [ON_ROW] }), skipBurst: true })
}

describe('the screen context: app pages', () => {
  it('includes the page, the current filter values and the record the page is about', async () => {
    const p = await prepared(['apps.view'], { screen: { label: 'Sam Taylor · Northwind People › User', path: '/apps/people/user' }, app_screen: { page: USER_PAGE } })
    const app = (p.context as any).app_screen
    expect(app.app).toEqual({ id: 'a-people', name: 'Northwind People', slug: 'people' })
    expect(app.page).toEqual({ id: 'p-user', slug: 'user', title: 'User' })
    expect(app.filter_values).toEqual({ 'user (User)': 'tS5wwQx81' })
    expect(app.variables).toEqual({ user_email: 'sam@example.com' })
    expect(app.record).toEqual({ widget_id: 'u_profile', widget: 'Profile', key: { user: 'tS5wwQx81' }, title: 'Sam Taylor', subtitle: 'sam@example.com', fields: { City: 'Auckland', Credits: '120' } })
    expect(app.active_tabs).toEqual([{ widget_id: 'u_tabs', widget: 'Details', tab: 'Bookings' }])
    // read_screen comes with it, and the instructions say: context first, then the tool, an id only when neither has it.
    expect(p.tools.map((t) => t.name)).toContain('read_screen')
    expect(p.instructions).toContain('Reading the app page on screen (read_screen)')
    expect(p.instructions).toMatch(/ask the person for an id or a name only when neither the context nor your tools have it/)
  })

  it('read_screen needs Use apps / Build apps; without an app page there is no tool and no app context', async () => {
    const noApps = await prepared(['forms.view'], { app_screen: { page: USER_PAGE } })
    expect(noApps.tools.map((t) => t.name)).not.toContain('read_screen')
    expect(noApps.instructions).not.toContain('(read_screen)')
    const elsewhere = await prepared(['apps.view'], { screen: { label: 'Home', path: '/home' } })
    expect(elsewhere.tools.map((t) => t.name)).not.toContain('read_screen')
    expect((elsewhere.context as any)?.app_screen).toBeUndefined()
  })

  it('the snapshot is untrusted: ids checked, values and lists capped', () => {
    const big = sanitizeAppScreen({
      page: { ...USER_PAGE, filters: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`f${i}`, 'x'.repeat(1000)])), 'bad key!': 1, selected: Array.from({ length: 20 }, () => ({ widget_id: 'g', value: 'v', row: { a: 'x'.repeat(500) } })) },
      panels: Array.from({ length: 9 }, () => USER_PAGE),
    })!
    expect(Object.keys(big.page.filters)).toHaveLength(SCREEN_LIMITS.values)
    expect(String(big.page.filters.f0).length).toBe(SCREEN_LIMITS.valueChars)
    expect(big.page.selected).toHaveLength(SCREEN_LIMITS.selected)
    expect(big.page.selected![0].row!.a.length).toBeLessThanOrEqual(SCREEN_LIMITS.fieldChars)
    expect(big.panels).toHaveLength(SCREEN_LIMITS.panels)
    expect(sanitizeAppScreen({ page: { ...USER_PAGE, app_id: '../etc' } })).toBeNull()
    expect(sanitizeAppScreen('nope')).toBeNull()
    // Date ranges pass as ranges (the widget reads accept them), anything else as short text.
    expect(sanitizeAppScreen({ page: { ...USER_PAGE, filters: { period: { preset: '30d' }, span: { from: '2026-01-01', to: 'bad' }, obj: { a: 1 } } } })!.page.filters)
      .toEqual({ period: { preset: '30d' }, span: { from: '2026-01-01', to: null }, obj: '{"a":1}' })
  })

  it('panels over the page and the selected row are described too', () => {
    const m: any = appScreenForModel({ page: { ...USER_PAGE, selected: [{ widget_id: 'u_bookings', widget_title: 'Bookings', value: 'b-77', row: { class: 'Pottery', date: '2026-12-01' } }] }, panels: [{ ...USER_PAGE, page_id: 'p-booking', page_slug: 'booking', page_title: 'Booking', in_panel: true, record: null, filters: { booking: 'b-77' } }], open: ['New note (form, id f1)'] })
    expect(m.selected[0]).toEqual({ widget_id: 'u_bookings', widget_title: 'Bookings', value: 'b-77', row: { class: 'Pottery', date: '2026-12-01' } })
    expect(m.panels[0].page).toEqual({ id: 'p-booking', slug: 'booking', title: 'Booking', opened_in_panel: true })
    expect(m.panels[0].filter_values).toEqual({ booking: 'b-77' })
    expect(m.open_panels).toEqual(['New note (form, id f1)'])
  })
})

describe('the screen context: other screens', () => {
  it('a data table row drawer and a run page', async () => {
    const T = '11111111-1111-4111-8111-111111111111', R = '22222222-2222-4222-8222-222222222222'
    const row = await prepared(['data.view'], { screen: { label: 'Data table', path: `/data/${T}` }, focus: { kind: 'data_row', id: 'row-9', parent_id: T, title: 'Pottery wheel' } })
    expect((row.context as any).screen_items).toEqual({ data_table_id: T, open_row: { row_id: 'row-9', table_id: T, title: 'Pottery wheel' } })
    expect(screenSubject(`/automations/runs/${R}`, null)).toEqual({ run_id: R })
    expect(screenSubject('/home', null)).toBeNull()
  })
})

describe('records, bindings and the chip', () => {
  it('the record title: the title field, else a name, else the email; the email as subtitle', () => {
    expect(recordSummaryOf({ type: 'record_details', found: true, title: null, badge: null, published: {}, sections: [{ title: null, columns: 2, fields: [{ key: 'firstName', label: 'First name', value: 'Sam' }, { key: 'lastName', label: 'Last name', value: 'Taylor' }, { key: 'email', label: 'Email', value: 'sam@example.com' }, { key: 'uid', label: 'User id', value: 'tS5wwQx81' }] }] }))
      .toMatchObject({ title: 'Sam Taylor', subtitle: 'sam@example.com' })
    expect(recordSummaryOf({ type: 'record_card', table: { id: 't', name: 'People' }, columns: [{ key: 'full_name', label: 'Name', type: 'text' }], row: { id: 'r', data: { full_name: 'Priya Shah' }, created_at: '' } })!.title).toBe('Priya Shah')
    expect(recordSummaryOf({ type: 'record_details', found: false })).toBeNull()
    expect(recordSummaryOf({ type: 'kpi', value: 1 })).toBeNull()
    expect(rowSummary({ id: 'x', nested: { a: 1 }, name: 'N' })).toEqual({ id: 'x', name: 'N', nested: '{"a":1}' })
  })

  it('the filters a widget binds: { filter } inputs, where clauses and templates', () => {
    expect(widgetFilterKeys({ reference_inputs: { path: 'users/{{filter:user}}', who: { filter: 'var.uid' }, where: { build: [{ field: 'a', op: '==', from: { filter: 'status' } }] } } }).sort())
      .toEqual(['status', 'user', 'var.uid'])
  })

  it('the "Looking at" chip names the record, the app and the page', () => {
    expect(appScreenChip({ page: USER_PAGE })).toBe('Sam Taylor · Northwind People › User')
    expect(appScreenChip({ page: { ...USER_PAGE, record: null } })).toBe('Northwind People › User')
    const chip = appChipOf([{ bridge: { chip: 'Sam Taylor · Northwind People › User', inPanel: false } }])
    expect(screenLabel({ pathname: '/apps/people/user', surface: null, designer: { area: 'app', item_id: 'people', item_name: 'Northwind People' }, appChip: chip })).toBe('Sam Taylor · Northwind People › User')
    // A page in a panel over it wins.
    expect(appChipOf([{ bridge: { chip: 'A · App › User', inPanel: false } }, { bridge: { chip: 'App › Booking', inPanel: true } }])).toBe('App › Booking')
    // Without an app page the chip is as before.
    expect(screenLabel({ pathname: '/apps/people/user', surface: null, designer: { area: 'app', item_id: 'people', item_name: 'Northwind People' } })).toBe('App “Northwind People”')
  })
})

describe('the Agent answers from the screen (mocked model)', () => {
  it('"How many push notifications has this user received?": reads the Notifications widget for the user on screen and answers', async () => {
    const p = await prepared(['apps.view'], { screen: { label: 'Sam Taylor · Northwind People › User', path: '/apps/people/user' }, app_screen: { page: USER_PAGE } })
    // The page as the person may see it, and the Notifications widget's read (the page's own service, stubbed here).
    const page = { id: 'p-user', slug: 'user', title: 'User', filters: [{ id: 'user', kind: 'text', label: 'User' }], layout: { widgets: [
      { id: 'u_profile', type: 'record_details', title: 'Profile', w: 12, h: 4, config: { reference_id: 'ref-user', reference_inputs: { path: 'users/{{filter:user}}' } } },
      { id: 'u_tabs', type: 'tabs', title: 'Details', w: 12, h: 8, config: { tabs: [{ label: 'Bookings', widgets: [] }, { label: 'Notifications', widgets: ['u_notifs'] }], style: 'underline', lazy: true, remember: true } },
      { id: 'u_notifs', type: 'data_grid', title: 'Notifications for user', w: 12, h: 6, config: { source: 'reference', reference_id: 'ref-notifs', reference_inputs: { user: { filter: 'user' } } } },
    ] } } as any
    const readWidget = vi.fn(async (_c: any, req: any) => ({
      type: 'data_grid', source: 'reference', columns: [{ key: 'channel', label: 'Channel' }, { key: 'title', label: 'Title' }, { key: 'sentAt', label: 'Sent' }],
      rows: req.filters.user === 'tS5wwQx81' ? [
        { id: 'n1', data: { channel: 'push', title: 'Your class starts soon', sentAt: '2026-11-28' } },
        { id: 'n2', data: { channel: 'email', title: 'Receipt', sentAt: '2026-11-27' } },
        { id: 'n3', data: { channel: 'push', title: 'Credits added', sentAt: '2026-11-20' } },
        { id: 'n4', data: { channel: 'push', title: 'Booking confirmed', sentAt: '2026-11-02' } },
      ] : [],
      total: req.filters.user === 'tS5wwQx81' ? 4 : 0, page: 0, page_size: 25,
    }) as any)
    const tools: AssistantToolDef[] = p.tools.map((t) => (t.name === 'read_screen' ? readScreenTool(ctx(['apps.view']), parseChatRequest({ context: { app_screen: { page: USER_PAGE } } }).context!.app_screen!, { loadPage: async () => page, readWidget, referenceRow: async () => ({ request_config: { method: 'GET' } }) }) : t))

    const bodies: any[] = []
    const replies = [
      { content: null, tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_screen', arguments: JSON.stringify({ widget_ids: ['u_notifs'] }) } }] },
      { content: 'Sam Taylor has received **3 push notifications** (4 notifications in total; the other one was an email): "Your class starts soon" (28 Nov), "Credits added" (20 Nov) and "Booking confirmed" (2 Nov).' },
    ]
    const fetchImpl = vi.fn(async (_url: any, init: any) => {
      bodies.push(JSON.parse(init.body))
      const msg = replies[Math.min(bodies.length - 1, replies.length - 1)]
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', ...msg }, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const events: AssistantEvent[] = []
    const result = await runAssistantTurn({ connection: conn, instructions: p.instructions, context: p.context, history: [{ role: 'user', content: 'How many push notifications has this user received?' }], tools, onEvent: (e) => events.push(e), fetchImpl, access: p.access })

    // The model saw who is on screen (the user id and the record) in the context of the person's message.
    const firstUser = JSON.stringify(bodies[0].messages.find((m: any) => m.role === 'user'))
    expect(firstUser).toContain('tS5wwQx81')
    expect(firstUser).toContain('Sam Taylor')
    expect(bodies[0].tools.map((t: any) => t.function.name)).toContain('read_screen')
    // The tool read the Notifications widget with the user on screen, as the person.
    expect(readWidget).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'u1' }), expect.objectContaining({ widget_id: 'u_notifs', filters: { user: 'tS5wwQx81', 'var.user_email': 'sam@example.com' } }))
    const toolReply = JSON.stringify(bodies[1].messages.find((m: any) => m.role === 'tool'))
    expect(toolReply).toContain('Your class starts soon')
    expect(toolReply).toMatch(/total\\*":4/)
    expect(events.find((e) => e.type === 'tool_start')).toMatchObject({ name: 'read_screen', label: 'Reading a widget on screen' })
    // The answer: a count, not a request for the user id.
    expect(result.status).toBe('completed')
    const answer = String(result.newMessages[result.newMessages.length - 1].content)
    expect(answer).toMatch(/3 push notifications/)
    expect(answer).not.toMatch(/paste|user id/i)
  })
})
