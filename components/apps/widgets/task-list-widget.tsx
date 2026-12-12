"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { PriorityBadge } from "@/components/ui/priority-badge"
import { Table, TBody, TD, THead, TR, TH } from "@/components/ui/table"
import { SortableTH } from "@/components/tasks/sortable-header"
import { TaskListToolbar, type TaskFilterPicker, type TaskFilterPickerKind } from "@/components/tasks/task-list-toolbar"
import { TaskStatusPill } from "@/components/tasks/queued-task-actions"
import { useTaskListView, type TaskListViewState } from "@/hooks/use-task-list-view"
import { DEFAULT_TASK_LIST_COLUMNS, type AppWidget, type TaskListColumn, type WidgetConfig } from "@/lib/apps/schema"
import { widgetTitle } from "@/lib/apps/widgets"
import { formatAbsolute, formatRelative } from "@/lib/format/date"
import { hasFilters, type TaskListSortField } from "@/lib/tasks/list-query"
import type { SortState } from "@/lib/tasks/list-sort"
import type { WidgetTask } from "@/lib/services/app-widgets"
import { ObjectPicker } from "../object-picker"
import { ContentBudgetContext, DueChip, Empty, LoadMore, useContentBudget, TaskDrawer, TaskRows, WidgetError, WidgetSkeleton, taskRecord, useClickThrough, useWidgetData, type DataOf, type WidgetContext } from "./kit"

/**
 * The app task_list widget: its tasks (scope and inputs from the widget's
 * settings) with the shared task list controls in its header — search, sort
 * and the advanced filter panel with removable chips
 * (components/tasks/task-list-toolbar.tsx) — as compact rows or a table
 * with header sort, and "Load more" paging. The widget's `sort` / `filters`
 * are the defaults; the viewer's last choice is remembered per widget in
 * this browser. allow_search / allow_sort / allow_filter turn the controls
 * off (the server then ignores what a browser sends for them).
 */

/** The storage key of a widget's remembered view. */
export function taskWidgetViewKey(app: string, page: string, widgetId: string): string {
  return `app:${app}:${page}:${widgetId}`
}

/** App pickers for the filter panel: what the VIEWER may see (apps.search mode "filter"). */
export function appTaskPickers(app: string): Partial<Record<TaskFilterPickerKind, TaskFilterPicker>> {
  const make = (kind: TaskFilterPickerKind): TaskFilterPicker => function AppTaskPicker({ value, onChange, label }) {
    return <ObjectPicker app={app} kind={kind} mode="filter" label={label} value={value} clearLabel="Any" placeholder={`Search ${label.toLowerCase()}…`}
      onChange={(v, item) => onChange(v || null, item && "name" in item ? item.name : item && "label" in item ? item.label : undefined)} />
  }
  return { user: make("user"), team: make("team"), workflow: make("workflow"), form: make("form") }
}

export function TaskListWidget({ widget, context }: { widget: AppWidget; context: WidgetContext }) {
  const c = widget.config as WidgetConfig<"task_list">
  const state = useTaskListView(taskWidgetViewKey(context.app, context.page, widget.id), { sort: c.sort ?? null, filters: c.filters ?? null })
  const pickers = useMemo(() => appTaskPickers(context.app), [context.app])
  // The data read waits for the remembered view, so the first read is the right one.
  if (!state.ready) return <WidgetSkeleton type="task_list" />
  return <TaskListBody widget={widget} context={context} state={state} pickers={pickers} />
}

function TaskListBody({ widget, context, state, pickers }: { widget: AppWidget; context: WidgetContext; state: TaskListViewState; pickers: Partial<Record<TaskFilterPickerKind, TaskFilterPicker>> }) {
  const c = widget.config as WidgetConfig<"task_list">
  const allowSearch = c.allow_search !== false, allowSort = c.allow_sort !== false, allowFilter = c.allow_filter !== false
  // "Load more" pages belong to one view: a new search / sort / filter starts again at the first page.
  const viewKey = JSON.stringify(state.view)
  const [paging, setPaging] = useState({ key: viewKey, page: 0 })
  const page = paging.key === viewKey ? paging.page : 0
  const setPage = (next: (p: number) => number) => setPaging({ key: viewKey, page: next(page) })
  const query = useWidgetData(widget, context, { task: state.view, ...(page ? { page } : {}) })
  const listClick = useClickThrough(context, null, "row_click", widget.id, { named: true })
  const data = query.data as DataOf<"task_list"> | undefined
  const budget = useContentBudget()
  const [toolbarRef, toolbarHeight] = useHeight()
  const toolbar = (
    <TaskListToolbar state={state} compact allowSearch={allowSearch} allowSort={allowSort} allowFilter={allowFilter}
      pickers={pickers} labels={data?.filter_labels} searchPlaceholder="Search tasks" className="pb-1.5" />
  )
  let body: React.ReactNode
  if (query.isPending) body = <WidgetSkeleton type="list" />
  else if (query.error) body = <WidgetError error={query.error} retry={() => void query.refetch()} />
  else if (!data || data.type !== "task_list") body = <Empty text={(query.data as { reason?: string } | undefined)?.reason ?? "No data."} />
  else {
    const narrowed = !!state.view.search || hasFilters(state.filters)
    const empty = narrowed
      ? <Empty text="No tasks match this search or these filters." action={hasFilters(state.filters) ? { label: "Clear filters", onClick: () => { state.setFilters({}); state.setSearch("") } } : { label: "Clear search", onClick: () => state.setSearch("") }} />
      : undefined
    const loadMore = data.has_more ? () => setPage((p) => p + 1) : null
    const loadingMore = query.isFetching && page > 0
    const onRow = listClick ? (t: WidgetTask) => listClick(t.id, taskRecord(t), { label: t.title }) : null
    body = c.display === "table"
      ? <TaskTable tasks={data.tasks} total={data.total} columns={c.columns?.length ? c.columns : DEFAULT_TASK_LIST_COLUMNS} state={state} allowSort={allowSort}
          openIn={c.open_in ?? "drawer"} embed={!!context.embed} onRow={onRow} onLoadMore={loadMore} loadingMore={loadingMore} empty={empty} note={data.note} />
      : <TaskRows tasks={data.tasks} total={data.total} context={context} openIn={c.open_in ?? "drawer"} note={data.note} scope={c.scope} title={widgetTitle(widget) ?? undefined}
          onRow={onRow} onLoadMore={loadMore} loadingMore={loadingMore} empty={empty} />
  }
  return (
    <div className="flex min-h-0 flex-col" data-widget-task-list>
      <div ref={toolbarRef}>{toolbar}</div>
      {/* The rows that fit: the card's room less the toolbar. */}
      <ContentBudgetContext.Provider value={Math.max(0, budget - toolbarHeight)}>
        <div className="min-h-0 flex-1" aria-busy={query.isFetching || undefined}>{body}</div>
      </ContentBudgetContext.Provider>
    </div>
  )
}

/** A measured element's height (px), kept current with a ResizeObserver. */
function useHeight(): [(el: HTMLDivElement | null) => void, number] {
  const [el, setEl] = useState<HTMLDivElement | null>(null)
  const [height, setHeight] = useState(0)
  useEffect(() => {
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => setHeight(el.offsetHeight))
    ro.observe(el)
    setHeight(el.offsetHeight)
    return () => ro.disconnect()
  }, [el])
  return [useCallback((node: HTMLDivElement | null) => setEl(node), []), height]
}

/* ── Table display ──────────────────────────────────────────────────── */

const COLUMN_LABEL: Record<TaskListColumn, string> = {
  title: "Task", process: "Process", stage: "Stage", status: "Status", priority: "Priority", due: "Due", assignee: "Assignee", team: "Team", created: "Created", updated: "Updated",
}
/** Columns the server can sort by (header sort). */
const COLUMN_SORT: Partial<Record<TaskListColumn, TaskListSortField>> = {
  title: "title", process: "workflow", status: "status", priority: "priority", due: "due", assignee: "assignee", created: "created", updated: "updated",
}

function When({ at }: { at: string | null | undefined }) {
  if (!at) return <span className="text-fg-muted">—</span>
  return <span className="num whitespace-nowrap" title={formatAbsolute(at)}>{formatRelative(at)}</span>
}

export function TaskTable({ tasks, total, columns, state, allowSort, openIn, embed, onRow, onLoadMore, loadingMore, empty, note }: {
  tasks: WidgetTask[]; total: number; columns: readonly TaskListColumn[]; state: TaskListViewState; allowSort: boolean
  openIn: "drawer" | "page"; embed: boolean; onRow: ((t: WidgetTask) => void) | null
  onLoadMore: (() => void) | null; loadingMore: boolean; empty?: React.ReactNode; note?: string
}) {
  const [open, setOpen] = useState<{ id: string; title: string; action?: "accept" | "claim" } | null>(null)
  if (!tasks.length) return <>{empty ?? <Empty text="No tasks here right now." />}</>
  const sort: SortState<TaskListSortField> | null = state.sort ? { key: state.sort.field, dir: state.sort.dir } : null
  // Header clicks cycle ascending → descending → the widget's default.
  const onSort = (key: TaskListSortField) => state.setSort(!sort || sort.key !== key ? { field: key, dir: "asc" } : sort.dir === "asc" ? { field: key, dir: "desc" } : null)
  const titleCell = (t: WidgetTask) => {
    const label = t.title || "Untitled task"
    if (onRow) return <button type="button" className="truncate text-left font-medium text-fg hover:underline" onClick={() => onRow(t)} data-click-value={t.id}>{label}</button>
    if (openIn === "drawer" && !embed) return <button type="button" className="truncate text-left font-medium text-fg hover:underline" onClick={() => setOpen({ id: t.id, title: t.title, action: t.action })} data-open-task={t.id}>{label}</button>
    return <Link href={`/tasks/${t.id}`} target={embed ? "_blank" : undefined} className="truncate font-medium text-fg hover:underline">{label}</Link>
  }
  const cell = (t: WidgetTask, col: TaskListColumn) => {
    switch (col) {
      case "title": return titleCell(t)
      case "process": return t.process?.name ?? <span className="text-fg-muted">—</span>
      case "stage": return t.stage ?? <span className="text-fg-muted">—</span>
      case "status": return <TaskStatusPill status={t.status} />
      case "priority": return <PriorityBadge priority={t.priority} />
      case "due": return t.due_date || t.sla_status ? <DueChip due={t.due_date} overdue={t.overdue} sla={t.sla_status} /> : <span className="text-fg-muted">—</span>
      case "assignee": return t.assignee_name ?? <span className="text-fg-muted">{t.team ? `${t.team} (unclaimed)` : "—"}</span>
      case "team": return t.team ?? <span className="text-fg-muted">—</span>
      case "created": return <When at={t.created_at} />
      case "updated": return <When at={t.updated_at} />
    }
  }
  return (
    <div className="flex flex-col" data-task-table>
      <Table label="Tasks" stickyFirstColumn>
        <THead>
          <TR>
            {columns.map((col) => {
              const key = COLUMN_SORT[col]
              return allowSort && key
                ? <SortableTH key={col} sortKey={key} sort={sort} onSort={onSort}>{COLUMN_LABEL[col]}</SortableTH>
                : <TH key={col}>{COLUMN_LABEL[col]}</TH>
            })}
          </TR>
        </THead>
        <TBody>
          {tasks.map((t) => (
            <TR key={t.id} data-task-row={t.id}>
              {columns.map((col) => <TD key={col} className={col === "title" ? "max-w-72" : undefined}>{cell(t, col)}</TD>)}
            </TR>
          ))}
        </TBody>
      </Table>
      {onLoadMore && <LoadMore onClick={onLoadMore} loading={loadingMore} shown={tasks.length} total={total} />}
      {note && <p className="pt-1 text-2xs text-fg-subtle">{note}</p>}
      <TaskDrawer task={open} onClose={() => setOpen(null)} />
    </div>
  )
}
