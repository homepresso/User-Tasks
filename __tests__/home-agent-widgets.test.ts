import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServiceContext } from '@/lib/services/context'
import { createMemorySupabase } from './fixtures/supabase-memory'
import { WIDGET_CATALOG } from '@/lib/apps/widgets'
import {
  AGENT_WIDGET_BOUNDS, MAX_LAYOUT_AGENT_WIDGETS, defaultHomeLayout, homeGridDefs, homeLayoutInputSchema, isAgentGridId, isHomeGridId, normaliseHomeLayout,
  showWidget, type HomeLayout,
} from '@/lib/home/layout'
import { applyReportWidgets } from '@/lib/home/report-widgets'
import {
  AGENT_STARTER_ID, HOME_AGENT_WIDGETS, HOME_AGENT_WIDGET_TYPES, MAX_HOME_AGENT_WIDGETS, addAgentWidgetInputSchema, addableAgentWidgets, agentWidgetMetas, applyAgentWidgets,
  newAgentWidgetKey, normaliseAgentWidgetStore, parseAgentGridId, parseHomeAgentConfig, toAgentGridId,
} from '@/lib/home/agent-widgets'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows and loose JSON */

const memory = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/services/_shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/_shared')>()
  return { ...actual, serviceRoleClient: async () => memory.db }
})
vi.mock('@/lib/audit-log', () => ({ writeAudit: vi.fn(async () => {}) }))

import * as agentWidgets from '@/lib/services/home-agent-widgets'
import * as home from '@/lib/services/home'

const ids = (l: HomeLayout) => l.items.map((i) => i.id)

describe('Home layout schema: agent widgets', () => {
  it('accepts agent:<key> ids next to built-in and report widgets', () => {
    const parsed = homeLayoutInputSchema.safeParse({
      items: [{ id: 'metric.tasks', w: 3, h: 4 }, { id: 'report:abc123', w: 6, h: 8 }, { id: 'agent:starter', w: 12, h: 4 }, { id: 'agent:k3y9x0a1b2', w: 6, h: 8 }],
      hidden: ['agent:hidden01'],
    })
    expect(parsed.success).toBe(true)
    expect(isAgentGridId('agent:starter')).toBe(true)
    expect(isHomeGridId('agent:k3y9x0a1b2')).toBe(true)
  })

  it('rejects malformed agent ids and duplicates', () => {
    for (const id of ['agent:', 'agent:ab', 'agent:UPPER123', 'agent:with-dash1', 'agents:abcdef']) {
      expect(homeLayoutInputSchema.safeParse({ items: [{ id, w: 6, h: 8 }] }).success, id).toBe(false)
    }
    expect(homeLayoutInputSchema.safeParse({ items: [{ id: 'agent:abcdef', w: 6, h: 8 }], hidden: ['agent:abcdef'] }).success).toBe(false)
  })

  it('normalise keeps agent ids, clamps them to the agent bounds and puts nothing in their place', () => {
    const l = normaliseHomeLayout({ items: [{ id: 'agent:abcdef', w: 40, h: 1 }], hidden: ['agent:ghijkl'] })
    expect(l.items.find((i) => i.id === 'agent:abcdef')).toEqual({ id: 'agent:abcdef', w: AGENT_WIDGET_BOUNDS.maxW, h: AGENT_WIDGET_BOUNDS.minH })
    expect(l.hidden).toEqual(['agent:ghijkl'])
    expect(homeGridDefs('agent:abcdef')?.group).toBe('list')
  })

  it('a layout can hold every agent widget a person may have', () => {
    expect(MAX_LAYOUT_AGENT_WIDGETS).toBe(MAX_HOME_AGENT_WIDGETS + 1)
  })

  it('shows a hidden agent widget last, at the size given', () => {
    const l = showWidget({ ...defaultHomeLayout(), hidden: ['agent:abcdef'] }, 'agent:abcdef', { w: 12, h: 4 })
    expect(l.items.at(-1)).toEqual({ id: 'agent:abcdef', w: 12, h: 4 })
    expect(l.hidden).toEqual([])
  })
})

describe('old layouts keep working', () => {
  // A layout saved before agent widgets existed (a report widget, a hidden chart, a custom order).
  const old = {
    items: [
      { id: 'tasks', w: 12, h: 13 }, { id: 'metric.tasks', w: 3, h: 4 }, { id: 'chart.decisions', w: 3, h: 4 }, { id: 'metric.submissions', w: 3, h: 4 },
      { id: 'metric.following', w: 3, h: 4 }, { id: 'report:abc123', w: 6, h: 8 }, { id: 'chart.completed', w: 6, h: 8 }, { id: 'chart.top_processes', w: 12, h: 5 }, { id: 'drafts', w: 12, h: 3 },
    ],
    hidden: ['chart.duration'],
    updated_at: '2026-11-01T00:00:00Z',
  }

  it('round-trips unchanged through normalise, report widgets and agent widgets (no agent widgets yet)', () => {
    const normal = normaliseHomeLayout(old)
    const withReports = applyReportWidgets(normal, { personal: [{ id: 'report:abc123', w: 6, h: 8 }], workspace: [] })
    const store = normaliseAgentWidgetStore(undefined)
    // Even a person who uses agents: a saved (customised) layout never gains the starter tile.
    const out = applyAgentWidgets(withReports, agentWidgetMetas(store, true), { isDefault: false })
    expect(out).toEqual({ items: old.items, hidden: old.hidden })
    expect(homeLayoutInputSchema.safeParse({ items: out.items, hidden: out.hidden }).success).toBe(true)
  })

  it('the default layout gains the starter tile last only when it belongs there', () => {
    const base = defaultHomeLayout()
    expect(applyAgentWidgets(base, agentWidgetMetas(normaliseAgentWidgetStore(undefined), false), { isDefault: true })).toEqual(base)
    const withStarter = applyAgentWidgets(base, agentWidgetMetas(normaliseAgentWidgetStore(undefined), true), { isDefault: true })
    expect(ids(withStarter)).toEqual([...ids(base), AGENT_STARTER_ID])
    expect(withStarter.items.at(-1)).toEqual({ id: AGENT_STARTER_ID, w: 12, h: 4 })
    // Dismissed: never again.
    expect(applyAgentWidgets(base, agentWidgetMetas(normaliseAgentWidgetStore({ widgets: [], starter_dismissed: true }), true), { isDefault: true })).toEqual(base)
  })
})

describe('agent widget catalogue and settings', () => {
  it('offers the five app agent insight widgets under Agents, with Home sizes within bounds', () => {
    expect(HOME_AGENT_WIDGETS.map((d) => d.type)).toEqual([...HOME_AGENT_WIDGET_TYPES])
    const appAgents = WIDGET_CATALOG.filter((e) => e.group === 'agents' && e.type !== 'agent_chat').map((e) => e.type)
    expect([...HOME_AGENT_WIDGET_TYPES].sort()).toEqual([...appAgents].sort())
    for (const d of HOME_AGENT_WIDGETS) {
      expect(d.title).toBeTruthy()
      expect(d.description).toBeTruthy()
      expect(d.w).toBeGreaterThanOrEqual(AGENT_WIDGET_BOUNDS.minW)
      expect(d.w).toBeLessThanOrEqual(AGENT_WIDGET_BOUNDS.maxW)
      expect(d.h).toBeGreaterThanOrEqual(AGENT_WIDGET_BOUNDS.minH)
      expect(d.h).toBeLessThanOrEqual(AGENT_WIDGET_BOUNDS.maxH)
      expect(parseHomeAgentConfig(d.type, {}).ok).toBe(true)
    }
    // KPI tiles across the page at the top cards' height.
    expect(HOME_AGENT_WIDGETS[0]).toMatchObject({ type: 'agent_kpis', w: 12, h: 4 })
  })

  it('settings: the app widget schema, scope auto by default, no page bindings or click-through', () => {
    const ok = parseHomeAgentConfig('agent_breakdown', { by: 'model', chart: 'donut', click: { filter: 'f1' } })
    expect(ok.ok && ok.config).toMatchObject({ scope: 'auto', by: 'model', chart: 'donut', measure: 'runs', limit: 8 })
    expect(ok.ok && 'click' in ok.config).toBe(false)
    expect(parseHomeAgentConfig('agent_kpis', { scope: 'me', date_range: { preset: '90d' } }).ok).toBe(true)
    expect(parseHomeAgentConfig('agent_kpis', { team: { filter: 'team' } }).ok).toBe(false)
    expect(parseHomeAgentConfig('agent_kpis', { date_range: { filter: 'period' } }).ok).toBe(false)
    expect(parseHomeAgentConfig('agent_kpis', { scope: 'team' }).ok).toBe(false)
    expect(parseHomeAgentConfig('agent_kpis', { scope: 'everyone' }).ok).toBe(false)
    expect(parseHomeAgentConfig('agent_trend', { measure: 'vibes' }).ok).toBe(false)
    expect(addAgentWidgetInputSchema.safeParse({ type: 'agent_chat' }).success).toBe(false)
  })

  it('stored widgets: bad entries and duplicates dropped, sizes clamped, broken settings back to defaults', () => {
    const store = normaliseAgentWidgetStore({
      widgets: [
        { key: 'abcdef1', type: 'agent_trend', config: { measure: 'tokens' }, w: 99, h: 1 },
        { key: 'abcdef1', type: 'agent_kpis' },
        { key: 'zz', type: 'agent_kpis' },
        { key: 'abcdef2', type: 'nope' },
        { key: 'abcdef3', type: 'agent_kpis', config: { scope: 'galaxy' } },
      ],
    })
    expect(store.widgets.map((w) => w.key)).toEqual(['abcdef1', 'abcdef3'])
    expect(store.widgets[0]).toMatchObject({ w: 12, h: 3, config: { measure: 'tokens', scope: 'auto' } })
    expect(store.widgets[1].config).toMatchObject({ scope: 'auto' })
  })

  it('ids and keys', () => {
    expect(parseAgentGridId('agent:abcdef')).toEqual({ key: 'abcdef' })
    expect(parseAgentGridId('report:abcdef')).toBeNull()
    expect(toAgentGridId('abcdef12')).toBe('agent:abcdef12')
    expect(newAgentWidgetKey(new Set(), () => 0.999)).toMatch(/^[a-z0-9]{10}$/)
  })

  it('applyAgentWidgets drops removed ones, appends new ones, keeps hidden ones hidden', () => {
    const metas = agentWidgetMetas(normaliseAgentWidgetStore({ widgets: [{ key: 'keepme1', type: 'agent_trend' }, { key: 'newone1', type: 'agent_kpis' }] }), false)
    const layout: HomeLayout = { items: [{ id: 'tasks', w: 12, h: 13 }, { id: 'agent:keepme1', w: 6, h: 8 }, { id: 'agent:goneaway', w: 6, h: 8 }], hidden: ['agent:starter'] }
    const out = applyAgentWidgets(layout, metas, { isDefault: false })
    expect(ids(out)).toEqual(['tasks', 'agent:keepme1', 'agent:newone1'])
    expect(out.hidden).toEqual(['agent:starter'])
    expect(addableAgentWidgets(out, metas)).toEqual([])
  })
})

/* ── Through the Home path, against the memory database ─────────────────── */

const T = 'tenant-1'
const ADMIN = '0b000000-0000-4000-8000-0000000000a0'
const LEAD = '0b000000-0000-4000-8000-0000000000b1'
const MEMBER = '0b000000-0000-4000-8000-0000000000b2'
const OTHER = '0b000000-0000-4000-8000-0000000000b3'
const QUIET = '0b000000-0000-4000-8000-0000000000b4'
const TEAM = '0c000000-0000-4000-8000-0000000000c1'
const AGENT = '0a000000-0000-4000-8000-0000000000a1'

const run = (id: string, initiatedBy: string, daysAgo = 1) => ({
  id, tenant_id: T, started_at: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), agent_id: AGENT, caller_type: 'api', workflow_run_id: null, model: 'gpt-4.1',
  initiated_by: initiatedBy, actor_id: null, status: 'completed', duration_ms: 1000, cost_status: 'priced', cost_currency: 'USD', cost_amount: 0.5,
  input_tokens: 100, output_tokens: 50, total_tokens: 150, usage: null, price: { provider: 'openai' },
})

const seed = () => ({
  teams: [{ id: TEAM, tenant_id: T, name: 'Finance' }],
  user_teams: [
    { user_id: LEAD, team_id: TEAM, role: 'lead', 'team.tenant_id': T },
    { user_id: MEMBER, team_id: TEAM, role: 'member', 'team.tenant_id': T },
  ],
  users: [ADMIN, LEAD, MEMBER, OTHER, QUIET].map((id) => ({ id, display_name: id.slice(-2), preferences: {} })),
  agents: [{ id: AGENT, tenant_id: T, name: 'Invoice triage', tags: ['Finance'] }],
  integrations: [], user_memberships: [], object_permissions: [], agent_cost_settings: [], assistant_usage: [], reports: [], tenants: [{ id: T, settings: {} }],
  agent_runs: [run('r1', MEMBER), run('r2', OTHER), run('r3', OTHER), run('r4', LEAD, 40)],
})

const ctx = (actorId: string, permissions: string[] = []): ServiceContext =>
  ({ db: memory.db, supabase: memory.db, tenantId: T, actorId, permissions: new Set(['tasks.view_own', ...permissions]), authKind: 'session', source: 'ui' } as any)

const kpi = (data: any, key: string) => data.tiles.find((t: any) => t.key === key)?.value

describe('Home agent widgets: scope enforced on the server', () => {
  beforeEach(() => { memory.db = createMemorySupabase(seed()) })

  it('a member cannot get workspace data through a Home widget: the reason, not data', async () => {
    const { widget } = await agentWidgets.addAgentWidget(ctx(MEMBER), { type: 'agent_kpis', config: { scope: 'workspace' } })
    const out = await agentWidgets.getAgentWidgetData(ctx(MEMBER), widget.id)
    expect(out.data.type).toBe('empty')
    expect((out.data as any).reason).toMatch(/whole workspace/)
    expect(out.data).not.toHaveProperty('tiles')
  })

  it('a member on auto (the default) sees only their own runs', async () => {
    const { widget } = await agentWidgets.addAgentWidget(ctx(MEMBER), { type: 'agent_kpis' })
    expect(widget.config).toMatchObject({ scope: 'auto' })
    const out = await agentWidgets.getAgentWidgetData(ctx(MEMBER), widget.id)
    // Resolved to "me" on the server (the memory client doesn't apply the person filter itself, so no counts here).
    expect(out.data).toMatchObject({ type: 'agent_kpis', scope_label: 'My agent runs' })
  })

  it('a workspace reader on auto sees the workspace; losing the permission later shows the reason', async () => {
    const { widget } = await agentWidgets.addAgentWidget(ctx(ADMIN, ['agents.view']), { type: 'agent_kpis', config: { scope: 'workspace' } })
    const before = await agentWidgets.getAgentWidgetData(ctx(ADMIN, ['agents.view']), widget.id)
    expect(before.data).toMatchObject({ type: 'agent_kpis', scope_label: 'Whole workspace' })
    expect(kpi(before.data, 'runs')).toBe(3)
    const after = await agentWidgets.getAgentWidgetData(ctx(ADMIN, []), widget.id)
    expect(after.data.type).toBe('empty')
  })

  it('a leaderboard by person at workspace scope needs the people permission', async () => {
    const { widget } = await agentWidgets.addAgentWidget(ctx(ADMIN, ['agents.view']), { type: 'agent_leaderboard', config: { scope: 'workspace', by: 'person' } })
    expect((await agentWidgets.getAgentWidgetData(ctx(ADMIN, ['agents.view']), widget.id)).data.type).toBe('empty')
    expect((await agentWidgets.getAgentWidgetData(ctx(ADMIN, ['agents.view', 'observability.view']), widget.id)).data.type).toBe('agent_leaderboard')
  })

  it('settings with page bindings are refused; widgets are personal and removable', async () => {
    await expect(agentWidgets.addAgentWidget(ctx(MEMBER), { type: 'agent_kpis', config: { team: { filter: 't' } } })).rejects.toMatchObject({ code: 'validation_error' })
    const { widget } = await agentWidgets.addAgentWidget(ctx(MEMBER), { type: 'agent_trend', title: 'Mine' })
    // Another person has no such widget: an empty answer, nothing of mine.
    const theirs = await agentWidgets.getAgentWidgetData(ctx(OTHER), widget.id)
    expect(theirs.data).toEqual({ type: 'empty', reason: 'This widget was removed from your Home.' })
    const updated = await agentWidgets.updateAgentWidget(ctx(MEMBER), widget.key, { config: { scope: 'me', measure: 'tokens' } })
    expect(updated.config).toMatchObject({ scope: 'me', measure: 'tokens' })
    expect(await agentWidgets.removeAgentWidget(ctx(MEMBER), widget.key)).toEqual({ removed: true })
    expect((await agentWidgets.listMyAgentWidgets(ctx(MEMBER))).map((m) => m.id)).toEqual([AGENT_STARTER_ID])
  })

  it('the settings offer only the scopes the person may use', async () => {
    const member = await agentWidgets.getAgentWidgetOptions(ctx(MEMBER))
    expect(member.scopes.filter((s) => s.allowed).map((s) => s.scope).sort()).toEqual(['auto', 'me', 'reports'])
    expect(member.teams).toEqual([])
    const lead = await agentWidgets.getAgentWidgetOptions(ctx(LEAD))
    expect(lead.scopes.find((s) => s.scope === 'team')?.allowed).toBe(true)
    expect(lead.teams.map((t) => t.id)).toEqual([TEAM])
  })
})

describe('Home agent widgets: the starter tile and the layout', () => {
  beforeEach(() => { memory.db = createMemorySupabase(seed()) })

  it('belongs on the default layout of people who ran agents lately, or workspace readers while it had runs', async () => {
    expect(await agentWidgets.starterBelongsOnDefault(ctx(MEMBER))).toBe(true)
    expect(await agentWidgets.starterBelongsOnDefault(ctx(QUIET))).toBe(false)
    // Ran agents, but 40 days ago.
    expect(await agentWidgets.starterBelongsOnDefault(ctx(LEAD))).toBe(false)
    expect(await agentWidgets.starterBelongsOnDefault(ctx(QUIET, ['agents.view']))).toBe(true)
  })

  it('the default layout read adds it last; a customised layout never gains it', async () => {
    const fresh = await home.getHomeLayout(ctx(MEMBER))
    expect(fresh.customised).toBe(false)
    expect(fresh.layout.items.at(-1)).toEqual({ id: AGENT_STARTER_ID, w: 12, h: 4 })
    expect(fresh.agent_widgets.find((m) => m.starter)).toMatchObject({ default_on: true, type: 'agent_kpis' })

    const quiet = await home.getHomeLayout(ctx(QUIET))
    expect(ids(quiet.layout)).not.toContain(AGENT_STARTER_ID)

    const saved = await home.setHomeLayout(ctx(MEMBER), { items: defaultHomeLayout().items })
    expect(saved.customised).toBe(true)
    expect(ids(saved.layout)).not.toContain(AGENT_STARTER_ID)
    expect(ids((await home.getHomeLayout(ctx(MEMBER))).layout)).not.toContain(AGENT_STARTER_ID)
  })

  it('a saved layout keeps agent widgets, drops unknown ones, and an added one goes last', async () => {
    const { widget } = await agentWidgets.addAgentWidget(ctx(MEMBER), { type: 'agent_breakdown' })
    const saved = await home.setHomeLayout(ctx(MEMBER), { items: [{ id: 'tasks', w: 12, h: 13 }, { id: AGENT_STARTER_ID, w: 12, h: 4 }, { id: 'agent:notmine1', w: 6, h: 8 }] })
    const order = ids(saved.layout)
    expect(order.indexOf(AGENT_STARTER_ID)).toBeGreaterThan(order.indexOf('tasks'))
    expect(ids(saved.layout)).not.toContain('agent:notmine1')
    expect(ids(saved.layout).at(-1)).toBe(widget.id)
    // Removing it takes it out of the saved layout too.
    await agentWidgets.removeAgentWidget(ctx(MEMBER), widget.key)
    expect(ids((await home.getHomeLayout(ctx(MEMBER))).layout)).not.toContain(widget.id)
  })

  it('removing the starter keeps it off the default layout', async () => {
    await agentWidgets.removeAgentWidget(ctx(MEMBER), 'starter')
    const after = await home.getHomeLayout(ctx(MEMBER))
    expect(after.customised).toBe(false)
    expect(ids(after.layout)).not.toContain(AGENT_STARTER_ID)
    expect(after.agent_widgets.find((m) => m.starter)?.default_on).toBe(false)
  })
})
