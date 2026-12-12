"use client"

import type { ReactNode } from "react"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { INSIGHT_KPIS, INSIGHT_KPI_LABELS } from "@/lib/agents/insights"
import type { AgentInsightType } from "./agent-insight-widgets"

/**
 * The settings of the agent insight widgets (scope, team, period, agent,
 * what to count, and each type's own: KPI tiles, measure / interval /
 * stack-by, group-by / chart type / groups, ranking, rows). One form for the
 * app builder (components/apps/widget-settings.tsx) and Home's widget
 * settings (components/home/agent-widget-settings.tsx): the caller supplies
 * the fields that differ — the team, period and agent pickers (an app page
 * can bind them to its filters; Home picks fixed values), the scope wording
 * ("the viewer" on an app page, "me" on Home) and any extra rows (app
 * click-through). The server enforces every scope; these only choose.
 */

export const APP_SCOPE_CHOICES: Array<[string, string]> = [
  ["me", "The viewer’s own"], ["reports", "The viewer and their reports"], ["my_teams", "Teams the viewer leads"],
  ["team", "A team (its leads and workspace readers)"], ["workspace", "Whole workspace (View agents / event stream)"], ["auto", "The widest the viewer may see"],
]

export const PERSONAL_SCOPE_CHOICES: Array<[string, string]> = [
  ["auto", "The widest I may see"], ["me", "My own runs"], ["reports", "Me and my reports"], ["my_teams", "Teams I lead"],
  ["team", "A team"], ["workspace", "Whole workspace"],
]

function Row({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return <label className="block space-y-1"><span className="text-ui font-medium text-fg">{label}</span>{children}{hint && <span className="block text-2xs text-fg-muted">{hint}</span>}</label>
}

export function AgentInsightFields({ type, config, set, scopeChoices = APP_SCOPE_CHOICES, team, dateRange, agent, breakdownExtra, scopeHint, note }: {
  type: AgentInsightType
  config: Record<string, unknown>
  set: (patch: Record<string, unknown>) => void
  /** [value, label, disabled?] — Home marks the scopes the person may not use. */
  scopeChoices?: Array<[string, string] | [string, string, boolean]>
  /** Shown when scope is "team". */
  team: ReactNode
  dateRange: ReactNode
  agent: ReactNode
  /** Extra breakdown rows (app pages: click-through when grouped by agent). */
  breakdownExtra?: ReactNode
  /** Under the scope choice (Home: why a scope isn't available). */
  scopeHint?: string
  note?: ReactNode
}) {
  const sel = (key: string, l: string, choices: Array<[string, string] | [string, string, boolean]>, fallback?: string) => (
    <Row key={key} label={l}>
      <Select size="sm" value={String(config[key] ?? fallback ?? "")} onChange={(e) => set({ [key]: e.target.value })}
        options={choices.map(([value, label, disabled]) => ({ value, label, disabled: !!disabled }))} data-agent-insight-setting={key} />
    </Row>
  )
  const num = (key: string, l: string, min: number, max: number, fallback: number) => (
    <Row key={key} label={l}>
      <Input type="number" size="sm" value={(config[key] as number | undefined) ?? fallback} min={min} max={max}
        onChange={(e) => { const n = Number(e.target.value); if (Number.isFinite(n)) set({ [key]: Math.min(max, Math.max(min, Math.round(n))) }) }} />
    </Row>
  )
  const measure = sel("measure", "Measure", [["runs", "Runs"], ["tokens", "Tokens"], ["cost", "Estimated cost (USD)"]], "runs")
  const more = type === "agent_kpis"
    ? <fieldset className="space-y-1"><legend className="text-ui font-medium text-fg">Tiles</legend>
        {INSIGHT_KPIS.map((k) => {
          const list = (config.metrics as string[] | undefined) ?? [...INSIGHT_KPIS]
          return <label key={k} className="flex items-center gap-2 text-sm"><input type="checkbox" className="accent-[var(--theme-primary)]" checked={list.includes(k)} onChange={(e) => { const next = e.target.checked ? INSIGHT_KPIS.filter((x) => x === k || list.includes(x)) : list.filter((x) => x !== k); if (next.length) set({ metrics: next }) }} data-agent-insight-tile={k} />{INSIGHT_KPI_LABELS[k]}</label>
        })}
        <Switch checked={config.compare !== false} onCheckedChange={(v) => set({ compare: v })} label="Show the change from the previous period" />
      </fieldset>
    : type === "agent_trend" ? <>{measure}{sel("interval", "Interval", [["day", "Day"], ["week", "Week"], ["month", "Month"]], "day")}{sel("stack_by", "Stack by", [["outcome", "Outcome"], ["agent", "Agent"], ["entry", "Entry point"], ["model", "Model"], ["none", "Nothing (one bar)"]], "outcome")}</>
    : type === "agent_breakdown" ? <>{sel("by", "Group by", [["agent", "Agent (top agents)"], ["use_case", "Use case (agent tag, else agent; Agent capability)"], ["entry", "Entry point (workflow, API, MCP, app, chat)"], ["model", "Model"], ["provider", "Provider"], ["outcome", "Outcome"]], "agent")}{measure}{sel("chart", "Show as", [["horizontal_bar", "Horizontal bars"], ["bar", "Bars"], ["donut", "Donut"], ["pie", "Pie"], ["table", "Table"]], "horizontal_bar")}{num("limit", "Groups (the rest as Other)", 1, 20, 8)}{breakdownExtra}</>
    : type === "agent_leaderboard" ? <>{sel("by", "Rank", [["person", "People"], ["team", "Teams"]], "person")}{measure}{num("limit", "Rows", 1, 50, 10)}</>
    : <>{num("limit", "Runs", 1, 50, 10)}</>
  return (
    <div className="space-y-3" data-agent-insight-settings={type}>
      {sel("scope", "Whose runs", scopeChoices, scopeChoices[0]?.[0])}
      {scopeHint && <p className="-mt-2 text-2xs text-fg-muted" data-agent-insight-scope-hint>{scopeHint}</p>}
      {config.scope === "team" && team}
      {dateRange}
      {agent}
      {type !== "agent_recent_runs" && sel("include", "Count", [["all", "Agent runs and in-product Agent requests"], ["agents", "Agent runs only"], ["assistant", "In-product Agent requests only"]], "all")}
      {more}
      {note ?? <p className="text-2xs text-fg-muted">Each viewer sees only what their access allows: their own runs; their reports; teams they lead; the whole workspace with View agents (people by name there need View event stream or Manage the Agent). Cost is in USD; runs recorded without a cost are estimated at today’s prices.</p>}
    </div>
  )
}
