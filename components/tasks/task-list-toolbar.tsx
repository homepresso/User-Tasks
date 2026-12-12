"use client"

import { useEffect, useId, useState, type ReactNode } from "react"
import { Filter, Plus, Trash2, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DialogBody } from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Input, SearchInput } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Sheet, SheetContent } from "@/components/ui/sheet"
import { useIsMobile } from "@/hooks/use-mobile"
import type { TaskListViewState } from "@/hooks/use-task-list-view"
import {
  IN_PROGRESS_STATUSES, MAX_TASK_CONDITIONS, TASK_CONDITION_OPS, TASK_CONDITION_OP_LABELS, TASK_DUE_FILTERS, TASK_DUE_LABELS,
  TASK_LIST_SORT_FIELDS, TASK_PRIORITIES, TASK_PRIORITY_LABELS, TASK_STATUSES, TASK_STATUS_LABELS,
  compactFilters, filterChips, formatTaskSort, isInProgressSet, parseTaskSort, removeFilterChip, taskSortOptions,
  type FilterChipKey, type FilterLabels, type TaskCondition, type TaskListFilters, type TaskListSortField,
} from "@/lib/tasks/list-query"
import { cn } from "@/lib/utils"

/**
 * The task lists' search, sort and advanced filter controls — one component
 * for every task list that offers them (the app task_list widget, Home's My
 * tasks): a search box, a sort menu (every field ascending / descending), a
 * Filters button opening the filter panel (a side sheet; a bottom sheet on
 * phones) and a row of removable chips for the active filters with "Clear
 * all". State lives in useTaskListView (hooks/use-task-list-view.ts); the
 * server applies it (lib/services/task-list-query.ts) and only ever narrows.
 *
 * People / team / process / form choices use the host's pickers (`pickers`):
 * a filter without a picker is left out of the panel.
 */

export type TaskFilterPickerKind = "user" | "team" | "workflow" | "form"
export type TaskFilterPicker = (props: { value: string | null; onChange: (value: string | null, label?: string) => void; label: string }) => ReactNode

/** Panel sections a host can offer. */
export const TASK_FILTER_SECTIONS = ["status", "priority", "due", "created", "assignee", "team", "workflow", "form", "sla", "claimed", "conditions"] as const
export type TaskFilterSection = (typeof TASK_FILTER_SECTIONS)[number]

export interface TaskListToolbarProps {
  state: TaskListViewState
  allowSearch?: boolean
  allowSort?: boolean
  allowFilter?: boolean
  /** The sort menu's fields (default: all). */
  sortFields?: readonly TaskListSortField[]
  /** Panel sections (default: all that have what they need). */
  sections?: readonly TaskFilterSection[]
  pickers?: Partial<Record<TaskFilterPickerKind, TaskFilterPicker>>
  /** Names for ids in the filters (from the read). */
  labels?: FilterLabels
  searchPlaceholder?: string
  /** A narrow host (a widget card): the controls wrap tighter. */
  compact?: boolean
  /** Extra controls at the end of the row. */
  children?: ReactNode
  className?: string
}

export function TaskListToolbar({ state, allowSearch = true, allowSort = true, allowFilter = true, sortFields = TASK_LIST_SORT_FIELDS, sections, pickers = {}, labels: serverLabels = {}, searchPlaceholder = "Search tasks", compact = false, children, className }: TaskListToolbarProps) {
  const [open, setOpen] = useState(false)
  // Names of what the person picked in this session, before the next read brings them.
  const [picked, setPicked] = useState<FilterLabels>({})
  const labels = { ...picked, ...serverLabels }
  const chips = allowFilter ? filterChips(state.filters, labels) : []
  const sortValue = formatTaskSort(state.sort)
  const defaultSort = formatTaskSort(state.defaults.sort)
  if (!allowSearch && !allowSort && !allowFilter && !children) return null
  return (
    <div className={cn("flex flex-col gap-1.5", className)} data-task-list-toolbar>
      <div className={cn("flex flex-wrap items-center gap-1.5", !compact && "gap-2")}>
        {allowSearch && (
          <div className={cn("min-w-0 flex-1", compact ? "basis-36" : "basis-48 @xl:max-w-72")}>
            <SearchInput size="sm" value={state.search} onValueChange={state.setSearch} placeholder={searchPlaceholder} aria-label={searchPlaceholder} data-task-search />
          </div>
        )}
        {allowSort && (
          <Select size="sm" wrapperClassName={cn("w-auto", compact ? "max-w-44" : "max-w-56")} aria-label="Sort tasks" value={sortValue}
            onChange={(e) => state.setSort(parseTaskSort(e.target.value))} data-task-sort
            options={[{ value: "", label: defaultSort ? "Sort: default" : "Sort: due date (default)" }, ...taskSortOptions(sortFields)]} />
        )}
        {allowFilter && (
          <Button size="sm" variant="secondary" onClick={() => setOpen(true)} aria-haspopup="dialog" data-task-filters-button
            aria-label={chips.length ? `Filters (${chips.length} active)` : "Filters"}>
            <Filter className="size-3.5" aria-hidden />{compact ? null : "Filters"}{chips.length ? <span className="num rounded-full bg-primary px-1.5 text-2xs text-primary-fg">{chips.length}</span> : null}
          </Button>
        )}
        {children}
      </div>
      {chips.length > 0 && (
        <ul className="flex flex-wrap items-center gap-1" aria-label="Active filters" data-task-filter-chips>
          {chips.map((chip) => (
            <li key={chip.key}>
              <FilterChipButton label={chip.label} onRemove={() => state.setFilters(removeFilterChip(state.filters, chip.key as FilterChipKey))} chipKey={chip.key} />
            </li>
          ))}
          <li><button type="button" className="h-6 rounded px-1.5 text-2xs font-medium text-primary-text hover:underline" onClick={() => state.setFilters({})} data-task-filters-clear>Clear all</button></li>
        </ul>
      )}
      {allowFilter && (
        <TaskFilterPanel open={open} onOpenChange={setOpen} state={state} sections={sections} pickers={pickers} labels={labels}
          onPicked={(id, label) => setPicked((p) => ({ ...p, [id]: label }))} />
      )}
    </div>
  )
}

function FilterChipButton({ label, onRemove, chipKey }: { label: string; onRemove: () => void; chipKey: string }) {
  return (
    <span className="inline-flex h-6 max-w-72 items-center gap-1 rounded-full border border-transparent bg-primary-wash pl-2.5 pr-1 text-2xs font-medium text-primary-text" data-task-filter-chip={chipKey}>
      <span className="truncate" title={label}>{label}</span>
      <button type="button" onClick={onRemove} aria-label={`Remove filter: ${label}`} className="inline-flex size-4 shrink-0 items-center justify-center rounded-full hover:bg-primary/15 focus-visible:outline-2 focus-visible:outline-[color:var(--theme-primary)]">
        <X className="size-3" aria-hidden />
      </button>
    </span>
  )
}

/* ── The filter panel ───────────────────────────────────────────────── */

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset className="space-y-1.5 border-b border-border-subtle pb-3 last:border-0">
      <legend className="pb-1 text-ui font-medium text-fg">{title}</legend>
      {children}
    </fieldset>
  )
}

const toggle = <T extends string>(list: readonly T[] | undefined, value: T, on: boolean): T[] => {
  const cur = list ?? []
  return on ? [...cur.filter((v) => v !== value), value] : cur.filter((v) => v !== value)
}

export function TaskFilterPanel({ open, onOpenChange, state, sections, pickers = {}, onPicked }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  state: TaskListViewState
  sections?: readonly TaskFilterSection[]
  pickers?: Partial<Record<TaskFilterPickerKind, TaskFilterPicker>>
  labels?: FilterLabels
  onPicked?: (id: string, label: string) => void
}) {
  const mobile = useIsMobile()
  const [draft, setDraft] = useState<TaskListFilters>(state.filters)
  const ids = useId()
  // Each opening starts from what applies now.
  useEffect(() => { if (open) setDraft(state.filters) }, [open, state.filters])
  const set = (patch: Partial<TaskListFilters>) => setDraft((d) => ({ ...d, ...patch }))
  const shown = (s: TaskFilterSection) => (sections ?? TASK_FILTER_SECTIONS).includes(s)
  const pick = (kind: TaskFilterPickerKind, value: string | null, onChange: (v: string | null) => void, label: string) => {
    const picker = pickers[kind]
    return picker ? picker({ value, label, onChange: (v, l) => { if (v && l) onPicked?.(v, l); onChange(v) } }) : null
  }
  const apply = () => { state.setFilters(compactFilters(draft)); onOpenChange(false) }
  const conditions = draft.conditions ?? []
  const setCondition = (i: number, patch: Partial<TaskCondition>) => set({ conditions: conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) })
  const hasDefaults = Object.keys(state.defaults.filters).length > 0
  const inProgress = isInProgressSet(draft.status)
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side={mobile ? "bottom" : "right"} title="Filter tasks" description="Every filter narrows the list; they all apply together." data-task-filter-panel>
        <DialogBody className="space-y-3 overflow-y-auto">
          {shown("status") && (
            <Section title="Status">
              <div className="flex flex-wrap gap-1.5">
                <Button size="sm" variant={inProgress ? "primary" : "secondary"} aria-pressed={inProgress} data-status-in-progress
                  onClick={() => set({ status: inProgress ? [] : [...IN_PROGRESS_STATUSES] })}>In progress (to do, in progress, blocked)</Button>
              </div>
              <div className="grid grid-cols-2 gap-1">
                {TASK_STATUSES.map((s) => (
                  <Checkbox key={s} label={TASK_STATUS_LABELS[s]} checked={!!draft.status?.includes(s)} onChange={(e) => set({ status: toggle(draft.status, s, e.target.checked) })} data-status-option={s} />
                ))}
              </div>
              <p className="text-2xs text-fg-muted">None ticked: every status the list shows.</p>
            </Section>
          )}
          {shown("priority") && (
            <Section title="Priority">
              <div className="grid grid-cols-2 gap-1">
                {TASK_PRIORITIES.map((p) => (
                  <Checkbox key={p} label={TASK_PRIORITY_LABELS[p]} checked={!!draft.priority?.includes(p)} onChange={(e) => set({ priority: toggle(draft.priority, p, e.target.checked) })} data-priority-option={p} />
                ))}
              </div>
            </Section>
          )}
          {shown("due") && (
            <Section title="Due">
              <Select size="sm" aria-label="Due" value={draft.due ?? ""} onChange={(e) => set({ due: (e.target.value || null) as TaskListFilters["due"] })} data-due-filter
                options={[{ value: "", label: "Any time" }, ...TASK_DUE_FILTERS.map((d) => ({ value: d, label: d === "range" ? "Between dates…" : TASK_DUE_LABELS[d] }))]} />
              {draft.due === "range" && (
                <DateRange idBase={`${ids}-due`} from={draft.due_from} to={draft.due_to} onChange={(from, to) => set({ due_from: from, due_to: to })} />
              )}
            </Section>
          )}
          {shown("created") && (
            <Section title="Created">
              <DateRange idBase={`${ids}-created`} from={draft.created_from} to={draft.created_to} onChange={(from, to) => set({ created_from: from, created_to: to })} />
            </Section>
          )}
          {shown("assignee") && (
            <Section title="Assignee">
              <Select size="sm" aria-label="Assignee" value={draft.assignee === "me" ? "me" : draft.assignee ? "person" : ""} data-assignee-filter
                onChange={(e) => set({ assignee: e.target.value === "me" ? "me" : e.target.value === "person" ? (draft.assignee && draft.assignee !== "me" ? draft.assignee : null) : null })}
                options={[{ value: "", label: "Anyone" }, { value: "me", label: "Me" }, ...(pickers.user ? [{ value: "person", label: "A person…" }] : [])]} />
              {draft.assignee !== "me" && pickers.user && pick("user", draft.assignee ?? null, (v) => set({ assignee: v }), "Person")}
            </Section>
          )}
          {shown("team") && (
            <Section title="Team">
              <Select size="sm" aria-label="Team" value={draft.team === "my_teams" ? "my_teams" : draft.team ? "team" : ""} data-team-filter
                onChange={(e) => set({ team: e.target.value === "my_teams" ? "my_teams" : e.target.value === "team" ? (draft.team && draft.team !== "my_teams" ? draft.team : null) : null })}
                options={[{ value: "", label: "Any team" }, { value: "my_teams", label: "My teams" }, ...(pickers.team ? [{ value: "team", label: "A team…" }] : [])]} />
              {draft.team !== "my_teams" && pickers.team && pick("team", draft.team && draft.team !== "my_teams" ? draft.team : null, (v) => set({ team: v }), "Team")}
            </Section>
          )}
          {shown("workflow") && pickers.workflow && (
            <Section title="Process">{pick("workflow", draft.workflow_id ?? null, (v) => set({ workflow_id: v }), "Process")}</Section>
          )}
          {shown("form") && pickers.form && (
            <Section title="Form">{pick("form", draft.form_id ?? null, (v) => set({ form_id: v }), "Form")}</Section>
          )}
          {(shown("sla") || shown("claimed")) && (
            <Section title="Work state">
              {shown("sla") && <Checkbox label="SLA breached" description="The task's workflow run is past its SLA." checked={!!draft.sla_breached} onChange={(e) => set({ sla_breached: e.target.checked || null })} data-sla-filter />}
              {shown("claimed") && (
                <Select size="sm" aria-label="Claimed" value={draft.claimed ?? ""} onChange={(e) => set({ claimed: (e.target.value || null) as TaskListFilters["claimed"] })} data-claimed-filter
                  options={[{ value: "", label: "Claimed or not" }, { value: "claimed", label: "Claimed (someone has it)" }, { value: "unclaimed", label: "Unclaimed (no assignee yet)" }]} />
              )}
            </Section>
          )}
          {shown("conditions") && (
            <Section title="Run variables">
              <p className="text-2xs text-fg-muted">Tasks whose workflow run has these variable values (all must hold).</p>
              {conditions.map((c, i) => (
                <div key={i} className="flex flex-wrap items-center gap-1.5" data-condition-row={i}>
                  <Input size="sm" className="w-32" aria-label={`Condition ${i + 1} variable`} placeholder="variable" value={c.variable} maxLength={64}
                    onChange={(e) => setCondition(i, { variable: e.target.value.replace(/[^A-Za-z0-9_]/g, "") })} />
                  <Select size="sm" wrapperClassName="w-32" aria-label={`Condition ${i + 1} operator`} value={c.op} onChange={(e) => setCondition(i, { op: e.target.value as TaskCondition["op"] })}
                    options={TASK_CONDITION_OPS.map((o) => ({ value: o, label: TASK_CONDITION_OP_LABELS[o] }))} />
                  {c.op !== "is_empty" && c.op !== "not_empty" && (
                    <Input size="sm" className="min-w-24 flex-1" aria-label={`Condition ${i + 1} value`} placeholder="value" value={c.value ?? ""} maxLength={200} onChange={(e) => setCondition(i, { value: e.target.value })} />
                  )}
                  <IconButton size="sm" label={`Remove condition ${i + 1}`} icon={<Trash2 />} onClick={() => set({ conditions: conditions.filter((_, j) => j !== i) })} />
                </div>
              ))}
              {conditions.length < MAX_TASK_CONDITIONS && (
                <Button size="sm" variant="ghost" onClick={() => set({ conditions: [...conditions, { variable: "", op: "equals", value: "" }] })} data-add-condition>
                  <Plus className="size-3.5" aria-hidden /> Add a condition
                </Button>
              )}
            </Section>
          )}
        </DialogBody>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border-subtle px-5 py-3">
          <Button size="sm" variant="ghost" className="mr-auto" onClick={() => setDraft({})} data-panel-clear>Clear all</Button>
          {hasDefaults && <Button size="sm" variant="ghost" onClick={() => { state.reset(); onOpenChange(false) }} data-panel-reset>Reset to default</Button>}
          <Button size="sm" variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button size="sm" onClick={apply} data-panel-apply>Apply</Button>
        </div>
      </SheetContent>
    </Sheet>
  )
}

function DateRange({ idBase, from, to, onChange }: { idBase: string; from: string | null | undefined; to: string | null | undefined; onChange: (from: string | null, to: string | null) => void }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      <label className="space-y-0.5 text-2xs text-fg-muted" htmlFor={`${idBase}-from`}>From
        <Input id={`${idBase}-from`} type="date" size="sm" value={from ?? ""} onChange={(e) => onChange(e.target.value || null, to ?? null)} />
      </label>
      <label className="space-y-0.5 text-2xs text-fg-muted" htmlFor={`${idBase}-to`}>To
        <Input id={`${idBase}-to`} type="date" size="sm" value={to ?? ""} onChange={(e) => onChange(from ?? null, e.target.value || null)} />
      </label>
    </div>
  )
}

/**
 * A picker over a fixed option list (a native select): for hosts that load
 * their choices up front (Home's My tasks: tasks.queueRuleOptions, already
 * trimmed to what the person may see).
 */
export function optionListPicker(options: ReadonlyArray<{ id: string; label: string }>, anyLabel = "Any"): TaskFilterPicker {
  return function OptionListPicker({ value, onChange, label }) {
    const known = !value || options.some((o) => o.id === value)
    return (
      <Select size="sm" aria-label={label} value={value ?? ""} onChange={(e) => { const id = e.target.value || null; onChange(id, options.find((o) => o.id === id)?.label) }}
        options={[{ value: "", label: anyLabel }, ...(known ? [] : [{ value: value as string, label: "(not available)" }]), ...options.map((o) => ({ value: o.id, label: o.label }))]} />
    )
  }
}
