/**
 * The shared task list controls (components/tasks/task-list-toolbar.tsx)
 * and the app task_list table display (components/apps/widgets/task-list-widget.tsx):
 * search, sort menu, filter button with its count, removable chips with
 * "Clear all", allow_* toggles, table columns with header sort; and the
 * surfaces that share them (app widget, Home My tasks, builder settings).
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- test stubs */
import { describe, expect, it, vi } from 'vitest'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { readFileSync } from 'node:fs'

vi.mock('@/components/apps/task-quick-view', () => ({ TaskQuickView: () => null }))
vi.mock('@/components/apps/object-picker', () => ({ ObjectPicker: () => null, usePickerLabels: () => ({}) }))

import { TaskListToolbar, optionListPicker } from '@/components/tasks/task-list-toolbar'
import { TaskTable } from '@/components/apps/widgets/task-list-widget'
import type { TaskListViewState } from '@/hooks/use-task-list-view'
import { IN_PROGRESS_STATUSES, type TaskListFilters, type TaskListSort } from '@/lib/tasks/list-query'

const WF = '11111111-1111-4111-8111-111111111111'

function state(over: { filters?: TaskListFilters; sort?: TaskListSort | null; search?: string } = {}): TaskListViewState {
  return {
    search: over.search ?? '', setSearch: () => undefined, sort: over.sort ?? null, setSort: () => undefined,
    filters: over.filters ?? {}, setFilters: () => undefined, reset: () => undefined,
    defaults: { sort: null, filters: { status: [...IN_PROGRESS_STATUSES] } }, view: {}, ready: true,
  }
}

describe('TaskListToolbar', () => {
  it('search, sort menu (every field both ways) and the filter button', () => {
    const html = renderToStaticMarkup(h(TaskListToolbar, { state: state({ sort: { field: 'priority', dir: 'asc' } }) }))
    expect(html).toContain('data-task-search')
    expect(html).toContain('placeholder="Search tasks"')
    expect(html).toContain('data-task-sort')
    expect(html).toContain('Priority (highest first)')
    expect(html).toContain('Assignee (Z–A)')
    expect(html).toContain('Process (A–Z)')
    expect(html).toContain('<option value="priority" selected="">')
    expect(html).toContain('data-task-filters-button')
    expect(html).not.toContain('data-task-filter-chips')
  })

  it('one removable chip per filter, named from the read, and Clear all; the button counts them', () => {
    const html = renderToStaticMarkup(h(TaskListToolbar, { state: state({ filters: { status: [...IN_PROGRESS_STATUSES], workflow_id: WF, due: 'overdue' } }), labels: { [WF]: 'Expense approval' } }))
    expect(html).toContain('data-task-filter-chips')
    expect(html).toContain('Status: In progress (to do, in progress, blocked)')
    expect(html).toContain('Process: Expense approval')
    expect(html).toContain('Overdue')
    expect(html.match(/aria-label="Remove filter: /g)).toHaveLength(3)
    expect(html).toContain('data-task-filters-clear')
    expect(html).toContain('aria-label="Filters (3 active)"')
  })

  it('allow_* off hides each control (and chips with filtering); nothing allowed renders nothing', () => {
    const html = renderToStaticMarkup(h(TaskListToolbar, { state: state({ filters: { priority: ['high'] } }), allowSearch: false, allowFilter: false }))
    expect(html).not.toContain('data-task-search')
    expect(html).not.toContain('data-task-filters-button')
    expect(html).not.toContain('data-task-filter-chips')
    expect(html).toContain('data-task-sort')
    expect(renderToStaticMarkup(h(TaskListToolbar, { state: state(), allowSearch: false, allowSort: false, allowFilter: false }))).toBe('')
  })

  it('option list pickers list the host’s choices with an "Any" choice', () => {
    const Picker = optionListPicker([{ id: WF, label: 'Expense approval' }], 'Any process')
    const html = renderToStaticMarkup(h(() => Picker({ value: WF, onChange: () => undefined, label: 'Process' }) as any))
    expect(html).toContain('Any process')
    expect(html).toContain(`<option value="${WF}" selected="">Expense approval</option>`)
  })
})

describe('TaskTable (display: table)', () => {
  const task = (id: string, over: Record<string, unknown> = {}) => ({
    id, title: `Task ${id}`, status: 'todo', priority: 'high', due_date: null, overdue: false, sla_status: null, assigned_at: null,
    process: { workflow_id: WF, name: 'Expense approval' }, stage: 'Manager review', acceptance_status: null, team: null, run_id: null, unread: false, tags: [],
    assignee_name: 'Morgan Lee', created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z', ...over,
  }) as any
  const base = { total: 3, state: state({ sort: { field: 'due', dir: 'desc' } }), allowSort: true, openIn: 'drawer' as const, embed: false, onRow: null, onLoadMore: null, loadingMore: false }

  it('the chosen columns with header sort on the sortable ones; aria-sort follows the sort', () => {
    const html = renderToStaticMarkup(h(TaskTable, { ...base, tasks: [task('a'), task('b', { assignee_name: null, team: 'Finance' })], columns: ['title', 'process', 'stage', 'due', 'assignee'] }))
    expect(html).toContain('data-task-table')
    expect(html).toContain('data-sort-key="title"')
    expect(html).toContain('data-sort-key="workflow"')
    expect(html).not.toContain('data-sort-key="stage"')
    expect(html).toContain('aria-sort="descending" data-sort-key="due"')
    expect(html).toContain('Manager review')
    expect(html).toContain('Morgan Lee')
    expect(html).toContain('Finance (unclaimed)')
  })

  it('Load more shows how many of the total are loaded; no sort headers with allow_sort off; an empty state', () => {
    const html = renderToStaticMarkup(h(TaskTable, { ...base, allowSort: false, tasks: [task('a')], columns: ['title', 'status'], onLoadMore: () => undefined }))
    expect(html).toContain('data-load-more')
    expect(html).toContain('1 of 3')
    expect(html).not.toContain('data-sort-key')
    expect(renderToStaticMarkup(h(TaskTable, { ...base, tasks: [], columns: ['title'] }))).toContain('No tasks here right now.')
  })
})

describe('every surface shares the controls', () => {
  const read = (f: string) => readFileSync(f, 'utf8')
  it('the app widget, Home My tasks and the builder settings use the shared toolbar / panel and view hook', () => {
    expect(read('components/apps/widgets/task-list-widget.tsx')).toContain('<TaskListToolbar')
    expect(read('components/apps/widgets/task-list-widget.tsx')).toContain('useTaskListView(')
    expect(read('components/apps/widgets/widget-view.tsx')).toContain('task_list: TaskListWidget')
    expect(read('components/home/home-tabs.tsx')).toContain('<TaskListToolbar')
    expect(read('components/home/home-tabs.tsx')).toContain('useTaskListView("home-my-tasks"')
    expect(read('components/apps/task-list-settings.tsx')).toContain('<TaskFilterPanel')
    expect(read('components/apps/widget-settings.tsx')).toContain('<TaskListListSettings')
  })
})
