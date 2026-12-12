"use client"

import { isPending } from "@/lib/apps/optimistic"
import { useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Download, EllipsisVertical, ExternalLink, Search, SlidersHorizontal, Trash2 } from "lucide-react"
import { IconButton } from "@/components/ui/icon-button"
import { Button } from "@/components/ui/button"
import { SearchInput } from "@/components/ui/input"
import { ProgressBar } from "@/components/ui/progress-bar"
import { deleteGridRows, deleteGridView, exportCardRows, exportGridRows, listGridViews, saveGridView, updateGridRow } from "@/app/actions/apps"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { unwrapAction } from "@/lib/action-result"
import { MAX_VIEW_FILTERS, nextSort, stateParams, type GridState, type GridView } from "@/lib/apps/grid-views"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Popover } from "@/components/ui/popover"
import { Checkbox } from "@/components/ui/checkbox"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { rowActionEvents, rowActionOnceEvent } from "@/lib/apps/events"
import { conditionsMet } from "@/lib/apps/rules"
import { useAppRuntime } from "../runtime"
import { formatCount } from "@/lib/format/number"
import type { AppWidget, CardAction, ColumnFormat, WidgetConfig } from "@/lib/apps/schema"
import { formatColumnValue, hasFieldExtras, timeOf } from "@/lib/apps/field-format"
import { Tooltip } from "@/components/ui/tooltip"
import { Sheet, SheetContent } from "@/components/ui/sheet"
import { RowChangeList } from "@/components/data/change-history"
import type { Card } from "@/lib/services/app-card-sources"
import { cardEventRecord, cardKeyActivates, cardRowRecord, fromInnerControl } from "@/lib/apps/card-click"
import { resolveParams } from "@/lib/apps/params"
import { cn } from "@/lib/utils"
import { WidgetEmpty, filtersActive } from "./empty-state"
import { FilterSearch, FilterToolbar } from "../filter-bar"
import { appIcon, AppIconGlyph } from "../app-icon"
import { useOpenTarget } from "../panels"
import { QrValue } from "./qr-value"
import { LinkChips } from "./gallery-value"
import { linkItems } from "@/lib/apps/link-items"
import { useValueColors } from "../widget-style"
import { Empty, TONE, WidgetError, WidgetSkeleton, clickKeys, isActive, useClickThrough, useRefreshWidgets, useWidgetData, type DataOf, type WidgetContext } from "./kit"

/** Data grid (editable for contributors with Manage rows), record card, filtered list and card view. */

function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value)
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t) }, [value, ms])
  return v
}

export function cellText(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "boolean") return value ? "Yes" : "No"
  if (Array.isArray(value)) return value.map(cellText).join(", ")
  if (typeof value === "object") { const v = value as Record<string, unknown>; return String(v.label ?? v.name ?? v.display_name ?? v.email ?? v.value ?? "") }
  return String(value)
}

/* ── Data grid ───────────────────────────────────────────────────────── */

/** Text colour per tone (tone_rules on a non-badge format). */
export const TONE_TEXT: Record<string, string> = { neutral: "text-fg-muted", info: "text-info", success: "text-success", warning: "text-warning", danger: "text-danger font-medium", accent: "text-[color:var(--app-accent-text,var(--theme-primary-text))]" }

/** Format icon (the value names an icon: lucide, or Material with icon_set "material") and color (a #rrggbb swatch). */
export function IconOrColorValue({ raw, format, label }: { raw: unknown; format: { format?: string; icon_set?: "lucide" | "material" }; label: string }) {
  const text = cellText(raw).trim()
  if (!text) return <span className="text-fg-subtle">—</span>
  if (format.format === "color") {
    const hex = /^#[0-9a-fA-F]{6}$/.test(text) ? text : /^#[0-9a-fA-F]{3}$/.test(text) ? `#${[...text.slice(1)].map((c) => c + c).join("")}` : null
    return hex ? <span className="inline-flex items-center gap-1.5" data-color-swatch={hex}><span className="size-4 shrink-0 rounded-full border border-border" style={{ background: hex }} aria-hidden /><span className="num text-xs">{hex.toUpperCase()}</span></span> : <span>{text}</span>
  }
  return <span className="inline-flex items-center gap-1.5" data-icon-value={text}><AppIconGlyph name={text} set={format.icon_set ?? null} className="size-4 shrink-0" /><span className="sr-only">{label}: </span><span className="truncate text-xs text-fg-muted">{text.replace(/^material:/, "").replace(/_/g, " ")}</span></span>
}

/** A grid cell / record field as shown: through its column format (lib/apps/field-format.ts), else as written. */
export function FormattedValue({ column, raw, format, label, row }: { column: { key: string; currency?: string | null; type?: string }; raw: unknown; format: ColumnFormat | undefined; label: string; /** The whole row / record (formats that read another field: time_zone_field). */ row?: Record<string, unknown> | null }) {
  if (format?.format === "qr" && cellText(raw)) return <QrValue text={cellText(raw)} label={label} size={32} />
  if (format?.format === "icon" || format?.format === "color") return <IconOrColorValue raw={raw} format={format} label={label} />
  if (format?.format === "links" || format?.format === "gallery") return <LinkChips items={linkItems(raw)} />
  // Reference columns of ISO times show as a date and time unless a format says otherwise.
  const f = formatColumnValue(column.key, raw, format ?? (column.type === "datetime" ? { format: "datetime" } : undefined), column, row)
  if (!f) { const text = cellText(raw); return <span title={text.length > 40 ? text : undefined}>{text}</span> }
  let main: React.ReactNode
  if (f.empty) main = <span className="text-fg-subtle" data-empty-text>{f.value}</span>
  else if (f.progress !== undefined) main = <span className="flex items-center gap-1.5" data-grid-progress><ProgressBar value={f.progress * 100} size="sm" label={label} className="min-w-12 flex-1" /><span className="num shrink-0">{f.value}</span></span>
  else if (f.tone) main = <span className={cn("inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium", TONE[f.tone])} data-badge-tone={f.tone} title={f.value}>{f.icon && <AppIconGlyph name={f.icon} className="size-3 shrink-0" />}<span className="truncate">{f.value.replace(/_/g, " ")}</span></span>
  else if (f.title) main = <Tooltip content={f.title}><time className="whitespace-nowrap" dateTime={timeOf(raw)?.toISOString()}>{f.value}</time></Tooltip>
  else main = <span title={f.value.length > 40 ? f.value : undefined}>{f.value}</span>
  if (f.tone_text) main = <span className={TONE_TEXT[f.tone_text]} data-tone-text={f.tone_text}>{main}</span>
  if (!f.secondary && !f.avatar) return <>{main}</>
  return (
    <span className="flex min-w-0 items-center gap-2" data-two-line={f.secondary ? "" : undefined}>
      {f.avatar && (
        <span className="inline-flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-subtle text-2xs font-semibold text-fg-muted" aria-hidden data-cell-avatar>
          {/* eslint-disable-next-line @next/next/no-img-element -- an https image from the row (never inlined) */}
          {f.avatar.url ? <img src={f.avatar.url} alt="" className="size-full object-cover" loading="lazy" referrerPolicy="no-referrer" /> : f.avatar.initials}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate">{main}</span>
        {f.secondary && <span className="block truncate text-xs text-fg-muted" title={f.secondary} data-cell-secondary>{f.secondary}</span>}
      </span>
    </span>
  )
}

/** Every field of a reference row (the grid's "row detail" drawer). */
function RowDetail({ row, columns, formats, title, onClose }: { row: { id: string; data: Record<string, unknown> } | null; columns: ReadonlyArray<{ key: string; label: string; type: string }>; formats: Record<string, ColumnFormat>; title: string; onClose: () => void }) {
  const keys = row ? [...columns.map((c) => c.key), ...Object.keys(row.data).filter((k) => !columns.some((c) => c.key === k))] : []
  return (
    <Sheet open={!!row} onOpenChange={(o) => { if (!o) onClose() }}>
      {row && (
        <SheetContent title={title} description={`Record ${row.id}`}>
          <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-2 overflow-y-auto px-6 pb-6 text-sm" data-grid-row-detail>
            {keys.map((k) => {
              const col = columns.find((c) => c.key === k) ?? { key: k, label: k.replace(/^_/, ""), type: "text" }
              const v = row.data[k]
              const nested = v !== null && typeof v === "object" && !Array.isArray(v)
              return (
                <div key={k} className="contents">
                  <dt className="text-fg-muted">{col.label}</dt>
                  <dd className="min-w-0 break-words text-fg">{nested ? <pre className="max-h-48 overflow-auto rounded bg-subtle p-1.5 text-2xs">{JSON.stringify(v, null, 2)}</pre> : cellText(v) || hasFieldExtras(formats[k]) ? <FormattedValue column={col} raw={v} format={formats[k]} label={col.label} row={row.data} /> : <span className="text-fg-subtle">—</span>}</dd>
                </div>
              )
            })}
          </dl>
        </SheetContent>
      )}
    </Sheet>
  )
}

export function DataGridWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const formats = (widget.config as WidgetConfig<"data_grid">).formats ?? {}
  const [q, setQ] = useState("")
  const [page, setPage] = useState(0)
  // The viewer's sort (header click), columns and filters — the state a saved view captures (lib/apps/grid-views.ts).
  const [order, setOrder] = useState<{ sort: string | null; dir: "asc" | "desc" }>({ sort: null, dir: "asc" })
  const [cols, setCols] = useState<string[] | null>(null)
  const [eq, setEq] = useState<Array<{ column: string; value: string }>>([])
  const search = useDebounced(q)
  // Reference grids paging on the server: the cursor of each page reached (page 0 has none).
  const [cursors, setCursors] = useState<Array<string | null>>([null])
  const [detail, setDetail] = useState<{ id: string; data: Record<string, unknown> } | null>(null)
  const cursor = cursors[page] ?? null
  const query = useWidgetData(widget, context, { ...(search ? { q: search } : {}), page, ...(cursor ? { cursor } : {}), ...stateParams({ ...order, search, columns: cols, filters: eq }) })
  // New filters / search / sort start over at the first page (cursors belong to one query; adjusted while rendering).
  const queryKey = JSON.stringify([context.filters, search, order.sort, order.dir])
  const [lastKey, setLastKey] = useState(queryKey)
  if (queryKey !== lastKey) { setLastKey(queryKey); setCursors([null]); setPage(0) }
  const refresh = useRefreshWidgets(context.app)
  const rowClick = useClickThrough(context, null, "row_click", widget.id)
  const [editing, setEditing] = useState<{ row: string; key: string; value: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [bulkBusy, setBulkBusy] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const runtime = useAppRuntime()
  const data = query.data as DataOf<"data_grid"> | undefined
  const groups = useMemo(() => {
    if (!data || data.type !== "data_grid" || !data.group_by) return null
    const out = new Map<string, typeof data.rows>()
    for (const r of data.rows) { const k = cellText(r.data[data.group_by]) || "(blank)"; out.set(k, [...(out.get(k) ?? []), r]) }
    return [...out.entries()]
  }, [data])
  if (query.isPending) return <WidgetSkeleton type="list" />
  if (query.error) return <WidgetError error={query.error} retry={() => void query.refetch()} />
  if (!data || data.type !== "data_grid") return <Empty text={(query.data as { reason?: string })?.reason ?? "No data."} />
  const save = async () => {
    if (!editing) return
    const col = data.columns.find((c) => c.key === editing.key)
    const value = col?.type === "number" ? (editing.value === "" ? null : Number(editing.value)) : col?.type === "boolean" ? editing.value === "true" : editing.value
    setSaving(true); setError(null)
    const r = await updateGridRow({ app: context.app, page: context.page, widget_id: widget.id, row_id: editing.row, cells: { [editing.key]: value }, ...(context.previewArgs ?? {}) })
    setSaving(false)
    if (!r.ok) { setError(r.error); return }
    setEditing(null)
    await refresh()
  }
  const pages = Math.max(1, Math.ceil(data.total / data.page_size))
  const cursorPaging = data.paging === "cursor"
  const nextPage = () => {
    if (cursorPaging) setCursors((c) => { const n = c.slice(0, page + 1); n[page + 1] = data.next_cursor ?? null; return n })
    setPage(page + 1)
  }
  const hasNext = cursorPaging ? !!data.has_more : page + 1 < pages
  const first = data.rows.length ? page * data.page_size + 1 : 0
  const last = page * data.page_size + data.rows.length
  // Bulk selection (this page's rows): delete, and the grid's row actions (rules run once per row).
  const allRowActions = runtime ? (data.row_actions ?? []) : []
  // Inline actions: a button on every row (show_if per row); the rest act on the selected rows.
  const inlineActions = allRowActions.map((a, i) => ({ a, i })).filter(({ a }) => a.inline)
  // Per-row ⋮ menu: every inline action (row_actions_display "menu") or those marked menu.
  const menuDisplay = (widget.config as WidgetConfig<"data_grid">).row_actions_display === "menu"
  const inMenu = (a: object) => menuDisplay || !!(a as { menu?: boolean }).menu
  const rowActions = allRowActions.map((a, i) => ({ ...a, i })).filter((a) => !a.inline)
  const selectable = !!data.can_delete || rowActions.length > 0
  const pageIds = data.rows.map((r) => r.id)
  const chosen = pageIds.filter((id) => selected.has(id))
  const allChosen = pageIds.length > 0 && chosen.length === pageIds.length
  const rowRecord = (r: (typeof data.rows)[number]) => ({ id: r.id, ...Object.fromEntries(Object.entries(r.data).map(([k, v]) => [k, cellText(v)])) })
  // F6: the row, plus the clicked column and its cell (keyboard: the whole row).
  const raiseRow = (r: (typeof data.rows)[number], column: string | null) => {
    const rec: Record<string, string> = rowRecord(r)
    rowClick?.(r.id, rec, { label: rec[data.columns[0]?.key ?? "id"] ?? r.id, column, cell: column ? rec[column] ?? null : null })
    if (data.row_detail) setDetail(r)
  }
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const deleteChosen = async () => {
    setBulkBusy(true); setError(null)
    const r = await deleteGridRows({ app: context.app, page: context.page, widget_id: widget.id, row_ids: chosen, ...(context.previewArgs ?? {}) })
    setBulkBusy(false); setConfirmDelete(false)
    if (!r.ok) { setError(r.error); return }
    setSelected(new Set())
    setNotice(`${formatCount(chosen.length)} ${chosen.length === 1 ? "row" : "rows"} deleted`)
    await refresh()
  }
  // show_if / disable_if over the row (inline actions) and the page's values (var.x, filter.x); the selected-rows bar has no row.
  const holds = (g: unknown, row: Record<string, unknown> | null) => {
    const group = g as { conditions?: unknown[] } | null | undefined
    if (!runtime || !group?.conditions?.length) return null
    return conditionsMet(group as never, { ...runtime.scope, event: row ? { row } : {} })
  }
  const rowShows = (a: { show_if?: unknown }, r: (typeof data.rows)[number]) => holds(a.show_if, { id: r.id, ...r.data }) ?? true
  const rowDisabled = (a: { disable_if?: unknown }, r: (typeof data.rows)[number] | null) => holds(a.disable_if, r ? { id: r.id, ...r.data } : null) ?? false
  const runOneRow = async (index: number, label: string, r: (typeof data.rows)[number]) => {
    if (!runtime) return
    setBulkBusy(true); setError(null)
    try { for (const e of rowActionEvents(widget.id, index, label, [rowRecord(r)])) await runtime.raise(e) } catch (e) { setError(e instanceof Error ? e.message : "The action didn’t finish") }
    setBulkBusy(false)
    await refresh()
  }
  // Export every row the grid shows (search, filters, sort, columns) — built and audited on the server.
  const exportRows = async (format: "csv" | "xlsx") => {
    setExporting(true); setError(null)
    const r = await exportGridRows({ app: context.app, page: context.page, widget_id: widget.id, filters: context.filters as Record<string, unknown>, params: { ...(q ? { q } : {}), ...(order.sort ? { sort: order.sort, dir: order.dir } : {}), ...(cols ? { cols } : {}), ...(eq.length ? { eq } : {}) }, format, ...(context.previewArgs ?? {}) })
    setExporting(false)
    if (!r.ok) { setError(r.error); return }
    const bytes = Uint8Array.from(atob(r.data.base64), (ch) => ch.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: r.data.mime }))
    const a = document.createElement("a"); a.href = url; a.download = r.data.filename; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    setNotice(`${formatCount(r.data.rows)} rows exported${r.data.truncated ? " (the export limit was reached)" : ""}`)
  }
  const runRowAction = async (index: number, label: string) => {
    if (!runtime) return
    const rows = data.rows.filter((r) => selected.has(r.id) && rowShows(allRowActions[index] ?? {}, r)).map(rowRecord)
    setBulkBusy(true); setError(null)
    // bulk "once": one event (one run) with every selected row; otherwise one per row.
    const events = (allRowActions[index] as { bulk?: string } | undefined)?.bulk === "once" ? (rows.length ? [rowActionOnceEvent(widget.id, index, label, rows)] : []) : rowActionEvents(widget.id, index, label, rows)
    try { for (const e of events) await runtime.raise(e) } catch (e) { setError(e instanceof Error ? e.message : "The action didn’t finish") }
    setBulkBusy(false)
    setNotice(`${label}: ${formatCount(rows.length)} ${rows.length === 1 ? "row" : "rows"}`)
    await refresh()
  }
  const row = (r: (typeof data.rows)[number]) => (
    <tr key={r.id} className={cn("border-b border-border-subtle transition-colors", data.zebra && "even:bg-subtle/40", data.source === "reference" && "hover:bg-subtle", (rowClick || data.row_detail) && !data.editable && "cursor-pointer hover:bg-subtle focus-visible:outline-2 focus-visible:outline-[var(--theme-primary)]", selected.has(r.id) && "bg-primary-wash", isPending(r) && PENDING_CLASS)} data-grid-row={r.id} data-selected={selected.has(r.id) || undefined} data-pending={isPending(r) || undefined} aria-busy={isPending(r) || undefined}
      {...((rowClick || data.row_detail) && !data.editable && !editing ? clickKeys(() => raiseRow(r, null)) : {})}
      onClick={(rowClick || data.row_detail) && !editing ? (e) => { if ((e.target as HTMLElement).closest("button, input, select, a, label")) return; raiseRow(r, (e.target as HTMLElement).closest("td")?.getAttribute("data-col") ?? null) } : undefined}>
      {selectable && <td className="w-8 px-2 py-1"><Checkbox checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Select row ${cellText(r.data[data.columns[0]?.key ?? ""]) || r.id}`} data-grid-select={r.id} /></td>}
      {data.columns.map((c) => {
        const isEditing = editing?.row === r.id && editing.key === c.key
        return (
          <td key={c.key} data-col={c.key} style={c.width ? { width: c.width, maxWidth: c.width } : undefined} className={cn("max-w-64 px-2 text-fg", data.source === "reference" ? "py-1.5" : "py-1", (c.type === "number" || c.type === "currency") && "num text-right", formats[c.key]?.format === "progress" && "min-w-32 text-left")}>
            {isEditing ? (
              c.options?.length || c.type === "boolean" ? (
                <select autoFocus className="w-full rounded border border-border bg-panel px-1 text-sm" value={editing.value} disabled={saving}
                  onChange={(e) => setEditing({ ...editing, value: e.target.value })} onBlur={() => void save()} onKeyDown={(e) => { if (e.key === "Escape") setEditing(null) }} aria-label={c.label}>
                  {(c.type === "boolean" ? ["true", "false"] : ["", ...(c.options ?? [])]).map((o) => <option key={o} value={o}>{c.type === "boolean" ? (o === "true" ? "Yes" : "No") : o || "—"}</option>)}
                </select>
              ) : (
                <input autoFocus type={c.type === "number" ? "number" : c.type === "date" ? "date" : "text"} className="w-full rounded border border-border bg-panel px-1 text-sm" value={editing.value} disabled={saving}
                  onChange={(e) => setEditing({ ...editing, value: e.target.value })} aria-label={c.label}
                  onKeyDown={(e) => { if (e.key === "Enter") void save(); if (e.key === "Escape") setEditing(null) }} onBlur={() => void save()} />
              )
            ) : data.editable && !["file", "lookup"].includes(c.type) ? (
              <button type="button" className="block w-full truncate rounded px-0.5 text-left hover:bg-subtle focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]" aria-label={`Edit ${c.label}: ${cellText(r.data[c.key]) || "empty"}`}
                onClick={() => setEditing({ row: r.id, key: c.key, value: c.type === "boolean" ? String(!!r.data[c.key]) : cellText(r.data[c.key]) })} data-grid-cell={`${r.id}:${c.key}`}>
                {cellText(r.data[c.key]) || hasFieldExtras(formats[c.key]) ? <FormattedValue column={c} raw={r.data[c.key]} format={formats[c.key]} label={c.label} row={r.data} /> : <span className="text-fg-subtle">—</span>}
              </button>
            ) : <span className="block truncate"><FormattedValue column={c} raw={r.data[c.key]} format={formats[c.key]} label={c.label} row={r.data} /></span>}
          </td>
        )
      })}
      {inlineActions.length > 0 && (
        <td className="whitespace-nowrap px-2 py-1 text-right" data-grid-row-actions={r.id}>
          <span className="inline-flex gap-1">
            {inlineActions.filter(({ a }) => rowShows(a, r) && !inMenu(a)).map(({ a, i }) => {
              const Icon = a.icon ? appIcon(a.icon) : null
              return <Button key={i} size="sm" variant={a.style === "primary" ? "primary" : a.style === "danger" ? "danger-ghost" : a.style === "outline" ? "secondary" : "ghost"} disabled={bulkBusy || rowDisabled(a as { disable_if?: unknown }, r)} leadingIcon={Icon ? <Icon /> : undefined} onClick={() => void runOneRow(i, a.label, r)} data-grid-inline-action={i}>{a.label}</Button>
            })}
            {(() => {
              const items = inlineActions.filter(({ a }) => rowShows(a, r) && inMenu(a))
              if (!items.length) return null
              return (
                <Popover width={200} aria-label={`Actions for row ${r.id}`} trigger={(t) => <IconButton {...t} size="sm" label="More actions" icon={<EllipsisVertical />} data-grid-row-menu={r.id} />}>
                  {(close: () => void) => (
                    <ul className="space-y-0.5" role="menu">
                      {items.map(({ a, i }) => {
                        const Icon = a.icon ? appIcon(a.icon) : null
                        return <li key={i} role="none"><button type="button" role="menuitem" disabled={bulkBusy || rowDisabled(a as { disable_if?: unknown }, r)} onClick={() => { close(); void runOneRow(i, a.label, r) }} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui hover:bg-subtle disabled:opacity-50", a.style === "danger" ? "text-danger" : "text-fg")} data-grid-menu-action={i}>{Icon && <Icon className="size-4" aria-hidden />}{a.label}</button></li>
                      })}
                    </ul>
                  )}
                </Popover>
              )
            })()}
          </span>
        </td>
      )}
    </tr>
  )
  return (
    <div className="flex h-full min-h-0 flex-col gap-1.5" data-widget-data-grid data-editable={data.editable || undefined}>
      <div className="flex items-center gap-2">
        <SearchInput value={q} onValueChange={(v) => { setQ(v); setPage(0) }} placeholder={`Search ${data.table.name}…`} size="sm" aria-label={`Search ${data.table.name}`} className="max-w-xs" />
        {data.editable && <span className="text-2xs text-fg-muted">Click a cell to edit</span>}
        {data.personal_views && <GridViews widget={widget} context={context} columns={data.grid_columns} state={{ ...order, sort: order.sort, search: q, columns: cols, filters: eq }}
          apply={(v) => { setOrder({ sort: v.sort ?? null, dir: v.dir ?? "asc" }); setQ(v.search ?? ""); setCols(v.columns?.length ? v.columns : null); setEq(v.filters ?? []); setPage(0) }} />}
        {!data.source && <Link href={`/data/${data.table.id}`} target={context.embed ? "_blank" : undefined} className="ml-auto inline-flex items-center gap-1 text-xs text-primary-text hover:underline">Open table <ExternalLink className="size-3" aria-hidden /></Link>}
        {data.note && <span className="ml-auto text-2xs text-warning" role="status">{data.note}</span>}
        {(data as { export?: boolean }).export && (
          <Popover width={180} aria-label="Export rows" trigger={(t) => <Button {...t} size="sm" variant="ghost" className={data.note ? "" : "ml-auto"} disabled={exporting} leadingIcon={<Download />} data-grid-export>{exporting ? "Exporting…" : "Export"}</Button>}>
            {(close: () => void) => (
              <ul className="space-y-0.5" role="menu">
                {(["csv", "xlsx"] as const).map((f) => <li key={f} role="none"><button type="button" role="menuitem" className="w-full rounded-md px-2 py-1.5 text-left text-ui text-fg hover:bg-subtle" onClick={() => { close(); void exportRows(f) }} data-grid-export-format={f}>{f === "csv" ? "CSV (all rows)" : "Excel (all rows)"}</button></li>)}
              </ul>
            )}
          </Popover>
        )}
      </div>
      {selectable && chosen.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-border bg-primary-wash px-2 py-1" data-grid-bulk-bar>
          <span className="num mr-1 text-xs font-medium text-primary-text">{formatCount(chosen.length)} selected</span>
          {rowActions.filter((a) => holds(a.show_if, null) ?? true).map((a) => <Button key={a.i} size="sm" variant="secondary" disabled={bulkBusy || rowDisabled(a as { disable_if?: unknown }, null)} onClick={() => void runRowAction(a.i, a.label)} data-grid-row-action={a.i}>{a.label}</Button>)}
          {data.can_delete && <Button size="sm" variant="danger-ghost" disabled={bulkBusy} onClick={() => setConfirmDelete(true)} data-grid-bulk-delete>Delete</Button>}
          <Button size="sm" variant="ghost" className="ml-auto" disabled={bulkBusy} onClick={() => setSelected(new Set())}>Clear</Button>
        </div>
      )}
      {notice && !chosen.length && <p role="status" className="text-xs text-fg-muted">{notice}</p>}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      {!data.rows.length ? <WidgetEmpty empty={(widget.config as WidgetConfig<"data_grid">).empty} filtered={!!search || filtersActive(context.filters)} context={context} widgetId={widget.id} fallback={search ? "No rows match your search." : data.source === "reference" ? (Object.values(context.filters).some(Boolean) ? "Nothing matches these filters." : "Nothing here yet.") : `No rows in ${data.table.name} yet.`} icon={data.source === "reference" ? <Search /> : undefined} /> : (
        <div className="min-h-0 flex-1 overflow-auto scrollbar-thin">
          <table className="w-full text-sm">
            <caption className="sr-only">{data.table.name}</caption>
            <thead className="sticky top-0 z-[1] bg-panel"><tr>{selectable && <th scope="col" className="w-8 border-b border-border px-2 py-1.5"><Checkbox checked={allChosen} ref={(el) => { if (el) el.indeterminate = chosen.length > 0 && !allChosen }} onChange={() => setSelected(allChosen ? new Set() : new Set(pageIds))} aria-label={allChosen ? "Clear the selection" : "Select every row on this page"} data-grid-select-all /></th>}{data.columns.map((c) => {
              const dir = data.sort === c.key ? data.dir : null
              return (
                <th key={c.key} scope="col" style={c.width ? { width: c.width } : undefined} aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"} className={cn("whitespace-nowrap border-b border-border px-1 py-1 text-left text-xs font-medium text-fg-muted", (c.type === "number" || c.type === "currency") && "text-right")}>
                  <button type="button" className="inline-flex items-center gap-1 rounded px-1 py-0.5 hover:bg-subtle hover:text-fg focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]" data-grid-sort={c.key}
                    onClick={() => { setOrder(nextSort({ sort: data.sort ?? null, dir: data.dir ?? "asc" }, c.key)); setPage(0) }} title={`Sort by ${c.label}`}>
                    {c.label}{dir === "asc" ? <ArrowUp className="size-3" aria-hidden /> : dir === "desc" ? <ArrowDown className="size-3" aria-hidden /> : null}
                  </button>
                </th>
              )
            })}{inlineActions.length > 0 && <th scope="col" className="border-b border-border px-2 py-1.5"><span className="sr-only">Actions</span></th>}</tr></thead>
            <tbody>
              {groups ? groups.map(([g, rows]) => (
                <GroupRows key={g} label={g} count={rows.length} span={data.columns.length + (selectable ? 1 : 0) + (inlineActions.length > 0 ? 1 : 0)} collapsed={collapsed.has(g)}
                  onToggle={() => setCollapsed((s) => { const n = new Set(s); if (n.has(g)) n.delete(g); else n.add(g); return n })}>
                  {rows.map(row)}
                </GroupRows>
              )) : data.rows.map(row)}
            </tbody>
          </table>
        </div>
      )}
      <div className="flex items-center justify-between text-xs text-fg-muted">
        <span className="num" data-grid-count>{data.source === "reference"
          ? (cursorPaging ? `${formatCount(first)}–${formatCount(last)}` : `${formatCount(first)}–${formatCount(last)} of ${formatCount(data.total)}`)
          : `${formatCount(data.total)} rows${data.truncated ? " (searching the newest)" : ""}`}{query.isFetching ? " · updating…" : ""}</span>
        {(pages > 1 || (cursorPaging && (page > 0 || hasNext))) && (
          <span className="flex items-center gap-1">
            <Button size="sm" variant="ghost" disabled={page === 0} onClick={() => setPage(page - 1)} data-grid-prev>Previous</Button>
            <span className="num">{cursorPaging ? `Page ${page + 1}` : `${page + 1} / ${pages}`}</span>
            <Button size="sm" variant="ghost" disabled={!hasNext} onClick={nextPage} data-grid-next>Next</Button>
          </span>
        )}
      </div>
      <ConfirmDialog open={confirmDelete} onOpenChange={setConfirmDelete} destructive busy={bulkBusy}
        title={`Delete ${formatCount(chosen.length)} ${chosen.length === 1 ? "row" : "rows"}?`}
        description={`The selected rows are deleted from ${data.table.name} for everyone.`}
        confirmLabel="Delete rows" onConfirm={deleteChosen} />
      {data.row_detail && <RowDetail row={detail} columns={data.grid_columns.length ? data.grid_columns : data.columns} formats={formats} title={cellText(detail?.data[data.columns[0]?.key ?? ""]) || data.table.name} onClose={() => setDetail(null)} />}
    </div>
  )
}

type ViewPatch = { sort?: string | null; dir?: "asc" | "desc"; search?: string | null; columns?: string[] | null; filters?: Array<{ column: string; value: string }> }

/** A grid's personal saved views: pick one, save the current sort / search / columns / filters under a name, delete. */
function GridViews({ widget, context, columns, state, apply }: { widget: AppWidget; context: WidgetContext; columns: ReadonlyArray<{ key: string; label: string }>; state: GridState; apply: (v: ViewPatch) => void }) {
  const ref = { app: context.app, page: context.page, widget_id: widget.id, ...(context.previewArgs ?? {}) }
  const key = ["apps", "gridViews", context.app, context.page, widget.id]
  const client = useQueryClient()
  const views = useQuery({ queryKey: key, queryFn: async () => unwrapAction(await listGridViews(ref)).views, staleTime: 60_000, retry: false })
  const [active, setActive] = useState("")
  const [name, setName] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const list = views.data ?? []
  const shown = state.columns ?? columns.map((c) => c.key)
  const done = (r: { ok: true; data: { views: GridView[] } } | { ok: false; error: string }) => { setBusy(false); if (!r.ok) { setError(r.error); return false } setError(null); client.setQueryData(key, r.data.views); return true }
  const save = async () => {
    const label = name.trim() || list.find((v) => v.id === active)?.name || ""
    if (!label) { setError("Name the view"); return }
    setBusy(true)
    const id = list.find((v) => v.name.toLowerCase() === label.toLowerCase())?.id ?? `v-${Date.now().toString(36)}`
    const view: GridView = { id, name: label, ...(state.sort ? { sort: state.sort, dir: state.dir } : {}), ...(state.search.trim() ? { search: state.search.trim() } : {}), ...(state.columns?.length ? { columns: state.columns } : {}), ...(state.filters.length ? { filters: state.filters } : {}) }
    if (done(await saveGridView({ ...ref, view }))) { setActive(id); setName("") }
  }
  const remove = async () => { if (!active) return; setBusy(true); if (done(await deleteGridView({ ...ref, id: active }))) { setActive(""); apply({}) } }
  return (
    <div className="flex items-center gap-1" data-grid-views>
      <Select size="sm" aria-label="Saved view" className="w-40" value={active}
        onChange={(e) => { const v = list.find((x) => x.id === e.target.value); setActive(e.target.value); apply(v ?? {}) }}
        options={[{ value: "", label: "All rows" }, ...list.map((v) => ({ value: v.id, label: v.name }))]} />
      <Popover width={300} aria-label="Customize the view" trigger={(p) => <Button {...p} size="sm" variant="ghost" leadingIcon={<SlidersHorizontal />} data-grid-view-open>View</Button>}>
        <div className="space-y-2 p-2 text-sm" data-grid-view-editor>
          <fieldset className="space-y-1"><legend className="text-xs font-medium text-fg">Columns</legend>
            {columns.map((c) => <label key={c.key} className="flex items-center gap-2"><Checkbox checked={shown.includes(c.key)} onChange={() => { const next = shown.includes(c.key) ? shown.filter((k) => k !== c.key) : columns.map((x) => x.key).filter((k) => k === c.key || shown.includes(k)); apply({ ...state, columns: next.length && next.length < columns.length ? next : null }) }} />{c.label}</label>)}
          </fieldset>
          <fieldset className="space-y-1"><legend className="text-xs font-medium text-fg">Only rows where</legend>
            {state.filters.map((f, i) => (
              <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-1">
                <Select size="sm" aria-label="Column" value={f.column} options={columns.map((c) => ({ value: c.key, label: c.label }))} onChange={(e) => apply({ ...state, filters: state.filters.map((x, j) => (j === i ? { ...x, column: e.target.value } : x)) })} />
                <Input size="sm" aria-label="Equals" value={f.value} onChange={(e) => apply({ ...state, filters: state.filters.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })} />
                <IconButtonLite label="Remove the condition" onClick={() => apply({ ...state, filters: state.filters.filter((_, j) => j !== i) })} />
              </div>
            ))}
            {state.filters.length < MAX_VIEW_FILTERS && columns.length > 0 && <Button size="sm" variant="ghost" onClick={() => apply({ ...state, filters: [...state.filters, { column: columns[0].key, value: "" }] })}>Add a condition</Button>}
          </fieldset>
          <div className="flex items-center gap-1 border-t border-border-subtle pt-2">
            <Input size="sm" aria-label="View name" placeholder={list.find((v) => v.id === active)?.name ?? "View name"} value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
            <Button size="sm" variant="secondary" loading={busy} onClick={() => void save()} data-grid-view-save>Save view</Button>
          </div>
          {active && <Button size="sm" variant="danger-ghost" leadingIcon={<Trash2 />} disabled={busy} onClick={() => void remove()}>Delete this view</Button>}
          {error && <p role="alert" className="text-xs text-danger">{error}</p>}
          <p className="text-2xs text-fg-muted">Views are yours: nobody else sees them.</p>
        </div>
      </Popover>
    </div>
  )
}

function IconButtonLite({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type="button" aria-label={label} title={label} onClick={onClick} className="inline-flex size-7 items-center justify-center rounded text-fg-muted hover:bg-subtle hover:text-fg"><Trash2 className="size-3.5" aria-hidden /></button>
}

function GroupRows({ label, count, span, collapsed, onToggle, children }: { label: string; count: number; span: number; collapsed: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <>
      <tr className="bg-subtle">
        <td colSpan={span} className="px-2 py-1">
          <button type="button" className="inline-flex items-center gap-1 text-xs font-medium text-fg" aria-expanded={!collapsed} onClick={onToggle}>
            {collapsed ? <ChevronRight className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}{label} <span className="num text-fg-muted">({count})</span>
          </button>
        </td>
      </tr>
      {!collapsed && children}
    </>
  )
}

/* ── Record card ─────────────────────────────────────────────────────── */

export function RecordCardWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const formats = (widget.config as WidgetConfig<"record_card">).formats ?? {}
  const query = useWidgetData(widget, context)
  if (query.isPending) return <WidgetSkeleton type="list" />
  if (query.error) return <WidgetError error={query.error} retry={() => void query.refetch()} />
  const d = query.data as DataOf<"record_card">
  if (d.type !== "record_card") return <Empty text={(query.data as { reason?: string }).reason ?? "No data."} />
  if (!d.row) return <Empty text="Choose a record (a fixed row id, or a page filter that holds one)." />
  return (
    <div className="space-y-3">
    <dl className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 gap-y-1.5 text-sm" data-widget-record>
      {d.columns.map((c) => <div key={c.key} className="contents"><dt className="text-fg-muted">{c.label}</dt><dd className="min-w-0 break-words text-fg">{cellText(d.row!.data[c.key]) || hasFieldExtras(formats[c.key]) ? <FormattedValue column={c} raw={d.row!.data[c.key]} format={formats[c.key]} label={c.label} row={d.row!.data} /> : "—"}</dd></div>)}
    </dl>
    {d.history && (
      <section className="space-y-1.5 border-t border-border-subtle pt-2" aria-label="Change history" data-record-history>
        <h4 className="text-xs font-semibold text-fg">Change history</h4>
        <RowChangeList changes={d.history} />
      </section>
    )}
    </div>
  )
}

/* ── Filtered list ───────────────────────────────────────────────────── */

export function FilteredListWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as WidgetConfig<"filtered_list">
  const [q, setQ] = useState("")
  const search = useDebounced(q)
  const query = useWidgetData(widget, context, search ? { q: search } : {})
  const click = useClickThrough(context, c.click, "row_click", widget.id)
  if (query.isPending) return <WidgetSkeleton type="list" />
  if (query.error) return <WidgetError error={query.error} retry={() => void query.refetch()} />
  const d = query.data as DataOf<"filtered_list">
  if (d.type !== "filtered_list") return <Empty text={(query.data as { reason?: string }).reason ?? "No data."} />
  return (
    <div className="flex h-full min-h-0 flex-col gap-1.5" data-widget-filtered-list>
      {c.show_search && <SearchInput value={q} onValueChange={setQ} placeholder="Search…" size="sm" aria-label={`Search ${d.table.name}`} />}
      {!d.items.length ? <WidgetEmpty empty={c.empty} filtered={!!search || filtersActive(context.filters)} context={context} widgetId={widget.id} fallback="Nothing matches." /> : (
        <ul className="min-h-0 flex-1 divide-y divide-border-subtle overflow-y-auto scrollbar-thin">
          {d.items.map((i) => {
            const active = i.value ? isActive(context, c.click, i.value) : false
            const body = <><span className="block truncate text-sm font-medium text-fg">{i.title}</span>{i.subtitle && <span className="block truncate text-xs text-fg-muted">{i.subtitle}</span>}</>
            return (
              <li key={i.id} className={cn(isPending(i) && PENDING_CLASS)} data-pending={isPending(i) || undefined} aria-busy={isPending(i) || undefined}>
                {click && (i.value || !c.click) ? <button type="button" onClick={() => click(i.value ?? i.id, { ...(i.row ? Object.fromEntries(Object.entries(i.row).map(([k, v]) => [k, cellText(v)])) : {}), id: String(i.id), title: i.title, ...(i.subtitle ? { subtitle: i.subtitle } : {}), ...(i.value ? { value: i.value } : {}) }, { label: i.title })} aria-pressed={active} className={cn("block w-full px-1 py-1.5 text-left hover:bg-subtle", active && "bg-primary-wash")} data-click-value={i.value ?? i.id}>{body}</button> : <div className="px-1 py-1.5">{body}</div>}
              </li>
            )
          })}
        </ul>
      )}
      <p className="text-2xs text-fg-subtle">{formatCount(d.items.length)} of {formatCount(d.total)}</p>
    </div>
  )
}

/** A row / card / item shown before the server confirmed it (lib/apps/optimistic.ts): faded, with a slow pulse. */
export const PENDING_CLASS = "opacity-60 motion-safe:animate-pulse"

/* ── Card view ───────────────────────────────────────────────────────── */

/** Two initials for a record without a picture ("Wheel-throwing for beginners" → "WF"). */
export function initialsOf(text: string): string {
  const all = String(text ?? "").replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/[\s-]+/).filter(Boolean)
  // Letters first (a trailing "101" or "2" makes a poor initial); numbers only when there is nothing else.
  const letters = all.filter((w) => /^\p{L}/u.test(w) && w.length > 1)
  const words = letters.length ? letters : all
  const pick = words.length >= 2 ? [words[0], words[words.length - 1]] : words.slice(0, 1)
  return pick.map((w) => w[0]).join("").toUpperCase() || "•"
}

const CARD_COLS = { sm: "grid-cols-[repeat(auto-fill,minmax(11rem,1fr))]", md: "grid-cols-[repeat(auto-fill,minmax(15rem,1fr))]", lg: "grid-cols-[repeat(auto-fill,minmax(20rem,1fr))]" } as const
const FIXED_COLS: Record<number, string> = { 1: "grid-cols-1", 2: "grid-cols-1 sm:grid-cols-2", 3: "grid-cols-1 sm:grid-cols-3", 4: "grid-cols-2 sm:grid-cols-4", 5: "grid-cols-2 sm:grid-cols-5", 6: "grid-cols-3 sm:grid-cols-6" }
const GAP = { sm: "gap-1.5", md: "gap-3", lg: "gap-5" } as const
const CAROUSEL_W = { sm: "w-44", md: "w-60", lg: "w-80" } as const
const ACCENT_EDGE: Record<string, string> = { neutral: "border-l-fg-subtle", info: "border-l-info", success: "border-l-success", warning: "border-l-warning", danger: "border-l-danger", accent: "border-l-[var(--app-mark,var(--theme-primary))]" }
const ASPECT: Record<string, string> = { "1:1": "aspect-square", "4:3": "aspect-[4/3]", "16:9": "aspect-video", "3:4": "aspect-[3/4]" }
const CLAMP: Record<number, string> = { 1: "line-clamp-1", 2: "line-clamp-2", 3: "line-clamp-3", 4: "line-clamp-4", 5: "line-clamp-5" }

type CardViewConfig = WidgetConfig<"card_view">
type CardPreset = NonNullable<CardViewConfig["template"]["preset"]>

/** The card arrangement: template.preset, else the older layout / image_style settings (so existing specs look the same). */
export function cardPreset(c: Pick<CardViewConfig, "layout" | "template">): CardPreset {
  if (c.template.preset && c.template.preset !== "standard") return c.template.preset
  if (c.layout === "compact") return "compact_row"
  return "standard"
}

/** The list's classes: grid (auto or fixed columns), list, compact rows or a carousel. */
export function cardListClass(c: Pick<CardViewConfig, "layout" | "card_size" | "columns" | "gap">, preset: CardPreset): string {
  const gap = GAP[c.gap ?? "md"]
  if (c.layout === "carousel") return cn("flex snap-x snap-mandatory pb-1", gap)
  if (preset === "compact_row" || c.layout === "compact") return "flex flex-col divide-y divide-border-subtle"
  if (c.layout === "list" || preset === "avatar_list") return cn("flex flex-col", c.gap ? gap : "gap-2")
  const cols = typeof c.columns === "number" ? FIXED_COLS[c.columns] : CARD_COLS[preset === "tile" || preset === "gallery" ? "sm" : c.card_size]
  return cn("grid auto-rows-max content-start", gap, cols)
}

/** Cards under their group_by value, in the order the groups first appear. */
export function groupCards(cards: Card[]): Array<{ name: string; cards: Card[] }> {
  const map = new Map<string, Card[]>()
  for (const card of cards) { const k = card.group ?? ""; if (!map.has(k)) map.set(k, []); map.get(k)!.push(card) }
  return [...map.entries()].map(([name, list]) => ({ name, cards: list }))
}

/** A card's row actions: buttons, or a ⋮ menu (row_actions_display "menu"). Their clicks never click the card. */
export function CardRowActions({ actions, menu, busy, cardId, onRun }: { actions: ReadonlyArray<{ a: { label: string; icon?: string | null; style?: string | null }; i: number; disabled?: boolean }>; menu: boolean; busy: boolean; cardId: string; onRun: (index: number, label: string) => void }) {
  if (!actions.length) return null
  if (!menu) return <>{actions.map(({ a, i, disabled }) => {
    const Icon = a.icon ? appIcon(a.icon) : null
    return <Button key={`r${i}`} size="sm" variant={a.style === "primary" ? "primary" : a.style === "danger" ? "danger-ghost" : a.style === "outline" ? "secondary" : "ghost"} disabled={busy || disabled} leadingIcon={Icon ? <Icon /> : undefined} onClick={(e) => { e.stopPropagation(); onRun(i, a.label) }} data-card-row-action={i}>{a.label}</Button>
  })}</>
  return (
    <span className="ml-auto" data-card-stop onClick={(e) => e.stopPropagation()}>
      <Popover width={200} aria-label={`Actions for card ${cardId}`} trigger={(t) => <IconButton {...t} size="sm" label="More actions" icon={<EllipsisVertical />} data-card-row-menu={cardId} />}>
        {(close: () => void) => (
          <ul className="space-y-0.5" role="menu">
            {actions.map(({ a, i, disabled }) => {
              const Icon = a.icon ? appIcon(a.icon) : null
              return <li key={i} role="none"><button type="button" role="menuitem" disabled={busy || disabled} onClick={() => { close(); onRun(i, a.label) }} className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-ui hover:bg-subtle disabled:opacity-50", a.style === "danger" ? "text-danger" : "text-fg")} data-card-menu-action={i}>{Icon && <Icon className="size-4" aria-hidden />}{a.label}</button></li>
            })}
          </ul>
        )}
      </Popover>
    </span>
  )
}

/**
 * One card. With `onActivate` the WHOLE card is the click target (mouse
 * anywhere, Enter / Space when focused, a focus ring); buttons, links, menus
 * and inputs inside it keep their own clicks (lib/apps/card-click.ts).
 */
export function CardItem({ card, c, preset, compact, active, onActivate, valueColors, actions, selectable = false, clickValue }: {
  card: Card; c: CardViewConfig; preset: CardPreset; compact: boolean; active: boolean; onActivate: (() => void) | null
  valueColors: Record<string, string>; actions: React.ReactNode; selectable?: boolean; clickValue?: string
}) {
  const t = c.template
  const dense = c.density === "compact"
  const sideImage = preset === "image_left" || preset === "image_right" || preset === "avatar_list" || compact || (preset === "standard" && t.image_style === "avatar")
  const topImage = preset === "image_top" || preset === "tile" || preset === "gallery" || preset === "overlay" || (preset === "standard" && t.image_style === "cover" && !compact)
  const image = card.image ?? card.images?.urls[0] ?? null
  const shape = t.image_shape ?? (sideImage && (preset === "avatar_list" || compact || t.image_style === "avatar") ? "circle" : "rounded")
  const placeholder = t.image_placeholder ?? (sideImage && t.image_style === "avatar" ? "initials" : preset === "avatar_list" ? "initials" : "none")
  const fit = t.image_fit === "contain" ? "object-contain bg-subtle" : "object-cover"
  const coverH = c.card_size === "sm" ? "h-20" : c.card_size === "lg" ? "h-40" : "h-28"
  const topBox = t.image_aspect && t.image_aspect !== "auto" ? ASPECT[t.image_aspect] : preset === "gallery" || preset === "tile" ? "aspect-square" : preset === "overlay" ? "aspect-[4/3]" : coverH
  const sideSize = preset === "image_left" || preset === "image_right" ? (c.card_size === "lg" ? "size-24" : c.card_size === "sm" ? "size-14" : "size-20") : "size-9"
  const radius = shape === "circle" ? "rounded-full" : shape === "square" ? "rounded-none" : "rounded-md"
  const badgeStyle = (text: string, tone: string) => {
    const color = valueColors[text.toLowerCase()]
    return { className: cn("shrink-0 rounded-full px-2 py-0.5 text-2xs font-medium", !color && TONE[tone as keyof typeof TONE]), style: color ? { color, background: `color-mix(in oklab, ${color} 14%, transparent)` } : undefined }
  }
  const sidePic = sideImage ? (image ? (
    // eslint-disable-next-line @next/next/no-img-element -- template image from the record (https only)
    <img src={image} alt="" className={cn("shrink-0", sideSize, radius, fit)} loading="lazy" referrerPolicy="no-referrer" />
  ) : placeholder !== "none" ? (
    <span className={cn("app-avatar inline-flex shrink-0 items-center justify-center text-xs font-semibold", sideSize, radius)} aria-hidden data-card-initials>{placeholder === "icon" ? <AppIconGlyph name="Image" className="size-4" /> : initialsOf(card.title)}</span>
  ) : null) : null
  const extraCount = card.images && card.images.count > 1 ? card.images.count - 1 : 0
  const topPic = topImage && (image || placeholder !== "none") ? (
    <div className={cn("relative w-full overflow-hidden bg-subtle", topBox)} data-card-image>
      {image
        // eslint-disable-next-line @next/next/no-img-element -- template image from the record (https only)
        ? <img src={image} alt="" className={cn("size-full", fit)} loading="lazy" referrerPolicy="no-referrer" />
        : <span className="app-avatar flex size-full items-center justify-center text-lg font-semibold" aria-hidden data-card-initials>{placeholder === "icon" ? <AppIconGlyph name="Image" className="size-6" /> : initialsOf(card.title)}</span>}
      {extraCount > 0 && t.images_display !== "strip" && <span className="absolute right-1.5 top-1.5 rounded-full bg-black/60 px-1.5 py-0.5 text-2xs font-medium text-white" data-card-image-count>+{extraCount}</span>}
      {preset === "overlay" && <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 to-transparent p-3 text-white"><p className="line-clamp-2 text-sm font-semibold">{card.title}</p>{card.subtitle && <p className="truncate text-xs opacity-85">{card.subtitle}</p>}</div>}
    </div>
  ) : null
  const strip = t.images_display === "strip" && card.images && card.images.urls.length > 1 ? (
    <div className="flex gap-1 pt-1" data-card-strip>
      {/* eslint-disable-next-line @next/next/no-img-element -- template images from the record (https only) */}
      {card.images.urls.slice(1, 4).map((u, i) => <img key={i} src={u} alt="" className="size-10 rounded object-cover" loading="lazy" referrerPolicy="no-referrer" />)}
      {card.images.count > 4 && <span className="flex size-10 items-center justify-center rounded bg-subtle text-2xs text-fg-muted">+{card.images.count - 4}</span>}
    </div>
  ) : null
  const fieldsBlock = card.fields.length > 0 && !compact && preset !== "gallery" ? (
    t.field_layout === "inline"
      ? <div className="flex flex-wrap gap-1 pt-1.5 text-2xs">{card.fields.map((f, i) => <span key={i} className={cn("rounded bg-subtle px-1.5 py-0.5 text-fg", f.tone && TONE_TEXT[f.tone])}><span className="text-fg-muted">{f.label}: </span>{f.value}</span>)}</div>
      : <dl className={cn("gap-x-3 gap-y-1 pt-1.5 text-xs", t.field_layout === "grid" ? "grid grid-cols-2" : "grid grid-cols-[auto_1fr]")}>
        {card.fields.map((f, i) => {
          const Icon = f.icon ? appIcon(f.icon) : null
          const dt = <dt className="flex items-center gap-1 text-fg-muted">{Icon && <Icon className="size-3" aria-hidden />}{f.label}</dt>
          const dd = <dd className={cn("num truncate text-fg", f.empty && "text-fg-subtle", f.tone && TONE_TEXT[f.tone])} data-tone-text={f.tone}>{f.kind ? <IconOrColorValue raw={f.value} format={{ format: f.kind, icon_set: f.set }} label={f.label} /> : f.progress !== undefined ? <span className="flex items-center gap-1.5" data-card-progress><ProgressBar value={f.progress * 100} size="sm" label={f.label} className="min-w-12 flex-1" /><span className="shrink-0">{f.value}</span></span> : f.value}{f.secondary && <span className="block truncate text-2xs text-fg-muted" data-card-secondary>{f.secondary}</span>}</dd>
          return t.field_layout === "grid" ? <div key={i} className="min-w-0">{dt}{dd}</div> : <div key={i} className="contents">{dt}{dd}</div>
        })}
      </dl>
  ) : null
  const stat = preset === "stat" && card.fields[0] ? <p className="num pt-1 text-2xl font-semibold leading-none text-fg" data-card-stat>{card.fields[0].value}</p> : null
  const shownFields = preset === "stat" && fieldsBlock ? { ...card, fields: card.fields.slice(1) } : card
  const titleRow = preset === "overlay" ? null : (
    <div className="flex items-start justify-between gap-2">
      <h3 className={cn("min-w-0 text-sm font-semibold leading-snug text-fg", preset === "gallery" || compact ? "truncate" : "line-clamp-2")} title={card.title}>{card.title}</h3>
      {card.badge && (() => { const b = badgeStyle(card.badge, card.badge_tone); return <span className={b.className} style={b.style}>{card.badge}</span> })()}
    </div>
  )
  const body = (
    <div className={cn("min-w-0 flex-1 space-y-1", preset === "stat" && "space-y-0.5")}>
      {preset === "stat" ? <><p className="truncate text-xs font-medium text-fg-muted">{card.title}</p>{stat}</> : titleRow}
      {card.badges && card.badges.length > 0 && <div className="flex flex-wrap gap-1" data-card-badges>{card.badges.map((b, i) => { const s = badgeStyle(b.text, b.tone); return <span key={i} className={s.className} style={s.style}>{b.text}</span> })}</div>}
      {card.subtitle && preset !== "overlay" && <p className="-mt-0.5 truncate text-xs text-fg-muted">{card.subtitle}</p>}
      {card.description && !compact && preset !== "gallery" && <p className={cn("pt-0.5 text-xs leading-relaxed text-fg-muted", CLAMP[t.description_lines ?? 2])}>{card.description}</p>}
      {preset === "stat" ? (shownFields.fields.length ? <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 pt-1.5 text-xs">{shownFields.fields.map((f, i) => <div key={i} className="contents"><dt className="text-fg-muted">{f.label}</dt><dd className="num truncate text-fg">{f.value}</dd></div>)}</dl> : null) : fieldsBlock}
      {strip}
    </div>
  )
  const interactive = !!onActivate
  return (
    <div
      className={cn(
        "relative flex min-w-0 flex-1",
        compact ? cn("items-center gap-2", dense ? "py-1" : "py-1.5") : "flex-col overflow-hidden rounded-lg border border-[var(--app-card-border,var(--color-border))] bg-panel",
        card.accent && !compact && cn("border-l-4", ACCENT_EDGE[card.accent]),
        interactive && "cursor-pointer outline-none transition-colors hover:bg-subtle/60 focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)] focus-visible:ring-offset-1",
        active && "ring-2 ring-[var(--app-mark,var(--theme-primary))]",
        isPending(card) && PENDING_CLASS,
      )}
      data-pending={isPending(card) || undefined} aria-busy={isPending(card) || undefined}
      data-card={card.id} data-card-compact={compact || undefined} data-card-preset={preset} data-card-accent={card.accent}
      {...(interactive ? {
        role: "button" as const, tabIndex: 0, "aria-label": card.title, ...(selectable || active ? { "aria-pressed": active } : {}), "data-click-value": clickValue, "data-card-clickable": true,
        onClick: (e: React.MouseEvent<HTMLDivElement>) => { if (fromInnerControl(e.target, e.currentTarget)) return; onActivate!() },
        onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>) => { if (cardKeyActivates(e.key, e.target, e.currentTarget)) { e.preventDefault(); onActivate!() } },
      } : {})}
    >
      {topPic}
      <div className={cn("flex min-w-0 flex-1 gap-3", compact ? "items-center" : dense ? "p-2.5" : "p-3.5", preset === "image_right" && "flex-row-reverse")}>
        {sidePic}
        {body}
      </div>
      {(card.footer || actions) && !compact && preset !== "gallery" && (
        <div className="flex flex-wrap items-center gap-1 border-t border-border-subtle bg-[color-mix(in_oklab,var(--color-subtle)_55%,transparent)] px-3.5 py-1.5" data-card-footer>
          {card.footer && <span className="mr-auto truncate text-2xs text-fg-muted">{card.footer}</span>}
          {actions}
        </div>
      )}
    </div>
  )
}

export function CardViewWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as WidgetConfig<"card_view">
  const [q, setQ] = useState("")
  const [page, setPage] = useState(0)
  const [cards, setCards] = useState<Card[]>([])
  const [detail, setDetail] = useState<Card | null>(null)
  const [rowBusy, setRowBusy] = useState(false)
  const [exportNote, setExportNote] = useState<string | null>(null)
  const search = useDebounced(q)
  // A new search or filter starts again at the first page.
  const scope = JSON.stringify([search, context.filters])
  const [scopeSeen, setScopeSeen] = useState(scope)
  if (scope !== scopeSeen) { setScopeSeen(scope); setPage(0) }
  const query = useWidgetData(widget, context, { ...(search ? { q: search } : {}), page })
  const click = useClickThrough(context, c.click, "card_click", widget.id)
  const runtime = useAppRuntime()
  const valueColors = useValueColors()
  const opener = useOpenTarget()
  const d = query.data as DataOf<"card_view"> | undefined
  // "Load more": pages accumulate (adjusted while rendering when a new page arrives).
  const [seen, setSeen] = useState<unknown>(null)
  if (d && d !== seen && d.type === "card_view") {
    setSeen(d)
    setCards((prev) => (d.page === 0 ? d.cards : [...prev.filter((p) => !d.cards.some((x) => x.id === p.id)), ...d.cards]))
  }
  if (query.isPending && !cards.length) return <WidgetSkeleton type="list" />
  if (query.error) return <WidgetError error={query.error} retry={() => void query.refetch()} />
  if (d && d.type !== "card_view") return <Empty text={(query.data as { reason?: string }).reason ?? "No data."} />
  const runAction = (a: CardAction, card: Card) => {
    switch (a.kind) {
      case "detail": setDetail(card); return
      case "open_page": opener?.open({ t: "page", slug: a.page_slug, filters: card.values[a.value_key] ? { [a.filter]: card.values[a.value_key] } : {}, ...(a.app ? { app: a.app } : {}) }, { mode: "navigate", width: "md", motion: "auto" }, a.label); return
      case "open_url": {
        const url = a.url.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_m, k: string) => encodeURIComponent(card.values[k] ?? ""))
        if (/^(https:\/\/|\/(?!\/))/i.test(url)) window.open(url, "_blank", "noopener,noreferrer")
        return
      }
      case "start_workflow": opener?.open({ t: "workflow", id: a.workflow_id }, { mode: "modal", width: "md", motion: "auto" }, a.label); return
      case "open_form": {
        // The card's values feed the form's parameters (and prefill mapped fields).
        const params = { ...Object.fromEntries(a.prefill.map((p) => [p.field, card.values[p.key] ?? ""]).filter(([, v]) => v)), ...resolveParams(a.params, { filters: context.filters, app: context.appSlug, page: context.page, event: card.values }) }
        opener?.open({ t: "form", id: a.form_id, ...(Object.keys(params).length ? { params } : {}) }, { mode: "panel_right", width: "md", motion: "auto" }, a.label)
        return
      }
    }
  }
  const t = c.template
  const preset = cardPreset(c)
  const compact = preset === "compact_row"
  const fieldKeys = t.fields.map((f) => f.key)
  // Selection (config.selection): the picked cards' ids in a variable (a list for multi).
  const selMode = c.selection?.mode ?? "none"
  const selVar = c.selection?.variable ?? null
  const picked = selVar ? runtime?.scope.var?.[selVar] : undefined
  const pickedIds = new Set(Array.isArray(picked) ? picked.map(String) : picked !== null && picked !== undefined && picked !== "" ? [String(picked)] : [])
  const togglePick = (card: Card) => {
    if (selMode === "none" || !selVar || !runtime) return
    const next = selMode === "single" ? (pickedIds.has(card.id) ? null : card.id) : pickedIds.has(card.id) ? [...pickedIds].filter((x) => x !== card.id) : [...pickedIds, card.id]
    runtime.setVariable(selVar, next)
  }
  const groups = c.group_by ? groupCards(cards) : [{ name: null as string | null, cards }]
  // Row actions (as data grid row actions): show_if per card over the page's values and the card's record; each raises a row action event.
  const rowActs = (c.row_actions ?? []).map((a, i) => ({ a, i }))
  const cardShows = (a: { show_if?: unknown }, card: Card) => {
    const g = a.show_if as { conditions?: unknown[] } | null | undefined
    if (!runtime || !g?.conditions?.length) return true
    return conditionsMet(g as never, { ...runtime.scope, event: { row: cardRowRecord(card) } })
  }
  const cardDisabled = (a: { disable_if?: unknown }, card: Card) => {
    const g = a.disable_if as { conditions?: unknown[] } | null | undefined
    if (!runtime || !g?.conditions?.length) return false
    return conditionsMet(g as never, { ...runtime.scope, event: { row: cardRowRecord(card) } })
  }
  const exportCards = async (format: "csv" | "xlsx") => {
    setExportNote(null)
    const r = await exportCardRows({ app: context.app, page: context.page, widget_id: widget.id, filters: context.filters as Record<string, unknown>, params: search ? { q: search } : {}, format, ...(context.previewArgs ?? {}) })
    if (!r.ok) { setExportNote(r.error); return }
    const bytes = Uint8Array.from(atob(r.data.base64), (ch) => ch.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: r.data.mime }))
    const a = document.createElement("a"); a.href = url; a.download = r.data.filename; a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    setExportNote(`${formatCount(r.data.rows)} cards exported${r.data.truncated ? " (the export limit was reached)" : ""}`)
  }
  const runCardAction = async (index: number, label: string, card: Card) => {
    if (!runtime) return
    setRowBusy(true)
    try { for (const e of rowActionEvents(widget.id, index, label, [cardRowRecord(card)])) await runtime.raise(e) } finally { setRowBusy(false) }
    void query.refetch()
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-2" data-widget-card-view={c.source}>
      {c.show_search && (
        <FilterToolbar label="Card filters">
          <FilterSearch value={q} onChange={setQ} debounce={0} placeholder={widget.title ? `Search ${widget.title.toLowerCase()}…` : "Search cards…"} label="Search cards" />
        </FilterToolbar>
      )}
      {!cards.length ? <WidgetEmpty empty={c.empty} filtered={!!search || filtersActive(context.filters)} context={context} widgetId={widget.id} fallback={c.empty_text || (search ? "No cards match your search." : Object.values(context.filters).some((v) => v !== null && v !== undefined && v !== "") ? "Nothing matches these filters — try clearing one." : "Nothing to show yet.")} icon={search ? <Search className="size-5 text-fg-subtle" aria-hidden /> : undefined} /> : (
        <div className={cn("-m-1 min-h-0 flex-1 p-1 scrollbar-thin", c.layout === "carousel" ? "overflow-x-auto overflow-y-hidden" : "overflow-y-auto")} data-card-groups={c.group_by ? groups.length : undefined}>
          {groups.map((g, gi) => (
            <section key={gi} className={cn(gi > 0 && "mt-3")} aria-label={g.name === null ? undefined : g.name || "No value"}>
              {g.name !== null && <h3 className="mb-1.5 text-2xs font-semibold uppercase tracking-wide text-fg-muted" data-card-group>{g.name || "No value"} <span className="font-normal text-fg-subtle">· {formatCount(g.cards.length)}</span></h3>}
              <ul className={cardListClass(c, preset)} aria-label={widget.title || "Cards"}>
                {g.cards.map((card) => {
                  const value = (c.click_key ? card.values[c.click_key] : undefined) || card.id
                  const active = (c.click?.filter ? isActive(context, c.click, value) : false) || pickedIds.has(card.id)
                  // The whole card is the click target (app rules, click-through, selection); its own buttons and links keep their clicks.
                  const fire = click || selMode !== "none" ? () => { togglePick(card); click?.(value, cardEventRecord(card, value, fieldKeys), { label: card.title }, cardRowRecord(card)) }
                    : c.row_detail ? () => setDetail(card) : null
                  return (
                    <li key={card.id} className={cn("flex min-w-0", c.layout === "carousel" && cn("shrink-0 snap-start", CAROUSEL_W[c.card_size]))}>
                      <CardItem card={card} c={c} preset={preset} compact={compact} active={active} onActivate={fire} valueColors={valueColors}
                        selectable={selMode !== "none"} clickValue={value}
                        actions={(c.actions.length > 0 || rowActs.length > 0) && !compact ? <>
                          {c.actions.map((a, i) => <Button key={i} size="sm" variant={i === 0 ? "secondary" : "ghost"} onClick={(e) => { e.stopPropagation(); runAction(a, card) }} data-card-action={a.kind}>{a.label}</Button>)}
                          <CardRowActions actions={rowActs.filter(({ a }) => cardShows(a, card)).map((x) => ({ ...x, disabled: cardDisabled(x.a, card) }))} menu={c.row_actions_display === "menu"} busy={rowBusy} cardId={card.id} onRun={(i, label) => void runCardAction(i, label, card)} />
                        </> : null} />
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between text-2xs text-fg-subtle">
        <span>{d ? `${formatCount(cards.length)} of ${formatCount(d.total)}` : ""}{d?.cached ? " · cached" : ""}{exportNote ? ` · ${exportNote}` : ""}</span>
        {c.export && cards.length > 0 && (
          <Popover width={180} aria-label="Export cards" trigger={(t) => <Button {...t} size="sm" variant="ghost" className="ml-auto mr-1" leadingIcon={<Download />} data-card-export>Export</Button>}>
            {(close: () => void) => (
              <ul className="space-y-0.5" role="menu">
                {(["csv", "xlsx"] as const).map((fmt) => <li key={fmt} role="none"><button type="button" role="menuitem" onClick={() => { close(); void exportCards(fmt) }} className="w-full rounded-md px-2 py-1.5 text-left text-ui hover:bg-subtle" data-card-export-format={fmt}>{fmt === "csv" ? "CSV" : "Excel (.xlsx)"}</button></li>)}
              </ul>
            )}
          </Popover>
        )}
        {d?.next !== null && d?.next !== undefined && <Button size="sm" variant="ghost" loading={query.isFetching} onClick={() => setPage(d.next!)} data-card-more>Load more</Button>}
      </div>
      {detail && (
        <div role="dialog" aria-modal aria-label={detail.title} className="fixed inset-0 z-[950] flex justify-end bg-black/40" onClick={() => setDetail(null)} onKeyDown={(e) => { if (e.key === "Escape") setDetail(null) }}>
          <div className="h-full w-full max-w-md overflow-y-auto border-l border-border bg-elevated p-4 shadow-elev-3" onClick={(e) => e.stopPropagation()}>
            <div className="mb-3 flex items-start justify-between gap-2"><h2 className="text-base font-semibold text-fg">{detail.title}</h2><Button size="sm" variant="ghost" onClick={() => setDetail(null)} autoFocus>Close</Button></div>
            {detail.subtitle && <p className="text-sm text-fg-muted">{detail.subtitle}</p>}
            {detail.description && <p className="mt-2 text-sm text-fg">{detail.description}</p>}
            <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              {Object.entries(detail.values).map(([k, v]) => <div key={k} className="contents"><dt className="text-fg-muted">{k}</dt><dd className="break-words text-fg">{v}</dd></div>)}
            </dl>
            {d?.source === "table" && d.table_id && <Link href={`/data/${d.table_id}`} className="mt-3 inline-flex items-center gap-1 text-sm text-primary-text hover:underline">Open in Data <ExternalLink className="size-3" aria-hidden /></Link>}
          </div>
        </div>
      )}
    </div>
  )
}
