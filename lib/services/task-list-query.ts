/**
 * The server half of a task list's view state (lib/tasks/list-query.ts):
 * search, the advanced filters and the sort, applied to a PostgREST `tasks`
 * query that ALREADY carries the list's visibility (who may see which
 * task). Every clause here is an extra AND condition — a filter can only
 * narrow what the list shows, never widen it. Used by the app task_list
 * widget (lib/services/app-task-list.ts) and Home's My tasks
 * (lib/services/home.ts listMyTasks); the search is shared with the tasks
 * search (lib/services/task-search.ts).
 *
 *  - search: title, description, process (workflow) name, assignee name /
 *    e-mail, the task id (full, or its first 8 characters as shown);
 *  - filters: status, priority, due (overdue / today / this week / none /
 *    range, in the viewer's time zone), created range, assignee, team,
 *    workflow, form (form_ref), SLA breached (the run's SLA), claimed /
 *    unclaimed, run variable conditions (row condition operators);
 *  - sort: due (nulls last), priority, created, updated, title, status,
 *    workflow name, assignee name — asc / desc, ties by due, created, id.
 *
 * Lookups (workflow / people names for the search, runs for SLA and run
 * variables) narrow by id lists capped at MAX_IDS.
 */

import { dbError, ilikeTerm } from './_shared'
import type { AnySupabaseClient } from './context'
import {
  compactFilters, createdWindow, dueWindow, filterIds,
  type FilterLabels, type TaskCondition, type TaskListFilters, type TaskListSort, type TaskListView,
} from '@/lib/tasks/list-query'

/* eslint-disable @typescript-eslint/no-explicit-any -- PostgREST builders */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const NO_MATCH = '00000000-0000-0000-0000-000000000000'
/** in=(…) lists stay well under URL limits. */
export const MAX_IDS = 1000
const NUMERIC = /^-?\d+(\.\d+)?$/

/** Columns a sort by assignee needs in the select (the to-one embed it orders by). */
export const TASK_ASSIGNEE_EMBED = 'assignee:users!tasks_assignee_id_fkey(display_name)'

export interface TaskListScope {
  tenantId: string
  /** The viewer ("me"). */
  userId: string
  /** The viewer's teams ("my_teams"). */
  teams: string[]
}

/** The async part resolved (ids from lookups); apply with applyTaskListQuery. */
export interface PreparedTaskListQuery {
  /** Nothing can match (e.g. no run has the variable): skip the read. */
  none: boolean
  filters: TaskListFilters
  search: string | null
  /** Only tasks of these runs (SLA breached / run variable conditions), null: no run filter. */
  runIds: string[] | null
  scope: TaskListScope
  now: Date
  tz: string | null
}

/* ── search ──────────────────────────────────────────────────────────── */

export interface SearchOptions {
  /** Also match the description text (default true). */
  description?: boolean
  /** Whose names match: the assignee's (default), the requester's (assigner) or both. */
  people?: Array<'assignee' | 'assigner'>
}

/** "#1a2b3c4d" / "1a2b3c4d" (a task id's first 8 characters, as lists show it) → an id range clause. */
export function shortIdClause(term: string): string | null {
  const m = /^#?([0-9a-f]{8})$/i.exec(term.trim())
  if (!m) return null
  const p = m[1].toLowerCase()
  return `and(id.gte.${p}-0000-0000-0000-000000000000,id.lte.${p}-ffff-ffff-ffff-ffffffffffff)`
}

/**
 * Free text → a PostgREST or(): title, description, the task id (full or
 * short), a workflow's name, a person's name / e-mail. Null for no text.
 */
export async function taskSearchClause(db: AnySupabaseClient, tenantId: string, raw: string | null | undefined, opts: SearchOptions = {}): Promise<string | null> {
  const term = String(raw ?? '').trim().slice(0, 200)
  if (!term) return null
  const like = ilikeTerm(term)
  const parts = [`title.ilike.%${like}%`]
  if (opts.description !== false) parts.push(`description.ilike.%${like}%`)
  if (UUID_RE.test(term)) parts.push(`id.eq.${term.toLowerCase()}`)
  const short = shortIdClause(term)
  if (short) parts.push(short)
  const people = opts.people ?? ['assignee']
  const [{ data: wfs }, { data: users }] = await Promise.all([
    (db as any).from('workflows').select('id').eq('tenant_id', tenantId).ilike('name', `%${like}%`).limit(50),
    people.length ? (db as any).from('users').select('id').or(`display_name.ilike.%${like}%,email.ilike.%${like}%`).limit(50) : Promise.resolve({ data: [] }),
  ])
  const wfIds = ((wfs ?? []) as any[]).map((w) => String(w.id)).filter((id) => UUID_RE.test(id))
  const personIds = ((users ?? []) as any[]).map((u) => String(u.id)).filter((id) => UUID_RE.test(id))
  if (wfIds.length) parts.push(`workflow_id.in.(${wfIds.join(',')})`)
  if (personIds.length) for (const col of people) parts.push(`${col}_id.in.(${personIds.join(',')})`)
  return parts.join(',')
}

/* ── run lookups ─────────────────────────────────────────────────────── */

/** One run variable condition on a workflow_runs query (text operators in SQL). Numeric comparisons return null (done in memory). */
export function withRunCondition(q: any, c: TaskCondition): any | null {
  const path = `variables->>${c.variable}`
  const value = String(c.value ?? '').trim()
  switch (c.op) {
    case 'equals': return q.eq(path, value)
    case 'not_equals': return q.or(`${path}.is.null,${path}.neq.${quote(value)}`)
    case 'contains': return q.ilike(path, `%${ilikeTerm(value)}%`)
    case 'starts_with': return q.ilike(path, `${ilikeTerm(value)}%`)
    case 'is_empty': return q.or(`${path}.is.null,${path}.eq.""`)
    case 'not_empty': return q.not(path, 'is', null).neq(path, '')
    default:
      // gt / gte / lt / lte: numbers compare as numbers (in memory); anything else (ISO dates) as text.
      if (NUMERIC.test(value)) return null
      return q[c.op](path, value)
  }
}

/** A value inside an or() filter: quoted when it holds reserved characters. */
function quote(value: string): string {
  return /[,()."\\:]/.test(value) || value === '' ? `"${value.replace(/["\\]/g, '\\$&')}"` : value
}

export function compareNumber(op: string, left: unknown, right: string): boolean {
  const a = Number(left), b = Number(right)
  if (left === null || left === undefined || left === '' || Number.isNaN(a) || Number.isNaN(b)) return false
  return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : op === 'lte' ? a <= b : false
}

/** Runs of the workspace matching the run filters (SLA breached, run variable conditions): their ids, or null when none are asked for. */
async function runIdsFor(db: AnySupabaseClient, tenantId: string, filters: TaskListFilters): Promise<string[] | null> {
  const conditions = filters.conditions ?? []
  if (!filters.sla_breached && !conditions.length) return null
  const numeric = conditions.filter((c) => ['gt', 'gte', 'lt', 'lte'].includes(c.op) && NUMERIC.test(String(c.value ?? '').trim()))
  const select = ['id', ...numeric.map((c, i) => `v${i}:variables->>${c.variable}`)].join(', ')
  let q = (db as any).from('workflow_runs').select(select).eq('tenant_id', tenantId)
  if (filters.sla_breached) q = q.eq('sla_status', 'breached')
  for (const c of conditions) {
    const next = withRunCondition(q, c)
    if (next) q = next
    else q = q.not(`variables->>${c.variable}`, 'is', null)
  }
  const { data, error } = await q.order('started_at', { ascending: false }).limit(MAX_IDS)
  if (error) throw dbError(error)
  return ((data ?? []) as any[])
    .filter((r) => numeric.every((c, i) => compareNumber(c.op, r[`v${i}`], String(c.value ?? '').trim())))
    .map((r) => String(r.id)).filter((id) => UUID_RE.test(id))
}

/* ── prepare / apply ─────────────────────────────────────────────────── */

/** Resolve the view's lookups (search ids, run ids) once per read. */
export async function prepareTaskListQuery(db: AnySupabaseClient, scope: TaskListScope, view: TaskListView | null | undefined, opts: { now?: Date; search?: SearchOptions } = {}): Promise<PreparedTaskListQuery> {
  const filters = compactFilters(view?.filters)
  const [search, runIds] = await Promise.all([
    taskSearchClause(db, scope.tenantId, view?.search, opts.search),
    runIdsFor(db, scope.tenantId, filters),
  ])
  return { none: runIds !== null && runIds.length === 0, filters, search, runIds, scope, now: opts.now ?? new Date(), tz: view?.tz ?? null }
}

/** The filters and search as AND clauses on a tasks query (its visibility already applied). */
export function applyTaskListQuery(query: any, p: PreparedTaskListQuery): any {
  let q = query
  const f = p.filters
  if (p.none) return q.eq('id', NO_MATCH)
  if (p.search) q = q.or(p.search)
  if (f.status?.length) q = q.in('status', f.status)
  if (f.priority?.length) q = q.in('priority', f.priority)
  if (f.due === 'none') q = q.is('due_date', null)
  else {
    const due = dueWindow(f, p.now, p.tz)
    if (due) {
      q = q.not('due_date', 'is', null)
      if (due.from) q = q.gte('due_date', due.from.toISOString())
      if (due.to) q = q.lt('due_date', due.to.toISOString())
    }
  }
  const created = createdWindow(f, p.tz)
  if (created?.from) q = q.gte('created_at', created.from.toISOString())
  if (created?.to) q = q.lt('created_at', created.to.toISOString())
  const assignee = f.assignee === 'me' ? p.scope.userId : f.assignee
  if (assignee) q = q.eq('assignee_id', assignee)
  if (f.team === 'my_teams') q = p.scope.teams.length ? q.in('assigned_team_id', p.scope.teams) : q.eq('id', NO_MATCH)
  else if (f.team) q = q.eq('assigned_team_id', f.team)
  if (f.workflow_id) q = q.eq('workflow_id', f.workflow_id)
  if (f.form_id) q = q.eq('metadata->form_ref->>form_id', f.form_id)
  if (f.claimed === 'claimed') q = q.not('assignee_id', 'is', null)
  else if (f.claimed === 'unclaimed') q = q.is('assignee_id', null)
  if (p.runIds) q = q.in('workflow_run_id', p.runIds.length ? p.runIds : [NO_MATCH])
  return q
}

const SORT_COLUMN: Record<TaskListSort['field'], string> = {
  due: 'due_date', priority: 'priority', created: 'created_at', updated: 'updated_at', title: 'title', status: 'status',
  workflow: 'workflow(name)', assignee: 'assignee(display_name)',
}

/** Does this sort need the assignee embed in the select? */
export const sortNeedsAssignee = (sort: TaskListSort | null | undefined) => sort?.field === 'assignee'

/**
 * ORDER BY for a sort (empty values last both ways), then due soonest,
 * newest created and id — stable pages. No sort: due soonest first.
 */
export function applyTaskListSort(query: any, sort: TaskListSort | null | undefined): any {
  let q = query
  const s = sort ?? { field: 'due', dir: 'asc' as const }
  q = q.order(SORT_COLUMN[s.field], { ascending: s.dir !== 'desc', nullsFirst: false })
  if (s.field !== 'due') q = q.order('due_date', { ascending: true, nullsFirst: false })
  if (s.field !== 'created') q = q.order('created_at', { ascending: false })
  return q.order('id')
}

/* ── labels ──────────────────────────────────────────────────────────── */

/**
 * Names for the ids the filters name (chips), read on the caller's client.
 * People's names only for those who may see members (team.view_members),
 * as the people picker: everyone else gets names for themselves only.
 */
export async function taskFilterLabels(db: AnySupabaseClient, tenantId: string, filters: TaskListFilters | null | undefined, people: { all: boolean; me: string | null }): Promise<FilterLabels> {
  const ids = filterIds(filters)
  if (!people.all) ids.users = ids.users.filter((id) => id === people.me)
  const out: FilterLabels = {}
  const read = async (table: string, list: string[], cols: string, name: (r: any) => string, tenant = true) => {
    if (!list.length) return
    let q = (db as any).from(table).select(cols).in('id', list)
    if (tenant) q = q.eq('tenant_id', tenantId)
    const { data } = await q
    for (const r of (data ?? []) as any[]) out[String(r.id)] = name(r)
  }
  await Promise.all([
    read('users', ids.users, 'id, display_name, email', (r) => String(r.display_name || r.email || 'Someone'), false),
    read('teams', ids.teams, 'id, name', (r) => String(r.name ?? 'Team')),
    read('workflows', ids.workflows, 'id, name', (r) => String(r.name ?? 'Workflow')),
    read('forms', ids.forms, 'id, name', (r) => String(r.name ?? 'Form')),
  ]).catch(() => undefined)
  return out
}
