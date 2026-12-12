"use client"

import { useMemo, useState, type CSSProperties, type ReactNode } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, MoreVertical, RefreshCw, Settings2, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Field } from "@/components/ui/field"
import { IconButton } from "@/components/ui/icon-button"
import { InlineNotice } from "@/components/ui/inline-notice"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { AgentInsightBody } from "@/components/apps/widgets/agent-insight-widgets"
import { AgentInsightFields, PERSONAL_SCOPE_CHOICES } from "@/components/apps/widgets/agent-insight-settings"
import { useUpdatedLabel } from "@/components/reports/report-refresh"
import { serverQuery } from "@/lib/server-read"
import { removeHomeAgentWidget, updateHomeAgentWidget } from "@/app/actions/home"
import { DATE_PRESETS } from "@/lib/apps/schema"
import { DATE_PRESET_LABELS } from "@/lib/apps/widgets"
import type { AgentWidgetMeta } from "@/lib/home/agent-widgets"
import type { AgentWidgetData, AgentWidgetOptions } from "@/lib/services/home-agent-widgets"
import { useSlots } from "./activity/segmented-bar"

/** React Query key of one Home agent widget's data. */
export const agentWidgetQueryKey = (id: string) => ["home-agent-widget", id] as const

/**
 * The app chart kit's colour variables (--app-chart-*, --app-status-*,
 * --app-tone-*) from the Home chart palette (lib/home/chart-palette.ts via
 * the workspace theme, light / dark aware), so agent widgets on Home use the
 * same colours as the other Home charts.
 */
export function useHomeChartVars(): CSSProperties {
  // Status colours first (outcomes: succeeded / waiting / failed must stay the theme's), then the series around them.
  const resolved = useSlots([
    { role: "success" }, { role: "warning" }, { role: "danger" }, { role: "neutral" },
    ...Array.from({ length: 8 }, (_, i) => ({ role: "series" as const, prefer: i })),
  ])
  return useMemo(() => {
    const [success, warning, danger, neutral] = resolved
    const colors = resolved.slice(4)
    const vars: Record<string, string> = {
      "--app-status-done": success, "--app-status-waiting": warning, "--app-status-bad": danger, "--app-status-idle": neutral, "--app-status-active": colors[0],
      "--app-tone-blue": colors[0], "--app-tone-violet": colors[1], "--app-tone-teal": colors[2], "--app-tone-amber": warning, "--app-tone-rose": danger, "--app-tone-green": success,
    }
    colors.slice(0, 8).forEach((c, i) => { vars[`--app-chart-${i + 1}`] = c })
    return vars as CSSProperties
  }, [resolved])
}

/**
 * An agent insight widget on Home (lib/home/agent-widgets.ts): the app
 * widget's body (components/apps/widgets/agent-insight-widgets.tsx) fed by
 * Home's own read, which runs on the server with the viewer's scope. A scope
 * they may not use shows the server's reason, never data.
 */
export function HomeAgentWidgetCard({ meta, editing, actions, natural }: {
  meta: AgentWidgetMeta | undefined
  editing?: boolean
  actions?: ReactNode
  /** Size to the content (a phone's KPI tiles) instead of filling a fixed-height card. */
  natural?: boolean
}) {
  const id = meta?.id ?? ""
  const vars = useHomeChartVars()
  const query = useQuery({
    queryKey: agentWidgetQueryKey(id),
    queryFn: async () => (await serverQuery("home.agentWidget", { id } as never)) as AgentWidgetData,
    enabled: !!meta,
    staleTime: 60_000,
    retry: false,
    meta: { persist: false },
  })
  const updated = useUpdatedLabel(query.dataUpdatedAt ? new Date(query.dataUpdatedAt) : null)
  const refreshing = query.isFetching && !query.isPending
  if (!meta) return null
  const title = meta.title
  return (
    <section className="flex h-full min-h-0 flex-col gap-2" aria-label={title} style={vars} data-home-agent-widget={meta.id} data-agent-widget-type={meta.type}>
      <header className="flex items-center gap-2">
        {/* One line of header: KPI tiles fill the top cards' height; when it was read shows on hover and in the menu. */}
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold text-fg" title={updated ? `${title} · ${updated}` : title}>{title}</h3>
        {actions}
        {!editing && <CardMenu meta={meta} refreshing={refreshing} updated={updated} onRefresh={() => void query.refetch({ cancelRefetch: true })} />}
      </header>
      {/* The body fills exactly what the card has left (charts measure it; lists scroll inside it). */}
      <div className={natural ? "min-h-0" : "relative min-h-0 flex-1"}>
        <div className={natural ? undefined : "absolute inset-0"}>
          <AgentInsightBody type={meta.type} config={meta.config as Record<string, unknown>}
            query={{ isPending: query.isPending, error: query.error, data: query.data?.data, refetch: () => query.refetch() }} />
        </div>
      </div>
    </section>
  )
}

function useRemove(meta: AgentWidgetMeta) {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function remove() {
    setBusy(true)
    setError(null)
    const result = await removeHomeAgentWidget(meta.key)
    setBusy(false)
    if (!result.ok) { setError(result.error); return }
    await queryClient.invalidateQueries({ queryKey: ["home-layout"] })
  }
  return { remove, busy, error }
}

function CardMenu({ meta, onRefresh, refreshing, updated }: { meta: AgentWidgetMeta; onRefresh: () => void; refreshing: boolean; updated: string | null }) {
  const { remove, busy, error } = useRemove(meta)
  const [editing, setEditing] = useState(false)
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="sm" variant="ghost" label={`More actions for ${meta.title}`} icon={refreshing ? <Loader2 className="animate-spin" /> : <MoreVertical />} aria-busy={refreshing || undefined} className="-mr-1 -mt-1 shrink-0" disabled={busy} data-home-agent-widget-menu={meta.id} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem icon={<RefreshCw />} disabled={refreshing} onSelect={onRefresh}>{refreshing ? "Refreshing…" : updated ? `Refresh (${updated.toLowerCase()})` : "Refresh"}</DropdownMenuItem>
          <DropdownMenuItem icon={<Settings2 />} onSelect={() => setEditing(true)} data-home-agent-widget-settings>Settings…</DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem danger icon={<Trash2 />} onSelect={() => void remove()} data-home-agent-widget-remove>Remove from Home</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {error && <p role="alert" className="sr-only">{error}</p>}
      {editing && <AgentWidgetSettingsDialog meta={meta} onClose={() => setEditing(false)} />}
    </>
  )
}

const PERIOD_CHOICES = DATE_PRESETS.map((p) => ({ value: p, label: DATE_PRESET_LABELS[p] }))

/** The period choice: a preset (default the last 30 days); a saved custom from / to range stays as it is until changed. */
function presetOf(value: unknown): string {
  if (!value || typeof value !== "object") return "30d"
  if ("preset" in value) return String((value as { preset: string }).preset)
  return "custom"
}

/**
 * Settings of one Home agent widget: its title and the same form as the app
 * builder's (AgentInsightFields), with fixed values instead of page filters
 * and the scopes the person may not use marked as such. The server checks
 * the settings again when saving and the scope on every read.
 */
export function AgentWidgetSettingsDialog({ meta, onClose }: { meta: AgentWidgetMeta; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [title, setTitle] = useState(meta.title_override ?? "")
  const [config, setConfig] = useState<Record<string, unknown>>(meta.config as Record<string, unknown>)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const options = useQuery({ queryKey: ["home-agent-widget-options"], queryFn: async () => (await serverQuery("home.agentWidgetOptions")) as AgentWidgetOptions, staleTime: 5 * 60_000 })
  const scopes = options.data?.scopes
  const scopeChoices = PERSONAL_SCOPE_CHOICES.map(([value, label]) => {
    const s = scopes?.find((x) => x.scope === value)
    return [value, s && !s.allowed ? `${label} (not available to you)` : label, s ? !s.allowed && config.scope !== value : false] as [string, string, boolean]
  })
  const current = scopes?.find((s) => s.scope === config.scope)
  const set = (patch: Record<string, unknown>) => setConfig((c) => ({ ...c, ...patch, ...(patch.scope && patch.scope !== "team" ? { team: null } : {}) }))
  const period = presetOf(config.date_range)

  async function save() {
    setBusy(true)
    setError(null)
    const result = await updateHomeAgentWidget(meta.key, { title: title.trim() || null, config })
    setBusy(false)
    if (!result.ok) { setError(result.error); return }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["home-layout"] }),
      queryClient.invalidateQueries({ queryKey: agentWidgetQueryKey(meta.id) }),
    ])
    onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      <DialogContent size="md" title="Widget settings" description="What this agent insights widget shows on your Home.">
        <DialogBody className="space-y-3" data-home-agent-widget-settings-dialog={meta.id}>
          <Field label="Title" description="Leave empty to use the widget’s own title.">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder={meta.title} />
          </Field>
          <AgentInsightFields type={meta.type} config={config} set={set} scopeChoices={scopeChoices}
            scopeHint={current && !current.allowed ? `${current.reason ?? "Not available to you"}. The widget explains this instead of showing data.` : undefined}
            team={
              <label className="block space-y-1"><span className="text-ui font-medium text-fg">Team</span>
                <Select size="sm" value={typeof config.team === "string" ? config.team : ""} onChange={(e) => set({ team: e.target.value || null })}
                  options={[{ value: "", label: options.data?.teams.length ? "Choose a team…" : "No team you may pick" }, ...(options.data?.teams ?? []).map((t) => ({ value: t.id, label: t.name }))]} data-agent-insight-setting="team" />
              </label>
            }
            dateRange={
              <label className="block space-y-1"><span className="text-ui font-medium text-fg">Period</span>
                <Select size="sm" value={period} onChange={(e) => set({ date_range: { preset: e.target.value } })}
                  options={[...(period === "custom" ? [{ value: "custom", label: "Custom range (set through the API)" }] : []), ...PERIOD_CHOICES]} data-agent-insight-setting="date_range" />
              </label>
            }
            agent={
              <label className="block space-y-1"><span className="text-ui font-medium text-fg">Only this agent (optional)</span>
                <Select size="sm" value={typeof config.agent_id === "string" ? config.agent_id : ""} onChange={(e) => set({ agent_id: e.target.value || null })}
                  options={[{ value: "", label: "All agents" }, ...(options.data?.agents ?? []).map((a) => ({ value: a.id, label: a.name })),
                    ...(typeof config.agent_id === "string" && !options.data?.agents.some((a) => a.id === config.agent_id) ? [{ value: config.agent_id, label: "An agent you can’t see" }] : [])]} data-agent-insight-setting="agent_id" />
              </label>
            }
            note={<p className="text-2xs text-fg-muted">You see only what your access allows: your own runs; your reports; teams you lead; the whole workspace with View agents (people by name there need View event stream or Manage the Agent). Cost is in USD; runs recorded without a cost are estimated at today’s prices.</p>} />
          {error && <InlineNotice tone="danger" message={error} />}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={() => void save()} loading={busy} data-home-agent-widget-save>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
