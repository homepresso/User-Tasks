'use client'

/**
 * <ResultView>: a reference / object / workflow value as a TABLE by default,
 * with JSON one click away (R2). The Table | JSON choice is remembered
 * (localStorage `ut:result-view-mode`). A wrapper response shows the most
 * likely list of records, with a "Rows from" choice for the others; a single
 * object shows as Field | Value; lists and objects inside a cell open in place.
 * Paging keys next to the rows are called out, so one page is never mistaken
 * for every row. Model: lib/data-sources/result-table.
 */

import { useMemo, useState, type ReactNode } from 'react'
import { ArrowLeft, Braces, Check, Copy, Table as TableIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { IconButton } from '@/components/ui/icon-button'
import { Select } from '@/components/ui/select'
import { Badge } from '@/components/ui/badge'
import { JsonViewer } from '@/components/integrations/json-viewer'
import { isNestedCell, resultCell, resultCellText, resultTable, type ResultTable } from '@/lib/data-sources/result-table'

export type ResultViewMode = 'table' | 'json'

const MODE_KEY = 'ut:result-view-mode'

function readMode(): ResultViewMode {
  try { return globalThis.localStorage?.getItem(MODE_KEY) === 'json' ? 'json' : 'table' } catch { return 'table' }
}

/** The remembered Table | JSON choice (table unless the person picked JSON). */
export function useResultViewMode(defaultMode?: ResultViewMode): [ResultViewMode, (mode: ResultViewMode) => void] {
  const [mode, setMode] = useState<ResultViewMode>(() => defaultMode ?? (typeof window === 'undefined' ? 'table' : readMode()))
  return [mode, (next) => {
    setMode(next)
    try { globalThis.localStorage?.setItem(MODE_KEY, next) } catch { /* storage unavailable */ }
  }]
}

export interface ResultViewProps {
  value: unknown
  title?: ReactNode
  /** HTTP status: a badge in the header. */
  status?: number | null
  /** Extra header text (timing, stats). */
  meta?: ReactNode
  /** The level the rows come from (controlled); undefined = automatic. */
  rowsPath?: string | null
  onRowsPathChange?: (path: string) => void
  /** Header actions, given the table as shown (e.g. "Create reference from these rows"). */
  actions?: (table: ResultTable) => ReactNode
  /** Rows shown (default 100). */
  maxRows?: number
  maxHeightClass?: string
  /** Smaller chrome (workflow run variables). */
  compact?: boolean
  /** Force a mode instead of the remembered one. */
  defaultMode?: ResultViewMode
  /** Nested-by-source rows: header groups (e.g. object aliases) get a top header row. */
  groupHeaders?: boolean
  emptyText?: ReactNode
  className?: string
  'data-testid'?: string
}

export function ResultView({
  value, title = 'Response', status, meta, rowsPath, onRowsPathChange, actions, maxRows, maxHeightClass = 'max-h-96',
  compact = false, defaultMode, groupHeaders = true, emptyText, className, ...rest
}: ResultViewProps) {
  const [mode, setMode] = useResultViewMode(defaultMode)
  const [localPath, setLocalPath] = useState<string | undefined>(undefined)
  // Lists / objects opened from a cell — for this value only (a new value starts at the top).
  const [inspected, setInspected] = useState<{ of: unknown; stack: Array<{ label: string; value: unknown }> }>({ of: value, stack: [] })
  const inspect = inspected.of === value ? inspected.stack : []
  const setInspect = (stack: Array<{ label: string; value: unknown }>) => setInspected({ of: value, stack })
  const [copied, setCopied] = useState(false)
  // A primitive / text body reads best as text.
  const textual = value === null || value === undefined || typeof value !== 'object'
  const effectiveMode: ResultViewMode = textual ? 'json' : mode
  const path = rowsPath !== undefined && rowsPath !== null ? rowsPath : localPath
  const shown = inspect.length ? inspect[inspect.length - 1].value : value
  const table = useMemo(() => resultTable(shown, { rowsPath: inspect.length ? undefined : path, maxRows }), [shown, path, maxRows, inspect.length])


  const setPath = (p: string) => { if (onRowsPathChange) onRowsPathChange(p); else setLocalPath(p) }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '')
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard blocked */ }
  }

  const header = (
    <div className={cn('flex flex-wrap items-center gap-2 border-b border-border-subtle', compact ? 'px-1.5 py-0.5' : 'px-2 py-1')}>
      {title && <span className="text-xs font-medium text-fg">{title}</span>}
      {status != null && <Badge tone={status < 300 ? 'success' : status < 400 ? 'neutral' : 'danger'} className="num">{status}</Badge>}
      {effectiveMode === 'table' && table.mode === 'rows' && (
        <span className="num text-xs text-fg-muted" data-result-count>{table.total === 1 ? '1 row' : `${table.total} rows`}{table.rowsPath ? <> from <code className="font-mono">{table.rowsPath}</code></> : null}</span>
      )}
      {meta != null && <span className="inline-flex items-center gap-1.5 text-xs text-fg-muted">{meta}</span>}
      <div className="flex-1" />
      {effectiveMode === 'table' && !inspect.length && table.levels.length > 0 && (
        <Select size="sm" wrapperClassName="w-auto max-w-64" aria-label="Rows from" value={table.rowsPath ?? ''} data-result-rows-from
          onChange={(e) => setPath(e.target.value)}
          options={[
            { value: '', label: 'The whole response (one record)' },
            ...table.levels.filter((l) => l.path !== '').map((l) => ({ value: l.path, label: `Rows from ${l.label}` })),
          ]} />
      )}
      {actions?.(table)}
      {!textual && (
        <SegmentedControl size="sm" aria-label="Show as" value={effectiveMode} onValueChange={setMode}
          options={[{ value: 'table', icon: <TableIcon className="size-3.5" />, text: 'Table' }, { value: 'json', icon: <Braces className="size-3.5" />, text: 'JSON' }]} />
      )}
      <IconButton size="sm" label={copied ? 'Copied' : 'Copy JSON'} icon={copied ? <Check /> : <Copy />} onClick={() => void copy()} />
    </div>
  )

  return (
    <div className={cn('overflow-hidden rounded-md border border-border-subtle bg-panel', className)} data-result-view data-mode={effectiveMode} data-testid={rest['data-testid']}>
      {header}
      {effectiveMode === 'json' ? (
        <JsonViewer value={value} title={textual ? 'Value' : 'JSON'} maxHeightClass={maxHeightClass} className="rounded-none border-0" />
      ) : (
        <div className={cn('overflow-auto', maxHeightClass)}>
          {inspect.length > 0 && (
            <div className="flex items-center gap-1.5 border-b border-border-subtle bg-subtle px-2 py-1 text-xs">
              <button type="button" className="inline-flex items-center gap-1 font-medium text-primary-text" onClick={() => setInspect(inspect.slice(0, -1))} data-result-back>
                <ArrowLeft className="size-3" aria-hidden /> Back
              </button>
              <code className="truncate font-mono text-fg-muted">{inspect.map((i) => i.label).join(' › ')}</code>
            </div>
          )}
          <ResultTableBody table={table} compact={compact} groupHeaders={groupHeaders} emptyText={emptyText}
            onInspect={(label, v) => setInspect([...inspect, { label, value: v }])} />
        </div>
      )}
      {effectiveMode === 'table' && table.paging.length > 0 && !inspect.length && (
        <p className="border-t border-border-subtle bg-subtle px-2 py-1 text-xs text-fg-muted" data-result-paging>
          This response pages its results ({table.paging.map((p) => p.path).join(', ')}): the table shows this page only.
        </p>
      )}
    </div>
  )
}

function ResultTableBody({ table, compact, groupHeaders, emptyText, onInspect }: {
  table: ResultTable; compact: boolean; groupHeaders: boolean; emptyText?: ReactNode
  onInspect: (label: string, value: unknown) => void
}) {
  const cellPad = compact ? 'px-1.5 py-0.5' : 'px-2 py-1'
  if (table.mode === 'empty') return <p className="p-3 text-center text-xs text-fg-muted">{emptyText ?? 'Empty: nothing came back.'}</p>
  if (table.mode === 'value') return <p className="whitespace-pre-wrap break-words p-2 font-mono text-xs text-fg">{String(table.value)}</p>
  if (table.mode === 'rows' && table.total === 0) return <p className="p-3 text-center text-xs text-fg-muted">{emptyText ?? 'No rows at this level.'}</p>

  const groups = groupHeaders && table.columns.some((c) => c.group)
    ? table.columns.reduce<Array<{ group: string; span: number }>>((acc, c) => {
      const g = c.group ?? ''
      if (acc.length && acc[acc.length - 1].group === g) acc[acc.length - 1].span++
      else acc.push({ group: g, span: 1 })
      return acc
    }, [])
    : null
  const cell = (row: Record<string, unknown>, key: string, rowLabel: string) => {
    const v = resultCell(row, key)
    if (isNestedCell(v)) {
      return (
        <button type="button" className="rounded-full border border-border px-1.5 font-mono text-2xs text-fg-muted hover:border-primary hover:text-primary-text"
          onClick={() => onInspect(`${rowLabel}.${key}`, v)} data-result-chip={key}>{resultCellText(v)}</button>
      )
    }
    return <span className={cn(v === null || v === undefined || v === '' ? 'text-fg-subtle' : undefined)}>{resultCellText(v)}</span>
  }
  return (
    <table className="w-full border-collapse text-xs" aria-label={table.mode === 'record' ? 'Record' : 'Rows'}>
      <thead className="sticky top-0 z-[1] bg-subtle">
        {groups && (
          <tr>{groups.map((g, i) => <th key={i} colSpan={g.span} className={cn('border-b border-border-subtle text-left font-mono text-2xs font-semibold text-fg-muted', cellPad)}>{g.group}</th>)}</tr>
        )}
        <tr>
          {table.columns.map((c) => (
            <th key={c.key} className={cn('whitespace-nowrap border-b border-border-subtle text-left font-mono text-2xs font-medium text-fg-muted', cellPad, c.type === 'number' && 'text-right')}>
              {groups && c.group ? c.key.slice(c.group.length + 1) : c.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {table.rows.map((row, i) => (
          <tr key={i} className="border-b border-border-subtle last:border-0">
            {table.columns.map((c) => (
              <td key={c.key} className={cn('max-w-72 truncate whitespace-nowrap align-top text-fg', cellPad, c.type === 'number' && 'num text-right', table.mode === 'record' && c.key === 'field' && 'font-mono text-fg-muted')}
                title={typeof resultCell(row, c.key) === 'string' ? String(resultCell(row, c.key)) : undefined}>
                {table.mode === 'record' && c.key === 'field' ? String(row.field) : cell(row, c.key, table.mode === 'record' ? String(row.field) : `[${i}]`)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
      {(table.rows.length < table.total || table.columnsTruncated) && (
        <tfoot>
          <tr><td colSpan={table.columns.length} className={cn('text-fg-muted', cellPad)} data-result-truncated>
            {table.rows.length < table.total && <>Showing {table.rows.length} of {table.total} {table.mode === 'record' ? 'fields' : 'rows'}. </>}
            {table.columnsTruncated && <>Showing the first {table.columns.length} columns. </>}
            Switch to JSON for everything.
          </td></tr>
        </tfoot>
      )}
    </table>
  )
}

/** Compact <ResultView> for a list of records inside another view (workflow run variables); anything else → null. */
export function isTabularValue(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.some((v) => v !== null && typeof v === 'object' && !Array.isArray(v))
}

