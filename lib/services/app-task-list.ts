/**
 * The app task_list widget's read (called from lib/services/app-widgets.ts
 * widgetData): the widget's own scope and inputs (tasksQuery — visibility
 * first, then scope, assignee, team, workflow, status, created range, a
 * record's run variable), then the viewer's view state — search, sort and
 * advanced filters (lib/tasks/list-query.ts, applied by
 * lib/services/task-list-query.ts) — and "Load more" pages.
 *
 * The view state starts from the widget's defaults (config.sort /
 * config.filters); the viewer's own choices replace them only where the
 * widget allows it (allow_search / allow_sort / allow_filter). Every
 * clause is an AND on top of the visibility, so nothing the viewer sends
 * can widen what they see.
 */

import { MAX_TASK_LIST_ROWS, type WidgetConfig } from '@/lib/apps/schema'
import { compactFilters, taskListViewSchema, type FilterLabels, type TaskListView } from '@/lib/tasks/list-query'
import { getDb, hasPerm, type ServiceContext } from './context'
import { dbError } from './_shared'
import { shapeTasks, TASK_COLUMNS, type HomeTask } from './home'
import { runAccess, runsQuery, runVariableOf, taskScope, tasksQuery, withRunVariable } from './app-widgets'
import { applyTaskListQuery, applyTaskListSort, prepareTaskListQuery, taskFilterLabels, TASK_ASSIGNEE_EMBED } from './task-list-query'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A task row of the widget: Home's task shape plus what the table columns show. */
export type TaskListTask = HomeTask & { assignee_name?: string | null; created_at?: string | null; updated_at?: string | null }

export interface TaskListData {
  type: 'task_list'
  tasks: TaskListTask[]
  total: number
  note?: string
  /** More rows than loaded ("Load more"). */
  has_more?: boolean
  /** Rows per page (the widget's page_size, else its limit). */
  page_size?: number
  /** Names of the ids the applied filters name (people, teams, workflows, forms): the chips. */
  filter_labels?: FilterLabels
  /** The view state applied (defaults merged with the viewer's choices). */
  view?: TaskListView
}

/** Per-read view state the widget sends (params.task) and the page of "Load more" (params.page, 0-based). */
export interface TaskListParams { task?: unknown; page?: number }

/** The view state a read applies: the widget's defaults, replaced by the viewer's choices where allowed. */
export function effectiveTaskView(config: Pick<WidgetConfig<'task_list'>, 'sort' | 'filters' | 'allow_search' | 'allow_sort' | 'allow_filter'>, sentRaw?: unknown): TaskListView {
  const parsed = taskListViewSchema.safeParse(sentRaw ?? {})
  const sent: TaskListView = parsed.success ? parsed.data : {}
  const filters = config.allow_filter !== false && sent.filters !== undefined ? sent.filters : config.filters
  const sort = config.allow_sort !== false && sent.sort ? sent.sort : config.sort
  const search = config.allow_search !== false ? sent.search?.trim() || undefined : undefined
  return { filters: compactFilters(filters), sort: sort ?? null, ...(search ? { search } : {}), ...(sent.tz ? { tz: sent.tz } : {}) }
}

/** Rows to load: pages × page size, at most MAX_TASK_LIST_ROWS. */
export function taskListRows(config: Pick<WidgetConfig<'task_list'>, 'limit' | 'page_size'>, page: number | undefined): { size: number; want: number } {
  const size = Math.max(1, config.page_size ?? config.limit ?? 10)
  const pages = Math.max(1, Math.floor(page ?? 0) + 1)
  return { size, want: Math.min(size * pages, MAX_TASK_LIST_ROWS) }
}

export async function taskListData(ctx: ServiceContext, config: WidgetConfig<'task_list'>, params: TaskListParams = {}): Promise<TaskListData> {
  const db = getDb(ctx)
  const scope = await taskScope(ctx, db)
  const view = effectiveTaskView(config, params.task)
  const { size, want } = taskListRows(config, params.page)
  const empty: TaskListData = { type: 'task_list', total: 0, tasks: [], page_size: size, view }
  // The panel's status replaces the widget's open / completed / all input (it is not a visibility rule).
  const base = view.filters?.status?.length ? { ...config, status: 'all' } : config
  let q = tasksQuery(ctx, db, scope, base, `${TASK_COLUMNS}, updated_at, assignee_id, ${TASK_ASSIGNEE_EMBED}`, { count: true })

  // A record's tasks: those of runs whose variable matches (e.g. ticket_id = the page's ticket).
  let recordRuns: string[] | null = null
  const rv = runVariableOf(config)
  if (rv) {
    if (!rv.value) return empty
    const access = await runAccess(ctx)
    const { data: runs, error: runsError } = await withRunVariable(runsQuery(ctx, db, access, { status: 'all' }, 'id'), rv.name, rv.value).limit(200)
    if (runsError) throw dbError(runsError)
    recordRuns = ((runs ?? []) as any[]).map((r) => String(r.id)).filter((id) => UUID_RE.test(id))
    if (!recordRuns.length) return empty
  }
  if (config.scope === 'queue') {
    // Waiting for someone in my teams to claim (unassigned team tasks) or for my acceptance.
    const parts = [`and(assignee_id.eq.${scope.userId},acceptance_status.eq.pending)`]
    if (scope.teams.length) parts.push(`and(assignee_id.is.null,assigned_team_id.in.(${scope.teams.join(',')}))`)
    q = q.or(parts.join(','))
  }

  const [prepared, filter_labels] = await Promise.all([
    prepareTaskListQuery(db, { tenantId: ctx.tenantId, userId: scope.userId, teams: scope.teams }, view),
    taskFilterLabels(db, ctx.tenantId, view.filters, { all: hasPerm(ctx, 'team.view_members'), me: scope.userId }),
  ])
  // The record's runs and the run filters (SLA, run variables) together: tasks of runs in both.
  if (recordRuns) {
    const record = recordRuns
    prepared.runIds = prepared.runIds ? prepared.runIds.filter((id) => record.includes(id)) : record
    if (!prepared.runIds.length) return { ...empty, filter_labels }
  }
  if (prepared.none) return { ...empty, filter_labels }
  q = applyTaskListSort(applyTaskListQuery(q, prepared), view.sort)

  const { data, count, error } = await q.range(0, want - 1)
  if (error) throw dbError(error)
  const rows = (data ?? []) as any[]
  const shaped = await shapeTasks(db, ctx.tenantId, rows)
  const teams = new Set(scope.teams)
  const total = count ?? rows.length
  return {
    type: 'task_list',
    total,
    has_more: rows.length < total && rows.length < MAX_TASK_LIST_ROWS,
    page_size: size,
    filter_labels,
    view,
    tasks: shaped.map((task, i) => ({
      ...task,
      assignee_name: rows[i].assignee?.display_name ?? null,
      created_at: rows[i].created_at ?? null,
      updated_at: rows[i].updated_at ?? null,
      action: config.show_claim && !rows[i].assignee_id && rows[i].assigned_team_id && teams.has(rows[i].assigned_team_id) && hasPerm(ctx, 'tasks.complete') ? 'claim' as const : undefined,
    })),
    ...(config.scope === 'all' && !scope.all ? { note: 'Showing the tasks you can see (yours and your teams’).' } : {}),
  }
}
