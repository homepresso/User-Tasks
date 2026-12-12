/**
 * A task list's view state: search, sort and the advanced filters, shared
 * by every task list that offers them — the app task_list widget
 * (lib/apps/schema.ts `sort` / `filters` defaults, lib/services/app-task-list.ts)
 * and Home's My tasks (lib/services/home.ts listMyTasks). The server applies
 * it (lib/services/task-list-query.ts) on top of the list's own visibility,
 * so filters only ever narrow; the toolbar (components/tasks/task-list-toolbar.tsx)
 * edits it, and the person's last choice is kept per list in this browser.
 *
 * Pure and client-safe (zod only).
 */

import { z } from 'zod'
import { TASK_STATUSES } from './status-filter'

/* ── Values ──────────────────────────────────────────────────────────── */

export { TASK_STATUSES }
export type TaskStatusValue = (typeof TASK_STATUSES)[number]
/** The task_priority enum, highest first (its order in the database). */
export const TASK_PRIORITIES = ['critical', 'high', 'medium', 'low', 'none'] as const
export type TaskPriorityValue = (typeof TASK_PRIORITIES)[number]

/**
 * Open, active work — what "In progress" means for a filter default: to do,
 * in progress and blocked (not draft, completed or cancelled). The same set
 * as lib/home/progress.ts OPEN_TASK_STATUSES.
 */
export const IN_PROGRESS_STATUSES = ['todo', 'in_progress', 'blocked'] as const satisfies readonly TaskStatusValue[]

export const TASK_LIST_SORT_FIELDS = ['due', 'priority', 'created', 'updated', 'title', 'status', 'workflow', 'assignee'] as const
export type TaskListSortField = (typeof TASK_LIST_SORT_FIELDS)[number]

export const TASK_DUE_FILTERS = ['overdue', 'today', 'this_week', 'none', 'range'] as const
export type TaskDueFilter = (typeof TASK_DUE_FILTERS)[number]

/** Run variable condition operators: the app's row condition operators (lib/apps/schema.ts ROW_CONDITION_OPS). */
export const TASK_CONDITION_OPS = ['equals', 'not_equals', 'contains', 'starts_with', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'not_empty'] as const
export type TaskConditionOp = (typeof TASK_CONDITION_OPS)[number]

export const MAX_TASK_CONDITIONS = 5
export const TASK_SEARCH_MAX = 200

/* ── Schemas ─────────────────────────────────────────────────────────── */

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Must be a UUID')
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date (YYYY-MM-DD)')

export const taskListSortSchema = z.object({
  field: z.enum(TASK_LIST_SORT_FIELDS).default('due'),
  dir: z.enum(['asc', 'desc']).default('asc'),
}).strict()
export type TaskListSort = z.output<typeof taskListSortSchema>

/** One run variable condition: the task's workflow run variable `variable` <op> `value`. */
export const taskConditionSchema = z.object({
  variable: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, 'A workflow variable name'),
  op: z.enum(TASK_CONDITION_OPS).default('equals'),
  value: z.string().trim().max(200).nullable().optional(),
}).strict()
export type TaskCondition = z.output<typeof taskConditionSchema>

/**
 * The advanced filters (every key optional; absent = no filter). Each one
 * narrows the list; together they all apply (AND).
 */
export const taskListFiltersSchema = z.object({
  /** Any of these statuses (replaces the list's own open / completed default). */
  status: z.array(z.enum(TASK_STATUSES)).max(TASK_STATUSES.length).optional(),
  priority: z.array(z.enum(TASK_PRIORITIES)).max(TASK_PRIORITIES.length).optional(),
  /** overdue · today · this_week (Monday–Sunday) · none (no due date) · range (due_from … due_to, inclusive). */
  due: z.enum(TASK_DUE_FILTERS).nullable().optional(),
  due_from: isoDate.nullable().optional(),
  due_to: isoDate.nullable().optional(),
  /** Created between these dates (inclusive). */
  created_from: isoDate.nullable().optional(),
  created_to: isoDate.nullable().optional(),
  /** "me" (the viewer) or a person. */
  assignee: z.union([z.literal('me'), uuid]).nullable().optional(),
  /** "my_teams" or a team. */
  team: z.union([z.literal('my_teams'), uuid]).nullable().optional(),
  workflow_id: uuid.nullable().optional(),
  /** The task's form (a workflow task's form_ref). */
  form_id: uuid.nullable().optional(),
  /** Only tasks whose workflow run has breached its SLA. */
  sla_breached: z.boolean().nullable().optional(),
  /** claimed: someone has it; unclaimed: no assignee yet (a team's queue). */
  claimed: z.enum(['claimed', 'unclaimed']).nullable().optional(),
  /** Run variable conditions (all must hold). */
  conditions: z.array(taskConditionSchema).max(MAX_TASK_CONDITIONS).optional(),
}).strict()
export type TaskListFilters = z.output<typeof taskListFiltersSchema>

/** A read's view state (what the toolbar sends). */
export const taskListViewSchema = z.object({
  search: z.string().max(TASK_SEARCH_MAX).optional(),
  sort: taskListSortSchema.nullable().optional(),
  filters: taskListFiltersSchema.nullable().optional(),
  /** The viewer's IANA time zone: "today" / "this week" / date ranges are their days. */
  tz: z.string().max(64).regex(/^[A-Za-z_+\-/0-9]+$/).optional(),
}).strict()
export type TaskListView = z.output<typeof taskListViewSchema>

/* ── Labels ──────────────────────────────────────────────────────────── */

export const TASK_STATUS_LABELS: Record<TaskStatusValue, string> = {
  draft: 'Draft', todo: 'To do', in_progress: 'In progress', blocked: 'Blocked', completed: 'Completed', cancelled: 'Cancelled',
}
export const TASK_PRIORITY_LABELS: Record<TaskPriorityValue, string> = {
  critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', none: 'No priority',
}
export const TASK_SORT_LABELS: Record<TaskListSortField, string> = {
  due: 'Due date', priority: 'Priority', created: 'Created', updated: 'Updated', title: 'Title', status: 'Status', workflow: 'Process', assignee: 'Assignee',
}
export const TASK_DUE_LABELS: Record<TaskDueFilter, string> = {
  overdue: 'Overdue', today: 'Due today', this_week: 'Due this week', none: 'No due date', range: 'Due between',
}
export const TASK_CONDITION_OP_LABELS: Record<TaskConditionOp, string> = {
  equals: 'equals', not_equals: 'is not', contains: 'contains', starts_with: 'starts with', gt: '>', gte: '≥', lt: '<', lte: '≤', is_empty: 'is empty', not_empty: 'is not empty',
}

/** Direction words per field (asc / desc), for the sort menu. */
export function sortDirLabel(field: TaskListSortField, dir: 'asc' | 'desc'): string {
  switch (field) {
    case 'due': case 'created': case 'updated': return dir === 'asc' ? 'oldest first' : 'newest first'
    case 'priority': return dir === 'asc' ? 'highest first' : 'lowest first'
    case 'status': return dir === 'asc' ? 'to do → done' : 'done → to do'
    default: return dir === 'asc' ? 'A–Z' : 'Z–A'
  }
}

/** "due" / "-due" ↔ a sort (the sort menu's option values). */
export function formatTaskSort(sort: TaskListSort | null | undefined): string {
  return sort ? `${sort.dir === 'desc' ? '-' : ''}${sort.field}` : ''
}
export function parseTaskSort(value: string | null | undefined): TaskListSort | null {
  if (!value) return null
  const desc = value.startsWith('-')
  const field = (desc ? value.slice(1) : value) as TaskListSortField
  return (TASK_LIST_SORT_FIELDS as readonly string[]).includes(field) ? { field, dir: desc ? 'desc' : 'asc' } : null
}

/** The sort menu: every field, ascending and descending. */
export function taskSortOptions(fields: readonly TaskListSortField[] = TASK_LIST_SORT_FIELDS): Array<{ value: string; label: string }> {
  return fields.flatMap((field) => (['asc', 'desc'] as const).map((dir) => ({ value: formatTaskSort({ field, dir }), label: `${TASK_SORT_LABELS[field]} (${sortDirLabel(field, dir)})` })))
}

/* ── Filter state helpers ────────────────────────────────────────────── */

const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v) => b.includes(v))

/** Is the status filter exactly the open, active work set ("In progress")? */
export function isInProgressSet(status: readonly string[] | null | undefined): boolean {
  return !!status && sameSet(status, IN_PROGRESS_STATUSES)
}

/** Filters with empty values dropped (an empty list, null, ''); {} when nothing is set. */
export function compactFilters(filters: TaskListFilters | null | undefined): TaskListFilters {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(filters ?? {})) {
    if (value === null || value === undefined || value === '' || value === false) continue
    if (Array.isArray(value) && !value.length) continue
    out[key] = value
  }
  // A due range without dates is no filter; dates without "range" don't apply.
  if (out.due === 'range' && !out.due_from && !out.due_to) delete out.due
  if (out.due !== 'range') { delete out.due_from; delete out.due_to }
  if (Array.isArray(out.conditions)) {
    const kept = (out.conditions as TaskCondition[]).filter((c) => c.variable && (c.op === 'is_empty' || c.op === 'not_empty' || (c.value ?? '').trim() !== ''))
    if (kept.length) out.conditions = kept
    else delete out.conditions
  }
  return out as TaskListFilters
}

export function hasFilters(filters: TaskListFilters | null | undefined): boolean {
  return Object.keys(compactFilters(filters)).length > 0
}

/** A stored / sent value → valid filters ({} when it doesn't parse). */
export function parseTaskFilters(raw: unknown): TaskListFilters {
  const parsed = taskListFiltersSchema.safeParse(raw ?? {})
  return parsed.success ? compactFilters(parsed.data) : {}
}

/** The filter keys a chip removes together. */
export type FilterChipKey = 'status' | 'priority' | 'due' | 'created' | 'assignee' | 'team' | 'workflow_id' | 'form_id' | 'sla_breached' | 'claimed' | `condition:${number}`

export interface FilterChip { key: FilterChipKey; label: string }

/** Names for ids in the filters (people, teams, workflows, forms), when known. */
export type FilterLabels = Record<string, string>

const fmtDay = (d: string) => {
  const t = new Date(`${d}T00:00:00Z`)
  return Number.isNaN(t.getTime()) ? d : t.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}
const between = (from: string | null | undefined, to: string | null | undefined) =>
  from && to ? `${fmtDay(from)} – ${fmtDay(to)}` : from ? `from ${fmtDay(from)}` : to ? `until ${fmtDay(to)}` : ''

/** One removable chip per active filter (the chips row under the toolbar). */
export function filterChips(filters: TaskListFilters | null | undefined, labels: FilterLabels = {}): FilterChip[] {
  const f = compactFilters(filters)
  const name = (id: string, fallback: string) => labels[id] ?? fallback
  const chips: FilterChip[] = []
  if (f.status?.length) {
    chips.push({ key: 'status', label: `Status: ${isInProgressSet(f.status) ? 'In progress (to do, in progress, blocked)' : f.status.map((s) => TASK_STATUS_LABELS[s]).join(', ')}` })
  }
  if (f.priority?.length) chips.push({ key: 'priority', label: `Priority: ${f.priority.map((p) => TASK_PRIORITY_LABELS[p]).join(', ')}` })
  if (f.due) chips.push({ key: 'due', label: f.due === 'range' ? `Due ${between(f.due_from, f.due_to)}` : TASK_DUE_LABELS[f.due] })
  if (f.created_from || f.created_to) chips.push({ key: 'created', label: `Created ${between(f.created_from, f.created_to)}` })
  if (f.assignee) chips.push({ key: 'assignee', label: `Assignee: ${f.assignee === 'me' ? 'Me' : name(f.assignee, 'a person')}` })
  if (f.team) chips.push({ key: 'team', label: `Team: ${f.team === 'my_teams' ? 'My teams' : name(f.team, 'a team')}` })
  if (f.workflow_id) chips.push({ key: 'workflow_id', label: `Process: ${name(f.workflow_id, 'a workflow')}` })
  if (f.form_id) chips.push({ key: 'form_id', label: `Form: ${name(f.form_id, 'a form')}` })
  if (f.sla_breached) chips.push({ key: 'sla_breached', label: 'SLA breached' })
  if (f.claimed) chips.push({ key: 'claimed', label: f.claimed === 'claimed' ? 'Claimed' : 'Unclaimed' })
  ;(f.conditions ?? []).forEach((c, i) => {
    const value = c.op === 'is_empty' || c.op === 'not_empty' ? '' : ` ${c.value ?? ''}`
    chips.push({ key: `condition:${i}`, label: `${c.variable} ${TASK_CONDITION_OP_LABELS[c.op]}${value}` })
  })
  return chips
}

/** The filters without one chip's filter. */
export function removeFilterChip(filters: TaskListFilters | null | undefined, key: FilterChipKey): TaskListFilters {
  const f: TaskListFilters = { ...compactFilters(filters) }
  if (key.startsWith('condition:')) {
    const i = Number(key.slice('condition:'.length))
    return compactFilters({ ...f, conditions: (f.conditions ?? []).filter((_, j) => j !== i) })
  }
  switch (key) {
    case 'due': delete f.due; delete f.due_from; delete f.due_to; break
    case 'created': delete f.created_from; delete f.created_to; break
    default: delete (f as Record<string, unknown>)[key]
  }
  return compactFilters(f)
}

/** Every id the filters name (for label lookups). */
export function filterIds(filters: TaskListFilters | null | undefined): { users: string[]; teams: string[]; workflows: string[]; forms: string[] } {
  const f = compactFilters(filters)
  const id = (v: unknown) => (typeof v === 'string' && uuid.safeParse(v).success ? [v] : [])
  return { users: id(f.assignee), teams: id(f.team), workflows: id(f.workflow_id), forms: id(f.form_id) }
}

/* ── Remembered view (per list, per person, in this browser) ─────────── */

export interface StoredTaskView { sort: TaskListSort | null; filters: TaskListFilters }

export function taskViewStorageKey(list: string, userId: string | null | undefined): string {
  return `usertasks:task-view:${list}:${userId || 'anon'}`
}

export function parseStoredTaskView(raw: unknown): StoredTaskView | null {
  if (!raw || typeof raw !== 'object') return null
  const v = raw as Record<string, unknown>
  const sort = v.sort ? taskListSortSchema.safeParse(v.sort) : null
  return { sort: sort?.success ? sort.data : null, filters: parseTaskFilters(v.filters) }
}

export function readStoredTaskView(list: string, userId: string | null | undefined): StoredTaskView | null {
  try {
    const raw = window.localStorage.getItem(taskViewStorageKey(list, userId))
    return raw ? parseStoredTaskView(JSON.parse(raw)) : null
  } catch {
    return null
  }
}

export function storeTaskView(list: string, userId: string | null | undefined, view: StoredTaskView | null): void {
  try {
    if (view) window.localStorage.setItem(taskViewStorageKey(list, userId), JSON.stringify(view))
    else window.localStorage.removeItem(taskViewStorageKey(list, userId))
  } catch {
    // Private mode / storage full: the choice just isn't remembered.
  }
}

/* ── Dates (the viewer's days) ───────────────────────────────────────── */

/** Minutes the zone is ahead of UTC at `at` (0 for an unknown zone). */
export function zoneOffsetMinutes(tz: string | null | undefined, at: Date): number {
  if (!tz) return 0
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(at)
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0)
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'))
    return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000)
  } catch {
    return 0
  }
}

/** The instant a local calendar day (YYYY-MM-DD) starts in the zone. */
export function dayStart(day: string, tz: string | null | undefined): Date {
  const [y, m, d] = day.split('-').map(Number)
  const guess = new Date(Date.UTC(y, m - 1, d))
  const off = zoneOffsetMinutes(tz, guess)
  const first = new Date(guess.getTime() - off * 60_000)
  // Across a DST change the offset at the true start can differ: settle it once more.
  const off2 = zoneOffsetMinutes(tz, first)
  return off2 === off ? first : new Date(guess.getTime() - off2 * 60_000)
}

/** Today's date in the zone (YYYY-MM-DD). */
export function localDay(now: Date, tz: string | null | undefined): string {
  return new Date(now.getTime() + zoneOffsetMinutes(tz, now) * 60_000).toISOString().slice(0, 10)
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/** [from, to) for a due filter, in the viewer's days; overdue: everything before now; none: no bounds (the caller filters nulls). */
export function dueWindow(filters: TaskListFilters, now: Date, tz?: string | null): { from: Date | null; to: Date | null } | null {
  const today = localDay(now, tz)
  switch (filters.due) {
    case 'overdue': return { from: null, to: now }
    case 'today': return { from: dayStart(today, tz), to: dayStart(addDays(today, 1), tz) }
    case 'this_week': {
      const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7
      const monday = addDays(today, -dow)
      return { from: dayStart(monday, tz), to: dayStart(addDays(monday, 7), tz) }
    }
    case 'range': return {
      from: filters.due_from ? dayStart(filters.due_from, tz) : null,
      to: filters.due_to ? dayStart(addDays(filters.due_to, 1), tz) : null,
    }
    default: return null
  }
}

/** [from, to) for the created range (inclusive dates), or null. */
export function createdWindow(filters: TaskListFilters, tz?: string | null): { from: Date | null; to: Date | null } | null {
  if (!filters.created_from && !filters.created_to) return null
  return {
    from: filters.created_from ? dayStart(filters.created_from, tz) : null,
    to: filters.created_to ? dayStart(addDays(filters.created_to, 1), tz) : null,
  }
}
