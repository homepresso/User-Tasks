/**
 * Settings → Packages → Authored here: search, tag filter, sort and paging
 * of the packages authored in this workspace (pure and isomorphic), the
 * same controls and URL shape as the Installed library (lib/packages/library.ts).
 *
 *  - Search: name, slug, description, author, latest version and tags
 *    (every word must match).
 *  - Tags: any of the chosen tags.
 *  - Sort: name, updated, created, latest version (asc / desc; each sort
 *    has its natural direction: names A→Z, dates and versions newest first).
 *    Packages never built sort after built ones on Latest version.
 *  - URL: `?tab=authored&q=&tag=&sort=&dir=&page=&size=` (keys at their
 *    default are left out). Anything but the page itself goes back to page 1.
 *
 * The list is filtered in the browser: the authored packages read returns
 * every package of the workspace (tens, rarely hundreds).
 */

import { compareSemver } from './semver'
import { pageOf, parsePage, parsePageSize } from './list-paging'

export const AUTHORED_PAGE_SIZES = [25, 50, 100] as const
const DEFAULT_PAGE_SIZE = 25

export type AuthoredSort = 'name' | 'updated' | 'created' | 'version'
export type AuthoredDir = 'asc' | 'desc'

export const AUTHORED_SORTS: ReadonlyArray<{ value: AuthoredSort; label: string; dir: AuthoredDir }> = [
  { value: 'name', label: 'Name', dir: 'asc' },
  { value: 'updated', label: 'Updated', dir: 'desc' },
  { value: 'created', label: 'Created', dir: 'desc' },
  { value: 'version', label: 'Latest version', dir: 'desc' },
]

export interface AuthoredRow {
  id: string
  name: string
  slug?: string | null
  description?: string | null
  author?: string | null
  latest_version?: string | null
  tags?: string[] | null
  created_at?: string | null
  updated_at?: string | null
}

export interface AuthoredFilters {
  q: string
  tags: string[]
  sort: AuthoredSort
  dir: AuthoredDir
  page: number
  pageSize: number
}

export const DEFAULT_AUTHORED_FILTERS: AuthoredFilters = { q: '', tags: [], sort: 'name', dir: 'asc', page: 1, pageSize: DEFAULT_PAGE_SIZE }

type ParamsLike = { get(name: string): string | null }

const SORT_VALUES = AUTHORED_SORTS.map((s) => s.value) as string[]
const sortDir = (sort: AuthoredSort): AuthoredDir => AUTHORED_SORTS.find((s) => s.value === sort)!.dir
const list = (value: string | null): string[] => (value ? value.split(',').map((v) => v.trim()).filter(Boolean) : [])

export function parseAuthoredFilters(params: ParamsLike): AuthoredFilters {
  const sortRaw = params.get('sort') ?? ''
  const sort = (SORT_VALUES.includes(sortRaw) ? sortRaw : DEFAULT_AUTHORED_FILTERS.sort) as AuthoredSort
  const dirRaw = params.get('dir')
  return {
    q: (params.get('q') ?? '').slice(0, 200),
    tags: list(params.get('tag')).slice(0, 20),
    sort,
    dir: dirRaw === 'asc' || dirRaw === 'desc' ? dirRaw : sortDir(sort),
    page: parsePage(params.get('page')),
    pageSize: parsePageSize(params.get('size'), AUTHORED_PAGE_SIZES, DEFAULT_PAGE_SIZE),
  }
}

/** The list's URL query (other params in `base`, e.g. tab, are kept). */
export function serializeAuthoredFilters(f: AuthoredFilters, base?: URLSearchParams | string): string {
  const out = new URLSearchParams(base)
  for (const key of ['q', 'tag', 'sort', 'dir', 'page', 'size']) out.delete(key)
  if (f.q.trim()) out.set('q', f.q.trim())
  if (f.tags.length) out.set('tag', f.tags.join(','))
  if (f.sort !== DEFAULT_AUTHORED_FILTERS.sort) out.set('sort', f.sort)
  if (f.dir !== sortDir(f.sort)) out.set('dir', f.dir)
  if (f.page > 1) out.set('page', String(f.page))
  if (f.pageSize !== DEFAULT_PAGE_SIZE) out.set('size', String(f.pageSize))
  return out.toString()
}

/** One change applied: a new sort takes its natural direction; anything but the page goes back to page 1. */
export function nextAuthoredFilters(f: AuthoredFilters, patch: Partial<AuthoredFilters>): AuthoredFilters {
  const next = { ...f, ...patch }
  if (patch.sort && !patch.dir) next.dir = sortDir(patch.sort)
  if (!('page' in patch)) next.page = 1
  return next
}

export function hasAuthoredFilters(f: AuthoredFilters): boolean {
  return Boolean(f.q.trim() || f.tags.length)
}

export function clearAuthoredFilters(f: AuthoredFilters): AuthoredFilters {
  return { ...f, q: '', tags: [], page: 1 }
}

export function matchesAuthored(row: AuthoredRow, f: AuthoredFilters): boolean {
  const terms = f.q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length) {
    const text = [row.name, row.slug, row.description, row.author, row.latest_version, row.latest_version ? `v${row.latest_version}` : null, ...(row.tags ?? [])]
      .filter(Boolean).join('\n').toLowerCase()
    if (!terms.every((term) => text.includes(term))) return false
  }
  if (f.tags.length) {
    const tags = new Set((row.tags ?? []).map((t) => t.toLowerCase()))
    if (!f.tags.some((t) => tags.has(t.toLowerCase()))) return false
  }
  return true
}

const time = (value: string | null | undefined) => (value ? Date.parse(value) || 0 : 0)

function versionOrder(a: string | null | undefined, b: string | null | undefined): number {
  if (!a || !b) return 0
  try { return compareSemver(a, b) } catch { return a.localeCompare(b) }
}

export function compareAuthored(a: AuthoredRow, b: AuthoredRow, sort: AuthoredSort, dir: AuthoredDir): number {
  const byName = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  if (sort === 'version' && Boolean(a.latest_version) !== Boolean(b.latest_version)) {
    // Never built: last in either direction.
    return a.latest_version ? -1 : 1
  }
  let c: number
  switch (sort) {
    case 'updated': c = time(a.updated_at ?? a.created_at) - time(b.updated_at ?? b.created_at); break
    case 'created': c = time(a.created_at) - time(b.created_at); break
    case 'version': c = versionOrder(a.latest_version, b.latest_version); break
    default: c = byName
  }
  if (c === 0) return byName
  return dir === 'desc' ? -c : c
}

/** Filter, sort and cut one page (the page is clamped to the last one). */
export function queryAuthored<R extends AuthoredRow>(rows: readonly R[], f: AuthoredFilters): { rows: R[]; total: number; page: number } {
  const matched = rows.filter((row) => matchesAuthored(row, f)).sort((a, b) => compareAuthored(a, b, f.sort, f.dir))
  const { rows: pageRows, total, page } = pageOf(matched, f.page, f.pageSize)
  return { rows: pageRows, total, page }
}

/** Every tag used by the authored packages (first spelling wins), A→Z. */
export function authoredTags(rows: readonly AuthoredRow[]): string[] {
  const tags = new Map<string, string>()
  for (const row of rows) for (const tag of row.tags ?? []) if (!tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag)
  return [...tags.values()].sort((a, b) => a.localeCompare(b))
}
