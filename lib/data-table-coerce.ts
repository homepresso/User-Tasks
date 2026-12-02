/**
 * Data table cells typed by their column (custom_tables.columns[].type).
 *
 * The column types a data table offers, and what each stores:
 *
 *   text / longtext  a string (long text also holds structured answers — a
 *                    matrix, a people list, a custom control's JSON — as given)
 *   number           a finite number
 *   date             `YYYY-MM-DD` — a full ISO date-time written to a date column
 *                    is KEPT whole (normalised to UTC), never cut to the day: the
 *                    time is not thrown away; the designer warns about the mismatch
 *                    (lib/workflow-integrity.ts, Map to data event)
 *   datetime         an ISO 8601 instant in UTC (`2026-11-29T21:30:00.000Z`); text
 *                    without a zone is read as UTC (as forms do), a bare date stays a date
 *   boolean          true / false
 *   select           one option (a string)
 *   multiselect      a list of strings (a form's multi-select, text list, ranking …)
 *   file             file objects (a file, or a list of them)
 *   lookup           the looked-up row's value (a string or number)
 *
 * coerceRowCells converts what a write supplies (workflow step, form rule,
 * API) to those shapes when that loses nothing — "42" → 42 in a number
 * column, "yes" → true, a single value → [value] in a multiselect column. A
 * value that does not fit is STORED AS GIVEN (never replaced by null) and
 * reported as a warning, so the step / caller can say so.
 *
 * Pure and isomorphic.
 */

export const DATA_TABLE_COLUMN_TYPES = ['text', 'longtext', 'number', 'date', 'datetime', 'boolean', 'select', 'multiselect', 'file', 'lookup'] as const
export type DataTableColumnKind = (typeof DATA_TABLE_COLUMN_TYPES)[number]

export interface CoercibleColumn { key?: string; name?: string; type?: string; options?: string[] }

export interface CellCoercion {
  value: unknown
  /** Set when the value does not fit the column (it is kept as given). */
  warning?: string
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i

function isBlank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
}

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function realDay(y: number, m: number, d: number): boolean {
  const day = new Date(Date.UTC(y, m - 1, d))
  return day.getUTCFullYear() === y && day.getUTCMonth() === m - 1 && day.getUTCDate() === d
}

/** `YYYY-MM-DD` (a real day) → itself; an ISO date-time → the UTC instant; anything else → null. Zone-less date-times are UTC. */
export function normalizeDateValue(raw: string): { kind: 'date' | 'datetime'; value: string } | null {
  const s = raw.trim()
  const day = DATE_ONLY.exec(s)
  if (day) return realDay(Number(day[1]), Number(day[2]), Number(day[3])) ? { kind: 'date', value: s } : null
  const dt = DATE_TIME.exec(s)
  if (!dt || !realDay(Number(dt[1]), Number(dt[2]), Number(dt[3]))) return null
  const d = new Date(dt[7] ? s.replace(' ', 'T') : `${s.replace(' ', 'T')}Z`)
  return Number.isNaN(d.getTime()) ? null : { kind: 'datetime', value: d.toISOString() }
}

const TRUE_WORDS = new Set(['true', 'yes', 'y', '1', 'on'])
const FALSE_WORDS = new Set(['false', 'no', 'n', '0', 'off'])

function describe(v: unknown): string {
  if (Array.isArray(v)) return 'a list'
  if (isPlain(v)) return 'structured data'
  const s = String(v)
  return `"${s.length > 40 ? `${s.slice(0, 40)}…` : s}"`
}

/** One value for one column (see the module comment). Blank → null (a text column keeps "" as given). */
export function coerceCellValue(column: CoercibleColumn, raw: unknown): CellCoercion {
  const type = String(column.type ?? 'text').toLowerCase()
  if (raw === undefined || raw === null) return { value: null }
  if (typeof raw === 'string' && (type === 'text' || type === 'longtext')) return { value: raw }
  if (isBlank(raw)) return { value: null }
  const keep = (why: string): CellCoercion => ({ value: raw, warning: why })
  switch (type) {
    case 'text': case 'longtext': {
      if (typeof raw === 'string') return { value: raw }
      if (typeof raw === 'number' || typeof raw === 'boolean') return { value: String(raw) }
      // Long text also holds structured answers (a matrix, a people list, a custom control's JSON), shown as JSON.
      if (type === 'longtext' && typeof raw === 'object') return { value: raw }
      return keep(`${describe(raw)} was stored in a text column as it is`)
    }
    case 'number': {
      if (typeof raw === 'number') return Number.isFinite(raw) ? { value: raw } : keep('not a finite number')
      if (typeof raw === 'string') {
        const n = Number(raw.trim().replace(/^[$€£¥]/, '').replace(/,/g, ''))
        if (raw.trim() && Number.isFinite(n)) return { value: n }
      }
      return keep(`${describe(raw)} is not a number`)
    }
    case 'date': case 'datetime': {
      const text = raw instanceof Date ? (Number.isNaN(raw.getTime()) ? '' : raw.toISOString()) : typeof raw === 'string' ? raw : ''
      const parsed = text ? normalizeDateValue(text) : null
      if (parsed) return { value: parsed.value }
      return keep(`${describe(raw)} is not a ${type === 'date' ? 'date (YYYY-MM-DD)' : 'date and time (ISO 8601)'}`)
    }
    case 'boolean': {
      if (typeof raw === 'boolean') return { value: raw }
      if (typeof raw === 'number' && (raw === 0 || raw === 1)) return { value: raw === 1 }
      if (typeof raw === 'string') {
        const s = raw.trim().toLowerCase()
        if (TRUE_WORDS.has(s)) return { value: true }
        if (FALSE_WORDS.has(s)) return { value: false }
      }
      return keep(`${describe(raw)} is not yes / no`)
    }
    case 'select': {
      const one = Array.isArray(raw) && raw.length === 1 ? raw[0] : raw
      if (typeof one !== 'string' && typeof one !== 'number' && typeof one !== 'boolean') return keep(`${describe(raw)} is not one option`)
      const s = String(one)
      if (column.options?.length && !column.options.includes(s)) return { value: s, warning: `"${s.slice(0, 40)}" is not one of the column's options` }
      return { value: s }
    }
    case 'multiselect': {
      let list: unknown[]
      if (Array.isArray(raw)) list = raw
      else if (typeof raw === 'string' && raw.trim().startsWith('[')) {
        try { const parsed = JSON.parse(raw); list = Array.isArray(parsed) ? parsed : [raw] } catch { list = [raw] }
      } else list = [raw]
      if (list.some((v) => v !== null && typeof v === 'object')) return keep('a list of structured items was stored as it is')
      const values = list.filter((v) => !isBlank(v)).map((v) => String(v))
      const unknown = column.options?.length ? values.filter((v) => !column.options!.includes(v)) : []
      return unknown.length ? { value: values, warning: `${unknown.slice(0, 3).map((v) => `"${v.slice(0, 40)}"`).join(', ')} not among the column's options` } : { value: values }
    }
    case 'file': {
      const files = Array.isArray(raw) ? raw : [raw]
      if (files.every((f) => isPlain(f))) return { value: raw }
      return keep(`${describe(raw)} is not a file`)
    }
    case 'lookup': {
      if (typeof raw === 'string' || typeof raw === 'number') return { value: raw }
      return keep(`${describe(raw)} is not a looked-up value`)
    }
    default:
      return { value: raw }
  }
}

export interface RowCoercionWarning { column: string; message: string }

/**
 * Every cell of a row typed by its column (matched by key, then by name for
 * legacy columns). Cells without a column are left alone (the caller reports
 * unknown columns). Returns the new row and the cells that did not fit.
 */
export function coerceRowCells(row: Record<string, unknown>, columns: CoercibleColumn[]): { data: Record<string, unknown>; warnings: RowCoercionWarning[] } {
  const byKey = new Map<string, CoercibleColumn>()
  for (const c of columns) {
    if (c?.name && !byKey.has(c.name)) byKey.set(c.name, c)
  }
  for (const c of columns) if (c?.key) byKey.set(c.key, c)
  const data: Record<string, unknown> = {}
  const warnings: RowCoercionWarning[] = []
  for (const [key, value] of Object.entries(row)) {
    const column = byKey.get(key)
    if (!column) { data[key] = value; continue }
    const out = coerceCellValue(column, value)
    data[key] = out.value
    if (out.warning) warnings.push({ column: key, message: out.warning })
  }
  return { data, warnings }
}
