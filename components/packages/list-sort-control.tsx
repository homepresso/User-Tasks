'use client'

/**
 * The sort control of the Packages page lists (Installed, Authored here,
 * History): a "Sort: …" select and an Asc / Desc switch, as in the Installed
 * library. On a phone it takes its own line (the toolbar wraps).
 */

import { ArrowDownWideNarrow, ArrowUpNarrowWide } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'

export function ListSortControl<S extends string>({ sorts, sort, dir, onSort, onDir, testId, selectClassName = 'w-36' }: {
  sorts: ReadonlyArray<{ value: S; label: string }>
  sort: S
  dir: 'asc' | 'desc'
  onSort: (sort: S) => void
  onDir: (dir: 'asc' | 'desc') => void
  /** data-testid prefix: `<testId>-sort` and `<testId>-dir`. */
  testId: string
  selectClassName?: string
}) {
  const label = sorts.find((s) => s.value === sort)?.label ?? sort
  return (
    <div className="ml-auto flex items-center gap-1.5">
      <Select aria-label="Sort by" wrapperClassName={selectClassName} size="sm" value={sort} onChange={(e) => onSort(e.target.value as S)}
        options={sorts.map((s) => ({ value: s.value, label: `Sort: ${s.label}` }))} data-testid={`${testId}-sort`} />
      <Button variant="secondary" size="sm" onClick={() => onDir(dir === 'asc' ? 'desc' : 'asc')} data-testid={`${testId}-dir`}
        aria-label={`${label}: ${dir === 'asc' ? 'ascending' : 'descending'} (switch)`}
        leadingIcon={dir === 'asc' ? <ArrowUpNarrowWide /> : <ArrowDownWideNarrow />}>
        {dir === 'asc' ? 'Asc' : 'Desc'}
      </Button>
    </div>
  )
}
