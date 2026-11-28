/**
 * .xlsx for the data-table import on the SERVER, with ExcelJS's streaming
 * reader (server only: node:stream).
 *
 * ./xlsx (the browser preview's parser) loads the whole workbook into
 * ExcelJS's object model: about 11 bytes of memory per byte of sheet XML,
 * an object per cell, every sheet. This reads the sheets as they are
 * unpacked and keeps only the chosen sheet's non-empty values, as strings,
 * so memory follows the cells that hold something, not the model.
 *
 * Same output as ./xlsx (lib/data-import/xlsx.ts), checked by
 * __tests__/xlsx-stream-parity.test.ts:
 *  - the sheet is the first in the workbook's own order unless one is named;
 *  - the first used row is the header row; the used range is the box around
 *    every non-empty value (leading empty rows / columns dropped);
 *  - values through plainValue (lib/excel): shared and rich text as text,
 *    dates as ISO 8601, formulas as their cached result, errors as text;
 *  - merged ranges: every cell of the range shows the top-left value, as
 *    ExcelJS's model reports them (getCell().value of a merged cell);
 *  - a formula's boolean / error result as TRUE / FALSE / the error text.
 * The streaming reader drops merges and the type of a formula's result, so
 * a second streamed pass over the chosen sheet's XML recovers them.
 */
import { Readable } from 'node:stream'
import ExcelJS from 'exceljs'
import { plainValue } from '@/lib/excel'
import { checkFileSize, DATA_IMPORT_LIMITS, finish, ImportFileError, type ParsedImportFile } from './parse'
import { reorderXlsxParts, scanSheetExtras } from './xlsx-guard'

const UNREADABLE = 'This is not a readable .xlsx workbook. Save it as .xlsx (Excel Workbook) or CSV and try again.'

type Text = (v: ReturnType<typeof plainValue>) => string
const text: Text = (v) => (v === null ? '' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v))

/* eslint-disable @typescript-eslint/no-explicit-any -- ExcelJS's stream reader is untyped here */

/** Read one sheet (default: the first) of an .xlsx file, streaming. */
export async function parseXlsxStreaming(bytes: Uint8Array, options: { sheet?: string | null } = {}): Promise<ParsedImportFile> {
  checkFileSize(bytes.byteLength)
  let ordered: Uint8Array
  try {
    ordered = reorderXlsxParts(bytes)
  } catch {
    throw new ImportFileError(UNREADABLE)
  }
  const wanted = options.sheet?.trim() || null
  const reader: any = new (ExcelJS as any).stream.xlsx.WorkbookReader(
    Readable.from([Buffer.from(ordered.buffer, ordered.byteOffset, ordered.byteLength)]),
    { sharedStrings: 'cache', hyperlinks: 'ignore', styles: 'cache', worksheets: 'emit', entries: 'ignore' },
  )

  // Non-empty values of the chosen sheet: row number -> values by column
  // (a sparse array: far less memory per cell than a Map).
  const cells = new Map<number, string[]>()
  let top = Infinity, bottom = 0
  let chosen: string | null = null
  const seenNames: string[] = []

  try {
    for await (const ws of reader) {
      const name = String(ws.name ?? '')
      seenNames.push(name)
      // The workbook's own sheet order (workbook.xml), not the zip's.
      const first = reader.model?.sheets?.[0]?.name ?? null
      const target = wanted ?? first ?? seenNames[0]
      if (chosen !== null || name !== target) continue // unread: the reader drains it
      chosen = name
      for await (const row of ws) {
        const r = Number(row.number)
        let values: string[] | undefined
        row.eachCell({ includeEmpty: false }, (cell: any, c: number) => {
          const v = plainValue(formulaDateResult(cell, reader.properties?.model?.date1904 === true))
          if (v === null || v === '') return
          ;(values ??= [])[c] = text(v)
        })
        if (!values) continue
        cells.set(r, values)
        if (r < top) top = r
        if (r > bottom) bottom = r
        // Blank rows are dropped later; this only stops a runaway sheet early.
        if (bottom - top > DATA_IMPORT_LIMITS.maxRows * 2) {
          throw new ImportFileError(`The sheet has more than ${DATA_IMPORT_LIMITS.maxRows.toLocaleString('en-US')} rows. Split it into smaller files.`)
        }
      }
    }
  } catch (error) {
    if (error instanceof ImportFileError) throw error
    throw new ImportFileError(UNREADABLE)
  }

  const sheets: string[] = Array.isArray(reader.model?.sheets) && reader.model.sheets.length
    ? reader.model.sheets.map((s: any) => String(s.name))
    : seenNames
  if (!sheets.length) throw new ImportFileError('The workbook has no sheets')
  const name = wanted ?? sheets[0]
  if (chosen === null) {
    if (!sheets.includes(name)) throw new ImportFileError(`The workbook has no sheet named "${name}" (sheets: ${sheets.join(', ')})`)
    throw new ImportFileError(`The sheet "${name}" is empty`)
  }

  // What the streaming reader drops (merged ranges; boolean / error results
  // of formulas), read from the sheet's XML in a second streamed pass.
  const rId = reader.model?.sheets?.find((s: any) => String(s.name) === chosen)?.rId
  const rel = (reader.workbookRels ?? []).find((x: any) => x.Id === rId)
  if (rel?.Target) {
    const part = String(rel.Target).replace(/^\//, '').replace(/^(?!xl\/)/, 'xl/')
    const extras = await scanSheetExtras(ordered, part).catch(() => null)
    if (extras) applyExtras(cells, extras)
  }

  let left = Infinity, right = 0
  top = Infinity
  bottom = 0
  for (const [r, values] of cells) {
    let any = false
    values.forEach((v, c) => {
      if (v === undefined) return
      any = true
      if (c < left) left = c
      if (c > right) right = c
    })
    if (!any) continue
    if (r < top) top = r
    if (r > bottom) bottom = r
  }
  if (bottom === 0) throw new ImportFileError(`The sheet "${name}" is empty`)
  if (right - left + 1 > DATA_IMPORT_LIMITS.maxColumns) throw new ImportFileError(`The sheet has ${right - left + 1} columns; the limit is ${DATA_IMPORT_LIMITS.maxColumns}`)

  const width = right - left + 1
  const matrix: string[][] = []
  for (let r = top; r <= bottom; r++) {
    const values = cells.get(r)
    const out: string[] = new Array(width)
    for (let c = 0; c < width; c++) out[c] = values?.[c + left] ?? ''
    cells.delete(r)
    matrix.push(out)
  }
  const [headers, ...rows] = matrix
  return finish({ format: 'xlsx', headers, rows, sheets, sheet: name })
}

function decodeRef(ref: string): { row: number; col: number } {
  const m = /^([A-Z]+)(\d+)$/.exec(ref)!
  let col = 0
  for (const ch of m[1]) col = col * 26 + (ch.charCodeAt(0) - 64)
  return { row: Number(m[2]), col }
}

function applyExtras(cells: Map<number, string[]>, extras: import('./xlsx-guard').SheetExtras): void {
  const set = (row: number, col: number, value: string) => {
    let values = cells.get(row)
    if (!values) cells.set(row, (values = []))
    values[col] = value
  }
  // A formula's boolean result arrives as 1 / 0.
  for (const ref of extras.booleanRefs) {
    const { row, col } = decodeRef(ref)
    const v = cells.get(row)?.[col]
    if (v === '1') set(row, col, 'TRUE')
    else if (v === '0') set(row, col, 'FALSE')
  }
  // A formula's error result arrives as NaN.
  for (const [ref, error] of extras.errorRefs) {
    const { row, col } = decodeRef(ref)
    if (error) set(row, col, error)
  }
  // Merged ranges: every cell shows the top-left cell's value (as ExcelJS's model does).
  for (const range of extras.merges) {
    const [a, b = a] = range.split(':')
    const from = decodeRef(a)
    const to = decodeRef(b)
    const master = cells.get(from.row)?.[from.col]
    if (master === undefined) continue
    for (let r = from.row; r <= to.row; r++) for (let c = from.col; c <= to.col; c++) if (r !== from.row || c !== from.col) set(r, c, master)
  }
}

/** ExcelJS's isDateFmt: date / time characters outside quotes and [..]. */
function isDateFmt(fmt: unknown): boolean {
  if (typeof fmt !== 'string' || !fmt) return false
  return /[ymdhMsb]+/.test(fmt.replace(/\[[^\]]*]/g, '').replace(/"[^"]*"/g, ''))
}

/**
 * A formula's numeric result in a date-formatted cell as a Date, as the
 * whole-workbook reader gives it (the streaming reader leaves the number).
 */
function formulaDateResult(cell: any, date1904: boolean): any {
  const value = cell?.value
  if (!value || typeof value !== 'object' || !('formula' in value || 'sharedFormula' in value)) return value
  if (typeof value.result !== 'number' || !isDateFmt(cell.numFmt)) return value
  return { ...value, result: new Date(Math.round((value.result - 25569 + (date1904 ? 1462 : 0)) * 24 * 3600 * 1000)) }
}
