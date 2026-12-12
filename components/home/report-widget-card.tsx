"use client"

import { useEffect, useState, type ReactNode } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ExternalLink, EyeOff, Filter, Loader2, MoreVertical, Pencil, RefreshCw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Field } from "@/components/ui/field"
import { IconButton } from "@/components/ui/icon-button"
import { InlineNotice } from "@/components/ui/inline-notice"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { ReportChart, ReportSummaryCharts } from "@/components/reports/lazy-charts"
import { ReportDataTable } from "@/components/reports/report-data-table"
import { useUpdatedLabel } from "@/components/reports/report-refresh"
import { WidgetFilterEditor } from "@/components/reports/widget-filter-editor"
import { ALL_FILTER, normaliseWidgetFilter, type WidgetFilterSetting } from "@/lib/reports/widget-filters"
import { serverQuery } from "@/lib/server-read"
import { resolveDrillHref } from "@/lib/report-sources"
import { removeHomeReportWidget, updateHomeReportWidget } from "@/app/actions/home"
import { parseReportGridId } from "@/lib/home/report-widgets"
import type { ReportWidgetData, ReportWidgetMeta } from "@/lib/services/home-report-widgets"

/* eslint-disable @typescript-eslint/no-explicit-any -- report rows and chart styles are untyped */

/** React Query key of one Home report widget's data. */
export const reportWidgetQueryKey = (id: string) => ["home-report-widget", id] as const

/** localStorage key of a viewer's own filters for a widget that allows it. */
const overrideKey = (id: string) => `usertasks.home.report-widget-filter.${id}`

/** The viewer's own conditions for this widget (this browser), when the widget lets viewers change its filters. */
function useViewerOverride(id: string, allowed: boolean) {
  const [override, setOverride] = useState<WidgetFilterSetting | null>(null)
  useEffect(() => {
    if (!allowed) return
    try { const raw = window.localStorage.getItem(overrideKey(id)); setOverride(raw ? normaliseWidgetFilter(JSON.parse(raw)) : null) } catch { /* storage unavailable */ }
  }, [id, allowed])
  const save = (next: WidgetFilterSetting | null) => {
    setOverride(next)
    try { if (next) window.localStorage.setItem(overrideKey(id), JSON.stringify(next)); else window.localStorage.removeItem(overrideKey(id)) } catch { /* storage unavailable */ }
  }
  return { override: allowed ? override : null, save }
}

/**
 * A report widget on Home: one widget of a saved report (a summary chart,
 * number card, or the report's main chart / table), re-run live on the
 * server with the viewer's own access (lib/services/home-report-widgets.ts)
 * and drawn by the report's own renderers. It names its source report with
 * a link. When the report or widget is gone or access was revoked it shows
 * only "no longer available" (and Remove, for a personal widget).
 */
export function ReportWidgetCard({ meta, editing, onRemoved, actions }: { meta: ReportWidgetMeta | undefined; editing?: boolean; onRemoved?: () => void; actions?: ReactNode }) {
  const id = meta?.id ?? ""
  const timezone = typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined
  const viewer = useViewerOverride(id, !!meta?.filters?.viewer_override && meta?.source === "workspace")
  const overrideArg = viewer.override ? (viewer.override.mode === "filtered" ? viewer.override.conditions : []) : undefined
  const query = useQuery({
    queryKey: [...reportWidgetQueryKey(id), overrideArg ?? null],
    queryFn: async () => (await serverQuery("home.reportWidget", { id, ...(timezone ? { timezone } : {}), ...(overrideArg ? { override: overrideArg } : {}) } as never)) as ReportWidgetData,
    enabled: !!meta?.available,
    staleTime: 60_000,
    retry: false,
    // Live data: never restored from the session cache.
    meta: { persist: false },
  })
  const updated = useUpdatedLabel(query.dataUpdatedAt ? new Date(query.dataUpdatedAt) : null)
  const refreshing = query.isFetching && !query.isPending
  if (!meta) return null
  if (!meta.available || query.data?.status === "unavailable") return <UnavailableWidget meta={meta} onRemoved={onRemoved} actions={actions} />
  const data = query.data?.status === "ok" ? query.data : null
  const title = data?.title ?? meta.title
  return (
    <section className="flex h-full min-h-0 flex-col gap-2" aria-label={title} data-home-report-widget={meta.id} data-report-widget-kind={meta.kind}>
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-semibold text-fg" title={title}>{title}</h3>
          <p className="truncate text-xs text-fg-muted" data-home-report-widget-source>
            From report:{" "}
            <Link href={data?.report.href ?? `/reports/${meta.report_id}`} className="text-primary-text hover:underline">{data?.report.name ?? meta.report_name}</Link>
            {data && data.filtered > 0 && <span data-home-report-widget-filtered> · {data.filtered === 1 ? "1 filter" : `${data.filtered} filters`}</span>}
            {updated && <span className="hidden @[24rem]:inline" data-home-report-widget-updated> · {refreshing ? "Refreshing…" : updated}</span>}
          </p>
        </div>
        {actions}
        {!editing && meta.source === "workspace" && meta.filters?.viewer_override && (
          <ViewerFilter meta={meta} value={viewer.override ?? meta.filters ?? ALL_FILTER} changed={!!viewer.override} onChange={viewer.save} />
        )}
        {!editing && <CardMenu meta={meta} href={data?.report.href ?? `/reports/${meta.report_id}`} onRemoved={onRemoved}
          refreshing={refreshing} onRefresh={() => void query.refetch({ cancelRefetch: true })} />}
      </header>
      <div className="min-h-0 flex-1 overflow-auto scrollbar-thin">
        {query.isPending ? (
          <div className="space-y-2" aria-busy="true" aria-label="Loading widget"><Skeleton className="h-6 w-1/3" /><Skeleton className="h-24 w-full" /></div>
        ) : query.isError ? (
          <InlineNotice tone="danger" message="This widget couldn’t be loaded." actions={<Button size="sm" variant="ghost" onClick={() => void query.refetch()}>Try again</Button>} />
        ) : data ? (
          <WidgetBody data={data} />
        ) : null}
      </div>
    </section>
  )
}

/** The report renderer for one report widget's data (Home cards, app report widgets). */
export function WidgetBody({ data }: { data: Extract<ReportWidgetData, { status: "ok" }> }) {
  if (data.error) return <InlineNotice tone="danger" title="Couldn’t run this report" message={data.error} />
  if (data.widget.spec && data.chart) {
    // The report's own summary-chart renderer; the card header carries the title.
    return <ReportSummaryCharts bare specs={[{ ...data.widget.spec, title: "" }]} results={[data.chart]} />
  }
  const rows = data.rows ?? []
  const columns = data.columns ?? []
  if (!rows.length) return <p className="text-sm text-fg-muted">This report returned no rows.</p>
  const viz = data.widget.visualization ?? "table"
  if (viz !== "table" && columns.length) {
    const valueKey = columns.find((c) => c.type === "number")?.key || columns[1]?.key || "value"
    return (
      <ReportChart bare type={viz as any} data={rows} xKey={columns[0]?.key || "name"} yKeys={[valueKey]} nameKey={columns[0]?.key || "name"} valueKey={valueKey}
        height={220} style={{ ...((data.widget.chart_style as any) ?? {}), chart_title: undefined }} seriesLabels={Object.fromEntries(columns.map((c) => [c.key, c.label]))} />
    )
  }
  const template = data.widget.drill_href_template
  return (
    <div className="space-y-1">
      <ReportDataTable columns={columns.map((c) => ({ key: c.key, label: c.label, type: c.type as "text" | "number" | "date" | "boolean" | undefined }))} data={rows} pageSize={10}
        rowHref={template ? (row) => resolveDrillHref(template, row) : undefined} />
      {data.truncated && <p className="text-2xs text-fg-muted">Showing the first {rows.length} of {data.total} rows. Open the report for all of them.</p>}
    </div>
  )
}

function useRemove(meta: ReportWidgetMeta, onRemoved?: () => void) {
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function remove() {
    const key = parseReportGridId(meta.id)?.key
    if (!key) return
    setBusy(true)
    setError(null)
    const result = await removeHomeReportWidget(key)
    setBusy(false)
    if (!result.ok) { setError(result.error); return }
    await queryClient.invalidateQueries({ queryKey: ["home-layout"] })
    onRemoved?.()
  }
  return { remove, busy, error }
}

function UnavailableWidget({ meta, onRemoved, actions }: { meta: ReportWidgetMeta; onRemoved?: () => void; actions?: ReactNode }) {
  const { remove, busy, error } = useRemove(meta, onRemoved)
  return (
    <div className="relative flex h-full flex-col items-center justify-center gap-2 p-2 text-center" role="status" data-home-report-widget={meta.id} data-home-report-widget-unavailable>
      {actions && <div className="absolute right-0 top-0">{actions}</div>}
      <EyeOff className="size-5 text-fg-muted" aria-hidden />
      <p className="text-sm font-medium text-fg">This widget is no longer available</p>
      <p className="max-w-sm text-xs text-fg-muted">Its report or widget was deleted, or you no longer have access to it.</p>
      {meta.source === "personal" && (
        <Button size="sm" variant="secondary" leadingIcon={<Trash2 />} loading={busy} onClick={() => void remove()} data-home-report-widget-remove>Remove</Button>
      )}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  )
}

function CardMenu({ meta, href, onRemoved, onRefresh, refreshing }: { meta: ReportWidgetMeta; href: string; onRemoved?: () => void; onRefresh: () => void; refreshing: boolean }) {
  const router = useRouter()
  const { remove, busy, error } = useRemove(meta, onRemoved)
  const [renaming, setRenaming] = useState(false)
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="sm" variant="ghost" label={`More actions for ${meta.title}`} icon={refreshing ? <Loader2 className="animate-spin" /> : <MoreVertical />} aria-busy={refreshing || undefined} className="-mr-1 -mt-1 shrink-0" disabled={busy} data-home-report-widget-menu={meta.id} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {/* Re-runs the widget on the server now, with my access (no cache in between). */}
          <DropdownMenuItem icon={<RefreshCw />} disabled={refreshing} onSelect={onRefresh} data-home-report-widget-refresh>Refresh</DropdownMenuItem>
          <DropdownMenuItem icon={<ExternalLink />} onSelect={() => router.push(href)}>Open report</DropdownMenuItem>
          {meta.source === "personal" && (
            <>
              <DropdownMenuItem icon={<Pencil />} onSelect={() => setRenaming(true)}>Edit title and filters…</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem danger icon={<Trash2 />} onSelect={() => void remove()} data-home-report-widget-remove>Remove from Home</DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {error && <p role="alert" className="sr-only">{error}</p>}
      {renaming && <RenameDialog meta={meta} onClose={() => setRenaming(false)} />}
    </>
  )
}

function RenameDialog({ meta, onClose }: { meta: ReportWidgetMeta; onClose: () => void }) {
  const queryClient = useQueryClient()
  const [title, setTitle] = useState(meta.title)
  const [filters, setFilters] = useState<WidgetFilterSetting>(meta.filters ?? ALL_FILTER)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function save() {
    const key = parseReportGridId(meta.id)?.key
    if (!key) return
    setBusy(true)
    const result = await updateHomeReportWidget(key, { title: title.trim() || null, filters })
    setBusy(false)
    if (!result.ok) { setError(result.error); return }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["home-layout"] }),
      queryClient.invalidateQueries({ queryKey: reportWidgetQueryKey(meta.id) }),
    ])
    onClose()
  }
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      <DialogContent size="md" title="Edit widget">
        <DialogBody className="space-y-3">
          <Field label="Title" description="Leave empty to use the report widget’s own title.">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} />
          </Field>
          <WidgetFilterEditor value={filters} onChange={setFilters} fields={(meta.filter_fields ?? []).map((k) => ({ key: k, label: k.replace(/^data_/, "").replace(/_/g, " ") }))} allowOverrideToggle={false} />
          {error && <InlineNotice tone="danger" message={error} />}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={() => void save()} loading={busy}>Save</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** A workspace widget whose admin lets viewers filter it: a popover with the conditions (kept in this browser; still only narrowing the report). */
function ViewerFilter({ meta, value, changed, onChange }: { meta: ReportWidgetMeta; value: WidgetFilterSetting; changed: boolean; onChange: (next: WidgetFilterSetting | null) => void }) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<WidgetFilterSetting>(value)
  return (
    <>
      <IconButton size="sm" variant={changed ? "secondary" : "ghost"} label={`Filter ${meta.title}`} icon={<Filter />} className="-mt-1 shrink-0"
        onClick={() => { setDraft(value); setOpen(true) }} data-home-report-widget-filter={meta.id} />
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent size="md" title={`Filter ${meta.title}`} description="Your filters only narrow what the report shows you. They’re kept in this browser.">
            <DialogBody>
              <WidgetFilterEditor value={{ ...draft, viewer_override: true }} onChange={setDraft} allowOverrideToggle={false}
                fields={(meta.filter_fields ?? []).map((k) => ({ key: k, label: k.replace(/^data_/, "").replace(/_/g, " ") }))} />
            </DialogBody>
            <DialogFooter>
              {changed && <Button variant="ghost" onClick={() => { onChange(null); setOpen(false) }}>Use the widget’s filters</Button>}
              <Button variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
              <Button onClick={() => { onChange({ ...draft, viewer_override: true }); setOpen(false) }}>Apply</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

/**
 * An app page's report widget (lib/services/app-widgets.ts reportWidget):
 * the same renderer as Home, with the source link; Refresh comes from the
 * app widget header menu. Unavailable: only that, never a name or data.
 */
export function AppReportWidget({ data }: { data: ReportWidgetData }) {
  if (data.status === "unavailable") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1 p-2 text-center" role="status" data-app-report-widget-unavailable>
        <EyeOff className="size-5 text-fg-muted" aria-hidden />
        <p className="text-sm font-medium text-fg">This widget is no longer available</p>
        <p className="max-w-sm text-xs text-fg-muted">Its report or widget was deleted, or you don’t have access to it.</p>
      </div>
    )
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-1" data-app-report-widget={data.report.id}>
      <p className="truncate text-xs text-fg-muted">
        From report: <Link href={data.report.href} className="text-primary-text hover:underline">{data.report.name}</Link>
        {data.filtered > 0 && <span> · {data.filtered === 1 ? "1 filter" : `${data.filtered} filters`}</span>}
      </p>
      <div className="min-h-0 flex-1 overflow-auto scrollbar-thin"><WidgetBody data={data} /></div>
    </div>
  )
}
