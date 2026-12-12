/**
 * Favourite reports in the side menu (components/apps/favorite-apps.tsx +
 * components/reports/favorite-reports.tsx), rendered from the cached
 * favourites: apps and reports in one ordered list, a report row is a flat
 * link (no chevron) with its chart-type icon and wrapping name, its ⋮
 * trigger is labelled; the rail shows one tile per favourite; the stars.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- test doubles */
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/reports/0f000000-0000-4000-8000-000000000001', useSearchParams: () => new URLSearchParams() }))
vi.mock('@/lib/permissions-context', () => ({ usePermissions: () => ({ can: () => true, userId: 'u1' }) }))
vi.mock('@/lib/dashboard-auth-context', () => ({ useWorkspaceId: () => 'ws1' }))
vi.mock('@/lib/server-read', () => ({ serverQuery: vi.fn(async () => null) }))
vi.mock('@/app/actions/apps', () => ({
  setAppFavorite: vi.fn(), reorderFavoriteApps: vi.fn(), setFavoriteAppExpanded: vi.fn(), setReportFavorite: vi.fn(), reorderFavorites: vi.fn(),
}))

import { SidebarFavorites } from '@/components/apps/favorite-apps'
import { FavoriteReportStar, reportIcon } from '@/components/reports/favorite-reports'
import { favoriteAppsQueryKey, favoriteReportsQueryKey } from '@/components/apps/use-apps'

const R1 = '0f000000-0000-4000-8000-000000000001'
const R2 = '0f000000-0000-4000-8000-000000000002'
const A1 = '0d000000-0000-4000-8000-000000000001'

function client(reports = true) {
  const qc = new QueryClient()
  qc.setQueryData(favoriteAppsQueryKey('ws1'), { apps: [{ id: A1, slug: 'claims', name: 'Claims', subtitle: null, icon: 'Briefcase', color: null, home_page: 'overview', position: 1, expanded: false, favorited_at: null }], total: 1, max: 20 })
  qc.setQueryData(favoriteReportsQueryKey('ws1'), reports
    ? { reports: [
        { id: R1, name: 'A very long report name that wraps onto two lines', visualization: 'pie', position: 0, favorited_at: null },
        { id: R2, name: 'Ageing', visualization: null, position: 2, favorited_at: null },
      ], total: 2, max: 20 }
    : { reports: [], total: 0, max: 20 })
  return qc
}

const render = (node: any, qc = client()) => renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, node))

describe('side menu Favourites with reports', () => {
  it('lists apps and reports in one order', () => {
    const html = render(createElement(SidebarFavorites, { collapsed: false }))
    const kinds = [...html.matchAll(/data-favorite-kind="(app|report)"/g)].map((m) => m[1])
    expect(kinds).toEqual(['report', 'app', 'report'])
    expect(html.indexOf('A very long report name')).toBeLessThan(html.indexOf('Claims'))
    expect(html.indexOf('Claims')).toBeLessThan(html.indexOf('Ageing'))
  })

  it('a report row: flat link to the report (no chevron toggle), chart icon, wrapping name, labelled ⋮, current page marked', () => {
    const html = render(createElement(SidebarFavorites, { collapsed: false }))
    expect(html).toContain(`href="/reports/${R1}"`)
    expect(html).toContain(`href="/reports/${R2}"`)
    // Only the app has an expand toggle.
    expect([...html.matchAll(/data-favorite-app-toggle=/g)]).toHaveLength(1)
    expect(html).not.toContain('data-favorite-report-toggle')
    expect(html).toContain('data-report-icon="pie"')
    expect(html).toContain('data-report-icon="report"')
    expect(html).toContain('break-words')
    expect(html).toContain(`data-favorite-report-menu="${R1}"`)
    expect(html).toContain('aria-label="Ageing favourite options"')
    expect(html).toContain('aria-current="page"')
    expect(html).toContain('draggable="true"')
  })

  it('the rail: one tile per favourite, labelled with its name', () => {
    const html = render(createElement(SidebarFavorites, { collapsed: true }))
    expect(html).toContain('aria-label="Favourites"')
    expect(html).toContain(`data-favorite-report-rail="${R1}"`)
    expect(html).toContain('data-favorite-app-rail="claims"')
    expect(html).toContain('aria-label="Ageing"')
  })

  it('no favourites: nothing rendered; only apps: no report rows', () => {
    const empty = new QueryClient()
    empty.setQueryData(favoriteAppsQueryKey('ws1'), { apps: [], total: 0, max: 20 })
    empty.setQueryData(favoriteReportsQueryKey('ws1'), { reports: [], total: 0, max: 20 })
    expect(render(createElement(SidebarFavorites, { collapsed: false }), empty)).toBe('')
    expect(render(createElement(SidebarFavorites, { collapsed: false }), client(false))).not.toContain('data-favorite-kind="report"')
  })

  it('the star: pressed for a favourite, not for others; hidden before the migration', () => {
    const on = render(createElement(FavoriteReportStar, { report: { id: R1, name: 'Pie', visualization: 'pie' } }))
    expect(on).toContain('aria-pressed="true"')
    expect(on).toContain('aria-label="Remove Pie from favourites"')
    const off = render(createElement(FavoriteReportStar, { report: { id: '0f000000-0000-4000-8000-0000000000ff', name: 'Other', visualization: null } }))
    expect(off).toContain('aria-pressed="false"')
    expect(off).toContain('aria-label="Add Other to favourites"')
    const pending = new QueryClient()
    pending.setQueryData(favoriteReportsQueryKey('ws1'), { reports: [], total: 0, max: 20, migration_pending: true })
    expect(render(createElement(FavoriteReportStar, { report: { id: R1, name: 'Pie', visualization: 'pie' } }), pending)).toBe('')
  })

  it('icons follow the chart type, the reports icon otherwise', () => {
    expect(reportIcon('pie')).not.toBe(reportIcon(null))
    expect(reportIcon('unknown')).toBe(reportIcon(null))
  })
})
