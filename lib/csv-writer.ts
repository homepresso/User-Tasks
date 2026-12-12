/**
 * The one CSV / TSV writer (pen test 2026-12-09 IMP-7: the workflow CSV write
 * step built its own lines without the formula guard every export had).
 * Client-safe: no server imports.
 *
 * - Formula guard (on by default): a TEXT cell starting with = + - @ tab or
 *   CR gets a leading apostrophe, so a spreadsheet shows it as text instead
 *   of evaluating it. Numbers and booleans are written as they are (-5 stays
 *   a number). Turn it off only for text that is not opened as a
 *   spreadsheet (a model prompt, the grid's own clipboard round trip).
 * - Quoting: a cell with the delimiter, a quote, CR / LF, or leading /
 *   trailing whitespace is quoted, with quotes doubled.
 * - null / undefined are empty; objects are JSON.
 *
 * __tests__/csv-writer.test.ts rejects hand-rolled CSV builders elsewhere.
 */

export type CsvValue = unknown

export interface CsvOptions {
  /** Cell separator (default `,`). */
  delimiter?: string
  /** Line separator (default CRLF). */
  lineEnd?: string
  /** Prefix a UTF-8 byte order mark (Excel then reads UTF-8). */
  bom?: boolean
  /** Formula guard (default true). */
  guard?: boolean
  /** Quote every cell. */
  quoteAll?: boolean
  /** End with a line separator. */
  trailingNewline?: boolean
}

/** Leading characters a spreadsheet would evaluate. */
export const CSV_FORMULA_START = /^[=+\-@\t\r]/

/** A text value made safe to open in a spreadsheet ("'=SUM(…)"). */
export function guardCsvText(text: string): string {
  return CSV_FORMULA_START.test(text) ? `'${text}` : text
}

/** Undo guardCsvText on import ("'=SUM" → "=SUM"; only for the characters it protects). */
export function unguardCsvText(text: string): string {
  return text.length > 1 && text[0] === "'" && CSV_FORMULA_START.test(text.slice(1)) ? text.slice(1) : text
}

/** One cell, guarded and quoted. */
export function csvCell(value: CsvValue, options: CsvOptions = {}): string {
  const delimiter = options.delimiter ?? ','
  let text: string
  if (value === null || value === undefined) text = ''
  else if (typeof value === 'string') text = options.guard === false ? value : guardCsvText(value)
  else if (typeof value === 'object' && !(value instanceof Date)) text = options.guard === false ? JSON.stringify(value) : guardCsvText(JSON.stringify(value) ?? '')
  else text = value instanceof Date ? value.toISOString() : String(value)
  const needsQuotes = options.quoteAll || text.includes(delimiter) || /["\r\n]/.test(text) || /^\s|\s$/.test(text)
  return needsQuotes ? `"${text.replace(/"/g, '""')}"` : text
}

/** Rows (first row usually the header) as CSV text. */
export function toCsvText(rows: ReadonlyArray<ReadonlyArray<CsvValue>>, options: CsvOptions = {}): string {
  const delimiter = options.delimiter ?? ','
  const lineEnd = options.lineEnd ?? '\r\n'
  const body = rows.map((row) => row.map((v) => csvCell(v, options)).join(delimiter)).join(lineEnd)
  return `${options.bom ? '﻿' : ''}${body}${options.trailingNewline && rows.length ? lineEnd : ''}`
}

/** Objects as CSV: `columns` (default every key of the first row), header first. */
export function objectsToCsv(rows: ReadonlyArray<Record<string, unknown>>, columns?: readonly string[], options: CsvOptions = {}): string {
  const keys = columns ?? Object.keys(rows[0] ?? {})
  return toCsvText([keys, ...rows.map((row) => keys.map((k) => row?.[k]))], options)
}
