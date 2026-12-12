/**
 * Row limits of API reference reads — one set of rules for every caller.
 *
 *   reference Row limit (custom: request_config.custom.max_rows)
 *     default 1,000 (what every reference returned before limits were
 *     configurable); presets 100 … 50,000 or any number up to the ceiling.
 *   caller limit (an app widget's max_rows, a report's source_max_rows, the
 *     executor's `maxRows`): at most the reference's limit; never raises it.
 *   workspace ceiling (instance limit references.max_rows_ceiling, default
 *     50,000; per workspace): nothing reads more, whatever is stored.
 *   read size (references.max_read_bytes, default 64 MB): a read that grows
 *     past it while following pages stops and is marked truncated.
 *
 * effective = min(caller ?? reference, reference, ceiling).
 *
 * A read that stopped at its limit (rows were left behind, or may have been)
 * is `truncated`; widgets and reports show rowLimitNote().
 *
 * Pure and client-safe (limit values are passed in, or read through the
 * browser-safe lib/limits/state).
 */

import { limitValue } from '@/lib/limits/state'
import { DEFAULT_ROW_LIMIT, DEFAULT_ROW_LIMIT_CEILING, ROW_LIMIT_HARD_MAX } from './row-limit-constants'

export {
  DEFAULT_ROW_LIMIT, REFERENCE_DEFAULT_WIDGET_ROWS, ROW_LIMIT_PRESETS, DEFAULT_ROW_LIMIT_CEILING, ROW_LIMIT_HARD_MAX, DEFAULT_READ_BYTES,
} from './row-limit-constants'

export interface RowLimitSettings {
  /** references.max_rows_ceiling for the workspace. */
  ceiling: number
  /** references.max_read_bytes for the workspace. */
  maxBytes: number
}

/** The workspace's ceiling and read size (instance limits; per workspace overrides apply). */
export function rowLimitSettings(tenantId?: string | null): RowLimitSettings {
  const opts = tenantId !== undefined ? { tenantId } : {}
  return {
    ceiling: limitValue('references.max_rows_ceiling', opts),
    maxBytes: limitValue('references.max_read_bytes', opts),
  }
}

const positive = (v: unknown): number | null => {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n >= 1 ? n : null
}

/** A stored row limit, as saved: a whole number from 1 to ROW_LIMIT_HARD_MAX (null: not set). */
export function storedRowLimit(value: unknown): number | null {
  const n = positive(value)
  return n === null ? null : Math.min(n, ROW_LIMIT_HARD_MAX)
}

/** The reference's own limit: its max_rows (default 1,000), within the ceiling. */
export function referenceRowLimit(maxRows: unknown, ceiling: number = DEFAULT_ROW_LIMIT_CEILING): number {
  const cap = Math.max(1, Math.floor(ceiling))
  return Math.min(positive(maxRows) ?? DEFAULT_ROW_LIMIT, cap)
}

/** What a read returns at most: the caller's limit (if any) within the reference's, within the ceiling. */
export function effectiveRowLimit(opts: { reference: unknown; requested?: unknown; ceiling?: number }): number {
  const ref = referenceRowLimit(opts.reference, opts.ceiling ?? DEFAULT_ROW_LIMIT_CEILING)
  const asked = positive(opts.requested)
  return asked === null ? ref : Math.min(asked, ref)
}

/**
 * The note a widget or report shows when a read stopped at its limit: which
 * limit to raise — the reference's (default), or the widget's / report's own
 * when that is the lower one.
 */
export function rowLimitNote(limit: number, raise: 'reference' | 'widget' | 'report' = 'reference'): string {
  const n = Math.max(0, Math.floor(limit)).toLocaleString('en-US')
  const where = raise === 'widget' ? 'this widget\'s row limit' : raise === 'report' ? 'the report\'s source row limit' : 'the row limit on the reference'
  return `Showing the first ${n} rows: raise ${where} to include the rest`
}

/** "1,000 rows" / "50,000 rows". */
export function rowLimitLabel(n: number): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'row' : 'rows'}`
}
