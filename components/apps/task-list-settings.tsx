"use client"

import { useMemo, useState } from "react"
import { Filter, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { TaskFilterPanel, type TaskFilterPicker, type TaskFilterPickerKind } from "@/components/tasks/task-list-toolbar"
import type { TaskListViewState } from "@/hooks/use-task-list-view"
import { DEFAULT_TASK_LIST_COLUMNS, TASK_LIST_COLUMNS, type TaskListColumn, type WidgetConfig } from "@/lib/apps/schema"
import { compactFilters, filterChips, formatTaskSort, parseTaskSort, removeFilterChip, taskSortOptions, type FilterChipKey, type TaskListFilters } from "@/lib/tasks/list-query"
import { ObjectPicker } from "./object-picker"

/**
 * The task_list widget's list settings in the app builder: display (rows /
 * table and its columns), paging, which controls the viewer gets (search,
 * sort, filters) and the defaults they start from — the default sort and
 * the default filters, edited with the same filter panel viewers use
 * (components/tasks/task-list-toolbar.tsx), with the designer's pickers.
 */

const COLUMN_LABELS: Record<TaskListColumn, string> = {
  title: "Task", process: "Process", stage: "Stage", status: "Status", priority: "Priority", due: "Due", assignee: "Assignee", team: "Team", created: "Created", updated: "Updated",
}

function designPickers(app: string): Partial<Record<TaskFilterPickerKind, TaskFilterPicker>> {
  const make = (kind: TaskFilterPickerKind): TaskFilterPicker => function DesignPicker({ value, onChange, label }) {
    return <ObjectPicker app={app} kind={kind} label={label} value={value} clearLabel="Any" placeholder={`Search ${label.toLowerCase()}…`}
      onChange={(v, item) => onChange(v || null, item && "name" in item ? item.name : undefined)} />
  }
  return { user: make("user"), team: make("team"), workflow: make("workflow"), form: make("form") }
}

export function TaskListListSettings({ app, config, onChange }: { app: string; config: WidgetConfig<"task_list">; onChange: (patch: Partial<WidgetConfig<"task_list">>) => void }) {
  const [open, setOpen] = useState(false)
  const pickers = useMemo(() => designPickers(app), [app])
  const filters = compactFilters(config.filters)
  const chips = filterChips(filters)
  const columns = config.columns?.length ? config.columns : DEFAULT_TASK_LIST_COLUMNS
  // The panel edits the widget's default filters (a view state over the config).
  const panelState: TaskListViewState = {
    search: "", setSearch: () => undefined, sort: config.sort ?? null, setSort: (sort) => onChange({ sort }),
    filters, setFilters: (next: TaskListFilters) => onChange({ filters: Object.keys(compactFilters(next)).length ? compactFilters(next) : null }),
    reset: () => onChange({ filters: null }), defaults: { sort: null, filters: {} }, view: {}, ready: true,
  }
  return (
    <div className="space-y-2" data-task-list-settings>
      <label className="block space-y-1"><span className="text-ui font-medium text-fg">Display</span>
        <Select size="sm" value={config.display ?? "list"} onChange={(e) => onChange({ display: e.target.value as "list" | "table" })}
          options={[{ value: "list", label: "Rows (compact)" }, { value: "table", label: "Table with column sort" }]} />
      </label>
      {config.display === "table" && (
        <fieldset className="space-y-1"><legend className="text-ui font-medium text-fg">Columns</legend>
          <div className="grid grid-cols-2 gap-1">
            {TASK_LIST_COLUMNS.map((col) => (
              <Checkbox key={col} label={COLUMN_LABELS[col]} checked={columns.includes(col)} disabled={col === "title"}
                onChange={(e) => onChange({ columns: e.target.checked ? TASK_LIST_COLUMNS.filter((c) => c === col || columns.includes(c)) : columns.filter((c) => c !== col) })} />
            ))}
          </div>
        </fieldset>
      )}
      <label className="block space-y-1"><span className="text-ui font-medium text-fg">Rows per page (“Load more” adds a page)</span>
        <Input type="number" size="sm" min={1} max={100} value={config.page_size ?? ""} placeholder={`Same as Rows (${config.limit ?? 10})`}
          onChange={(e) => { const n = Number(e.target.value); onChange({ page_size: e.target.value === "" || !Number.isFinite(n) ? null : Math.min(100, Math.max(1, Math.round(n))) }) }} />
      </label>
      <fieldset className="space-y-1"><legend className="text-ui font-medium text-fg">Viewers can</legend>
        <Switch checked={config.allow_search !== false} onCheckedChange={(v) => onChange({ allow_search: v })} label="Search (title, description, process, assignee, task id)" data-allow-search />
        <Switch checked={config.allow_sort !== false} onCheckedChange={(v) => onChange({ allow_sort: v })} label="Change the sort" data-allow-sort />
        <Switch checked={config.allow_filter !== false} onCheckedChange={(v) => onChange({ allow_filter: v })} label="Filter (status, priority, due, people, process, run variables…)" data-allow-filter />
      </fieldset>
      <label className="block space-y-1"><span className="text-ui font-medium text-fg">Default sort</span>
        <Select size="sm" value={formatTaskSort(config.sort)} onChange={(e) => onChange({ sort: parseTaskSort(e.target.value) })} data-default-sort
          options={[{ value: "", label: "Due date, soonest first (default)" }, ...taskSortOptions()]} />
      </label>
      <div className="space-y-1">
        <span className="text-ui font-medium text-fg">Default filters</span>
        {chips.length ? (
          <ul className="flex flex-wrap gap-1" data-default-filter-chips>
            {chips.map((chip) => (
              <li key={chip.key} className="inline-flex h-6 items-center gap-1 rounded-full bg-primary-wash pl-2.5 pr-1 text-2xs font-medium text-primary-text">
                <span className="max-w-56 truncate" title={chip.label}>{chip.label}</span>
                <button type="button" aria-label={`Remove default filter: ${chip.label}`} className="inline-flex size-4 items-center justify-center rounded-full hover:bg-primary/15"
                  onClick={() => panelState.setFilters(removeFilterChip(filters, chip.key as FilterChipKey))}><X className="size-3" aria-hidden /></button>
              </li>
            ))}
          </ul>
        ) : <p className="text-2xs text-fg-muted">None: every task the widget’s settings above allow.</p>}
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)} data-edit-default-filters><Filter className="size-3.5" aria-hidden /> Edit default filters</Button>
        <p className="text-2xs text-fg-muted">Viewers start from these and can change or clear them (when filtering is on); a status filter replaces the Status setting.</p>
      </div>
      <TaskFilterPanel open={open} onOpenChange={setOpen} state={panelState} pickers={pickers} />
    </div>
  )
}
