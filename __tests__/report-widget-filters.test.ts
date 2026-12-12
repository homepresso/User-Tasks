/**
 * Report widget filters (lib/reports/widget-filters.ts): "All" leaves the
 * report alone; "Filtered by" conditions are ANDed on (only narrowing), and
 * each value kind resolves on the server — static, logged-in user (id,
 * email, name, my teams), date and date range (relative ones in the
 * person's time zone, absolute ones as their calendar days), app bindings
 * (page filters, var.x / param.x, date range filters) — plus the older
 * "pinned filters" shape and the viewer override rules.
 */
import { describe, expect, it } from 'vitest'
import {
  ALL_FILTER, normaliseWidgetFilter, relativeDays, resolveWidgetConditions, withWidgetFilters, type WidgetFilterCondition, type WidgetFilterContext,
} from '@/lib/reports/widget-filters'
import { effectiveFilter } from '@/lib/services/home-report-widgets'
import { bindingKeys } from '@/lib/apps/variables'

// 2026-12-03 23:30 UTC = 2026-12-04 12:30 in Auckland (UTC+13), 2026-12-03 15:30 in Los Angeles (UTC−8).
const NOW = new Date('2026-12-03T23:30:00Z')
const ctx = (over: Partial<WidgetFilterContext> = {}): WidgetFilterContext => ({
  me: { id: 'u-1', email: 'ada@example.com', name: 'Ada', teams: ['t-1', 't-2'] }, timezone: 'UTC', now: NOW, ...over,
})
const one = (c: Omit<WidgetFilterCondition, 'operator'> & { operator?: WidgetFilterCondition['operator'] }, x: Partial<WidgetFilterContext> = {}) =>
  resolveWidgetConditions([{ operator: 'eq', ...c } as WidgetFilterCondition], ctx(x))

describe('report widget filters', () => {
  it('"All" uses the report filters unchanged; "Filtered by" only adds (never replaces or widens)', () => {
    const report = [{ field: 'region', operator: 'eq', value: 'EU' }]
    expect(withWidgetFilters(report, ALL_FILTER, ctx())).toEqual(report)
    const narrowed = withWidgetFilters(report, { mode: 'filtered', viewer_override: false, conditions: [{ field: 'region', operator: 'eq', value: { kind: 'static', value: 'US' } }] }, ctx())
    expect(narrowed).toEqual([...report, { field: 'region', operator: 'eq', value: 'US' }])
  })

  it('static values: a value, a list (eq → in), empty skipped', () => {
    expect(one({ field: 'status', value: { kind: 'static', value: 'open' } })).toEqual([{ field: 'status', operator: 'eq', value: 'open' }])
    expect(one({ field: 'status', value: { kind: 'static', value: ['open', 'held'] } })).toEqual([{ field: 'status', operator: 'in', value: ['open', 'held'] }])
    expect(one({ field: 'status', value: { kind: 'static', value: '' } })).toEqual([])
    expect(one({ field: 'status', operator: 'is_null', value: { kind: 'static' } })).toEqual([{ field: 'status', operator: 'is_null' }])
  })

  it('logged-in user: id, email, name; my teams; no teams or no email matches nothing', () => {
    expect(one({ field: 'owner', value: { kind: 'me', attr: 'id' } })).toEqual([{ field: 'owner', operator: 'eq', value: 'u-1' }])
    expect(one({ field: 'owner_email', value: { kind: 'me', attr: 'email' } })).toEqual([{ field: 'owner_email', operator: 'eq', value: 'ada@example.com' }])
    expect(one({ field: 'owner_name', value: { kind: 'me', attr: 'name' } })).toEqual([{ field: 'owner_name', operator: 'eq', value: 'Ada' }])
    expect(one({ field: 'team_id', value: { kind: 'me', attr: 'teams' } })).toEqual([{ field: 'team_id', operator: 'in', value: ['t-1', 't-2'] }])
    const noTeams = one({ field: 'team_id', value: { kind: 'me', attr: 'teams' } }, { me: { id: 'u-1', email: null, name: null, teams: [] } })
    expect(noTeams).toEqual([{ field: 'team_id', operator: 'is_null' }, { field: 'team_id', operator: 'is_not_null' }])
    const noEmail = one({ field: 'owner_email', value: { kind: 'me', attr: 'email' } }, { me: { id: 'u-1', email: null, name: null, teams: [] } })
    expect(noEmail[0].value).not.toBe(undefined)
    expect(noEmail[0].value).not.toBe('')
  })

  it('relative dates are the person\'s days (time zone)', () => {
    expect(relativeDays('today', NOW, 'UTC')).toEqual({ from: '2026-12-03', to: '2026-12-04' })
    expect(relativeDays('today', NOW, 'Pacific/Auckland')).toEqual({ from: '2026-12-04', to: '2026-12-05' })
    expect(relativeDays('this_week', NOW, 'UTC')).toEqual({ from: '2026-11-30', to: '2026-12-07' })
    expect(relativeDays('last_month', NOW, 'UTC')).toEqual({ from: '2026-11-01', to: '2026-12-01' })
    expect(relativeDays('this_quarter', NOW, 'UTC')).toEqual({ from: '2026-10-01', to: '2027-01-01' })
    expect(relativeDays('last_year', NOW, 'UTC')).toEqual({ from: '2025-01-01', to: '2026-01-01' })
    // "Today" in Auckland starts at 2026-12-04 00:00 local = 2026-12-03 11:00 UTC.
    expect(one({ field: 'created_at', value: { kind: 'date', relative: 'today' } }, { timezone: 'Pacific/Auckland' })).toEqual([
      { field: 'created_at', operator: 'gte', value: '2026-12-03T11:00:00.000Z' },
      { field: 'created_at', operator: 'lt', value: '2026-12-04T11:00:00.000Z' },
    ])
    // Los Angeles: today is still 3 December (starts 08:00 UTC).
    expect(one({ field: 'created_at', value: { kind: 'date', relative: 'today' } }, { timezone: 'America/Los_Angeles' })[0]).toEqual({ field: 'created_at', operator: 'gte', value: '2026-12-03T08:00:00.000Z' })
  })

  it('a date with comparison operators, N days ago, and an absolute date', () => {
    expect(one({ field: 'due', operator: 'lt', value: { kind: 'date', relative: 'today' } })).toEqual([{ field: 'due', operator: 'lt', value: '2026-12-03T00:00:00.000Z' }])
    expect(one({ field: 'due', operator: 'gt', value: { kind: 'date', relative: 'today' } })).toEqual([{ field: 'due', operator: 'gte', value: '2026-12-04T00:00:00.000Z' }])
    expect(one({ field: 'due', value: { kind: 'date', days_ago: 2 } })[0]).toEqual({ field: 'due', operator: 'gte', value: '2026-12-01T00:00:00.000Z' })
    expect(one({ field: 'due', value: { kind: 'date', date: '2026-07-04' } }, { timezone: 'America/New_York' })).toEqual([
      { field: 'due', operator: 'gte', value: '2026-07-04T04:00:00.000Z' }, { field: 'due', operator: 'lt', value: '2026-07-05T04:00:00.000Z' },
    ])
  })

  it('date ranges: last N days (today included), from–to (inclusive), open ends', () => {
    expect(one({ field: 'at', value: { kind: 'range', last_days: 7 } })).toEqual([
      { field: 'at', operator: 'gte', value: '2026-11-27T00:00:00.000Z' }, { field: 'at', operator: 'lt', value: '2026-12-04T00:00:00.000Z' },
    ])
    expect(one({ field: 'at', value: { kind: 'range', from: '2026-01-01', to: '2026-01-31' } })).toEqual([
      { field: 'at', operator: 'gte', value: '2026-01-01T00:00:00.000Z' }, { field: 'at', operator: 'lt', value: '2026-02-01T00:00:00.000Z' },
    ])
    expect(one({ field: 'at', value: { kind: 'range', from: '2026-01-01', to: null } })).toEqual([{ field: 'at', operator: 'gte', value: '2026-01-01T00:00:00.000Z' }])
    expect(one({ field: 'at', value: { kind: 'range', from: null, to: null } })).toEqual([])
  })

  it('app bindings: page filters, page values and date range filters; empty values are skipped', () => {
    const values = { status: 'open', owners: 'a,b', 'var.region': 'EU', period: { from: '2026-03-01', to: '2026-03-31' }, any: null, all: { preset: 'all' as const } }
    const run = (filter: string) => one({ field: 'f', value: { kind: 'binding', filter } }, { values })
    expect(run('status')).toEqual([{ field: 'f', operator: 'eq', value: 'open' }])
    expect(run('owners')).toEqual([{ field: 'f', operator: 'in', value: ['a', 'b'] }])
    expect(run('var.region')).toEqual([{ field: 'f', operator: 'eq', value: 'EU' }])
    expect(run('period')).toEqual([{ field: 'f', operator: 'gte', value: '2026-03-01T00:00:00.000Z' }, { field: 'f', operator: 'lt', value: '2026-04-01T00:00:00.000Z' }])
    expect(run('any')).toEqual([])
    expect(run('all')).toEqual([])
    expect(run('missing')).toEqual([])
    // The page runtime sends var.x / param.x values for the keys a widget binds.
    expect(bindingKeys({ filters: { mode: 'filtered', conditions: [{ field: 'f', operator: 'eq', value: { kind: 'binding', filter: 'var.region' } }] } })).toEqual(['var.region'])
  })

  it('reads the older pinned-filter shape as static conditions; drops junk', () => {
    expect(normaliseWidgetFilter([{ field: 'priority', operator: 'eq', value: 'high' }, { nope: 1 }])).toEqual({
      mode: 'filtered', viewer_override: false, conditions: [{ field: 'priority', operator: 'eq', value: { kind: 'static', value: 'high' } }],
    })
    expect(normaliseWidgetFilter({ mode: 'filtered', conditions: [] })).toEqual(ALL_FILTER)
    expect(normaliseWidgetFilter('junk')).toEqual(ALL_FILTER)
  })

  it('a viewer override applies only when the widget allows it, never binds page values, and still only narrows', () => {
    const designed = normaliseWidgetFilter({ mode: 'filtered', conditions: [{ field: 'status', operator: 'eq', value: { kind: 'static', value: 'open' } }] })
    const mine = [{ field: 'owner', operator: 'eq', value: { kind: 'me', attr: 'id' } }, { field: 'x', operator: 'eq', value: { kind: 'binding', filter: 'var.secret' } }]
    expect(effectiveFilter(designed, mine)).toBe(designed)
    const open = { ...designed, viewer_override: true }
    expect(effectiveFilter(open, mine).conditions.map((c) => c.field)).toEqual(['owner'])
    const report = [{ field: 'region', operator: 'eq', value: 'EU' }]
    expect(withWidgetFilters(report, effectiveFilter(open, []), ctx())).toEqual(report)
  })
})
