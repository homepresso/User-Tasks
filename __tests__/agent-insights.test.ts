import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServiceContext } from '@/lib/services/context'
import { createMemorySupabase } from './fixtures/supabase-memory'
import {
  bucketOf, changeOf, costRows, cubeFromInsightRequests, cubeFromInsightRpc, cubeFromInsightRuns, decideScope, insightAccessFrom, insightBreakdown, insightLeaderboard,
  insightTotals, insightTrend, runEntry, runOutcome, insightUseCase, RESTRICTED_AGENT_LABEL, type InsightNames, type ScopeFacts,
} from '@/lib/agents/insights'
import { WIDGET_CONFIG_SCHEMAS, widgetSchema } from '@/lib/apps/schema'
import { catalogEntry, isDataWidget, newWidget, widgetTitle } from '@/lib/apps/widgets'
import { APP_DESIGN_GUIDE } from '@/lib/apps/spec'
import { widgetCsvRows } from '@/lib/apps/widget-csv'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows */

const memory = vi.hoisted(() => ({ db: null as any }))
vi.mock('@/lib/services/_shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/_shared')>()
  return { ...actual, serviceRoleClient: async () => memory.db }
})

import { agentInsights, insightPeriod, previousPeriod, resolveInsightScope } from '@/lib/services/agent-insights'
import { agentInsightWidget, insightDays, insightQueryOf } from '@/lib/services/app-agent-insights'

const A1 = '0a000000-0000-4000-8000-0000000000a1'
const A2 = '0a000000-0000-4000-8000-0000000000a2'
const A3 = '0a000000-0000-4000-8000-0000000000a3'
const U1 = '0b000000-0000-4000-8000-0000000000b1'
const U2 = '0b000000-0000-4000-8000-0000000000b2'
const U3 = '0b000000-0000-4000-8000-0000000000b3'
const T1 = '0c000000-0000-4000-8000-0000000000c1'
const T2 = '0c000000-0000-4000-8000-0000000000c2'

const names: InsightNames = {
  agents: { [A1]: { name: 'Invoice triage', tags: ['Finance', 'AP'], provider: 'openai' }, [A2]: { name: 'HR helper', tags: [], provider: 'anthropic' }, [A3]: { name: 'Secret agent', tags: ['Legal'] } },
  hidden: new Set([A3]),
}

const run = (over: Record<string, unknown> = {}) => ({
  started_at: '2026-12-01T10:00:00Z', agent_id: A1, caller_type: 'api', workflow_run_id: null, model: 'gpt-4.1', initiated_by: U1, actor_id: null,
  status: 'completed', duration_ms: 1000, cost_status: 'priced', cost_currency: 'USD', cost_amount: 0.5, input_tokens: 100, output_tokens: 50, total_tokens: 150, usage: null, price: { provider: 'openai' },
  ...over,
})

describe('agent insights — classifying runs', () => {
  it('maps caller types to entry points and statuses to outcomes', () => {
    expect(runEntry({ caller_type: 'workflow_node' })).toBe('workflow')
    expect(runEntry({ caller_type: 'queued', workflow_run_id: 'x' })).toBe('workflow')
    expect(runEntry({ caller_type: 'mcp' })).toBe('mcp')
    expect(runEntry({ caller_type: 'app_widget' })).toBe('app_widget')
    expect(runEntry({ caller_type: 'something-new' })).toBe('other')
    expect(runOutcome({ status: 'completed' })).toBe('completed')
    expect(runOutcome({ status: 'failed' })).toBe('failed')
    expect(runOutcome({ status: 'awaiting_approval' })).toBe('waiting')
    expect(runOutcome({ status: 'running', paused_at: '2026-12-01' })).toBe('waiting')
    expect(runOutcome({ status: 'running' })).toBe('running')
  })

  it('groups raw runs into a cube: person is initiated_by, else actor_id', () => {
    const cube = cubeFromInsightRuns([run(), run({ duration_ms: 3000 }), run({ initiated_by: null, actor_id: U2 }), run({ duration_ms: null })])
    const u1 = cube.filter((r) => r.user_id === U1)
    expect(u1).toHaveLength(1)
    expect(u1[0]).toMatchObject({ runs: 3, duration_ms: 4000, timed_runs: 2, total_tokens: 450, cost_amount: 1.5, entry: 'api', provider: 'openai' })
    expect(cube.find((r) => r.user_id === U2)?.runs).toBe(1)
  })

  it('reads the SQL function rows (numbers as strings) like raw rows', () => {
    const [r] = cubeFromInsightRpc([{ day: '2026-12-01', kind: 'agent', agent_id: A1, entry: 'mcp', capability: null, provider: null, model: 'm', user_id: U1, outcome: 'failed', cost_status: 'priced', cost_currency: 'USD', runs: '3', duration_ms: '900', timed_runs: '3', input_tokens: '10', output_tokens: '5', cached_tokens: '0', cache_write_tokens: '0', total_tokens: '15', cost_amount: '0.25' }])
    expect(r).toMatchObject({ runs: 3, duration_ms: 900, total_tokens: 15, cost_amount: 0.25, outcome: 'failed', entry: 'mcp' })
  })

  it('in-product Agent requests: their source is the entry point, the capability the use case', () => {
    const cube = cubeFromInsightRequests([
      { created_at: '2026-12-02T08:00:00Z', user_id: U1, capability: 'designer', provider: 'openai', model: 'gpt-4.1', status: 'completed', cost_status: 'priced', cost_currency: 'USD', cost_amount: 0.1, prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      { created_at: '2026-12-02T09:00:00Z', user_id: U1, capability: 'form', source: 'pdf_import', provider: 'openai', model: 'gpt-4.1', status: 'failed', cost_status: 'unknown', prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    ])
    expect(cube.map((r) => r.entry).sort()).toEqual(['assistant', 'pdf_import'])
    const chat = cube.find((r) => r.entry === 'assistant')!
    expect(insightUseCase(chat, names)).toEqual({ key: 'capability:designer', label: 'Building help' })
    expect(insightUseCase(cube.find((r) => r.entry === 'pdf_import')!, names).label).toBe('PDF import AI')
  })
})

describe('agent insights — cost in USD', () => {
  const layers = { workspace: [{ provider: 'openai', model: 'gpt-4.1', input_per_1m: 2, output_per_1m: 8, currency: 'USD', effective_date: '2026-01-01' }] } as any
  it('keeps stored USD, estimates unpriced runs at today’s price, never converts other currencies', () => {
    const cube = cubeFromInsightRuns([
      run(),
      run({ cost_status: 'priced', cost_currency: 'EUR', cost_amount: 3, initiated_by: U2 }),
      run({ cost_status: null, cost_amount: null, cost_currency: null, input_tokens: 1_000_000, output_tokens: 0, total_tokens: 1_000_000, initiated_by: U3 }),
      run({ cost_status: null, cost_amount: null, cost_currency: null, model: 'mystery-model', price: null, agent_id: A3, initiated_by: U3 }),
    ])
    const totals = insightTotals(costRows(cube, layers, names))
    expect(totals.cost_usd).toBeCloseTo(2.5) // 0.5 stored + 2.0 estimated (1M input tokens at $2 / 1M)
    expect(totals.estimated_usd).toBeCloseTo(2)
    expect(totals.other_currency_runs).toBe(1)
    expect(totals.unknown_cost_runs).toBe(1)
  })
})

describe('agent insights — rollups', () => {
  const rows = costRows(cubeFromInsightRuns([
    run(), run({ status: 'failed', duration_ms: 3000 }), run({ agent_id: A2, initiated_by: U2, caller_type: 'workflow_node', model: 'claude', price: { provider: 'anthropic' } }),
    run({ agent_id: A3, initiated_by: U3, started_at: '2026-12-09T10:00:00Z', status: 'awaiting_approval' }),
    run({ initiated_by: null, actor_id: null, caller_type: 'queued' }),
  ]), {}, names)

  it('totals: runs, distinct people, success rate over finished runs, mean duration', () => {
    const t = insightTotals(rows)
    expect(t).toMatchObject({ runs: 5, users: 3, succeeded: 3, failed: 1, agents: 3 })
    expect(t.success_rate).toBeCloseTo(0.75)
    expect(t.avg_duration_ms).toBe(Math.round((1000 + 3000 + 1000 + 1000 + 1000) / 5))
  })

  it('breakdown by agent masks restricted agents; use case = first tag, else the agent', () => {
    const byAgent = insightBreakdown(rows, 'agent', 'runs', names)
    expect(byAgent[0]).toMatchObject({ key: A1, label: 'Invoice triage', runs: 3 })
    expect(byAgent.find((g) => g.label === RESTRICTED_AGENT_LABEL)?.key).toBe('restricted')
    expect(byAgent.some((g) => g.key === A3)).toBe(false)
    const useCases = insightBreakdown(rows, 'use_case', 'runs', names).map((g) => g.label)
    expect(useCases).toEqual(['Finance', 'HR helper', RESTRICTED_AGENT_LABEL])
    const entries = insightBreakdown(rows, 'entry', 'runs', names)
    expect(entries.map((g) => g.label)).toEqual(['API', 'Queued (API, MCP or app)', 'Workflow step'])
    expect(entries.reduce((a, g) => a + g.share, 0)).toBeCloseTo(1)
  })

  it('breakdown folds the tail into Other', () => {
    const g = insightBreakdown(rows, 'agent', 'runs', names, 1)
    expect(g).toHaveLength(2)
    expect(g[1]).toMatchObject({ key: '__other', runs: 2 })
  })

  it('leaderboard by team counts a person for each of their teams, only the teams in scope', () => {
    const teamsOf = new Map([[U1, [T1, T2]], [U2, [T2]]])
    const lb = insightLeaderboard(rows, 'team', 'runs', { ...names, teams: { [T1]: 'Finance', [T2]: 'Ops' } }, { teamsOf, teamIds: [T2] })
    expect(lb).toEqual([expect.objectContaining({ key: T2, label: 'Ops', runs: 3 })])
    const people = insightLeaderboard(rows, 'person', 'runs', { ...names, users: { [U1]: 'Ana' } })
    expect(people[0]).toMatchObject({ key: U1, label: 'Ana', runs: 2 })
    expect(people.some((p) => p.key === 'none')).toBe(false)
  })

  it('trend: every bucket of the period, stacked by outcome in a fixed order', () => {
    const days = insightPeriod({ from: '2026-11-30', to: '2026-12-13' }).days
    const tr = insightTrend(rows, days, 'week', 'runs', 'outcome', names)
    expect(tr.points.map((p) => p.key)).toEqual(['2026-11-30', '2026-12-07'])
    expect(tr.series.map((s) => s.key)).toEqual(['completed', 'failed', 'waiting'])
    expect(tr.points[0]).toMatchObject({ value: 4, values: { completed: 3, failed: 1, waiting: 0 } })
    expect(tr.points[1].values.waiting).toBe(1)
    expect(bucketOf('2026-12-06', 'week')).toBe('2026-11-30')
    expect(bucketOf('2026-12-06', 'month')).toBe('2026-12')
  })

  it('change from the previous period', () => {
    expect(changeOf(15, 10)).toBe(0.5)
    expect(changeOf(5, 0)).toBeNull()
    expect(previousPeriod(insightPeriod({ from: '2026-12-01', to: '2026-12-10' }))).toMatchObject({ from: '2026-11-21', to: '2026-11-30' })
  })
})

describe('agent insights — scope and permissions', () => {
  const member: ScopeFacts = { me: U1, access: insightAccessFrom(() => false), ledTeams: [], memberTeams: [T1], reports: [] }
  const lead: ScopeFacts = { ...member, ledTeams: [T1] }
  const manager: ScopeFacts = { ...member, reports: [U2, U3] }
  const viewer: ScopeFacts = { ...member, access: insightAccessFrom((p) => p === 'agents.view') }
  const admin: ScopeFacts = { ...member, access: insightAccessFrom((p) => p === 'observability.view') }

  it('access: agents.view reads the workspace; people by name need observability.view or assistants.manage', () => {
    expect(insightAccessFrom((p) => p === 'agents.view')).toEqual({ workspace: true, workspacePeople: false })
    expect(insightAccessFrom((p) => p === 'assistants.manage')).toEqual({ workspace: true, workspacePeople: true })
    expect(insightAccessFrom(() => false)).toEqual({ workspace: false, workspacePeople: false })
  })

  it('a member sees only their own runs and cannot ask for the workspace or a team', () => {
    expect(decideScope('me', member)).toMatchObject({ ok: true, usersFrom: 'me' })
    expect(decideScope('workspace', member)).toMatchObject({ ok: false })
    expect(decideScope('team', member, T1)).toMatchObject({ ok: false })
    expect(decideScope('my_teams', member)).toMatchObject({ ok: false })
    expect(decideScope('auto', member)).toMatchObject({ ok: true, scope: 'me' })
  })

  it('a team lead sees the teams they lead (with people), not other teams', () => {
    expect(decideScope('team', lead, T1)).toMatchObject({ ok: true, teamIds: [T1], people: true })
    expect(decideScope('team', lead, T2)).toMatchObject({ ok: false })
    expect(decideScope('auto', lead)).toMatchObject({ ok: true, scope: 'my_teams', teamIds: [T1] })
  })

  it('a manager sees their reporting line', () => {
    expect(decideScope('auto', manager)).toMatchObject({ ok: true, scope: 'reports', usersFrom: 'reports' })
  })

  it('workspace readers see the workspace, people only with the people permission', () => {
    expect(decideScope('workspace', viewer)).toMatchObject({ ok: true, people: false })
    expect(decideScope('team', viewer, T2)).toMatchObject({ ok: true, people: false })
    expect(decideScope('auto', admin)).toMatchObject({ ok: true, scope: 'workspace', people: true })
  })

  it('a credential with no person can only read the workspace (with the permission)', () => {
    const key: ScopeFacts = { me: null, access: insightAccessFrom((p) => p === 'agents.view'), ledTeams: [], memberTeams: [], reports: [] }
    expect(decideScope('me', key)).toMatchObject({ ok: false })
    expect(decideScope('auto', key)).toMatchObject({ ok: true, scope: 'workspace' })
  })
})

describe('agent insights — service (scope enforced on the server)', () => {
  const T = 'tenant-1'
  const seed = () => ({
    teams: [{ id: T1, tenant_id: T, name: 'Finance' }, { id: T2, tenant_id: T, name: 'Ops' }],
    // The memory client doesn't join embeds: the filter column is stored flat.
    user_teams: [
      { user_id: U1, team_id: T1, role: 'lead', 'team.tenant_id': T },
      { user_id: U2, team_id: T1, role: 'member', 'team.tenant_id': T },
      { user_id: U3, team_id: T2, role: 'member', 'team.tenant_id': T },
    ],
    users: [{ id: U1, display_name: 'Ana' }, { id: U2, display_name: 'Ben' }, { id: U3, display_name: 'Cy' }],
    agents: [{ id: A1, tenant_id: T, name: 'Invoice triage', tags: ['Finance'] }],
    integrations: [], user_memberships: [], object_permissions: [], agent_cost_settings: [],
    agent_runs: [
      { ...run({ initiated_by: U1, started_at: new Date().toISOString() }), id: 'r1', tenant_id: T },
      { ...run({ initiated_by: U2, started_at: new Date().toISOString() }), id: 'r2', tenant_id: T },
      { ...run({ initiated_by: U3, started_at: new Date().toISOString() }), id: 'r3', tenant_id: T },
    ],
    assistant_usage: [
      { tenant_id: T, user_id: U2, capability: 'form', source: 'pdf_import', provider: 'openai', model: 'gpt-4.1', status: 'completed', cost_status: 'priced', cost_currency: 'USD', cost_amount: 0.2, prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 0, created_at: new Date().toISOString() },
    ],
  })
  const ctx = (actorId: string, permissions: string[]): ServiceContext => ({ db: memory.db, supabase: memory.db, tenantId: T, actorId, permissions: new Set(['tasks.view_own', ...permissions]), authKind: 'session', source: 'ui' } as any)
  beforeEach(() => { memory.db = createMemorySupabase(seed()) })

  it('a member asking for the workspace gets 403, not data', async () => {
    await expect(resolveInsightScope(ctx(U2, []), 'workspace')).rejects.toMatchObject({ code: 'forbidden' })
    await expect(agentInsights(ctx(U2, []), { scope: 'workspace' })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('a member’s own scope lists only their runs', async () => {
    const s = await resolveInsightScope(ctx(U2, []), 'me')
    expect(s.userIds).toEqual([U2])
  })

  it('a lead’s team scope is the team’s members; another team is refused', async () => {
    const s = await resolveInsightScope(ctx(U1, []), 'team', T1)
    expect(s.userIds?.sort()).toEqual([U1, U2].sort())
    await expect(resolveInsightScope(ctx(U1, []), 'team', T2)).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('people per person at workspace scope need the people permission', async () => {
    await expect(agentInsights(ctx(U2, ['agents.view']), { scope: 'workspace', sections: ['leaderboard'], leaderboard_by: 'person' })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('reads the rows of the scope only (fallback without the SQL function)', async () => {
    const mine = await agentInsights(ctx(U2, []), { scope: 'me', sections: ['totals'] })
    expect(mine).toMatchObject({ scope: 'me', aggregated_in: 'app' })
    const all = await agentInsights(ctx(U2, ['agents.view']), { scope: 'workspace', sections: ['totals'] })
    expect(all.totals?.runs).toBe(4)
    const agentsOnly = await agentInsights(ctx(U2, ['agents.view']), { scope: 'workspace', sections: ['totals'], include: 'agents' })
    expect(agentsOnly.totals?.runs).toBe(3)
  })

  it('in-product Agent requests keep their feature as the entry point', async () => {
    const out = await agentInsights(ctx(U2, []), { scope: 'me', sections: ['breakdowns'], breakdowns: ['entry'] })
    expect(out.breakdowns?.entry?.map((g) => g.label).sort()).toEqual(['API', 'PDF import AI'])
  })

  it('a widget whose scope the viewer may not use explains why instead of showing data', async () => {
    const data = await agentInsightWidget(ctx(U2, []), 'agent_kpis', WIDGET_CONFIG_SCHEMAS.agent_kpis.parse({ scope: 'workspace' }) as any)
    expect(data).toMatchObject({ type: 'empty' })
    expect((data as any).reason).toMatch(/whole workspace/)
  })
})

describe('agent insights widgets — schema, catalogue, spec', () => {
  const TYPES = ['agent_kpis', 'agent_trend', 'agent_breakdown', 'agent_leaderboard', 'agent_recent_runs'] as const

  it('every type parses with defaults, is a data widget and is in the catalogue', () => {
    for (const type of TYPES) {
      const config = WIDGET_CONFIG_SCHEMAS[type].parse({}) as any
      expect(config.scope).toBe('me')
      expect(config.include).toBe('all')
      expect(isDataWidget(type)).toBe(true)
      expect(catalogEntry(type).group).toBe('agents')
      const w = newWidget(type, [])
      expect(widgetSchema.safeParse(w).success).toBe(true)
    }
    expect(widgetTitle({ type: 'agent_breakdown', config: { by: 'model' }, title: null } as any)).toBe('Models used')
  })

  it('rejects unknown scopes and measures', () => {
    expect(WIDGET_CONFIG_SCHEMAS.agent_trend.safeParse({ scope: 'everyone' }).success).toBe(false)
    expect(WIDGET_CONFIG_SCHEMAS.agent_breakdown.safeParse({ measure: 'dollars' }).success).toBe(false)
    expect(WIDGET_CONFIG_SCHEMAS.agent_kpis.safeParse({ metrics: [] }).success).toBe(false)
  })

  it('maps a widget config to a query (team scope, my_teams, periods)', () => {
    expect(insightQueryOf({ scope: 'team', team: T1 })).toMatchObject({ scope: 'team', team_id: T1 })
    expect(insightQueryOf({ scope: 'team', team: 'my_teams' })).toMatchObject({ scope: 'my_teams', team_id: null })
    const now = new Date('2026-12-11T12:00:00Z')
    expect(insightDays({ from: '2026-12-01', to: '2026-12-05' }, now)).toEqual({ from: '2026-12-01', to: '2026-12-05' })
    expect(insightDays({ preset: 'this_month' }, now)).toEqual({ from: '2026-12-01', to: '2026-12-11' })
    const all = insightDays({ preset: 'all' }, now)
    expect(all.to).toBe('2026-12-11')
    expect(insightPeriod(all).days).toHaveLength(366)
  })

  it('the app-building guide names the widgets', () => {
    const guide = String(APP_DESIGN_GUIDE)
    for (const type of TYPES) expect(guide).toContain(type)
  })

  it('exports widget data as CSV rows', () => {
    expect(widgetCsvRows({ type: 'agent_breakdown', rows: [{ key: 'a', label: 'Agent A', runs: 2, succeeded: 2, failed: 0, tokens: 10, cost_usd: 0.1, share: 1, value: 2 }] } as any)).toEqual([{ group: 'Agent A', runs: 2, succeeded: 2, failed: 0, tokens: 10, cost_usd: 0.1, share: 1 }])
  })
})
