/**
 * F6: richer click events — label / count / series / column / cell… as
 * {{event.*}} — and widgets that raise clicks only for rules naming them
 * (they open something themselves, or were not clickable before).
 */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/app/actions/apps', () => ({}))
vi.mock('@/app/actions/home', () => ({}))

import { listens, normaliseRules, ruleMatches } from '@/lib/apps/rules'
import { eventParams } from '@/lib/apps/params'
import { ruleEventOf } from '@/components/apps/runtime'
import { chartClickExtra } from '@/components/apps/widgets/chart-view'
import { eventKeysFor } from '@/components/apps/rules-builder'

const rule = (when: Record<string, unknown>) => normaliseRules([{ id: 'r', when, then: [{ type: 'refresh', widgets: [] }] }])[0]

describe('click payloads', () => {
  it('extra data reaches {{event.*}} and form parameters, never overriding value / row', () => {
    const e = ruleEventOf({ type: 'row_click', widget: 'grid', value: 'r1', row: { id: 'r1', name: 'Acme' }, extra: { label: 'Acme', column: 'name', cell: 'Acme', value: 'evil', widget: 'evil' } })
    expect(e.payload).toMatchObject({ widget: 'grid', value: 'r1', label: 'Acme', column: 'name', cell: 'Acme', row: { id: 'r1', name: 'Acme' } })
    const flat = eventParams(e.payload)
    expect(flat).toMatchObject({ label: 'Acme', column: 'name', cell: 'Acme', 'row.name': 'Acme', value: 'r1' })
  })

  it('a chart point carries its label, count, series and grouping', () => {
    const data = { group_by: 'status', interval: 'day', value_label: 'Tasks' }
    expect(chartClickExtra(data, { key: 'open', label: 'Open', value: 7 })).toMatchObject({ label: 'Open', key: 'open', count: 7, series: null, group_by: 'status', interval: null })
    expect(chartClickExtra({ ...data, group_by: 'time' }, { key: '2026-12-01', label: '1 Dec', value: 9, values: { high: 4 } }, { key: 'high', label: 'High' })).toMatchObject({ count: 4, series: 'high', series_label: 'High', interval: 'day' })
    const seg = ruleEventOf({ type: 'segment_click', widget: 'c', value: 'open', extra: chartClickExtra(data, { key: 'open', label: 'Open', value: 7 }) })
    expect(seg.payload).toMatchObject({ value: 'open', label: 'Open', count: 7 })
  })
})

describe('named-only clicks', () => {
  const anyRow = rule({ type: 'row_click' })
  const named = rule({ type: 'row_click', widget: 'tasks' })

  it('listen only when a rule names the widget', () => {
    expect(listens([anyRow], 'row_click', 'tasks')).toBe(true)
    expect(listens([anyRow], 'row_click', 'tasks', true)).toBe(false)
    expect(listens([named], 'row_click', 'tasks', true)).toBe(true)
    expect(listens([named], 'row_click', '', true)).toBe(false)
  })

  it('an "any widget" rule does not run for a named-only click; the naming rule does', () => {
    const e = ruleEventOf({ type: 'row_click', widget: 'tasks', value: 't1', row: { id: 't1' }, named: true })
    expect(e.named).toBe(true)
    expect(ruleMatches(anyRow, e)).toBe(false)
    expect(ruleMatches(named, e)).toBe(true)
    expect(ruleMatches(anyRow, ruleEventOf({ type: 'row_click', widget: 'grid', value: 'x' }))).toBe(true)
  })
})

describe('form parameters from a click', () => {
  it('offer the widget\'s click data and a grid\'s columns', () => {
    const widgets = [{ id: 'g', type: 'data_grid', w: 12, h: 8, config: { columns: ['name', 'email'] } }, { id: 'c', type: 'chart', w: 6, h: 6, config: {} }] as never
    expect(eventKeysFor({ type: 'row_click', widget: 'g' }, widgets)).toEqual(expect.arrayContaining(['row.id', 'column', 'cell', 'row.name', 'row.email']))
    expect(eventKeysFor({ type: 'segment_click', widget: 'c' }, widgets)).toEqual(expect.arrayContaining(['value', 'label', 'count', 'series']))
  })
})
