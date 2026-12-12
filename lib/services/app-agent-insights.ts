/**
 * App widget data for the agent insights widgets (agent_kpis, agent_trend,
 * agent_breakdown, agent_leaderboard, agent_recent_runs). Each reads
 * lib/services/agent-insights.ts agentInsights() for the viewer — the scope
 * and permission rules live there; a scope the viewer may not use is an
 * empty widget with the reason, never someone else's data.
 */

import { resolveDateRange } from '@/lib/apps/widgets'
import type { DateRangeValue, WidgetConfig, WidgetType } from '@/lib/apps/schema'
import {
  INSIGHT_KPI_LABELS, INSIGHT_MEASURE_LABELS, MAX_INSIGHT_DAYS,
  type InsightGroupRow, type InsightKpi, type InsightMeasure, type InsightScope, type InsightTotals,
} from '@/lib/agents/insights'
import { agentInsights, type AgentInsights, type AgentInsightsQuery, type RecentAgentRun } from './agent-insights'
import { ServiceError, type ServiceContext } from './context'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DAY = 86_400_000

export const AGENT_INSIGHT_TYPES: ReadonlySet<WidgetType> = new Set<WidgetType>(['agent_kpis', 'agent_trend', 'agent_breakdown', 'agent_leaderboard', 'agent_recent_runs'])

export interface InsightHeader { scope_label: string; period: AgentInsights['period']; notes: string[]; truncated: boolean }
export type AgentKpiFormat = 'count' | 'percent' | 'duration' | 'usd'
export type AgentInsightWidgetData =
  | ({ type: 'agent_kpis'; tiles: Array<{ key: InsightKpi; label: string; value: number | null; change: number | null; format: AgentKpiFormat; hint: string | null }> } & InsightHeader)
  | ({ type: 'agent_trend'; measure: InsightMeasure; value_label: string; interval: 'day' | 'week' | 'month'; series: Array<{ key: string; label: string }>; points: Array<{ key: string; label: string; value: number; values: Record<string, number> }> } & InsightHeader)
  | ({ type: 'agent_breakdown'; by: string; measure: InsightMeasure; value_label: string; rows: InsightGroupRow[] } & InsightHeader)
  | ({ type: 'agent_leaderboard'; by: 'person' | 'team'; measure: InsightMeasure; value_label: string; rows: InsightGroupRow[] } & InsightHeader)
  | ({ type: 'agent_recent_runs'; runs: RecentAgentRun[] } & InsightHeader)

type Core = { scope?: string; team?: unknown; agent_id?: unknown; include?: string; date_range?: unknown }

/** A widget's date range → inclusive UTC days (default: the last 30 days; open or "all time" ranges: at most a year). */
export function insightDays(value: unknown, now = new Date()): { from: string; to: string } {
  const range = value && typeof value === 'object' ? resolveDateRange(value as DateRangeValue, now) : { from: new Date(now.getTime() - 29 * DAY), to: null }
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  let end = range.to ? new Date(Math.min(range.to.getTime() - DAY, today.getTime())) : today
  if (end.getTime() < (range.from?.getTime() ?? 0)) end = new Date(range.from!.getTime())
  const earliest = end.getTime() - (MAX_INSIGHT_DAYS - 1) * DAY
  const start = range.from ? new Date(Math.max(range.from.getTime(), earliest)) : new Date(earliest)
  const iso = (d: Date) => d.toISOString().slice(0, 10)
  return { from: iso(start), to: iso(end) }
}

/** A widget config → an insights query (exported for tests). */
export function insightQueryOf(c: Core): AgentInsightsQuery {
  const team = typeof c.team === 'string' ? c.team : null
  let scope = (c.scope ?? 'me') as InsightScope
  if (scope === 'team' && team === 'my_teams') scope = 'my_teams'
  const { from, to } = insightDays(c.date_range)
  return {
    scope, team_id: scope === 'team' && team && UUID_RE.test(team) ? team : null,
    agent_id: typeof c.agent_id === 'string' && UUID_RE.test(c.agent_id) ? c.agent_id : null,
    include: c.include === 'agents' || c.include === 'assistant' ? c.include : 'all',
    from, to,
  }
}

const header = (d: AgentInsights): InsightHeader => ({ scope_label: d.scope_label, period: d.period, notes: d.notes, truncated: d.truncated })

const KPI_FORMAT: Record<InsightKpi, AgentKpiFormat> = { runs: 'count', users: 'count', success_rate: 'percent', avg_duration: 'duration', tokens: 'count', cost: 'usd' }

function kpiValue(t: InsightTotals, k: InsightKpi): number | null {
  switch (k) {
    case 'runs': return t.runs
    case 'users': return t.users
    case 'success_rate': return t.success_rate
    case 'avg_duration': return t.avg_duration_ms
    case 'tokens': return t.tokens
    case 'cost': return t.cost_usd
  }
}

function kpiHint(t: InsightTotals, k: InsightKpi): string | null {
  if (k === 'success_rate' && t.runs) return `${t.succeeded.toLocaleString('en-US')} succeeded · ${t.failed.toLocaleString('en-US')} failed`
  if (k === 'cost' && t.estimated_usd > 0) return 'Includes estimates at today’s prices'
  if (k === 'cost' && t.unknown_cost_runs) return `${t.unknown_cost_runs.toLocaleString('en-US')} run(s) with no price`
  if (k === 'tokens' && t.tokens) return `${t.input_tokens.toLocaleString('en-US')} in · ${t.output_tokens.toLocaleString('en-US')} out`
  return null
}

export async function agentInsightWidget(ctx: ServiceContext, type: WidgetType, config: WidgetConfig): Promise<AgentInsightWidgetData | { type: 'empty'; reason: string }> {
  const c = config as Core & Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any -- per-type config
  const base = insightQueryOf(c)
  try {
    switch (type) {
      case 'agent_kpis': {
        const d = await agentInsights(ctx, { ...base, sections: c.compare === false ? ['totals'] : ['totals', 'previous'] })
        const t = d.totals!
        const metrics = (c.metrics?.length ? c.metrics : Object.keys(INSIGHT_KPI_LABELS)) as InsightKpi[]
        const change = d.change ?? {}
        const changeKey: Record<InsightKpi, keyof NonNullable<AgentInsights['change']>> = { runs: 'runs', users: 'users', success_rate: 'success_rate', avg_duration: 'avg_duration_ms', tokens: 'tokens', cost: 'cost_usd' }
        return {
          type: 'agent_kpis', ...header(d),
          tiles: metrics.map((k) => ({ key: k, label: INSIGHT_KPI_LABELS[k], value: kpiValue(t, k), change: change[changeKey[k]] ?? null, format: KPI_FORMAT[k], hint: kpiHint(t, k) })),
        }
      }
      case 'agent_trend': {
        const d = await agentInsights(ctx, { ...base, sections: ['trend'], interval: c.interval ?? 'day', measure: c.measure ?? 'runs', stack_by: c.stack_by ?? 'outcome' })
        const tr = d.trend!
        return { type: 'agent_trend', ...header(d), measure: tr.measure, value_label: INSIGHT_MEASURE_LABELS[tr.measure], interval: tr.interval, series: tr.series, points: tr.points }
      }
      case 'agent_breakdown': {
        const by = c.by ?? 'agent'
        const d = await agentInsights(ctx, { ...base, sections: ['breakdowns'], breakdowns: [by], measure: c.measure ?? 'runs', limit: c.limit ?? 8 })
        return { type: 'agent_breakdown', ...header(d), by, measure: c.measure ?? 'runs', value_label: INSIGHT_MEASURE_LABELS[(c.measure ?? 'runs') as InsightMeasure], rows: d.breakdowns?.[by as 'agent'] ?? [] }
      }
      case 'agent_leaderboard': {
        const by = c.by === 'team' ? 'team' : 'person'
        const d = await agentInsights(ctx, { ...base, sections: ['leaderboard'], leaderboard_by: by, measure: c.measure ?? 'runs', limit: c.limit ?? 10 })
        return { type: 'agent_leaderboard', ...header(d), by, measure: c.measure ?? 'runs', value_label: INSIGHT_MEASURE_LABELS[(c.measure ?? 'runs') as InsightMeasure], rows: d.leaderboard?.rows ?? [] }
      }
      case 'agent_recent_runs': {
        const d = await agentInsights(ctx, { ...base, sections: ['recent'], recent_limit: c.limit ?? 10, include: base.include === 'assistant' ? 'all' : base.include })
        return { type: 'agent_recent_runs', ...header(d), runs: d.recent ?? [] }
      }
      default: return { type: 'empty', reason: 'This widget has no data' }
    }
  } catch (error) {
    // A scope or agent the viewer may not see: say why, show nothing.
    if (error instanceof ServiceError && (error.code === 'forbidden' || error.code === 'not_found' || error.code === 'validation_error')) return { type: 'empty', reason: error.message }
    throw error
  }
}
