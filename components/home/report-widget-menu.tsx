"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { useQueryClient } from "@tanstack/react-query"
import { LayoutDashboard, Loader2, MoreVertical, RefreshCw, Users } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Field } from "@/components/ui/field"
import { IconButton } from "@/components/ui/icon-button"
import { InlineNotice } from "@/components/ui/inline-notice"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { usePermissions } from "@/lib/permissions-context"
import { toast } from "@/lib/toast"
import { addReportWidgetToHome, shareReportWidgetToWorkspace } from "@/app/actions/home"
import { MAIN_REPORT_WIDGET, reportWidgetDefaultSize, type ReportWidgetKind } from "@/lib/home/report-widgets"
import { ALL_FILTER, type WidgetFilterSetting } from "@/lib/reports/widget-filters"
import { WidgetFilterEditor, reportFilterFields } from "@/components/reports/widget-filter-editor"

/* eslint-disable @typescript-eslint/no-explicit-any -- saved report config */

/** React Query key prefix of Home's layout (components/home/home-dashboard.tsx HOME_LAYOUT_QUERY_KEY). */
const HOME_LAYOUT_KEY = ["home-layout"] as const

export interface ReportWidgetMenuProps {
  report: { id: string; name: string; is_shared?: boolean | null; config?: any }
  /** A summary chart's id, or MAIN_REPORT_WIDGET (the report's main chart / table). */
  widgetId: string
  /** The widget's own title (placeholder of the title field). */
  widgetTitle: string
  kind: ReportWidgetKind
  /** The builder: the widget comes from the SAVED report (unsaved changes don't count). */
  savedNote?: boolean
  className?: string
  /** Re-run just this widget, bypassing caches (the report viewer). */
  onRefresh?: () => void
  /** This widget is being refreshed: the trigger shows a spinner. */
  refreshing?: boolean
}

const SIZES: Array<{ value: string; label: string; w: number; h: number }> = [
  { value: "s", label: "Small (a quarter)", w: 3, h: 4 },
  { value: "m", label: "Medium (half)", w: 6, h: 8 },
  { value: "l", label: "Large (two thirds)", w: 8, h: 10 },
  { value: "f", label: "Full width", w: 12, h: 10 },
]

function defaultSizeValue(kind: ReportWidgetKind): string {
  const d = reportWidgetDefaultSize(kind)
  return SIZES.find((s) => s.w === d.w)?.value ?? "m"
}

/**
 * The ⋮ menu on a report widget (report viewer and builder): "Add to my
 * dashboard" for anyone who can see the report, and "Share to workspace
 * dashboards" for admins (settings.edit). Both reference the widget — the
 * Home card re-runs it live with each viewer's own access.
 */
export function ReportWidgetMenu({ report, widgetId, widgetTitle, kind, savedNote, className, onRefresh, refreshing }: ReportWidgetMenuProps) {
  const { can } = usePermissions()
  const [mode, setMode] = useState<"personal" | "workspace" | null>(null)
  const admin = can("settings.edit" as never)
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <IconButton size="sm" variant="ghost" label={`More actions for ${widgetTitle}`} icon={refreshing ? <Loader2 className="animate-spin" /> : <MoreVertical />} aria-busy={refreshing || undefined} className={className} data-report-widget-menu={widgetId} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {onRefresh && (
            <>
              <DropdownMenuItem icon={<RefreshCw />} disabled={refreshing} onSelect={onRefresh} data-report-widget-refresh={widgetId}>Refresh</DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem icon={<LayoutDashboard />} onSelect={() => setMode("personal")} data-report-widget-add-home={widgetId}>Add to my dashboard…</DropdownMenuItem>
          {admin && (
            <DropdownMenuItem icon={<Users />} onSelect={() => setMode("workspace")} data-report-widget-share-workspace={widgetId}>Share to workspace dashboards…</DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {mode && (
        <AddReportWidgetDialog mode={mode} report={report} widgetId={widgetId} widgetTitle={widgetTitle} kind={kind} savedNote={savedNote} onClose={() => setMode(null)} />
      )}
    </>
  )
}

function AddReportWidgetDialog({ mode, report, widgetId, widgetTitle, kind, savedNote, onClose }: Omit<ReportWidgetMenuProps, "className" | "onRefresh" | "refreshing"> & { mode: "personal" | "workspace"; onClose: () => void }) {
  const router = useRouter()
  const queryClient = useQueryClient()
  const [title, setTitle] = useState("")
  const [size, setSize] = useState(defaultSizeValue(kind))
  const [filters, setFilters] = useState<WidgetFilterSetting>(ALL_FILTER)
  const [defaultOn, setDefaultOn] = useState(false)
  const [locked, setLocked] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const workspace = mode === "workspace"
  const notShared = workspace && !report.is_shared

  async function submit() {
    setBusy(true)
    setError(null)
    const chosen = SIZES.find((s) => s.value === size) ?? SIZES[1]
    const input = { report_id: report.id, widget_id: widgetId, title: title.trim() || null, w: chosen.w, h: chosen.h, ...(filters.mode === "filtered" || filters.viewer_override ? { filters } : {}) }
    const result = workspace
      ? await shareReportWidgetToWorkspace({ ...input, default_on: defaultOn, locked: defaultOn && locked })
      : await addReportWidgetToHome(input)
    setBusy(false)
    if (!result.ok) { setError(result.error); return }
    void queryClient.invalidateQueries({ queryKey: HOME_LAYOUT_KEY })
    onClose()
    const created = workspace || (result.data as { created?: boolean }).created !== false
    toast({
      tone: "success",
      title: workspace ? "Shared to workspace dashboards" : created ? "Added to your Home" : "It’s already on your Home",
      body: workspace ? (defaultOn ? "It’s on everyone’s Home who can open this report." : "People who can open this report can add it from Home’s Add widget.") : null,
      action: workspace ? undefined : { label: "Open Home", onClick: () => router.push("/home") },
    })
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      <DialogContent size="md" title={workspace ? "Share to workspace dashboards" : "Add to my dashboard"}
        description={workspace
          ? "Adds this widget to the workspace widget library. Everyone sees only the data their own report access allows; people who can’t open the report aren’t offered it."
          : "Adds this widget to your Home. It stays linked to the report: its query, filters and formatting update with it, and it shows only what your access allows."}>
        <DialogBody className="space-y-4">
          {savedNote && <InlineNotice tone="info" message="The widget comes from the saved report. Save your changes first if you want them on Home." />}
          {notShared && <InlineNotice tone="warning" message="This report isn’t shared with the workspace, so nobody else could see the widget. Share the report first." />}
          <Field label="Title" optional description={`Leave empty to use “${widgetTitle}”.`}>
            <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={widgetTitle} maxLength={120} data-report-widget-title />
          </Field>
          <Field label="Size">
            <Select value={size} onChange={(e) => setSize(e.target.value)} options={SIZES.map((s) => ({ value: s.value, label: s.label }))} data-report-widget-size />
          </Field>
          <WidgetFilterEditor value={filters} onChange={setFilters} fields={reportFilterFields(report.config)} allowOverrideToggle={workspace} />
          {workspace && (
            <div className="space-y-2">
              <Checkbox checked={defaultOn} onChange={(e) => { setDefaultOn(e.target.checked); if (!e.target.checked) setLocked(false) }}
                label="Add to everyone’s Home by default" description="New and existing people see it; they can hide it." data-report-widget-default-on />
              <Checkbox checked={locked} disabled={!defaultOn} onChange={(e) => setLocked(e.target.checked)}
                label="Lock it" description="People can’t hide it from their Home." data-report-widget-locked />
            </div>
          )}
          {error && <InlineNotice tone="danger" message={error} />}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={() => void submit()} loading={busy} disabled={notShared} data-report-widget-submit>
            {workspace ? "Share" : "Add to Home"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export { MAIN_REPORT_WIDGET }
