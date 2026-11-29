'use client'

/**
 * Settings → Packages → Authored here: the packages authored in this
 * workspace as a table, with search, tag filter, sort, paging and the
 * result count (lib/packages/authored.ts for the rules and the URL state) —
 * the same controls as the Installed library. The rows (details, Edit,
 * Build version, the row menu) are the caller's (`renderRow`).
 *
 * URL: read once after hydration and written with history.replaceState, as
 * the Installed library (the page switches tabs without remounting the route).
 */

import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react'
import { EmptyState } from '@/components/ui/empty-state'
import { SearchInput } from '@/components/ui/input'
import { Pagination } from '@/components/ui/list-controls'
import { TagFilterMenu } from '@/components/ui/list-tags'
import { Table, TBody, THead } from '@/components/ui/table'
import {
  AUTHORED_PAGE_SIZES, AUTHORED_SORTS, authoredTags, clearAuthoredFilters, DEFAULT_AUTHORED_FILTERS, hasAuthoredFilters, nextAuthoredFilters,
  parseAuthoredFilters, queryAuthored, serializeAuthoredFilters, type AuthoredFilters, type AuthoredRow,
} from '@/lib/packages/authored'
import { ListSortControl } from './list-sort-control'

export function AuthoredLibrary<R extends AuthoredRow>({ packages, columns, renderRow }: {
  packages: R[]
  /** Header cells. */
  columns: ReactNode
  renderRow: (pkg: R, row: { onTagClick: (tag: string) => void }) => ReactNode
}) {
  const [filters, setFilters] = useState<AuthoredFilters>(DEFAULT_AUTHORED_FILTERS)
  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- one-time read of the URL after hydration */
    setFilters(parseAuthoredFilters(new URLSearchParams(window.location.search)))
  }, [])
  const update = (patch: Partial<AuthoredFilters>) => {
    setFilters((current) => {
      const next = nextAuthoredFilters(current, patch)
      const query = serializeAuthoredFilters(next, window.location.search)
      window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}`)
      return next
    })
  }
  const tags = useMemo(() => authoredTags(packages), [packages])
  const result = useMemo(() => queryAuthored(packages, filters), [packages, filters])
  const filtered = hasAuthoredFilters(filters)
  const toggleTag = (tag: string) => {
    const on = filters.tags.some((t) => t.toLowerCase() === tag.toLowerCase())
    update({ tags: on ? filters.tags.filter((t) => t.toLowerCase() !== tag.toLowerCase()) : [...filters.tags, tag] })
  }

  return (
    <div className="space-y-3" data-testid="authored-library">
      <div className="flex flex-wrap items-center gap-2" role="search" aria-label="Authored packages">
        <SearchInput value={filters.q} onValueChange={(q) => update({ q })} placeholder="Search name, slug, description, tags…" aria-label="Search authored packages"
          wrapperClassName="w-full md:max-w-xs" data-testid="authored-search" />
        <TagFilterMenu tags={tags} selected={filters.tags} onChange={(next) => update({ tags: next })} />
        <ListSortControl sorts={AUTHORED_SORTS} sort={filters.sort} dir={filters.dir} testId="authored" selectClassName="w-44"
          onSort={(sort) => update({ sort })} onDir={(dir) => update({ dir })} />
      </div>
      {filtered && (
        <p className="num text-xs text-fg-muted" aria-live="polite" data-testid="authored-count">
          {result.total} of {packages.length} packages
          <button type="button" className="ml-2 text-primary-text underline underline-offset-2" onClick={() => update(clearAuthoredFilters(filters))}>Clear filters</button>
        </p>
      )}
      {result.total === 0 ? (
        <EmptyState size="sm" variant="no-results" title="No packages match" description="Try other words or fewer tags." action={{ label: 'Clear filters', onClick: () => update(clearAuthoredFilters(filters)) }} />
      ) : (
        <Table label="Authored packages">
          <THead><tr>{columns}</tr></THead>
          <TBody>
            {result.rows.map((pkg) => <Fragment key={pkg.id}>{renderRow(pkg, { onTagClick: toggleTag })}</Fragment>)}
          </TBody>
        </Table>
      )}
      <Pagination page={result.page} pageSize={filters.pageSize} total={result.total} noun="packages"
        onPageChange={(page) => update({ page })} onPageSizeChange={(pageSize) => update({ pageSize })}
        pageSizeOptions={AUTHORED_PAGE_SIZES} pageSizeResetsPage={false} />
    </div>
  )
}
