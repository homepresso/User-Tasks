"use client"

import dynamic from "next/dynamic"
import Link from "next/link"
import { Activity, Bot, CircleCheck, Coins, Timer, Users } from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"
import { StatusPill } from "@/components/ui/badge"
import { WIDGET_CONFIG_SCHEMAS, type AppWidget, type WidgetConfig } from "@/lib/apps/schema"
import { formatCompact, formatCount, formatCurrency, formatCurrencyHeadline, formatPercent } from "@/lib/format/number"
import { formatRelative } from "@/lib/format/date"
import { APP_CHART_COLORS } from "@/lib/apps/colors"
import { cn } from "@/lib/utils"
import type { WidgetData } from "@/lib/services/app-widgets"
import { Empty, KpiTile, WidgetError, WidgetSkeleton, isActive, useClickThrough, useWidgetData, type DataOf, type WidgetContext } from "./kit"

const ChartView = dynamic(() => import("./chart-view").then((m) => m.ChartView), { ssr: false, loading: () => <Skeleton className="h-full min-h-24 w-full" /> })

/**
 * Agent insights widgets (lib/services/app-agent-insights.ts): KPI tiles,
 * runs over time, a breakdown (top agents, use cases, entry points, models),
 * a leaderboard and the latest runs. The server decides the scope the
 * viewer may see; charts draw through the app chart kit (ChartView: the
 * app palette, status colours for outcomes, light / dark aware, a table
 * toggle and a screen-reader table).
 */

/** What a body needs from its data read (an app widget's useWidgetData, Home's own read). */
export interface InsightQueryLike { isPending: boolean; error: unknown; data: unknown; refetch: () => unknown }

/** Loading, error or an empty answer (a scope the viewer may not use: the reason) — else null and the body draws the data. */
function stateView(type: string, q: InsightQueryLike): React.ReactNode | null {
  if (q.isPending) return <WidgetSkeleton type={type === "agent_trend" || type === "agent_breakdown" ? "chart" : type === "agent_kpis" ? "kpi" : type} />
  if (q.error) return <WidgetError error={q.error} retry={() => void q.refetch()} />
  if (!q.data || (q.data as { type: string }).type === "empty") return <Empty text={(q.data as { reason?: string } | undefined)?.reason ?? "No data."} />
  return null
}

/** USD: small amounts keep 4 decimals ($0.0123), the rest as headline money. */
export function usd(n: number | null | undefined, headline = false): string {
  if (n === null || n === undefined) return "—"
  if (n !== 0 && Math.abs(n) < 1) return formatCurrency(n, "USD", { maxFractionDigits: 4 })
  return headline ? formatCurrencyHeadline(n, "USD") : formatCurrency(n, "USD", { maxFractionDigits: 2 })
}

export function durationText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "—"
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`
  const m = s / 60
  return m < 60 ? `${m.toFixed(1)} min` : `${(m / 60).toFixed(1)} h`
}

function measureText(measure: string, v: number): string {
  return measure === "cost" ? usd(v) : measure === "tokens" ? formatCompact(v) : formatCount(v)
}

function Footnote({ data }: { data: { scope_label: string; period: { from: string; to: string }; notes: string[] } }) {
  return (
    <p className="truncate text-2xs text-fg-subtle" title={data.notes.join(" ")} data-insight-scope>
      {data.scope_label} · {data.period.from} – {data.period.to}{data.notes.length ? " · " + data.notes[0] : ""}
    </p>
  )
}

const KPI_ICONS: Record<string, React.ReactNode> = { runs: <Bot />, users: <Users />, success_rate: <CircleCheck />, avg_duration: <Timer />, tokens: <Activity />, cost: <Coins /> }
const KPI_ACCENTS: Record<string, string> = { runs: "var(--app-tone-blue)", users: "var(--app-tone-violet)", success_rate: "var(--app-tone-green)", avg_duration: "var(--app-tone-amber)", tokens: "var(--app-tone-teal)", cost: "var(--app-tone-rose)" }

function kpiText(format: string, v: number | null): string {
  if (v === null) return "—"
  switch (format) {
    case "percent": return formatPercent(v)
    case "duration": return durationText(v)
    case "usd": return usd(v, true)
    default: return v >= 100_000 ? formatCompact(v) : formatCount(v)
  }
}

function KpisView({ data }: { data: DataOf<"agent_kpis"> }) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-widget-agent-kpis>
      <ul className="grid min-h-0 flex-1 grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] gap-3" aria-label="Agent insights">
        {data.tiles.map((t) => (
          <li key={t.key} className="min-w-0 rounded-[var(--app-radius-control,8px)] border border-border-subtle p-3" data-kpi={t.key}>
            <KpiTile label={t.label} icon={KPI_ICONS[t.key]} accent={KPI_ACCENTS[t.key]} value={kpiText(t.format, t.value)}
              change={t.change === null ? null : t.change * 100} invert={t.key === "cost" || t.key === "avg_duration"} sub={t.hint ?? undefined} />
          </li>
        ))}
      </ul>
      <Footnote data={data} />
    </div>
  )
}

/** A chart config for the app chart kit (ChartView reads only its kind / line series). */
const chartConfig = (chart: "bar" | "stacked_bar" | "horizontal_bar" | "donut" | "pie") => WIDGET_CONFIG_SCHEMAS.chart.parse({ chart }) as WidgetConfig<"chart">

function TrendView({ data }: { data: DataOf<"agent_trend"> }) {
  if (!data.points.some((p) => p.value > 0)) return <Empty text="No agent runs in this period." />
  const stacked = data.series.length > 0
  const chart = { type: "chart", points: data.points, series: stacked ? data.series : undefined, value_label: data.value_label, group_by: "time", interval: data.interval, truncated: data.truncated } as Extract<WidgetData, { type: "chart" }>
  return (
    <div className="flex h-full min-h-0 flex-col gap-1" data-widget-agent-trend>
      <div className="min-h-24 flex-1"><ChartView data={chart} config={chartConfig(stacked ? "stacked_bar" : "bar")} /></div>
      <Footnote data={data} />
    </div>
  )
}

function ShareTable({ rows, measure, label, caption, onRow, active }: { rows: DataOf<"agent_breakdown">["rows"]; measure: string; label: string; caption: string; onRow?: ((key: string, label: string) => void) | null; active?: (key: string) => boolean }) {
  return (
    <div className="min-h-0 overflow-auto scrollbar-thin">
      <table className="w-full text-xs">
        <caption className="sr-only">{caption}</caption>
        <thead><tr className="text-left text-fg-muted"><th className="py-1 font-medium">{label}</th><th className="py-1 text-right font-medium">Runs</th><th className="py-1 text-right font-medium">Tokens</th><th className="py-1 text-right font-medium">Cost</th><th className="w-1/5 py-1"><span className="sr-only">Share</span></th></tr></thead>
        <tbody>
          {rows.map((r, i) => {
            const clickable = onRow && r.key !== "__other"
            return (
              <tr key={r.key} className={cn("border-t border-border-subtle", clickable && "cursor-pointer hover:bg-subtle/60", active?.(r.key) && "bg-subtle")} data-insight-row={r.key}
                {...(clickable ? { tabIndex: 0, onClick: () => onRow!(r.key, r.label), onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onRow!(r.key, r.label) } } } : {})}>
                <th scope="row" className="max-w-0 truncate py-1.5 pr-2 text-left font-medium text-fg" title={r.label}>{r.label}</th>
                <td className="num py-1.5 text-right tabular-nums">{formatCount(r.runs)}</td>
                <td className="num py-1.5 text-right tabular-nums">{formatCompact(r.tokens)}</td>
                <td className="num py-1.5 text-right tabular-nums">{usd(r.cost_usd)}</td>
                <td className="py-1.5 pl-2">
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle" role="img" aria-label={`${formatPercent(r.share)} of ${measure}`}>
                    <div className="h-full rounded-full" style={{ width: `${Math.max(2, r.share * 100)}%`, background: APP_CHART_COLORS[i % APP_CHART_COLORS.length] }} />
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const BY_LABEL: Record<string, string> = { agent: "Agent", use_case: "Use case", entry: "Entry point", model: "Model", provider: "Provider", outcome: "Outcome", person: "Person", team: "Team" }

function BreakdownView({ data, chart: kind, onRow, active }: { data: DataOf<"agent_breakdown">; chart: WidgetConfig<"agent_breakdown">["chart"]; onRow?: ((key: string, label: string) => void) | null; active?: { isActive: (key: string) => boolean; key: string | null } }) {
  if (!data.rows.length) return <Empty text="No agent runs in this period." />
  const label = BY_LABEL[data.by] ?? "Group"
  const caption = `Agent ${data.value_label.toLowerCase()} by ${label.toLowerCase()}`
  if (kind === "table") {
    return <div className="flex h-full min-h-0 flex-col gap-1" data-widget-agent-breakdown="table"><ShareTable rows={data.rows} measure={data.value_label.toLowerCase()} label={label} caption={caption} onRow={onRow} active={active?.isActive} /><Footnote data={data} /></div>
  }
  const chart = {
    type: "chart", value_label: data.value_label, group_by: data.by === "outcome" ? "status" : data.by, interval: "day", truncated: data.truncated,
    points: data.rows.map((r) => ({ key: r.key, label: r.label, value: data.measure === "cost" ? Math.round(r.value * 10_000) / 10_000 : r.value })),
  } as Extract<WidgetData, { type: "chart" }>
  const select = onRow ? (value: unknown) => { const row = data.rows.find((r) => r.key === value); if (row) onRow(row.key, row.label) } : null
  return (
    <div className="flex h-full min-h-0 flex-col gap-1" data-widget-agent-breakdown={kind}>
      <div className="min-h-24 flex-1"><ChartView data={chart} config={chartConfig(kind)} onSelect={select} active={active?.key ?? null} /></div>
      <Footnote data={data} />
    </div>
  )
}

function LeaderboardView({ data }: { data: DataOf<"agent_leaderboard"> }) {
  if (!data.rows.length) return <Empty text={data.by === "team" ? "No team’s members ran agents in this period." : "Nobody ran agents in this period."} />
  return (
    <div className="flex h-full min-h-0 flex-col gap-1" data-widget-agent-leaderboard={data.by}>
      <ol className="min-h-0 divide-y divide-border-subtle overflow-auto scrollbar-thin" aria-label={`Agent ${data.value_label.toLowerCase()} by ${data.by}`}>
        {data.rows.map((r, i) => (
          <li key={r.key} className="flex items-center gap-3 py-1.5" data-insight-row={r.key}>
            <span className="num w-5 shrink-0 text-right text-xs text-fg-subtle tabular-nums" aria-hidden>{r.key === "__other" ? "" : i + 1}</span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline justify-between gap-2">
                <span className="truncate text-sm font-medium text-fg" title={r.label}>{r.label}</span>
                <span className="num shrink-0 text-sm font-semibold tabular-nums text-fg">{measureText(data.measure, r.value)}</span>
              </div>
              <div className="mt-1 flex items-center gap-2">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-subtle" aria-hidden><div className="h-full rounded-full" style={{ width: `${Math.max(2, r.share * 100)}%`, background: APP_CHART_COLORS[0] }} /></div>
                <span className="shrink-0 text-2xs text-fg-muted">{formatCount(r.runs)} runs · {r.runs ? formatPercent(r.succeeded / Math.max(1, r.succeeded + r.failed)) : "—"} ok</span>
              </div>
            </div>
          </li>
        ))}
      </ol>
      <Footnote data={data} />
    </div>
  )
}

const OUTCOME_STATUS: Record<string, string> = { completed: "completed", failed: "failed", waiting: "waiting", running: "running", cancelled: "cancelled" }

function RecentRunsView({ data, linkTarget }: { data: DataOf<"agent_recent_runs">; linkTarget?: string }) {
  if (!data.runs.length) return <Empty text="No agent runs in this period." />
  return (
    <div className="flex h-full min-h-0 flex-col gap-1" data-widget-agent-recent>
      <ul className="min-h-0 divide-y divide-border-subtle overflow-auto scrollbar-thin">
        {data.runs.map((r) => (
          <li key={r.id} className="py-1.5" data-run={r.id}>
            <div className="flex items-center justify-between gap-2">
              {r.href
                ? <Link href={r.href} target={linkTarget} className="truncate text-sm font-medium text-fg hover:underline">{r.agent}</Link>
                : <span className="truncate text-sm font-medium text-fg">{r.agent}</span>}
              <StatusPill status={OUTCOME_STATUS[r.outcome] ?? r.outcome} label={r.outcome_label} />
            </div>
            <p className="truncate text-xs text-fg-muted">
              {[r.person, r.entry_label, r.model, `${formatCompact(r.tokens)} tokens`, r.cost_usd !== null ? usd(r.cost_usd) : null, r.duration_ms !== null ? durationText(r.duration_ms) : null].filter(Boolean).join(" · ")}
              {" · "}<time dateTime={r.started_at}>{formatRelative(r.started_at)}</time>
            </p>
          </li>
        ))}
      </ul>
      <Footnote data={data} />
    </div>
  )
}

/* ── One body for every place that shows them ────────────────────────── */

export type AgentInsightType = "agent_kpis" | "agent_trend" | "agent_breakdown" | "agent_leaderboard" | "agent_recent_runs"

/**
 * An agent insight widget's body from its read: loading, the error, the
 * server's empty answer (with its reason), else the view for its type. App
 * pages (below) and Home (components/home/agent-widget-card.tsx) both draw
 * through this, so they look and behave alike.
 */
export function AgentInsightBody({ type, config, query, onRow, active, linkTarget }: {
  type: AgentInsightType
  config: Record<string, unknown>
  query: InsightQueryLike
  /** Breakdown rows / bars raise this (app click-through). */
  onRow?: ((key: string, label: string) => void) | null
  active?: { isActive: (key: string) => boolean; key: string | null }
  linkTarget?: string
}) {
  const state = stateView(type, query)
  if (state) return state
  const data = query.data
  switch (type) {
    case "agent_kpis": return <KpisView data={data as DataOf<"agent_kpis">} />
    case "agent_trend": return <TrendView data={data as DataOf<"agent_trend">} />
    case "agent_breakdown": return <BreakdownView data={data as DataOf<"agent_breakdown">} chart={((config.chart as string) ?? "horizontal_bar") as WidgetConfig<"agent_breakdown">["chart"]} onRow={onRow} active={active} />
    case "agent_leaderboard": return <LeaderboardView data={data as DataOf<"agent_leaderboard">} />
    case "agent_recent_runs": return <RecentRunsView data={data as DataOf<"agent_recent_runs">} linkTarget={linkTarget} />
  }
}

/* ── App page widgets ────────────────────────────────────────────────── */

export function AgentKpisWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  return <AgentInsightBody type="agent_kpis" config={widget.config as Record<string, unknown>} query={useWidgetData(widget, context)} />
}

export function AgentTrendWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  return <AgentInsightBody type="agent_trend" config={widget.config as Record<string, unknown>} query={useWidgetData(widget, context)} />
}

export function AgentBreakdownWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as WidgetConfig<"agent_breakdown">
  const query = useWidgetData(widget, context)
  const click = useClickThrough(context, c.click, "row_click", widget.id)
  const onRow = click ? (key: string, text: string) => click(key, { key, label: text }, { label: text }) : null
  const active = { isActive: (k: string) => isActive(context, c.click, k), key: c.click?.filter ? (context.filters[c.click.filter] as string | undefined) ?? null : null }
  return <AgentInsightBody type="agent_breakdown" config={c as Record<string, unknown>} query={query} onRow={onRow} active={active} />
}

export function AgentLeaderboardWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  return <AgentInsightBody type="agent_leaderboard" config={widget.config as Record<string, unknown>} query={useWidgetData(widget, context)} />
}

export function AgentRecentRunsWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  return <AgentInsightBody type="agent_recent_runs" config={widget.config as Record<string, unknown>} query={useWidgetData(widget, context)} linkTarget={context.embed ? "_blank" : undefined} />
}
