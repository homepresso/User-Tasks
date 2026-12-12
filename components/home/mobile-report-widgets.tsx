"use client"

import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, ArrowUpDown, BarChart3, Bot, EyeOff, Plus, Trash2 } from "lucide-react"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Button } from "@/components/ui/button"
import { serverQuery } from "@/lib/server-read"
import { removeHomeAgentWidget, removeHomeReportWidget, saveHomeLayout } from "@/app/actions/home"
import { hideWidget, isAgentGridId, isReportGridId, moveItem, showWidget, type HomeGridId, type HomeLayout } from "@/lib/home/layout"
import { addableWorkspaceWidgets, parseReportGridId } from "@/lib/home/report-widgets"
import type { HomeLayoutResult } from "@/lib/services/home"
import type { ReportWidgetMeta } from "@/lib/services/home-report-widgets"
import { ReportWidgetCard } from "./report-widget-card"
import { addableAgentWidgets, parseAgentGridId, type AgentWidgetMeta } from "@/lib/home/agent-widgets"
import { HomeAgentWidgetCard } from "./agent-widget-card"

/** Same key as the desktop grid's layout read (components/home/home-dashboard.tsx HOME_LAYOUT_QUERY_KEY). */
const LAYOUT_KEY = ["home-layout"] as const
/** A report widget's card height on a phone, by its rows (one column, so widths don't apply). */
const heightPx = (meta: ReportWidgetMeta, h: number) => (meta.kind === "number" ? undefined : Math.min(Math.max(h, 6), 12) * 40)
/** An agent widget's card height on a phone: KPI tiles stack two by two, lists and charts get a readable height. */
const agentHeightPx = (meta: AgentWidgetMeta) => (meta.type === "agent_kpis" ? undefined : 9 * 40)

/**
 * Report and agent insight widgets on a phone's Home: the same ones as the
 * desktop grid (personal and workspace report widgets, my agent widgets), in
 * the same order, one per row.
 * Each card's ⋮ moves it up / down, hides it (unless an admin locked it) or
 * removes it (personal); Add brings back hidden ones and workspace widgets.
 * Changes save the same per-person layout the desktop grid uses.
 */
export function MobileReportWidgets() {
  const queryClient = useQueryClient()
  const layoutQuery = useQuery({
    queryKey: LAYOUT_KEY,
    queryFn: async () => (await serverQuery("home.layout")) as HomeLayoutResult,
    staleTime: 5 * 60_000,
    meta: { persist: false },
  })
  const [error, setError] = useState<string | null>(null)
  const data = layoutQuery.data
  const metas = new Map<string, ReportWidgetMeta>((data?.report_widgets ?? []).map((m) => [m.id, m]))
  const agents = new Map<string, AgentWidgetMeta>((data?.agent_widgets ?? []).map((m) => [m.id, m]))
  if (!data || (!metas.size && !data.layout.items.some((i) => agents.has(i.id)))) return null
  const layout = data.layout
  const shown = layout.items.filter((i) => (isReportGridId(i.id) && metas.has(i.id)) || (isAgentGridId(i.id) && agents.has(i.id)))
  const addable = [
    ...layout.hidden.filter((id) => isReportGridId(id) && metas.has(id)).map((id) => metas.get(id)!),
    ...addableWorkspaceWidgets(layout, [...metas.values()].filter((m) => m.source === "workspace")),
  ]
  const addableAgents = [
    ...layout.hidden.filter((id) => isAgentGridId(id) && agents.has(id)).map((id) => agents.get(id)!),
    ...addableAgentWidgets(layout, [...agents.values()]),
  ]

  async function save(next: HomeLayout) {
    setError(null)
    queryClient.setQueryData(LAYOUT_KEY, { ...data!, layout: next, customised: true })
    const result = await saveHomeLayout(next)
    if (!result.ok) { setError(result.error); void queryClient.invalidateQueries({ queryKey: LAYOUT_KEY }); return }
    queryClient.setQueryData(LAYOUT_KEY, result.data)
  }
  /** Swap with the previous / next report widget (other widgets keep their places). */
  function move(id: HomeGridId, delta: -1 | 1) {
    const at = shown.findIndex((i) => i.id === id)
    const other = shown[at + delta]
    if (!other) return
    const from = layout.items.findIndex((i) => i.id === id)
    const to = layout.items.findIndex((i) => i.id === other.id)
    void save({ ...layout, items: [...moveItem(layout.items, from, to)] })
  }
  async function remove(id: HomeGridId) {
    const agentKey = parseAgentGridId(id)?.key
    const key = parseReportGridId(id)?.key
    if (!key && !agentKey) return
    const result = agentKey ? await removeHomeAgentWidget(agentKey) : await removeHomeReportWidget(key!)
    if (!result.ok) { setError(result.error); return }
    void queryClient.invalidateQueries({ queryKey: LAYOUT_KEY })
  }

  return (
    <section aria-labelledby="home-report-widgets" data-home-mobile-report-widgets>
      <div className="mb-2 flex items-center justify-between gap-3">
        <h2 id="home-report-widgets" className="text-base font-semibold text-fg">Dashboard widgets</h2>
        {addable.length + addableAgents.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="ghost" leadingIcon={<Plus />}>Add</Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              {(["personal", "workspace"] as const).map((source) => {
                const list = addable.filter((m) => m.source === source)
                if (!list.length) return null
                return (
                  <div key={source} role="group" aria-label={source === "personal" ? "From my reports" : "Workspace widgets"}>
                    <DropdownMenuLabel>{source === "personal" ? "From my reports" : "Workspace widgets"}</DropdownMenuLabel>
                    {list.map((m) => (
                      <DropdownMenuItem key={m.id} icon={<BarChart3 />} onSelect={() => void save(showWidget(layout, m.id, { w: m.w, h: m.h }))}>{m.title}</DropdownMenuItem>
                    ))}
                  </div>
                )
              })}
              {addableAgents.length > 0 && (
                <div role="group" aria-label="Agents">
                  <DropdownMenuLabel>Agents</DropdownMenuLabel>
                  {addableAgents.map((m) => (
                    <DropdownMenuItem key={m.id} icon={<Bot />} onSelect={() => void save(showWidget(layout, m.id, { w: m.w, h: m.h }))}>{m.title}</DropdownMenuItem>
                  ))}
                </div>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {error && <p role="alert" className="mb-2 text-xs text-danger">{error}</p>}
      <ul className="space-y-3">
        {shown.map((item, i) => {
          const meta = metas.get(item.id)
          const agent = agents.get(item.id)
          const title = meta?.title ?? agent?.title ?? "Widget"
          const arrange = (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton size="sm" variant="ghost" label={`Arrange ${title}`} icon={<ArrowUpDown />} className="-mt-1 shrink-0" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem icon={<ArrowUp />} disabled={i === 0} onSelect={() => move(item.id, -1)}>Move up</DropdownMenuItem>
                <DropdownMenuItem icon={<ArrowDown />} disabled={i === shown.length - 1} onSelect={() => move(item.id, 1)}>Move down</DropdownMenuItem>
                {!meta?.locked && <DropdownMenuItem icon={<EyeOff />} onSelect={() => void save(hideWidget(layout, item.id))}>Hide</DropdownMenuItem>}
                {(meta?.source === "personal" || agent) && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem danger icon={<Trash2 />} onSelect={() => void remove(item.id)}>Remove from Home</DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )
          return agent ? (
            <li key={item.id} className="@container overflow-hidden rounded-lg border border-border bg-panel p-3" style={{ height: agentHeightPx(agent) }} data-home-mobile-agent-widget={item.id}>
              <HomeAgentWidgetCard meta={agent} actions={arrange} natural={agent.type === "agent_kpis"} />
            </li>
          ) : (
            <li key={item.id} className="overflow-hidden rounded-lg border border-border bg-panel p-3" style={{ height: heightPx(meta!, item.h) }} data-home-mobile-report-widget={item.id}>
              <ReportWidgetCard meta={meta} actions={arrange} />
            </li>
          )
        })}
      </ul>
    </section>
  )
}
