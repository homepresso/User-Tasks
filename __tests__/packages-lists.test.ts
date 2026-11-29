/**
 * The Packages page lists (Installed, Authored here, History, the gallery
 * picker): consistent search, sort, paging and counts.
 *
 *  - lib/packages/list-paging: one page (clamped), URL page / size parsing,
 *    the gallery's "Show more" window that starts again when filters change;
 *  - lib/packages/authored: Authored here search, tags, sort (name, updated,
 *    created, latest version: never built last), paging and the URL round trip;
 *  - lib/services/package-events: History search (each word in one of the
 *    columns, escaped) and time order (newest first by default, oldest first,
 *    unknown refused), on a recording PostgREST fake;
 *  - lib/services/package-installs listPackageLibrary: the total count of
 *    installs comes back with the capped list;
 *  - wiring: every list uses Pagination with the page-size choice (no extra
 *    page reset), the gallery shows more in steps, the history CSV job keeps
 *    the search and order, and phones hide the secondary columns.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Call = { table: string; method: string; args: unknown[] }
const calls: Call[] = []
let responses: Record<string, { data: unknown; count?: number | null }> = {}

/** A PostgREST builder that records every call and resolves to the table's canned response. */
function builder(table: string) {
  const target: Record<string, unknown> = {}
  const proxy: any = new Proxy(target, {
    get(_t, prop: string) {
      if (prop === 'then') {
        const response = responses[table] ?? { data: [] }
        return (resolve: (v: unknown) => void) => resolve({ data: response.data, error: null, count: response.count ?? null })
      }
      return (...args: unknown[]) => { calls.push({ table, method: prop, args }); return proxy }
    },
  })
  return proxy
}
const fakeDb = { from: (table: string) => builder(table) }

vi.mock('@/lib/services/_shared', async (orig) => ({
  ...(await orig<typeof import('@/lib/services/_shared')>()),
  serviceRoleClient: async () => fakeDb,
}))

import type { ServiceContext } from '@/lib/services/context'
import { eventOrder, eventSearchWords, listPackageEvents } from '@/lib/services/package-events'
import { listPackageLibrary } from '@/lib/services/package-installs'
import { LIBRARY_MAX } from '@/lib/packages/library'
import { pageOf, parsePage, parsePageSize, showMore, showMoreWindow } from '@/lib/packages/list-paging'
import {
  authoredTags, clearAuthoredFilters, DEFAULT_AUTHORED_FILTERS, hasAuthoredFilters, nextAuthoredFilters, parseAuthoredFilters, queryAuthored,
  serializeAuthoredFilters, type AuthoredFilters, type AuthoredRow,
} from '@/lib/packages/authored'

const ctx = { tenantId: 't1', actorId: 'u1', permissions: null, authKind: 'session', source: 'ui' } as unknown as ServiceContext
const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8')

beforeEach(() => { calls.length = 0; responses = {} })

describe('list paging', () => {
  const rows = Array.from({ length: 53 }, (_, i) => i)
  it('cuts one page and clamps the page to 1 … last', () => {
    expect(pageOf(rows, 1, 25)).toMatchObject({ total: 53, page: 1, pages: 3 })
    expect(pageOf(rows, 3, 25).rows).toEqual([50, 51, 52])
    expect(pageOf(rows, 9, 25).page).toBe(3)
    expect(pageOf(rows, 0, 25).page).toBe(1)
    expect(pageOf([], 4, 25)).toMatchObject({ rows: [], total: 0, page: 1, pages: 1 })
  })
  it('parses page and size from the URL', () => {
    expect(parsePage('3')).toBe(3)
    expect(parsePage('-1')).toBe(1)
    expect(parsePage('2.5')).toBe(1)
    expect(parsePage(null)).toBe(1)
    expect(parsePageSize('50', [25, 50, 100], 25)).toBe(50)
    expect(parsePageSize('7', [25, 50, 100], 25)).toBe(25)
  })
  it('show more grows by a step and starts again when the filters change', () => {
    const first = showMoreWindow(null, 'a', 24, 60)
    expect(first).toMatchObject({ shown: 24, remaining: 36 })
    const more = showMore(first.state, 'a', 24)
    expect(showMoreWindow(more, 'a', 24, 60)).toMatchObject({ shown: 48, remaining: 12 })
    expect(showMoreWindow(showMore(more, 'a', 24), 'a', 24, 60)).toMatchObject({ shown: 60, remaining: 0 })
    // New search / filter / sort: back to the first step.
    expect(showMoreWindow(more, 'b', 24, 60)).toMatchObject({ shown: 24, remaining: 36 })
    expect(showMoreWindow(null, 'a', 24, 5)).toMatchObject({ shown: 5, remaining: 0 })
  })
})

describe('Authored here', () => {
  const pkg = (over: Partial<AuthoredRow> & { id: string; name: string }): AuthoredRow => ({
    slug: over.id, description: null, author: null, latest_version: null, tags: [], created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', ...over,
  })
  const ROWS = [
    pkg({ id: 'invoice', name: 'Invoice approval', latest_version: '1.10.0', tags: ['finance', 'AP'], description: 'Two-step approval', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-11-20T00:00:00Z' }),
    pkg({ id: 'crm', name: 'crm intake', latest_version: '1.2.0', tags: ['sales'], created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-02T00:00:00Z' }),
    pkg({ id: 'draft', name: 'Draft solution', author: 'Ada', created_at: '2026-11-25T00:00:00Z', updated_at: '2026-11-25T00:00:00Z' }),
    pkg({ id: 'expenses', name: 'Expenses', latest_version: '2.0.0', tags: ['finance'], created_at: '2026-08-01T00:00:00Z', updated_at: '2026-10-15T00:00:00Z' }),
  ]
  const f = (over: Partial<AuthoredFilters> = {}): AuthoredFilters => ({ ...DEFAULT_AUTHORED_FILTERS, ...over })
  const ids = (over: Partial<AuthoredFilters> = {}) => queryAuthored(ROWS, f(over)).rows.map((r) => r.id)

  it('searches name, slug, description, author, version and tags (every word)', () => {
    expect(ids({ q: 'two-step' })).toEqual(['invoice'])
    expect(ids({ q: 'v1.10' })).toEqual(['invoice'])
    expect(ids({ q: 'ada' })).toEqual(['draft'])
    expect(ids({ q: 'finance approval' })).toEqual(['invoice'])
    expect(ids({ q: 'CRM' })).toEqual(['crm'])
    expect(ids({ q: 'nothing like it' })).toEqual([])
  })
  it('filters by any of the chosen tags (case-insensitive) and lists the tags', () => {
    expect(ids({ tags: ['ap', 'sales'] })).toEqual(['crm', 'invoice'])
    expect(authoredTags(ROWS)).toEqual(['AP', 'finance', 'sales'])
  })
  it('sorts by name, updated, created and latest version (never built last)', () => {
    expect(ids()).toEqual(['crm', 'draft', 'expenses', 'invoice'])
    expect(ids({ sort: 'name', dir: 'desc' })).toEqual(['invoice', 'expenses', 'draft', 'crm'])
    expect(ids({ sort: 'updated', dir: 'desc' })).toEqual(['draft', 'invoice', 'crm', 'expenses'])
    expect(ids({ sort: 'created', dir: 'asc' })).toEqual(['expenses', 'invoice', 'crm', 'draft'])
    expect(ids({ sort: 'version', dir: 'desc' })).toEqual(['expenses', 'invoice', 'crm', 'draft'])
    expect(ids({ sort: 'version', dir: 'asc' })).toEqual(['crm', 'invoice', 'expenses', 'draft'])
  })
  it('a new sort takes its natural direction; anything but the page goes back to page 1', () => {
    expect(nextAuthoredFilters(f(), { sort: 'updated' })).toMatchObject({ sort: 'updated', dir: 'desc', page: 1 })
    expect(nextAuthoredFilters(f({ page: 3 }), { pageSize: 50 })).toMatchObject({ pageSize: 50, page: 1 })
    expect(nextAuthoredFilters(f({ page: 3 }), { tags: ['x'] }).page).toBe(1)
    expect(nextAuthoredFilters(f(), { page: 2 }).page).toBe(2)
  })
  it('pages and clamps', () => {
    const many = Array.from({ length: 60 }, (_, i) => pkg({ id: `p${i}`, name: `Package ${String(i).padStart(2, '0')}` }))
    expect(queryAuthored(many, f({ page: 3 }))).toMatchObject({ total: 60, page: 3 })
    expect(queryAuthored(many, f({ page: 3 })).rows).toHaveLength(10)
    expect(queryAuthored(many, f({ page: 7 })).page).toBe(3)
  })
  it('round-trips the URL, leaves defaults out, keeps tab and drops unknown values', () => {
    const filters = f({ q: 'invoice', tags: ['finance'], sort: 'version', dir: 'asc', page: 2, pageSize: 50 })
    const query = serializeAuthoredFilters(filters, 'tab=authored')
    expect(query).toContain('tab=authored')
    expect(parseAuthoredFilters(new URLSearchParams(query))).toEqual(filters)
    expect(serializeAuthoredFilters(f(), 'tab=authored')).toBe('tab=authored')
    // The tags dialog links here with ?tab=authored&q=<name>.
    expect(parseAuthoredFilters(new URLSearchParams('tab=authored&q=Invoice%20approval'))).toMatchObject({ q: 'Invoice approval', sort: 'name', page: 1 })
    expect(parseAuthoredFilters(new URLSearchParams('sort=evil&dir=sideways&size=9&page=x'))).toMatchObject({ sort: 'name', dir: 'asc', pageSize: 25, page: 1 })
  })
  it('clear keeps sort and size', () => {
    const cleared = clearAuthoredFilters(f({ q: 'x', tags: ['a'], sort: 'created', pageSize: 100, page: 4 }))
    expect(hasAuthoredFilters(cleared)).toBe(false)
    expect(cleared).toMatchObject({ sort: 'created', pageSize: 100, page: 1 })
  })
})

describe('History read: search and order', () => {
  const eventCalls = () => calls.filter((c) => c.table === 'package_events')
  it('newest first by default, with paging and the total', async () => {
    responses.package_events = { data: [{ id: 'e1', actor_id: null }], count: 7 }
    const result = await listPackageEvents(ctx, {}, { limit: 25, offset: 25 })
    expect(result.total).toBe(7)
    const orders = eventCalls().filter((c) => c.method === 'order')
    expect(orders.map((c) => c.args)).toEqual([['created_at', { ascending: false }], ['id', { ascending: false }]])
    expect(eventCalls().find((c) => c.method === 'range')?.args).toEqual([25, 49])
    expect(eventCalls().some((c) => c.method === 'or')).toBe(false)
  })
  it('oldest first when asked; an unknown order is refused', async () => {
    await listPackageEvents(ctx, { order: 'asc' }, { limit: 50, offset: 0 })
    expect(eventCalls().filter((c) => c.method === 'order').map((c) => c.args[1])).toEqual([{ ascending: true }, { ascending: true }])
    expect(eventOrder(undefined)).toBe('desc')
    await expect(listPackageEvents(ctx, { order: 'sideways' }, { limit: 50, offset: 0 })).rejects.toThrow(/Unknown order/)
  })
  it('each search word must be in one of the columns, escaped for PostgREST', async () => {
    await listPackageEvents(ctx, { q: '  invoice 50%_off(x) ' }, { limit: 50, offset: 0 })
    const ors = eventCalls().filter((c) => c.method === 'or').map((c) => String(c.args[0]))
    expect(ors).toHaveLength(2)
    expect(ors[0]).toBe('package_name.ilike.%invoice%,package_slug.ilike.%invoice%,summary.ilike.%invoice%,error.ilike.%invoice%,from_version.ilike.%invoice%,to_version.ilike.%invoice%')
    // Wildcards escaped, the characters that delimit or() filters removed.
    expect(ors[1]).toContain('package_name.ilike.%50\\%\\_off x %')
    expect(ors[1]).not.toMatch(/[()]/)
    expect(eventSearchWords('a b c d e f g')).toHaveLength(5)
    expect(eventSearchWords('   ')).toEqual([])
  })
  it('search combines with the other filters', async () => {
    await listPackageEvents(ctx, { q: 'crm', action: 'upgrade', status: 'failed' }, { limit: 50, offset: 0 })
    const methods = eventCalls().map((c) => c.method)
    expect(methods).toContain('or')
    expect(eventCalls().filter((c) => c.method === 'in').map((c) => c.args[0])).toEqual(['action', 'status'])
  })
})

describe('Installed read: total with the capped list', () => {
  it('returns every install count, and capped when more than LIBRARY_MAX', async () => {
    const rows = Array.from({ length: LIBRARY_MAX + 1 }, (_, i) => ({ id: `i${i}`, package_uid: `p${i}`, name: `P${i}`, version: '1.0.0', status: 'complete', source: 'file', installed_at: '2026-11-01T00:00:00Z' }))
    responses.package_installs = { data: rows, count: 1234 }
    const result = await listPackageLibrary(ctx)
    expect(result).toMatchObject({ capped: true, total: 1234 })
    expect(result.installs).toHaveLength(LIBRARY_MAX)
    const select = calls.find((c) => c.table === 'package_installs' && c.method === 'select')
    expect(select?.args[1]).toEqual({ count: 'exact' })
    // A stable order (installed_at, then id) so the cut is deterministic.
    expect(calls.filter((c) => c.table === 'package_installs' && c.method === 'order').map((c) => c.args[0])).toEqual(['installed_at', 'id'])
  })
  it('not capped: total is the list length', async () => {
    responses.package_installs = { data: [{ id: 'i1', package_uid: 'p1', name: 'P1', version: '1.0.0', status: 'complete', source: 'file' }], count: 1 }
    expect(await listPackageLibrary(ctx)).toMatchObject({ capped: false, total: 1 })
    responses.package_installs = { data: [], count: 0 }
    expect(await listPackageLibrary(ctx)).toMatchObject({ capped: false, total: 0, installs: [] })
  })
})

describe('wiring', () => {
  it('Installed, Authored here and History offer a page size without the extra page reset', () => {
    for (const file of ['components/packages/installed-library.tsx', 'components/packages/authored-library.tsx', 'components/packages/package-history.tsx']) {
      const src = read(file)
      expect(src, file).toMatch(/<Pagination[\s\S]*?onPageSizeChange=[\s\S]*?pageSizeResetsPage=\{false\}[\s\S]*?\/>/)
    }
    // History remembers the page size per user.
    expect(read('components/packages/package-history.tsx')).toContain("usePersistedChoice('packages-history-page-size'")
  })
  it('Authored here is a table with sort, search and tags; Edit and Build version stay reachable on a phone', () => {
    const lib = read('components/packages/authored-library.tsx')
    expect(lib).toContain('<ListSortControl')
    expect(lib).toContain('<TagFilterMenu')
    expect(lib).toContain('data-testid="authored-search"')
    const settings = read('components/packages/packages-settings.tsx')
    expect(settings).toContain('<AuthoredLibrary')
    expect(settings).not.toContain('AuthoredCard')
    // Desktop buttons hidden on phones, the same actions in the row menu there.
    expect(settings).toMatch(/onClick=\{onEdit\} className="max-md:hidden">Edit</)
    expect(settings).toMatch(/onSelect=\{onEdit\} className="md:hidden">Edit</)
    expect(settings).toMatch(/data-testid="build-version" className="max-md:hidden"/)
    expect(settings).toMatch(/onSelect=\{\(\) => setBuildOpen\(true\)\} className="md:hidden">Build version</)
    // The versions read waits for the row to be opened.
    expect(settings).toMatch(/getPackageAction\(pkg\.id\)[\s\S]{0,160}enabled: expanded \|\| elsewhereOpen/)
  })
  it('each tab keeps its own list state in the URL', () => {
    const settings = read('components/packages/packages-settings.tsx')
    expect(settings).toContain('TAB_PARAM_KEYS')
    expect(settings).not.toMatch(/setTab\('authored'\)|setTab\('history'\)/)
  })
  it('the gallery shows more in steps with the count', () => {
    const src = read('components/packages/gallery-picker.tsx')
    expect(src).toContain('showMoreWindow(windowState, windowKey, GALLERY_STEP, packages.length)')
    expect(src).toContain('data-testid="gallery-show-more"')
    expect(src).toContain('visible.map(')
  })
  it('the history CSV job keeps the search and the order', () => {
    const job = read('lib/user-jobs/kinds/packages.ts')
    expect(job).toMatch(/q: z\.string\(\)\.max\(200\)\.nullish\(\)/)
    expect(job).toMatch(/order: z\.enum\(\['asc', 'desc'\]\)\.nullish\(\)/)
  })
  it('phones hide the secondary columns', () => {
    const settings = read('components/packages/packages-settings.tsx')
    expect(settings).toContain('<TH col="text" className="max-md:hidden">Source</TH>')
    expect(read('components/packages/package-history.tsx')).toContain('<TH col="people" className="max-md:hidden">By</TH>')
  })
})
