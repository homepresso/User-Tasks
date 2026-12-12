/**
 * The shared task list view (lib/tasks/list-query.ts): schemas, the "In
 * progress" status set, chips and their removal, sort values, stored views
 * and the viewer's days for due / created windows; and the task_list spec
 * keys (lib/apps/schema.ts): sort / filters defaults, allow_* toggles,
 * page_size with limit still working, display / columns.
 */
import { describe, expect, it } from 'vitest'
import {
  IN_PROGRESS_STATUSES, TASK_CONDITION_OPS, TASK_LIST_SORT_FIELDS, TASK_PRIORITIES, TASK_STATUSES,
  compactFilters, createdWindow, dayStart, dueWindow, filterChips, filterIds, formatTaskSort, hasFilters, isInProgressSet,
  localDay, parseStoredTaskView, parseTaskFilters, parseTaskSort, removeFilterChip, taskListFiltersSchema, taskListViewSchema,
  taskSortOptions, zoneOffsetMinutes,
} from '@/lib/tasks/list-query'
import { OPEN_TASK_STATUSES } from '@/lib/home/progress'
import { ROW_CONDITION_OPS, WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'

const WF = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'

describe('values', () => {
  it('"In progress" is open, active work: to do, in progress, blocked (the open statuses everywhere else)', () => {
    expect([...IN_PROGRESS_STATUSES]).toEqual(['todo', 'in_progress', 'blocked'])
    expect([...IN_PROGRESS_STATUSES]).toEqual([...OPEN_TASK_STATUSES])
    expect(isInProgressSet(['blocked', 'todo', 'in_progress'])).toBe(true)
    expect(isInProgressSet(['in_progress'])).toBe(false)
  })
  it('statuses and priorities are the database enums; condition operators are the row condition operators', () => {
    expect([...TASK_STATUSES]).toEqual(['draft', 'todo', 'in_progress', 'blocked', 'completed', 'cancelled'])
    expect([...TASK_PRIORITIES]).toEqual(['critical', 'high', 'medium', 'low', 'none'])
    expect([...TASK_CONDITION_OPS]).toEqual([...ROW_CONDITION_OPS])
  })
})

describe('schemas', () => {
  it('accepts every filter and rejects unknown keys and values', () => {
    const full = {
      status: ['todo'], priority: ['high'], due: 'range', due_from: '2026-12-01', due_to: '2026-12-31', created_from: '2026-11-01', created_to: null,
      assignee: 'me', team: 'my_teams', workflow_id: WF, form_id: WF, sla_breached: true, claimed: 'unclaimed',
      conditions: [{ variable: 'ticket_id', op: 'equals', value: 'T-1' }],
    }
    expect(taskListFiltersSchema.safeParse(full).success).toBe(true)
    expect(taskListFiltersSchema.safeParse({ status: ['done'] }).success).toBe(false)
    expect(taskListFiltersSchema.safeParse({ who: 'x' }).success).toBe(false)
    expect(taskListFiltersSchema.safeParse({ assignee: 'someone' }).success).toBe(false)
    expect(taskListFiltersSchema.safeParse({ conditions: [{ variable: 'bad name', op: 'equals' }] }).success).toBe(false)
    expect(taskListFiltersSchema.safeParse({ conditions: Array.from({ length: 6 }, () => ({ variable: 'a', op: 'equals', value: '1' })) }).success).toBe(false)
    expect(taskListViewSchema.safeParse({ search: 'x'.repeat(201) }).success).toBe(false)
    expect(taskListViewSchema.safeParse({ tz: 'Pacific/Auckland', sort: { field: 'assignee', dir: 'desc' } }).success).toBe(true)
  })

  it('compactFilters drops empty values, a range without dates and dates without a range', () => {
    expect(compactFilters({ status: [], priority: ['low'], due: 'range', assignee: null, sla_breached: false })).toEqual({ priority: ['low'] })
    expect(compactFilters({ due: 'today', due_from: '2026-01-01' })).toEqual({ due: 'today' })
    expect(compactFilters({ conditions: [{ variable: 'a', op: 'equals', value: '' }, { variable: 'b', op: 'is_empty' }] })).toEqual({ conditions: [{ variable: 'b', op: 'is_empty' }] })
    expect(hasFilters({ status: [] })).toBe(false)
    expect(parseTaskFilters({ status: ['nope'] })).toEqual({})
  })
})

describe('chips', () => {
  it('one chip per active filter, with names when known', () => {
    const chips = filterChips({ status: [...IN_PROGRESS_STATUSES], priority: ['critical', 'high'], due: 'overdue', workflow_id: WF, assignee: USER, sla_breached: true, conditions: [{ variable: 'amount', op: 'gt', value: '100' }] }, { [WF]: 'Expenses' })
    expect(chips.map((c) => c.label)).toEqual([
      'Status: In progress (to do, in progress, blocked)', 'Priority: Critical, High', 'Overdue', 'Assignee: a person', 'Process: Expenses', 'SLA breached', 'amount > 100',
    ])
    expect(filterChips({ status: ['completed'] })[0].label).toBe('Status: Completed')
  })

  it('removing a chip removes only its filter (dates with their range; one condition by index)', () => {
    const f = { status: ['todo' as const], due: 'range' as const, due_from: '2026-01-01', due_to: '2026-01-31', conditions: [{ variable: 'a', op: 'equals' as const, value: '1' }, { variable: 'b', op: 'equals' as const, value: '2' }] }
    expect(removeFilterChip(f, 'due')).toEqual({ status: ['todo'], conditions: f.conditions })
    expect(removeFilterChip(f, 'condition:0').conditions).toEqual([{ variable: 'b', op: 'equals', value: '2' }])
    expect(removeFilterChip(f, 'status').status).toBeUndefined()
    expect(filterIds({ assignee: 'me', workflow_id: WF, team: USER })).toEqual({ users: [], teams: [USER], workflows: [WF], forms: [] })
  })
})

describe('sort', () => {
  it('every field ascending and descending, round-tripping through the menu value', () => {
    const options = taskSortOptions()
    expect(options).toHaveLength(TASK_LIST_SORT_FIELDS.length * 2)
    for (const o of options) expect(formatTaskSort(parseTaskSort(o.value))).toBe(o.value)
    expect(parseTaskSort('-due')).toEqual({ field: 'due', dir: 'desc' })
    expect(parseTaskSort('nope')).toBeNull()
    expect(options.find((o) => o.value === 'priority')?.label).toBe('Priority (highest first)')
  })
})

describe('stored view', () => {
  it('keeps a valid sort and filters; an empty filter set (cleared) stays empty', () => {
    expect(parseStoredTaskView({ sort: { field: 'title', dir: 'asc' }, filters: { priority: ['low'] } })).toEqual({ sort: { field: 'title', dir: 'asc' }, filters: { priority: ['low'] } })
    expect(parseStoredTaskView({ sort: { field: 'x' }, filters: {} })).toEqual({ sort: null, filters: {} })
    expect(parseStoredTaskView('junk')).toBeNull()
  })
})

describe('the viewer’s days', () => {
  const now = new Date('2026-12-03T22:30:00Z') // Thursday 3 Dec in UTC; Friday 4 Dec 11:30 in Auckland (UTC+13)
  it('zone offsets and local days', () => {
    expect(zoneOffsetMinutes('Pacific/Auckland', now)).toBe(13 * 60)
    expect(zoneOffsetMinutes('Not/AZone', now)).toBe(0)
    expect(localDay(now, 'Pacific/Auckland')).toBe('2026-12-04')
    expect(localDay(now, 'UTC')).toBe('2026-12-03')
    expect(dayStart('2026-12-04', 'Pacific/Auckland').toISOString()).toBe('2026-12-03T11:00:00.000Z')
  })
  it('today, this week (Monday–Sunday), overdue, ranges (inclusive)', () => {
    expect(dueWindow({ due: 'today' }, now, 'UTC')).toEqual({ from: new Date('2026-12-03T00:00:00Z'), to: new Date('2026-12-04T00:00:00Z') })
    expect(dueWindow({ due: 'today' }, now, 'Pacific/Auckland')).toEqual({ from: new Date('2026-12-03T11:00:00Z'), to: new Date('2026-12-04T11:00:00Z') })
    expect(dueWindow({ due: 'this_week' }, now, 'UTC')).toEqual({ from: new Date('2026-11-30T00:00:00Z'), to: new Date('2026-12-07T00:00:00Z') })
    expect(dueWindow({ due: 'overdue' }, now, 'UTC')).toEqual({ from: null, to: now })
    expect(dueWindow({ due: 'range', due_from: '2026-12-01', due_to: '2026-12-02' }, now, 'UTC')).toEqual({ from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-03T00:00:00Z') })
    expect(dueWindow({ due: 'none' }, now, 'UTC')).toBeNull()
    expect(createdWindow({ created_to: '2026-12-01' }, 'UTC')).toEqual({ from: null, to: new Date('2026-12-02T00:00:00Z') })
    expect(createdWindow({}, 'UTC')).toBeNull()
  })
})

describe('task_list spec keys', () => {
  const schema = WIDGET_CONFIG_SCHEMAS.task_list
  it('defaults: every control on, list display, no default sort / filters, limit 10', () => {
    const c = schema.parse({})
    expect(c).toMatchObject({ allow_search: true, allow_sort: true, allow_filter: true, display: 'list', limit: 10 })
    expect(c.sort).toBeUndefined()
    expect(c.filters).toBeUndefined()
    expect(c.page_size).toBeUndefined()
  })
  it('takes a default sort, default filters ("In progress"), page_size up to 100 and table columns', () => {
    const c = schema.parse({ scope: 'mine', status: 'all', sort: { field: 'due', dir: 'asc' }, filters: { status: ['todo', 'in_progress', 'blocked'] }, page_size: 25, display: 'table', columns: ['title', 'status', 'due'], allow_filter: false })
    expect(c.filters).toEqual({ status: ['todo', 'in_progress', 'blocked'] })
    expect(c.page_size).toBe(25)
    expect(c.columns).toEqual(['title', 'status', 'due'])
    expect(schema.safeParse({ page_size: 101 }).success).toBe(false)
    expect(schema.safeParse({ limit: 51 }).success).toBe(false)
    expect(schema.safeParse({ limit: 50 }).success).toBe(true)
    expect(schema.safeParse({ columns: ['nope'] }).success).toBe(false)
    expect(schema.safeParse({ filters: { status: ['open'] } }).success).toBe(false)
    expect(schema.safeParse({ sort: { field: 'colour', dir: 'asc' } }).success).toBe(false)
  })
})
