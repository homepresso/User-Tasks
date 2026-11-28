/**
 * The phone experience's decisions (lib/mobile/*): which tabs show, which
 * tab lights up, what the Forms page lists and what a task card shows.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { activeMobileTab, mobileTabs } from '@/lib/mobile/tab-bar'
import { formsHubSections, recentForms } from '@/lib/mobile/forms-hub'
import { mobileTaskCard, myTaskCardMeta, needsYouHeadline } from '@/lib/mobile/task-card'
import { NAV_ITEMS } from '@/lib/constants'
import { canAccessPath } from '@/lib/route-permissions'
import type { AvailableForm } from '@/lib/forms/available-forms'

const perms = (...granted: string[]) => (p: string) => granted.includes(p)
const ids = (tabs: Array<{ id: string }>) => tabs.map((t) => t.id)

describe('phone tab bar', () => {
  it('a member with tasks, forms and an app: Home · Tasks · Forms · Apps · More', () => {
    expect(ids(mobileTabs({ can: perms('tasks.view_own', 'forms.submit'), appCount: 2 }))).toEqual(['home', 'tasks', 'forms', 'apps', 'more'])
  })

  it('never more than five tabs, Home first and More last', () => {
    const tabs = mobileTabs({ can: () => true, appCount: 9 })
    expect(tabs.length).toBeLessThanOrEqual(5)
    expect(tabs[0].id).toBe('home')
    expect(tabs.at(-1)!.id).toBe('more')
  })

  it('Reports never takes a tab (it lives in the More menu)', () => {
    const tabs = mobileTabs({ can: () => true, appCount: 1 })
    expect(tabs.some((t) => t.href === '/reports')).toBe(false)
    const reports = NAV_ITEMS.find((i) => i.href === '/reports') as { mobileVisible?: boolean }
    expect(reports.mobileVisible).toBe(true)
  })

  it('each tab needs its permission: no forms.submit, no Forms tab; no apps, no Apps tab', () => {
    expect(ids(mobileTabs({ can: perms('tasks.view_own'), appCount: 0 }))).toEqual(['home', 'tasks', 'more'])
    expect(ids(mobileTabs({ can: perms('forms.submit'), appCount: 0 }))).toEqual(['home', 'forms', 'more'])
    // Building apps (apps.manage) is desktop work: no app to open, no tab.
    expect(ids(mobileTabs({ can: perms('apps.manage'), appCount: 0 }))).toEqual(['home', 'more'])
  })

  it('the Forms tab goes to a page guarded by forms.submit', () => {
    const forms = mobileTabs({ can: () => true, appCount: 0 }).find((t) => t.id === 'forms')!
    expect(forms.href).toBe('/fill')
    expect(canAccessPath(forms.href!, ['forms.submit'])).toBe(true)
    expect(canAccessPath(forms.href!, ['tasks.view_own'])).toBe(false)
  })

  it.each([
    ['/home', 'home'], ['/home/runs/abc', 'home'],
    ['/tasks', 'tasks'], ['/tasks/123', 'tasks'], ['/tasks/assigned', 'tasks'], ['/tasks/team', 'tasks'],
    ['/fill', 'forms'], ['/fill/abc', 'forms'], ['/f/abc', 'forms'],
    ['/apps', 'apps'], ['/apps/it-service-desk/home', 'apps'],
    ['/reports', 'more'], ['/settings', 'more'], ['/data/abc', 'more'], ['/forms/wizard', 'more'],
  ])('%s lights the %s tab', (path, tab) => {
    expect(activeMobileTab(path)).toBe(tab)
  })

  it('the More menu lists the Task tracker for checking where requests are', () => {
    const tracker = NAV_ITEMS.find((i) => i.href === '/tasks/assigned') as { mobileVisible?: boolean }
    expect(tracker.mobileVisible).toBe(true)
  })
})

describe('Forms page sections', () => {
  const f = (id: string, name: string, extra: Partial<AvailableForm> = {}): AvailableForm => ({ id, name, description: null, ...extra })
  const openable = [f('leave', 'Leave request'), f('buy', 'Purchase request', { tags: ['finance'] }), f('it', 'Raise a ticket')]

  it('recently used: newest first, each form once, only forms I can still open', () => {
    const subs = [{ form: { id: 'buy' } }, { form: { id: 'gone' } }, { form: { id: 'buy' } }, { form: { id: 'leave' } }]
    expect(recentForms(subs, openable).map((x) => x.id)).toEqual(['buy', 'leave'])
  })

  it('recently used leaves out favourites (they have their own section) and stops at the limit', () => {
    const subs = [{ form: { id: 'buy' } }, { form: { id: 'leave' } }, { form: { id: 'it' } }]
    expect(recentForms(subs, openable, new Set(['buy']), 1).map((x) => x.id)).toEqual(['leave'])
  })

  it('favourites, recent and the full A–Z list', () => {
    const s = formsHubSections({ openable, favoriteIds: new Set(['it']), submissions: [{ form: { id: 'leave' } }] })
    expect(s.searching).toBe(false)
    expect(s.favorites.map((x) => x.id)).toEqual(['it'])
    expect(s.recent.map((x) => x.id)).toEqual(['leave'])
    expect(s.all.map((x) => x.name)).toEqual(['Leave request', 'Purchase request', 'Raise a ticket'])
  })

  it('a search returns one list of matches (name, description or tag), favourites first', () => {
    const s = formsHubSections({ openable, favoriteIds: new Set(['buy']), submissions: [], query: 'request' })
    expect(s.searching).toBe(true)
    expect(s.matches.map((x) => x.id)).toEqual(['buy', 'leave'])
    expect(formsHubSections({ openable, favoriteIds: new Set(), submissions: [], query: '#finance' }).matches.map((x) => x.id)).toEqual(['buy'])
  })
})

describe('phone task card', () => {
  const now = new Date('2026-11-27T12:00:00Z')
  const base = { status: 'todo', due_date: null, overdue: false, process: null, stage: null, team: null }

  it('a workflow task shows its process and step, never an empty "Process: —"', () => {
    expect(mobileTaskCard({ ...base, process: { name: 'Invoice approval' }, stage: 'Approve invoice' }, now).context).toBe('Invoice approval · Approve invoice')
    expect(mobileTaskCard(base, now).context).toBeNull()
  })

  it('a queued task says what to do with it; a team task names the team', () => {
    expect(mobileTaskCard({ ...base, action: 'accept' }, now).context).toBe('Waiting for you to accept')
    expect(mobileTaskCard({ ...base, action: 'claim', team: 'Finance' }, now).context).toBe('Claim it for the Finance team')
    expect(mobileTaskCard({ ...base, team: 'Finance' }, now).context).toBe('Finance team')
  })

  it('due tone: overdue, within a day, later; none for done tasks', () => {
    expect(mobileTaskCard({ ...base, due_date: '2026-11-26T12:00:00Z' }, now).due).toBe('overdue')
    expect(mobileTaskCard({ ...base, due_date: '2026-11-27T20:00:00Z' }, now).due).toBe('soon')
    expect(mobileTaskCard({ ...base, due_date: '2026-12-03T12:00:00Z' }, now).due).toBe('later')
    expect(mobileTaskCard({ ...base, status: 'completed', due_date: '2026-11-26T12:00:00Z' }, now).due).toBeNull()
  })

  it('My tasks: my own name and the workspace are left out unless they tell tasks apart', () => {
    const t = { tenantName: 'Acme', assigneeId: 'me', assigneeName: 'Tom Walker' }
    expect(myTaskCardMeta(t, { userId: 'me', unifiedView: false })).toBe('')
    expect(myTaskCardMeta(t, { userId: 'me', unifiedView: true })).toBe('Acme')
    expect(myTaskCardMeta({ ...t, assigneeId: 'them', assigneeName: 'Priya Nair' }, { userId: 'me', unifiedView: false })).toBe('Priya Nair')
  })

  it('Home headline', () => {
    expect(needsYouHeadline(0, 0)).toBe('Nothing needs you right now')
    expect(needsYouHeadline(1, 0)).toBe('1 task needs you')
    expect(needsYouHeadline(4, 2, 1)).toBe('5 tasks need you · 2 overdue')
  })
})

describe('phone shell wiring', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

  it('the task page pins its actions above the tab bar on phones', () => {
    const page = read('app/(dashboard)/tasks/[id]/page.tsx')
    expect(page).toMatch(/data-task-mobile-actions/)
    expect(page).toMatch(/fixed inset-x-0 bottom-\[calc\(var\(--ds-tabbar-h\)\+env\(safe-area-inset-bottom\)\)\]/)
    // The outcomes, not follow / invite, go in the bar.
    const header = read('components/tasks/task-header.tsx')
    expect(header).toMatch(/data-task-mobile-primary>\s*\{primary\}\s*<\/div>,\s*mobileActionsTarget/)
  })

  it('touch screens get 44px targets; the viewport sets a theme colour and covers the notch', () => {
    expect(read('app/globals.css')).toMatch(/@media \(pointer: coarse\) \{[^}]*--ds-touch-min: 44px/)
    const layout = read('app/layout.tsx')
    expect(layout).toMatch(/themeColor:/)
    expect(layout).toMatch(/viewportFit: "cover"/)
  })
})

describe('pull to refresh', () => {
  it('follows the finger with resistance, reaches the threshold on a ~115px pull and never passes the max', async () => {
    const { pullDistance, PULL_THRESHOLD, PULL_MAX } = await import('@/lib/mobile/pull-to-refresh')
    expect(pullDistance(-20)).toBe(0)
    expect(pullDistance(40)).toBeLessThan(PULL_THRESHOLD)
    expect(pullDistance(80)).toBeLessThan(PULL_THRESHOLD)
    expect(pullDistance(130)).toBeGreaterThanOrEqual(PULL_THRESHOLD)
    expect(pullDistance(2000)).toBe(PULL_MAX)
    // Monotonic.
    expect(pullDistance(100)).toBeGreaterThan(pullDistance(90))
  })
})

describe('phone in landscape', () => {
  it('a phone is narrow, or a short touch screen; tablets and desktops are not', async () => {
    const { isPhoneViewport } = await import('@/lib/mobile/breakpoint')
    expect(isPhoneViewport({ width: 390, height: 844, coarse: true })).toBe(true) // portrait phone
    expect(isPhoneViewport({ width: 844, height: 390, coarse: true })).toBe(true) // landscape phone
    expect(isPhoneViewport({ width: 932, height: 430, coarse: true })).toBe(true) // large phone, landscape
    expect(isPhoneViewport({ width: 1024, height: 768, coarse: true })).toBe(false) // tablet, landscape
    expect(isPhoneViewport({ width: 820, height: 1180, coarse: true })).toBe(false) // tablet, portrait
    expect(isPhoneViewport({ width: 1280, height: 480, coarse: false })).toBe(false) // short desktop window (mouse)
    expect(isPhoneViewport({ width: 700, height: 900, coarse: false })).toBe(true) // narrow desktop window
  })

  it('the CSS md / max-md variants use the same numbers as the JS query', async () => {
    const { PHONE_MEDIA_QUERY, PHONE_LANDSCAPE_MAX_HEIGHT } = await import('@/lib/mobile/breakpoint')
    const css = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8')
    expect(css).toContain(`@custom-variant md (@media (min-width: 48rem) and (not ((pointer: coarse) and (max-height: ${PHONE_LANDSCAPE_MAX_HEIGHT}px))));`)
    expect(css).toContain(`@media (min-width: 48rem) and (pointer: coarse) and (max-height: ${PHONE_LANDSCAPE_MAX_HEIGHT}px) { @slot; }`)
    expect(PHONE_MEDIA_QUERY).toBe('(max-width: 767px), (pointer: coarse) and (max-height: 500px)')
    expect(readFileSync(join(process.cwd(), 'hooks/use-mobile.ts'), 'utf8')).toContain('PHONE_MEDIA_QUERY')
  })
})

describe('Forms page drafts', () => {
  it('lists only drafts of forms the person can open now', async () => {
    const { openableDrafts } = await import('@/lib/mobile/forms-hub')
    const drafts = [{ form_id: 'leave', form_name: 'Leave' }, { form_id: 'revoked', form_name: 'Old form' }]
    expect(openableDrafts(drafts, [{ id: 'leave' }, { id: 'buy' }]).map((d) => d.form_id)).toEqual(['leave'])
    expect(openableDrafts(drafts, [])).toEqual([])
  })
})

describe('reports list', () => {
  it('a report is listed only when the viewer can run its source (the run-time rule, as yes / no)', async () => {
    const { canRunReportConfig } = await import('@/lib/mcp/tools/reports')
    const member = ['reports.view', 'tasks.view_own', 'forms.submit', 'data.view']
    expect(canRunReportConfig({ data_source: 'workflow_runs' } as any, member)).toBe(false)
    expect(canRunReportConfig({ data_source: 'workflow_runs' } as any, [...member, 'workflows.view_runs'])).toBe(true)
    expect(canRunReportConfig({ data_source: 'tasks', joins: [{ source: 'workflow_runs' }] } as any, [...member, 'tasks.view_all'])).toBe(false)
    expect(canRunReportConfig({ data_source: 'custom_table_0a000000-0000-4000-8000-000000000001' } as any, member)).toBe(true)
    // An owner-equivalent credential (no permission list) runs everything.
    expect(canRunReportConfig({ data_source: 'workflow_runs' } as any, null)).toBe(true)
    const reads = readFileSync(join(process.cwd(), 'lib/services/ui-reads/reports.ts'), 'utf8')
    expect(reads).toMatch(/'reports\.list'[\s\S]*?canRunReportConfig\(report\.config \?\? \{\}, ctx\.permissions\)/)
  }, 60_000)
})

describe('data rows on a phone', () => {
  type Col = import('@/lib/grid/column-model').GridColumnDef
  const col = (key: string, label: string, control: Col['control'], extra: Partial<Col> = {}): Col => ({ key, label, control, ...extra })

  it('the title is the name-like text column; up to three scannable key fields follow, in view order', async () => {
    const { rowCardLayout } = await import('@/lib/mobile/row-card')
    const columns = [
      col('vendor_id', 'Vendor ID', 'text'), col('name', 'Name', 'text'), col('notes', 'Notes', 'multiline'),
      col('category', 'Category', 'dropdown'), col('iban', 'IBAN', 'text'), col('risk', 'Risk', 'dropdown'),
      col('terms', 'Payment terms', 'number'), col('active', 'Active', 'boolean'), col('contract', 'Contract', 'file'),
    ]
    expect(rowCardLayout(columns)).toEqual({ titleKey: 'name', fieldKeys: ['category', 'risk', 'active'] })
  })

  it('follows the open view: hidden columns are never used; no name column → first text column', async () => {
    const { rowCardLayout } = await import('@/lib/mobile/row-card')
    const columns = [col('name', 'Name', 'text', { hidden: true }), col('ticket', 'Ticket', 'text'), col('opened', 'Opened', 'date'), col('amount', 'Amount', 'currency')]
    expect(rowCardLayout(columns)).toEqual({ titleKey: 'ticket', fieldKeys: ['opened', 'amount'] })
    expect(rowCardLayout([])).toEqual({ titleKey: null, fieldKeys: [] })
  })

  it('filters: the view\'s choice and yes / no columns with the schema\'s choices, at most two', async () => {
    const { rowCardFilters } = await import('@/lib/mobile/row-card')
    const columns = [col('name', 'Name', 'text'), col('risk', 'Risk', 'dropdown'), col('active', 'Active', 'boolean'), col('category', 'Category', 'dropdown')]
    const schema = [{ key: 'name', type: 'text' }, { key: 'risk', type: 'select', options: ['Low', 'Medium', 'High'] }, { key: 'active', type: 'boolean' }, { key: 'category', type: 'select', options: ['IT'] }]
    expect(rowCardFilters(columns, schema)).toEqual([
      { key: 'risk', label: 'Risk', options: [{ value: 'Low', label: 'Low' }, { value: 'Medium', label: 'Medium' }, { value: 'High', label: 'High' }] },
      { key: 'active', label: 'Active', options: [{ value: 'true', label: 'Yes' }, { value: 'false', label: 'No' }] },
    ])
    expect(rowCardFilters([col('risk', 'Risk', 'dropdown', { hidden: true })], schema)).toEqual([])
  })

  it('values read as one short line', async () => {
    const { rowCardText } = await import('@/lib/mobile/row-card')
    expect(rowCardText(true, 'boolean')).toBe('Yes')
    expect(rowCardText(12600, 'currency')).toBe('$12,600.00')
    expect(rowCardText(4200, 'currency', { currency: 'EUR' })).toBe('€4,200.00')
    expect(rowCardText(1234.5, 'number')).toBe('1,234.5')
    expect(rowCardText('2026-11-27', 'date')).toBe('27 Nov 2026')
    expect(rowCardText(['IT', 'Finance'], 'multiselect')).toBe('IT, Finance')
    expect(rowCardText(null, 'text')).toBe('')
    expect(rowCardText('x'.repeat(100), 'text')).toHaveLength(80)
  })

  it('Data is in the phone menu (More) for people with data.view', () => {
    const data = NAV_ITEMS.find((i) => i.href === '/data') as { mobileVisible?: boolean; requiredPermission?: string }
    expect(data.mobileVisible).toBe(true)
    expect(data.requiredPermission).toBe('data.view')
  })
})
