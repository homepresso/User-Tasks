"use client"

import { ExtensionWidgets } from '@/components/extensions/extension-widgets'
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouter } from "next/navigation"
import { BarChart3, Bot, Check, LayoutGrid, Lock, Plus, RotateCcw, Settings2, Sparkles, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { PageHeader } from "@/components/ui/page-header"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Skeleton } from "@/components/ui/skeleton"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { usePermissions } from "@/lib/permissions-context"
import { useDashboardAuth } from "@/lib/dashboard-auth-context"
import { getGreeting } from "@/lib/utils"
import { serverQuery } from "@/lib/server-read"
import { addHomeAgentWidget, removeHomeAgentWidget, removeHomeReportWidget, resetHomeLayout, saveHomeLayout } from "@/app/actions/home"
import { DEFAULT_HOME_STATS_PERIOD, HOME_STATS_PERIODS, parseStatsPeriod, type HomeStatsPeriod } from "@/lib/home/activity"
import {
  AGENT_GRID_DEF, HOME_WIDGETS, REPORT_GRID_DEF, availableItems, canUseWidget, defaultHomeLayout, displayItems, hideWidget, homeGridDefs, isAgentGridId, isReportGridId, parseExpandedWidgets,
  replaceVisible, sameHomeLayout, showWidget, toggleExpandedWidget, widgetDef,
  type GridDefLookup, type HomeGridId, type HomeLayout, type HomeLayoutItem, type HomeWidgetId,
} from "@/lib/home/layout"
import { addableWorkspaceWidgets, applyReportWidgets, layoutWidgetsFromMetas, parseReportGridId, removeFromLayout } from "@/lib/home/report-widgets"
import type { HomeLayoutResult } from "@/lib/services/home"
import type { ReportWidgetMeta } from "@/lib/services/home-report-widgets"
import { HOME_AGENT_WIDGETS, addableAgentWidgets, applyAgentWidgets, parseAgentGridId, type AgentWidgetMeta, type HomeAgentWidgetType } from "@/lib/home/agent-widgets"
import { AgentWidgetSettingsDialog, HomeAgentWidgetCard } from "./agent-widget-card"
import { ReportWidgetCard } from "./report-widget-card"
import { WorkspaceWidgetsDialog } from "./workspace-widgets-dialog"
import { MetricWidget } from "./metric-cards"
import { ChartWidget, browserTimeZone, periodKey, useActivityTimezone } from "./activity/activity-section"
import { DraftsWidget, useFormDrafts } from "./favorite-forms-section"
import { FavoritesTab, FollowingTab, HOME_TABS, HomeTabBar, MyTasksTab, SubmissionsTab, homeTabKey, restoreHomeTab, type HomeTab } from "./home-tabs"
import { useFavoriteForms } from "./favorite-star"
import { HOME_QUERY_KEY } from "./shared"
import { HomeContext, useHome, type HomeContextValue } from "./home-context"
import { HomeGrid } from "./home-grid"
import { HomeBuildAction } from "@/components/assistants/home-build-action"
import { MobileHome } from "./mobile-home"
import { useIsMobileNow } from "@/hooks/use-mobile"
import { OutOfOfficeBanner } from "@/components/out-of-office/out-of-office-button"

/** React Query key of my Home layout (not under HOME_QUERY_KEY: follow / claim invalidations needn't refetch it). */
export const HOME_LAYOUT_QUERY_KEY = ["home-layout"] as const

/**
 * Home (/home): a grid of widgets — the three cards, the compact My
 * decisions / On time / My submissions widgets, the task list (My tasks (queued included) /
 * Following / My submissions / Favourite forms), the other My
 * activity charts and drafts. Each person arranges their own (Edit layout:
 * drag, resize, hide, add back, reset); the layout is saved per workspace on
 * the server (lib/services/home.ts → users.preferences.home_layout). The
 * chosen tab, chart period and expanded compact widgets are remembered in
 * this browser.
 */
export function HomeDashboard() {
  // Phones get their own Home (what needs me, what I can start, where my requests are); the grid is for wider screens.
  const mobile = useIsMobileNow()
  return mobile ? <MobileHome /> : <HomeGridDashboard />
}

function HomeGridDashboard() {
  const { can, userId } = usePermissions()
  const queryClient = useQueryClient()
  const tabs = HOME_TABS.filter((t) => !t.perm || can(t.perm as never))
  const [tab, setTabState] = useState<HomeTab>(tabs[0]?.id ?? "following")
  const [period, setPeriodState] = useState<HomeStatsPeriod>(DEFAULT_HOME_STATS_PERIOD)
  // Day buckets follow the browser's zone (the read falls back to the profile's, then UTC).
  const [timezone] = useState<string | undefined>(browserTimeZone)

  useEffect(() => {
    try {
      // An old "queue" choice opens My tasks (the Task queue tab was folded into it).
      const saved = restoreHomeTab(window.localStorage.getItem(homeTabKey(userId)), tabs)
      if (saved) setTabState(saved)
      const savedPeriod = window.localStorage.getItem(periodKey(userId))
      if (savedPeriod) setPeriodState(parseStatsPeriod(savedPeriod))
    } catch { /* storage unavailable */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per user
  }, [userId])

  const setTab = useCallback((next: HomeTab) => {
    setTabState(next)
    try { window.localStorage.setItem(homeTabKey(userId), next) } catch { /* storage unavailable */ }
  }, [userId])
  const setPeriod = useCallback((next: HomeStatsPeriod) => {
    setPeriodState(next)
    try { window.localStorage.setItem(periodKey(userId), String(next)) } catch { /* storage unavailable */ }
  }, [userId])
  const openTab = useCallback((next: HomeTab) => {
    setTab(next)
    document.querySelector('[data-widget="tasks"]')?.scrollIntoView({ behavior: "smooth", block: "start" })
  }, [setTab])

  const active = tabs.some((t) => t.id === tab) ? tab : (tabs[0]?.id ?? "following")
  const [draft, setDraft] = useState<HomeLayout | null>(null)
  const editing = draft !== null
  const compact = useCompactWidgets(userId, editing)
  const context = useMemo<HomeContextValue>(
    () => ({ tab: active, setTab, openTab, period, setPeriod, timezone, isExpanded: compact.isExpanded, toggleExpanded: compact.toggleExpanded, reportHeight: compact.reportHeight }),
    [active, setTab, openTab, period, setPeriod, timezone, compact.isExpanded, compact.toggleExpanded, compact.reportHeight],
  )

  /* ── Layout ── */
  const layoutQuery = useQuery({
    queryKey: HOME_LAYOUT_QUERY_KEY,
    queryFn: async () => (await serverQuery("home.layout")) as HomeLayoutResult,
    staleTime: 5 * 60_000,
    // Never restored from the session cache: a layout saved on another device (or tab) shows on the next visit.
    meta: { persist: false },
  })
  const canFn = useCallback((perm: string) => can(perm as never), [can])
  // Report widgets (personal ones from reports, workspace library ones I can open): lib/services/home-report-widgets.ts.
  const reportMetas = useMemo<ReportWidgetMeta[]>(() => layoutQuery.data?.report_widgets ?? [], [layoutQuery.data])
  const metaById = useMemo(() => new Map<string, ReportWidgetMeta>(reportMetas.map((m) => [m.id, m])), [reportMetas])
  // Agent insight widgets (mine, and the starter tile): lib/services/home-agent-widgets.ts.
  const agentMetas = useMemo<AgentWidgetMeta[]>(() => layoutQuery.data?.agent_widgets ?? [], [layoutQuery.data])
  const agentById = useMemo(() => new Map<string, AgentWidgetMeta>(agentMetas.map((m) => [m.id, m])), [agentMetas])
  // The default layout includes my personal report widgets, the workspace's default-on ones, my agent widgets and (when it is mine) the starter tile.
  const defaultLayout = useCallback(
    () => applyAgentWidgets(applyReportWidgets(defaultHomeLayout(canFn), layoutWidgetsFromMetas(reportMetas)), agentMetas, { isDefault: true }),
    [canFn, reportMetas, agentMetas],
  )
  const saved: HomeLayout | null = layoutQuery.data?.layout ?? (layoutQuery.isError ? defaultHomeLayout(canFn) : null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState("")
  const layout = draft ?? saved
  const { drafts, loading: draftsLoading } = useFormDrafts()

  // Outside edit mode an empty Drafts widget takes no space.
  const items = useMemo(() => {
    if (!layout) return []
    const mine = availableItems(layout, canFn)
    return editing ? mine : mine.filter((i) => i.id !== "drafts" || (!draftsLoading && drafts.length > 0))
  }, [layout, canFn, editing, draftsLoading, drafts.length])
  const visibleIds = useMemo(() => new Set(items.map((i) => i.id)), [items])
  // Outside edit mode an expanded compact widget grows to its content; in edit mode every widget shows its saved size.
  const shown = useMemo(() => (editing ? items : displayItems(items, compact.expandedSet, compact.heights)), [editing, items, compact.expandedSet, compact.heights])
  const hint = useNewDefaultHint(userId, layoutQuery.data?.customised, editing)
  const addable = editing && draft
    ? [
        ...draft.hidden.filter((id) => (isReportGridId(id) ? metaById.has(id) : isAgentGridId(id) ? agentById.has(id) : canUseWidget(id, canFn))),
        ...addableWorkspaceWidgets(draft, reportMetas.filter((m) => m.source === "workspace")).map((m) => m.id),
        ...addableAgentWidgets(draft, agentMetas).map((m) => m.id),
      ]
    : []
  const showsCharts = items.some((i) => widgetDef(i.id)?.group === "chart")
  const titleOf = useCallback((id: HomeGridId) => (isReportGridId(id) ? metaById.get(id)?.title ?? "Report widget"
    : isAgentGridId(id) ? agentById.get(id)?.title ?? "Agent insights" : widgetDef(id)?.title ?? "Widget"), [metaById, agentById])
  const gridDefs = useCallback<GridDefLookup>((id) => (isReportGridId(id) ? { ...REPORT_GRID_DEF, title: titleOf(id) }
    : isAgentGridId(id) ? { ...AGENT_GRID_DEF, title: titleOf(id) } : homeGridDefs(id)), [titleOf])
  const canHide = useCallback((id: HomeGridId) => !(isReportGridId(id) && metaById.get(id)?.locked), [metaById])
  // Personal report and agent widgets removed in edit mode: deleted when Done saves (Cancel keeps them).
  const [removals, setRemovals] = useState<HomeGridId[]>([])
  // Agent widgets created in this edit session: Cancel removes them again.
  const [created, setCreated] = useState<string[]>([])
  const [agentSettings, setAgentSettings] = useState<AgentWidgetMeta | null>(null)
  const [manageOpen, setManageOpen] = useState(false)

  const announce = useCallback((text: string) => setMessage((prev) => (prev === text ? `${text} ` : text)), [])
  const onItemsChange = useCallback((next: HomeLayoutItem[]) => {
    setDraft((d) => (d ? replaceVisible(d, visibleIds, next) : d))
  }, [visibleIds])

  const startEditing = () => { if (saved) { setDraft(saved); setRemovals([]); setCreated([]); setError(null); announce("Editing your Home layout.") } }
  const cancel = () => {
    if (created.length) {
      // Widgets added in this session go again (their settings with them).
      void Promise.all(created.map((key) => removeHomeAgentWidget(key))).then(() => queryClient.invalidateQueries({ queryKey: HOME_LAYOUT_QUERY_KEY }))
    }
    setDraft(null); setRemovals([]); setCreated([]); setError(null); announce("Changes discarded.")
  }
  const reset = () => { setDraft(removeAll(defaultLayout(), removals)); announce("Layout reset to the default. Select Done to save it.") }
  const tryDefault = () => { if (!saved) return; hint.dismiss(); setDraft(defaultLayout()); setError(null); announce("Showing the new default layout. Select Done to keep it, or Cancel to go back to yours.") }
  const hide = (id: HomeGridId) => { setDraft((d) => (d ? hideWidget(d, id) : d)); announce(`${titleOf(id)} hidden. Add it back from Add widget.`) }
  const add = (id: HomeGridId) => {
    const meta = isReportGridId(id) ? metaById.get(id) : isAgentGridId(id) ? agentById.get(id) : undefined
    setDraft((d) => (d ? showWidget(d, id, meta ? { w: meta.w, h: meta.h } : undefined) : d))
    announce(`${titleOf(id)} added.`)
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-widget-handle="${id}"]`)?.focus())
  }
  /** Add → Agents → a new agent insight widget: created now (scope auto), placed last; Cancel removes it again. */
  const addAgentWidget = async (type: HomeAgentWidgetType) => {
    setError(null)
    const result = await addHomeAgentWidget({ type })
    if (!result.ok) { setError(result.error); return }
    const meta = result.data.widget
    queryClient.setQueryData<HomeLayoutResult>(HOME_LAYOUT_QUERY_KEY, (prev) => (prev ? { ...prev, agent_widgets: [...prev.agent_widgets.filter((m) => m.id !== meta.id), meta] } : prev))
    setCreated((c) => [...c, meta.key])
    setDraft((d) => (d ? showWidget(d, meta.id, { w: meta.w, h: meta.h }) : d))
    announce(`${meta.title} added. Its settings are on the widget's toolbar.`)
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-widget-handle="${meta.id}"]`)?.focus())
  }
  const removeReportWidget = (id: HomeGridId) => {
    setDraft((d) => (d ? removeFromLayout(d, id) : d))
    setRemovals((r) => (r.includes(id) ? r : [...r, id]))
    announce(`${titleOf(id)} will be removed from your Home when you select Done.`)
  }

  async function done() {
    if (!draft) return
    if (removals.length) {
      setSaving(true)
      for (const id of removals) {
        const agentKey = parseAgentGridId(id)?.key
        const key = parseReportGridId(id)?.key
        const result = agentKey ? await removeHomeAgentWidget(agentKey) : key ? await removeHomeReportWidget(key) : null
        if (result && !result.ok) { setSaving(false); setError(result.error); return }
      }
      setRemovals([])
      setSaving(false)
    }
    setCreated([])
    const toDefault = sameHomeLayout(draft, defaultLayout())
    if (!removals.length && saved && sameHomeLayout(draft, saved) && (layoutQuery.data?.customised ?? false) === !toDefault) {
      setDraft(null)
      announce("Layout unchanged.")
      return
    }
    setSaving(true)
    setError(null)
    const previous = layoutQuery.data
    if (previous) queryClient.setQueryData(HOME_LAYOUT_QUERY_KEY, { ...previous, layout: draft, customised: !toDefault })
    // Saving the default clears the saved layout, so future default changes reach this person.
    const result = toDefault ? await resetHomeLayout() : await saveHomeLayout(draft)
    setSaving(false)
    if (!result.ok) {
      if (previous) queryClient.setQueryData(HOME_LAYOUT_QUERY_KEY, previous)
      setError(result.error)
      return
    }
    queryClient.setQueryData(HOME_LAYOUT_QUERY_KEY, result.data)
    // Removed report widgets leave the layout's descriptions too.
    if (removals.length) void queryClient.invalidateQueries({ queryKey: HOME_LAYOUT_QUERY_KEY })
    setDraft(null)
    hint.dismiss()
    announce("Layout saved.")
  }

  const headerActions = (
    <>
      {showsCharts && <ActivityPeriod />}
      {/* Quick action: "Build from a process with Agent" when the Agent is on for this builder, else the form wizard (forms.wizard). */}
      <HomeBuildAction canWizard={can("forms.wizard" as never)} />
      <Button type="button" variant="ghost" size="sm" onClick={startEditing} disabled={!saved} leadingIcon={<LayoutGrid />} data-home-edit-layout>
        Edit layout
      </Button>
    </>
  )

  return (
    <HomeContext.Provider value={context}>
      <div className="space-y-4" data-home>
        <PageHeader
          className="mb-2"
          title={<HomeTitle />}
          description={<HomeDescription showZone={showsCharts} />}
          actions={!editing ? <div className="hidden items-center gap-2 sm:flex">{headerActions}</div> : undefined}
        />
        {/* On a phone the controls sit under the title, so the greeting keeps the width. */}
        {!editing && <div className="-mt-1 flex flex-wrap items-center gap-2 sm:hidden">{headerActions}</div>}

        {!editing && <OutOfOfficeBanner />}
        {hint.show && <NewDefaultHint onTry={tryDefault} onDismiss={hint.dismiss} />}

        {editing && (
          <EditBar addable={addable} metas={metaById} agents={agentById} onNewAgent={(type) => void addAgentWidget(type)} saving={saving} error={error} onAdd={add} onReset={reset} onCancel={cancel} onDone={done}
            onManage={can("settings.edit" as never) ? () => setManageOpen(true) : undefined} />
        )}
        {manageOpen && <WorkspaceWidgetsDialog onClose={() => setManageOpen(false)} />}
        {agentSettings && <AgentWidgetSettingsDialog meta={agentSettings} onClose={() => setAgentSettings(null)} />}

        <p role="status" aria-live="polite" className="sr-only" data-home-layout-status>{message}</p>

        {layout ? (
          <HomeGrid items={shown} editing={editing} onItemsChange={onItemsChange} onHide={hide} announce={announce} defs={gridDefs} canHide={canHide}
            render={(id) => (isReportGridId(id) ? <ReportWidgetCard meta={metaById.get(id)} editing={editing} />
              : isAgentGridId(id) ? <HomeAgentWidgetCard meta={agentById.get(id)} editing={editing} /> : renderWidget(id))}
            toolbar={(id) => (isAgentGridId(id)
              ? <>
                  {agentById.get(id) && <IconButton size="sm" label={`Settings of ${titleOf(id)}`} icon={<Settings2 />} onClick={() => setAgentSettings(agentById.get(id)!)} className="shrink-0" data-home-agent-widget-edit={id} />}
                  <IconButton size="sm" label={`Remove ${titleOf(id)} from Home`} icon={<Trash2 />} onClick={() => removeReportWidget(id)} className="shrink-0" data-home-agent-widget-remove={id} />
                </>
              : parseReportGridId(id)?.source === "personal"
              ? <IconButton size="sm" label={`Remove ${titleOf(id)} from Home`} icon={<Trash2 />} onClick={() => removeReportWidget(id)} className="shrink-0" data-home-report-widget-remove={id} />
              : isReportGridId(id) && metaById.get(id)?.locked ? <span className="inline-flex size-7 items-center justify-center text-fg-muted" title="Locked by an admin"><Lock className="size-3.5" aria-label="Locked by an admin" /></span> : null)} />
        ) : (
          <LayoutSkeleton />
        )}
        {/* Widgets contributed by extensions enabled in this workspace (none in a build without extensions). */}
        {!editing && <ExtensionWidgets />}
      </div>
    </HomeContext.Provider>
  )
}

/** "Good afternoon, Ada" and "Wednesday 4 November", computed on the client (the reader's clock and zone). */
function useGreeting(): { greeting: string | null; today: string | null } {
  const { profile } = useDashboardAuth()
  const [now, setNow] = useState<Date | null>(null)
  // eslint-disable-next-line react-hooks/set-state-in-effect -- set once after hydration
  useEffect(() => { setNow(new Date()) }, [])
  if (!now) return { greeting: null, today: null }
  const first = String(profile?.display_name ?? "").trim().split(/\s+/)[0]
  return {
    greeting: first ? `${getGreeting()}, ${first}` : getGreeting(),
    today: new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" }).format(now),
  }
}

/** The page title: the greeting (the top bar no longer carries it); "Home" until the client renders. */
function HomeTitle() {
  const { greeting } = useGreeting()
  return <span data-home-greeting>{greeting ?? "Home"}</span>
}

/** Today's date, and the zone the activity days follow (shown once, here). */
function HomeDescription({ showZone }: { showZone: boolean }) {
  const zone = useActivityTimezone()
  const { today } = useGreeting()
  const where = showZone && zone ? `activity days in ${zone.replace(/_/g, " ")}` : null
  return <span data-home-description>{[today, where].filter(Boolean).join(" · ") || "Your tasks, the processes you follow and the forms you’ve submitted."}</span>
}

/** A layout without these (removed) widgets. */
function removeAll(layout: HomeLayout, ids: readonly HomeGridId[]): HomeLayout {
  return ids.reduce((l, id) => removeFromLayout(l, id), layout)
}

function renderWidget(id: HomeWidgetId) {
  switch (id) {
    case "metric.tasks": return <MetricWidget which="tasks" />
    case "metric.submissions": return <MetricWidget which="submissions" />
    case "metric.following": return <MetricWidget which="following" />
    case "chart.decisions": return <MetricWidget which="decisions" />
    case "tasks": return <TaskListWidget />
    case "drafts": return <DraftsWidget />
    default: return <ChartWidget id={id} />
  }
}

/** The tabbed list: My tasks / Following / My submissions / Favourite forms. */
function TaskListWidget() {
  const { can } = usePermissions()
  const { tab, setTab } = useHome()
  const counts = useTabCounts()
  const tabs = HOME_TABS.filter((t) => !t.perm || can(t.perm as never))
  // Fit to content (lib/home/layout.ts `fit`): report the list's natural height so the widget grows or shrinks with it.
  const { reportHeight } = useHome()
  const sectionRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const el = sectionRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    // + the card's padding and border (home-grid: p-3, 1px border).
    const report = () => reportHeight("tasks", el.offsetHeight + 26)
    report()
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => ro.disconnect()
  }, [reportHeight])
  return (
    <section ref={sectionRef} className="scroll-mt-4 space-y-3" aria-label="Lists">
      <HomeTabBar tabs={tabs} value={tab} onChange={setTab} counts={counts} />
      <div id={`home-panel-${tab}`} role="tabpanel" aria-labelledby={`home-tab-${tab}`}>
        {tab === "tasks" && <MyTasksTab />}
        {tab === "following" && <FollowingTab />}
        {tab === "submissions" && <SubmissionsTab />}
        {tab === "favorites" && <FavoritesTab />}
      </div>
    </section>
  )
}

/** Counts on the list tabs, from the cards' reads (shared cache): open + queued tasks, active followed processes, favourite forms. */
function useTabCounts(): Partial<Record<HomeTab, number>> {
  const { can } = usePermissions()
  const tasks = useQuery({ queryKey: [...HOME_QUERY_KEY, "metrics", "tasks"], queryFn: () => serverQuery("home.taskMetrics"), enabled: can("tasks.view_own"), staleTime: 30_000 })
  const follow = useQuery({ queryKey: [...HOME_QUERY_KEY, "metrics", "following"], queryFn: () => serverQuery("home.followMetrics"), staleTime: 30_000 })
  const { forms, loading } = useFavoriteForms()
  return {
    ...(tasks.data ? { tasks: (Number(tasks.data.open) || 0) + (Number(tasks.data.queue) || 0) } : {}),
    ...(follow.data ? { following: follow.data.active } : {}),
    ...(!loading && can("forms.submit") ? { favorites: forms.length } : {}),
  }
}

/** localStorage key of the compact widgets a person expanded. */
export const expandedKey = (userId: string | null | undefined) => `usertasks.home.expanded.${userId || "anon"}`
/** localStorage key: the "new default layout" hint was seen (the Dec 2026 merged-cards default; the earlier compact-row key no longer counts). */
export const newDefaultHintKey = (userId: string | null | undefined) => `usertasks.home.new-default-2026-12-cards.${userId || "anon"}`

/**
 * Expanded / collapsed state of the compact widgets (remembered per person
 * in this browser) and their measured content heights. In edit mode they
 * all show collapsed (the collapsed size is the minimum).
 */
function useCompactWidgets(userId: string | null | undefined, editing: boolean) {
  const [expanded, setExpanded] = useState<HomeWidgetId[]>([])
  const [heights, setHeights] = useState<Record<string, number>>({})
  useEffect(() => {
    try { setExpanded(parseExpandedWidgets(window.localStorage.getItem(expandedKey(userId)))) } catch { /* storage unavailable */ }
  }, [userId])
  const toggleExpanded = useCallback((id: HomeWidgetId) => {
    setExpanded((prev) => {
      const next = toggleExpandedWidget(prev, id)
      try { window.localStorage.setItem(expandedKey(userId), JSON.stringify(next)) } catch { /* storage unavailable */ }
      return next
    })
  }, [userId])
  const reportHeight = useCallback((id: HomeWidgetId, px: number) => {
    const rounded = Math.ceil(px)
    setHeights((prev) => (prev[id] === rounded ? prev : { ...prev, [id]: rounded }))
  }, [])
  const expandedSet = useMemo(() => new Set<string>(editing ? [] : expanded), [editing, expanded])
  const isExpanded = useCallback((id: HomeWidgetId) => expandedSet.has(id), [expandedSet])
  return { expandedSet, heights, isExpanded, toggleExpanded, reportHeight }
}

/**
 * The one-time "Home has a new default layout" hint, for people whose saved
 * layout predates it. Seeing Home on the default (or saving a layout)
 * counts as seen, so people who customise later never get it.
 */
function useNewDefaultHint(userId: string | null | undefined, customised: boolean | undefined, editing: boolean) {
  const [seen, setSeen] = useState(true)
  useEffect(() => {
    if (customised === undefined) return
    try {
      const key = newDefaultHintKey(userId)
      if (window.localStorage.getItem(key)) { setSeen(true); return }
      if (!customised) { window.localStorage.setItem(key, "1"); setSeen(true); return }
      setSeen(false)
    } catch { setSeen(true) }
  }, [userId, customised])
  const dismiss = useCallback(() => {
    setSeen(true)
    try { window.localStorage.setItem(newDefaultHintKey(userId), "1") } catch { /* storage unavailable */ }
  }, [userId])
  return { show: !seen && !editing && customised === true, dismiss }
}

function NewDefaultHint({ onTry, onDismiss }: { onTry: () => void; onDismiss: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-panel px-3 py-2 text-ui text-fg" role="note" data-home-new-default-hint>
      <Sparkles className="size-4 shrink-0 text-primary-text" aria-hidden />
      <p className="mr-auto">Home has a new default layout: four cards at the top that show your activity as small charts, with the details a click away. Reset to try it?</p>
      <Button type="button" size="sm" variant="secondary" onClick={onTry} data-home-try-default>Try the new default</Button>
      <IconButton size="sm" label="Dismiss" icon={<X />} onClick={onDismiss} data-home-hint-dismiss />
    </div>
  )
}

const PERIOD_OPTIONS = HOME_STATS_PERIODS.map((p) => ({ value: String(p), text: `${p} days` }))

/** The header's period control: it scopes every My activity graphic (the cards and the charts). */
function ActivityPeriod() {
  const { period, setPeriod } = useHome()
  return (
    <div data-home-activity data-period-picker>
      <SegmentedControl size="sm" aria-label="My activity period" options={PERIOD_OPTIONS} value={String(period)}
        onValueChange={(v) => setPeriod(parseStatsPeriod(v))} />
    </div>
  )
}

function EditBar({ addable, metas, agents, onNewAgent, saving, error, onAdd, onReset, onCancel, onDone, onManage }: {
  addable: HomeGridId[]
  metas: ReadonlyMap<string, ReportWidgetMeta>
  agents: ReadonlyMap<string, AgentWidgetMeta>
  onNewAgent: (type: HomeAgentWidgetType) => void
  saving: boolean
  error: string | null
  onAdd: (id: HomeGridId) => void
  onReset: () => void
  onCancel: () => void
  onDone: () => void
  /** Admins (settings.edit): manage the workspace widget library. */
  onManage?: () => void
}) {
  return (
    <div className="sticky top-0 z-30 space-y-1.5 rounded-lg border border-border-strong bg-elevated px-3 py-2 text-fg shadow-elev-2" role="toolbar" aria-label="Edit Home layout" data-home-edit-bar>
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto flex items-center gap-2 text-ui font-medium"><LayoutGrid className="size-4 text-fg-muted" aria-hidden /> Edit layout</p>
        <AddWidgetMenu addable={addable} metas={metas} agents={agents} onNewAgent={onNewAgent} onAdd={onAdd} />
        {onManage && <Button type="button" variant="ghost" size="sm" onClick={onManage} leadingIcon={<Settings2 />} data-home-manage-workspace-widgets>Workspace widgets</Button>}
        <Button type="button" variant="ghost" size="sm" onClick={onReset} leadingIcon={<RotateCcw />} data-home-layout-reset>Reset</Button>
        <Button type="button" variant="secondary" size="sm" onClick={onCancel} disabled={saving} data-home-layout-cancel>Cancel</Button>
        <Button type="button" size="sm" onClick={onDone} loading={saving} leadingIcon={<Check />} data-home-layout-done>Done</Button>
      </div>
      <p className="text-xs text-fg-muted">
        Drag a widget by its handle, or resize it from its right edge, bottom edge or corner. Keyboard: focus a handle, then the arrow keys move it and Shift + arrow keys resize it.
      </p>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  )
}

function AddWidgetMenu({ addable, metas, agents, onNewAgent, onAdd }: {
  addable: HomeGridId[]
  metas: ReadonlyMap<string, ReportWidgetMeta>
  agents: ReadonlyMap<string, AgentWidgetMeta>
  onNewAgent: (type: HomeAgentWidgetType) => void
  onAdd: (id: HomeGridId) => void
}) {
  // Agents: my agent widgets that are hidden (or the starter tile), then a new one of each type.
  const agentItems = addable.map((id) => agents.get(id)).filter((m): m is AgentWidgetMeta => !!m)
  const ordered: Array<{ id: HomeGridId; title: string; group: string }> = HOME_WIDGETS.filter((d) => addable.includes(d.id))
  const reportItems = addable.map((id) => metas.get(id)).filter((m): m is ReportWidgetMeta => !!m)
  const groups: Array<[string, typeof ordered]> = [
    ["Cards", ordered.filter((d) => d.group === "metric")],
    ["Lists", ordered.filter((d) => d.group === "list" || d.group === "forms")],
    ["My activity charts", ordered.filter((d) => d.group === "chart")],
    // Report widgets: mine (added from a report's ⋮ menu), then the workspace library's.
    ["From my reports", reportItems.filter((m) => m.source === "personal").map((m) => ({ id: m.id, title: m.title, group: "report" }))],
    ["Workspace widgets", reportItems.filter((m) => m.source === "workspace").map((m) => ({ id: m.id, title: m.title, group: "report" }))],
  ]
  const router = useRouter()
  const shownGroups = groups.filter(([, list]) => list.length)
  const noPersonal = !groups[3][1].length
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="secondary" size="sm" leadingIcon={<Plus />} data-home-add-widget>
          {addable.length ? `Add widget (${addable.length})` : "Add widget"}
          {!addable.length && <span className="sr-only">: every widget is on your Home</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72" data-home-add-menu>
        {shownGroups.map(([label, list], i) => (
          <div key={label} role="group" aria-label={label}>
            {i > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel>{label}</DropdownMenuLabel>
            {list.map((d) => (
              <DropdownMenuItem key={d.id} icon={d.group === "report" ? <BarChart3 /> : <Plus />} onSelect={() => onAdd(d.id)} data-home-add={d.id}>{d.title}</DropdownMenuItem>
            ))}
          </div>
        ))}
        <div role="group" aria-label="Agents" data-home-add-agents>
          {shownGroups.length > 0 && <DropdownMenuSeparator />}
          <DropdownMenuLabel>Agents</DropdownMenuLabel>
          {agentItems.map((m) => (
            <DropdownMenuItem key={m.id} icon={<Bot />} onSelect={() => onAdd(m.id)} data-home-add={m.id}>{m.title}</DropdownMenuItem>
          ))}
          {HOME_AGENT_WIDGETS.map((d) => (
            <DropdownMenuItem key={d.type} icon={<Plus />} onSelect={() => onNewAgent(d.type)} data-home-add-agent={d.type}>
              {agentItems.length ? `New: ${d.title}` : d.title}
            </DropdownMenuItem>
          ))}
        </div>
        {noPersonal && (
          // How report widgets get here: a report widget's ⋮ menu → Add to my dashboard.
          <div role="group" aria-label="From my reports">
            {shownGroups.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuLabel>From my reports</DropdownMenuLabel>
            <DropdownMenuItem icon={<BarChart3 />} onSelect={() => router.push("/reports")} data-home-add-from-reports>
              Open a report, then ⋮ → Add to my dashboard
            </DropdownMenuItem>
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Until the layout read answers (first visit; afterwards the cache answers at once). */
function LayoutSkeleton() {
  return (
    <div className="space-y-3" aria-hidden data-home-layout-skeleton>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-[196px] rounded-lg" />)}
      </div>
      <Skeleton className="h-96 rounded-lg" />
    </div>
  )
}
