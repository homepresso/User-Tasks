"use client"

import { useState } from "react"
import Link from "next/link"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ArrowDown, ArrowUp, Check, Pencil, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { InlineNotice } from "@/components/ui/inline-notice"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { serverQuery } from "@/lib/server-read"
import { removeWorkspaceReportWidget, reorderWorkspaceReportWidgets, updateWorkspaceReportWidget } from "@/app/actions/home"
import type { WorkspaceWidgetAdminRow } from "@/lib/services/home-report-widgets"

const LIBRARY_KEY = ["home-workspace-report-widgets"] as const

/**
 * The workspace widget library, for admins (settings.edit): rename,
 * re-order, on everyone's Home by default, lock, remove. Widgets are added
 * from a report widget's ⋮ menu → Share to workspace dashboards. Sharing and
 * removing are recorded in the report's audit history.
 */
export function WorkspaceWidgetsDialog({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: LIBRARY_KEY,
    queryFn: async () => (await serverQuery("home.workspaceReportWidgets")) as WorkspaceWidgetAdminRow[],
    staleTime: 0,
  })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const rows = query.data ?? []

  async function act<T>(fn: () => Promise<{ ok: true; data: T } | { ok: false; error: string }>) {
    setBusy(true)
    setError(null)
    const result = await fn()
    setBusy(false)
    if (!result.ok) { setError(result.error); return }
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: LIBRARY_KEY }),
      queryClient.invalidateQueries({ queryKey: ["home-layout"] }),
    ])
  }
  const move = (i: number, delta: number) => {
    const keys = rows.map((r) => r.key)
    const j = i + delta
    if (j < 0 || j >= keys.length) return
    ;[keys[i], keys[j]] = [keys[j], keys[i]]
    void act(() => reorderWorkspaceReportWidgets(keys))
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose() }}>
      <DialogContent size="lg" title="Workspace widgets"
        description="Report widgets everyone can add from Home’s Add widget. People see each one only if they can open its report, and only the data their access allows.">
        <DialogBody className="space-y-3" data-workspace-widgets>
          {query.isPending ? (
            <div className="space-y-2" aria-busy="true"><Skeleton className="h-12 w-full" /><Skeleton className="h-12 w-full" /></div>
          ) : query.isError ? (
            <InlineNotice tone="danger" message="The workspace widgets couldn’t be loaded." />
          ) : !rows.length ? (
            <p className="text-ui text-fg-muted">No workspace widgets yet. Open a shared report and choose ⋮ → Share to workspace dashboards on any chart, number or table.</p>
          ) : (
            <ol className="divide-y divide-border rounded-lg border border-border">
              {rows.map((row, i) => (
                <LibraryRow key={row.key} row={row} first={i === 0} last={i === rows.length - 1} busy={busy}
                  onMove={(d) => move(i, d)}
                  onUpdate={(patch) => act(() => updateWorkspaceReportWidget(row.key, patch))}
                  onRemove={() => act(() => removeWorkspaceReportWidget(row.key))} />
              ))}
            </ol>
          )}
          {error && <InlineNotice tone="danger" message={error} />}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose} disabled={busy}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function LibraryRow({ row, first, last, busy, onMove, onUpdate, onRemove }: {
  row: WorkspaceWidgetAdminRow
  first: boolean
  last: boolean
  busy: boolean
  onMove: (delta: number) => void
  onUpdate: (patch: { title?: string | null; default_on?: boolean; locked?: boolean }) => Promise<void>
  onRemove: () => Promise<void>
}) {
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState(row.title_override ?? "")
  return (
    <li className="space-y-2 p-3" data-workspace-widget={row.key}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {renaming ? (
            <form className="flex items-center gap-1" onSubmit={(e) => { e.preventDefault(); void onUpdate({ title: title.trim() || null }).then(() => setRenaming(false)) }}>
              <Input size="sm" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="The widget’s own title" aria-label="Title" autoFocus />
              <IconButton size="sm" type="submit" label="Save title" icon={<Check />} disabled={busy} />
              <IconButton size="sm" label="Cancel" icon={<X />} onClick={() => { setTitle(row.title_override ?? ""); setRenaming(false) }} />
            </form>
          ) : (
            <p className="truncate text-ui font-medium text-fg">{row.title}</p>
          )}
          <p className="truncate text-xs text-fg-muted">
            {row.available && row.report_id
              ? <>From report: <Link href={`/reports/${row.report_id}`} className="text-primary-text hover:underline">{row.report_name}</Link></>
              : "Its report or widget was deleted, or you can’t open it: nobody sees it."}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton size="sm" variant="ghost" label={`Move ${row.title} up`} icon={<ArrowUp />} disabled={busy || first} onClick={() => onMove(-1)} />
          <IconButton size="sm" variant="ghost" label={`Move ${row.title} down`} icon={<ArrowDown />} disabled={busy || last} onClick={() => onMove(1)} />
          <IconButton size="sm" variant="ghost" label={`Rename ${row.title}`} icon={<Pencil />} disabled={busy} onClick={() => setRenaming(true)} />
          <IconButton size="sm" variant="ghost" label={`Remove ${row.title}`} icon={<Trash2 />} disabled={busy} onClick={() => void onRemove()} data-workspace-widget-remove={row.key} />
        </div>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <Checkbox checked={!!row.default_on} disabled={busy} onChange={(e) => void onUpdate({ default_on: e.target.checked, ...(e.target.checked ? {} : { locked: false }) })}
          label="On everyone’s Home by default" />
        <Checkbox checked={!!row.locked} disabled={busy || !row.default_on} onChange={(e) => void onUpdate({ locked: e.target.checked })}
          label="Locked (people can’t hide it)" />
      </div>
    </li>
  )
}
