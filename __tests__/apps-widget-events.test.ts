/**
 * F6: one catalogue of the rule events each widget raises — the Rules
 * dialog's widget pickers, rule checks and apps_rule_types follow it, and
 * each listed click widget's component really raises it (static registry
 * check) — and a form parameter mapped from the event key `row.id` resolves.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { CLICK_DATA, NAMED_ONLY, WIDGET_EVENTS_BY_TYPE, widgetsRaising } from '@/lib/apps/widget-events'
import { WIDGET_CATALOG, catalogEntry } from '@/lib/apps/widgets'
import { normaliseRules, ruleProblems } from '@/lib/apps/rules'
import { eventParams, eventValue, resolveParams } from '@/lib/apps/params'
import { listRuleTypes } from '@/lib/services/apps'
import { widgetTypesFor } from '@/components/apps/rules-builder'

const root = path.resolve(__dirname, '..')
const read = (f: string) => readFileSync(path.join(root, f), 'utf8')

/** Where each click-raising widget is drawn: file and component (the hook call must name the kind). */
const COMPONENTS: Record<string, { file: string; fn: string }> = {
  data_grid: { file: 'components/apps/widgets/data-widgets.tsx', fn: 'DataGridWidget' },
  filtered_list: { file: 'components/apps/widgets/data-widgets.tsx', fn: 'FilteredListWidget' },
  card_view: { file: 'components/apps/widgets/data-widgets.tsx', fn: 'CardViewWidget' },
  kanban: { file: 'components/apps/widgets/task-widgets.tsx', fn: 'TableBoard' },
  team_workload: { file: 'components/apps/widgets/task-widgets.tsx', fn: 'TeamWorkloadWidget' },
  sla_breakdown: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'SlaBreakdownWidget' },
  run_status: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'RunStatusWidget' },
  kpi: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'KpiWidget' },
  pivot: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'PivotWidget' },
  team_members: { file: 'components/apps/widgets/people-widgets.tsx', fn: 'TeamMembersWidget' },
  // F6 wave 3 (named-only).
  overdue_list: { file: 'components/apps/widgets/task-widgets.tsx', fn: 'OverdueWidget' },
  my_submissions: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'MySubmissionsWidget' },
  recent_failures: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'RecentFailuresWidget' },
  bottleneck: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'BottleneckWidget' },
  goal: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'GoalWidget' },
  gauge: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'GaugeWidget' },
  heatmap: { file: 'components/apps/widgets/insight-widgets.tsx', fn: 'HeatmapWidget' },
  people_directory: { file: 'components/apps/widgets/people-widgets.tsx', fn: 'PeopleDirectoryWidget' },
  org_chart: { file: 'components/apps/widgets/people-widgets.tsx', fn: 'OrgChartWidget' },
}

/** Click widgets drawn by widget-view.tsx's DataWidget: the hook call names their type. */
const DATA_WIDGET_TYPES = ['chart', 'metric', 'table_view', 'recent', 'task_list', 'sla']

function functionBody(file: string, fn: string): string {
  const src = read(file)
  const start = src.search(new RegExp(`function ${fn}\\b`))
  if (start < 0) return ''
  const next = src.slice(start + 1).search(/\n(?:export )?function [A-Z]/)
  return next < 0 ? src.slice(start) : src.slice(start, start + 1 + next)
}

describe('widget event catalogue', () => {
  it('the catalogue carries the events; kpi raises segment clicks; F6 wave 3 widgets raise for named rules only', () => {
    expect(catalogEntry('kpi').events).toEqual(['segment_click'])
    expect(widgetsRaising('segment_click').sort()).toEqual(['chart', 'gauge', 'goal', 'heatmap', 'kpi', 'metric', 'sla'])
    // task_list opens its drawer unless a rule names it.
    expect(catalogEntry('task_list').events).toEqual(['row_click'])
    expect(NAMED_ONLY.has('task_list')).toBe(true)
    expect(widgetsRaising('row_click').filter((t) => !NAMED_ONLY.has(t)).sort()).toEqual(['data_grid', 'filtered_list', 'pivot', 'run_status', 'sla_breakdown', 'team_members', 'team_workload'])
    for (const t of NAMED_ONLY) expect(WIDGET_EVENTS_BY_TYPE[t], t).toBeDefined()
    // Every click widget says what else its click carries.
    for (const [t, ev] of Object.entries(WIDGET_EVENTS_BY_TYPE)) if (ev.some((e) => e === 'row_click' || e === 'card_click' || e === 'segment_click')) expect(CLICK_DATA[t], t).toBeDefined()
    for (const type of Object.keys(WIDGET_EVENTS_BY_TYPE)) expect(WIDGET_CATALOG.some((e) => e.type === type), type).toBe(true)
  })

  it('every listed click widget\'s component raises that click (registry)', () => {
    for (const [type, events] of Object.entries(WIDGET_EVENTS_BY_TYPE)) {
      for (const kind of events.filter((e) => e === 'row_click' || e === 'card_click' || e === 'segment_click')) {
        if (DATA_WIDGET_TYPES.includes(type)) {
          const calls = [...functionBody('components/apps/widgets/widget-view.tsx', 'DataWidget').matchAll(/useClickThrough\(([^\n]*)\)/g)].map((m) => m[1])
          expect(calls.some((c) => c.includes(`widget.type === "${type}"`) && c.includes(`"${kind}"`)), `${type} raises ${kind} in DataWidget`).toBe(true)
          continue
        }
        const where = COMPONENTS[type]
        expect(where, `${type}: say where it is drawn`).toBeDefined()
        expect(functionBody(where.file, where.fn), `${type} raises ${kind}`).toMatch(new RegExp(`useClickThrough\\([^)]*"${kind}"`))
      }
    }
  })

  it('every component that raises a click is in the catalogue for it', () => {
    const files = ['data-widgets', 'task-widgets', 'insight-widgets', 'people-widgets'].map((f) => `components/apps/widgets/${f}.tsx`)
    const raised = files.flatMap((f) => [...read(f).matchAll(/useClickThrough\([^)]*"(row_click|card_click|segment_click)"/g)].map((m) => m[1]))
    const listed = Object.entries(COMPONENTS).flatMap(([type]) => WIDGET_EVENTS_BY_TYPE[type] ?? [])
    for (const kind of new Set(raised)) expect(listed, kind).toContain(kind)
    expect(raised.length).toBe(Object.keys(COMPONENTS).length)
  })

  it('named-only widgets ask for named rules; the others do not', () => {
    for (const [type, where] of Object.entries(COMPONENTS)) {
      const body = functionBody(where.file, where.fn)
      expect(/useClickThrough\([^\n]*\{ named: true \}/.test(body), `${type}: named`).toBe(NAMED_ONLY.has(type))
    }
    expect(functionBody('components/apps/widgets/widget-view.tsx', 'DataWidget')).toMatch(/widget\.type === "table_view" \|\| widget\.type === "recent" \|\| widget\.type === "task_list" \? widget\.id : "", \{ named: true \}/)
  })

  it('the Rules dialog and apps_rule_types offer exactly those widgets', () => {
    expect(widgetTypesFor('row_click')).toContain('task_list')
    expect(widgetTypesFor('segment_click')).toContain('kpi')
    expect(widgetTypesFor('page_loaded')).toBeUndefined()
    const triggers = (listRuleTypes().triggers as Array<{ type: string; widgets?: string[] }>)
    expect(triggers.find((t) => t.type === 'segment_click')?.widgets).toContain('kpi')
    expect((triggers as Array<{ type: string; named_only?: string[] }>).find((t) => t.type === 'row_click')?.named_only).toContain('task_list')
  })

  it('a rule on a widget that never raises its trigger is an error', () => {
    const rules = normaliseRules([{ id: 'r', when: { type: 'row_click', widget: 'tasks' }, then: [{ type: 'refresh', widgets: [] }] }])
    const problems = ruleProblems(rules, { params: [], vars: [], filters: [], widgets: new Map([['tasks', { type: 'task_calendar' }]]), pages: [] })
    expect(problems).toEqual([expect.objectContaining({ level: 'error', message: expect.stringMatching(/“tasks” \(task_calendar\) never raises/) })])
    const ok = ruleProblems(normaliseRules([{ id: 'r', when: { type: 'segment_click', widget: 'k' }, then: [{ type: 'refresh', widgets: [] }] }]), { params: [], vars: [], filters: [], widgets: new Map([['k', { type: 'kpi' }]]), pages: [] })
    expect(ok).toEqual([])
  })
})

describe('event values for form parameters', () => {
  const event = { widget: 'grid', value: 'r1', row: { id: 'r1', customer: 'Acme', amount: 12 } }

  it('row.id, id, value and columns all resolve (saved "id" mappings keep working)', () => {
    const flat = eventParams(event)
    expect(flat['row.id']).toBe('r1')
    expect(flat.id).toBe('r1')
    expect(flat.value).toBe('r1')
    expect(flat['row.amount']).toBe('12')
    const params = resolveParams({ a: { from: 'event', key: 'row.id' }, b: { from: 'event', key: 'id' }, c: { from: 'event', key: 'value' }, d: { from: 'event', key: 'row.customer' } }, { filters: {}, event: flat })
    expect(params).toEqual({ a: 'r1', b: 'r1', c: 'r1', d: 'Acme' })
  })

  it('a card click and a chart click (no row) resolve too', () => {
    expect(eventParams({ widget: 'cards', value: 'c9', card: { id: 'c9' } })['card.id']).toBe('c9')
    expect(resolveParams({ v: { from: 'event', key: 'value' } }, { filters: {}, event: eventParams({ widget: 'chart', value: 'open' }) })).toEqual({ v: 'open' })
  })

  it('callers that pass the row itself still resolve row.<col>', () => {
    expect(eventValue({ id: 'r1' }, 'row.id')).toBe('r1')
    expect(eventValue({ id: 'r1' }, 'card.id')).toBe('r1')
    expect(eventValue({ id: 'r1' }, 'other')).toBeUndefined()
  })

  it('the runtime resolves form parameters from the whole event', () => {
    expect(read('components/apps/runtime.tsx')).toMatch(/event: eventParams\(s\.event/)
  })
})
