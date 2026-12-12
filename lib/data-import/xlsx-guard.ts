/**
 * Server-side size check of an .xlsx before ExcelJS loads it (data-table
 * import). Server only (node:zlib).
 *
 * The upload cap (DATA_IMPORT_LIMITS.maxBytes, 25 MB by default) is on the COMPRESSED
 * file. ExcelJS inflates every part and builds a cell model of the whole
 * workbook in memory, and the row limit was only checked after that: an
 * 8.5 MB workbook of 150,000 rows x 20 columns (138 MB of sheet XML) took
 * 6.7 s and 1.5 GB of memory before it was refused (2026-11-28 review). A
 * few uploads at once would take the server down.
 *
 * This reads the zip's central directory and streams each worksheet through
 * inflate (constant memory), counting <row> and <c> elements, and refuses the
 * workbook as soon as a limit is passed.
 */
import { crc32, createInflateRaw } from 'node:zlib'
import { DATA_IMPORT_LIMITS, ImportFileError } from './parse'
import { limitValue } from '@/lib/limits/state'

export interface XlsxGuardLimits { maxSheetRows: number; maxCells: number; maxInflatedBytes: number }

export const XLSX_GUARD_LIMITS: Readonly<XlsxGuardLimits> = {
  /** Rows of one sheet (blank rows included; the importer's own check allows twice maxRows). */
  get maxSheetRows() { return DATA_IMPORT_LIMITS.maxRows * 2 },
  /** Cells of the whole workbook (ExcelJS keeps an object per cell): instance limit imports.xlsx_max_cells. */
  // Default: 100,000 data rows of 100 columns, plus the header row and a little room.
  get maxCells() { return limitValue('imports.xlsx_max_cells') },
  /** Inflated bytes of all parts together: instance limit imports.xlsx_max_inflated_bytes. */
  get maxInflatedBytes() { return limitValue('imports.xlsx_max_inflated_bytes') },
}

interface ZipEntry { name: string; method: number; compressedSize: number; uncompressedSize: number; localOffset: number; cdStart: number; cdLength: number }

function readEntries(buf: Buffer): ZipEntry[] {
  return readZip(buf).entries
}

function readZip(buf: Buffer): { entries: ZipEntry[]; eocd: number; cdOffset: number } {
  // End of central directory: the last record with this signature.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new ImportFileError('This is not a readable .xlsx workbook. Save it as .xlsx (Excel Workbook) or CSV and try again.')
  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const entries: ZipEntry[] = []
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ImportFileError('This is not a readable .xlsx workbook. Save it as .xlsx (Excel Workbook) or CSV and try again.')
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    entries.push({
      cdStart: p,
      cdLength: 46 + nameLen + extraLen + commentLen,
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      uncompressedSize: buf.readUInt32LE(p + 24),
      localOffset: buf.readUInt32LE(p + 42),
      name: buf.toString('utf8', p + 46, p + 46 + nameLen),
    })
    p += 46 + nameLen + extraLen + commentLen
  }
  return { entries, eocd, cdOffset: buf.readUInt32LE(eocd + 16) }
}

const PART_ORDER = [/^\[Content_Types\]\.xml$/, /^_rels\/\.rels$/, /^xl\/_rels\/workbook\.xml\.rels$/, /^xl\/workbook\.xml$/, /^xl\/sharedStrings\.xml$/, /^xl\/styles\.xml$/]

/**
 * The same workbook with its parts reordered so the workbook, its rels, the
 * shared strings and the styles come before the sheets (bytes copied as
 * they are; only offsets change). ExcelJS's streaming reader then reads each
 * sheet as it is unpacked. Excel and ExcelJS write the shared strings (and
 * ExcelJS the workbook) AFTER the sheets, which made the reader park every
 * sheet in a temp file first — a path that read no workbook at all under
 * the test runner — and could read dates as numbers when the styles came
 * after a sheet.
 */
export function reorderXlsxParts(bytes: Uint8Array): Uint8Array {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const { entries, eocd, cdOffset } = readZip(buf)
  const byOffset = [...entries].sort((a, b) => a.localOffset - b.localOffset)
  const span = new Map<ZipEntry, [number, number]>()
  byOffset.forEach((e, i) => span.set(e, [e.localOffset, i + 1 < byOffset.length ? byOffset[i + 1].localOffset : cdOffset]))
  const rank = (e: ZipEntry) => { const i = PART_ORDER.findIndex((re) => re.test(e.name)); return i < 0 ? PART_ORDER.length : i }
  const ordered = byOffset.map((e, i) => ({ e, i })).sort((a, b) => rank(a.e) - rank(b.e) || a.i - b.i).map((x) => x.e)
  const parts: Buffer[] = []
  const newOffset = new Map<ZipEntry, number>()
  let at = 0
  for (const e of ordered) {
    const [from, to] = span.get(e)!
    newOffset.set(e, at)
    parts.push(buf.subarray(from, to))
    at += to - from
  }
  // No shared strings part (a workbook of numbers only): the reader would park
  // every sheet in a temp file waiting for one. Add an empty one, first.
  const extra: Array<{ name: Buffer; data: Buffer; offset: number }> = []
  if (!entries.some((e) => e.name === 'xl/sharedStrings.xml')) {
    const name = Buffer.from('xl/sharedStrings.xml')
    const data = Buffer.from('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="0" uniqueCount="0"/>')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(data), 14)
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26)
    parts.unshift(local, name, data)
    const shift = local.length + name.length + data.length
    for (const e of ordered) newOffset.set(e, newOffset.get(e)! + shift)
    at += shift
    extra.push({ name, data, offset: 0 })
  }
  const cdStart = at
  for (const x of extra) {
    const record = Buffer.alloc(46)
    record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt32LE(crc32(x.data), 16)
    record.writeUInt32LE(x.data.length, 20); record.writeUInt32LE(x.data.length, 24); record.writeUInt16LE(x.name.length, 28); record.writeUInt32LE(x.offset, 42)
    parts.push(record, x.name)
    at += record.length + x.name.length
  }
  for (const e of entries) {
    const record = Buffer.from(buf.subarray(e.cdStart, e.cdStart + e.cdLength))
    record.writeUInt32LE(newOffset.get(e)!, 42)
    parts.push(record)
    at += record.length
  }
  const end = Buffer.from(buf.subarray(eocd))
  end.writeUInt16LE(entries.length + extra.length, 8)
  end.writeUInt16LE(entries.length + extra.length, 10)
  end.writeUInt32LE(at - cdStart, 12)
  end.writeUInt32LE(cdStart, 16)
  parts.push(end)
  return new Uint8Array(Buffer.concat(parts))
}

function entryData(buf: Buffer, entry: ZipEntry): Buffer {
  const p = entry.localOffset
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) throw new ImportFileError('This is not a readable .xlsx workbook. Save it as .xlsx (Excel Workbook) or CSV and try again.')
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28)
  return buf.subarray(start, Math.min(buf.length, start + entry.compressedSize))
}

const ROW_RE = /<(?:[A-Za-z_][\w.-]*:)?row[\s>/]/g
const CELL_RE = /<(?:[A-Za-z_][\w.-]*:)?c[\s>/]/g
const STRING_ITEM_RE = /<(?:[A-Za-z_][\w.-]*:)?si[\s>/]/g
const TAIL = 32

function countMatches(re: RegExp, text: string, after: number): number {
  let n = 0
  re.lastIndex = 0
  for (let m = re.exec(text); m; m = re.exec(text)) if (m.index + m[0].length > after) n++
  return n
}

class TooBig extends Error {}

/** Throws ImportFileError when the workbook is over a limit; resolves otherwise. */
export async function assertXlsxWithinLimits(bytes: Uint8Array, limits: Readonly<XlsxGuardLimits> = XLSX_GUARD_LIMITS): Promise<void> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const entries = readEntries(buf)
  let inflatedTotal = 0
  let cells = 0
  let strings = 0
  for (const entry of entries) {
    const isSheet = /^xl\/worksheets\/[^/]+\.xml$/i.test(entry.name)
    // Shared strings: ExcelJS keeps one value per <si> (the streaming reader
    // caches them all), so they get the cell budget too — a real workbook
    // never has more distinct strings than cells (pen test 2026-12-09 IMP-6:
    // 128 MB of one-letter strings passed the guard).
    const isStrings = /^xl\/sharedStrings\.xml$/i.test(entry.name)
    let rows = 0
    let tail = ''
    const scan = (chunk: Buffer) => {
      inflatedTotal += chunk.length
      if (inflatedTotal > limits.maxInflatedBytes) throw new TooBig(`The workbook is too large once unpacked (over ${Math.round(limits.maxInflatedBytes / 1048576)} MB). Split it into smaller files or save it as CSV.`)
      if (isStrings) {
        const text = tail + chunk.toString('latin1')
        strings += countMatches(STRING_ITEM_RE, text, tail.length)
        tail = text.slice(-TAIL)
        if (strings > limits.maxCells) throw new TooBig(`The workbook has more than ${limits.maxCells.toLocaleString('en-US')} text values. Split it into smaller files or save it as CSV.`)
        return
      }
      if (!isSheet) return
      const text = tail + chunk.toString('latin1')
      rows += countMatches(ROW_RE, text, tail.length)
      cells += countMatches(CELL_RE, text, tail.length)
      tail = text.slice(-TAIL)
      if (rows > limits.maxSheetRows + 1) throw new TooBig(`The sheet has more than ${DATA_IMPORT_LIMITS.maxRows.toLocaleString('en-US')} rows. Split it into smaller files.`)
      if (cells > limits.maxCells) throw new TooBig(`The workbook has more than ${limits.maxCells.toLocaleString('en-US')} cells. Split it into smaller files or save it as CSV.`)
    }
    const data = entryData(buf, entry)
    try {
      if (entry.method === 0) scan(data)
      else if (entry.method === 8) {
        await new Promise<void>((resolve, reject) => {
          const inflate = createInflateRaw()
          inflate.on('data', (chunk: Buffer) => {
            try { scan(chunk) } catch (error) { inflate.destroy(); reject(error) }
          })
          inflate.on('error', () => reject(new ImportFileError('This is not a readable .xlsx workbook. Save it as .xlsx (Excel Workbook) or CSV and try again.')))
          inflate.on('end', () => resolve())
          inflate.end(data)
        })
      } else {
        throw new ImportFileError('This is not a readable .xlsx workbook. Save it as .xlsx (Excel Workbook) or CSV and try again.')
      }
    } catch (error) {
      if (error instanceof TooBig) throw new ImportFileError(error.message)
      throw error
    }
  }
  // Every shared string a real workbook keeps is used by a cell: far more
  // strings than cells is padding for the reader's string cache (IMP-6).
  if (strings > cells + SHARED_STRINGS_SLACK) throw new ImportFileError(`The workbook has ${strings.toLocaleString('en-US')} text values but only ${cells.toLocaleString('en-US')} cells. Save it again from Excel or as CSV.`)
}

/** Unused shared strings tolerated (Excel keeps a few after edits). */
const SHARED_STRINGS_SLACK = 10_000

/** What ExcelJS's streaming reader does not keep about a sheet: merged ranges, and formula cells whose cached result is a boolean or an error. */
export interface SheetExtras {
  merges: string[]
  booleanRefs: Set<string>
  errorRefs: Map<string, string>
}

const MERGE_RE = /<(?:[A-Za-z_][\w.-]*:)?mergeCell\b[^>]*\bref="([A-Z]+\d+(?::[A-Z]+\d+)?)"/g
const TYPED_CELL_RE = /<(?:[A-Za-z_][\w.-]*:)?c\b([^>]*)>/g
const ERROR_VALUE_RE = /<(?:[A-Za-z_][\w.-]*:)?c\b[^>]*\br="([A-Z]+\d+)"[^>]*\bt="e"[^>]*>(?:(?!<\/(?:[A-Za-z_][\w.-]*:)?c>)[\s\S]){0,4000}?<(?:[A-Za-z_][\w.-]*:)?v>([^<]*)</g
const EXTRAS_TAIL = 4096

/** Stream one part (e.g. xl/worksheets/sheet2.xml) through inflate and collect its SheetExtras. */
export async function scanSheetExtras(bytes: Uint8Array, partName: string): Promise<SheetExtras> {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const entry = readEntries(buf).find((e) => e.name === partName)
  const extras: SheetExtras = { merges: [], booleanRefs: new Set(), errorRefs: new Map() }
  if (!entry) return extras
  let tail = ''
  const scan = (chunk: Buffer) => {
    const text = tail + chunk.toString('latin1')
    const after = tail.length
    for (const re of [MERGE_RE, TYPED_CELL_RE, ERROR_VALUE_RE]) re.lastIndex = 0
    for (let m = MERGE_RE.exec(text); m; m = MERGE_RE.exec(text)) if (m.index + m[0].length > after) extras.merges.push(m[1])
    for (let m = TYPED_CELL_RE.exec(text); m; m = TYPED_CELL_RE.exec(text)) {
      if (m.index + m[0].length <= after || !/\bt="b"/.test(m[1])) continue
      const ref = /\br="([A-Z]+\d+)"/.exec(m[1])
      if (ref) extras.booleanRefs.add(ref[1])
    }
    for (let m = ERROR_VALUE_RE.exec(text); m; m = ERROR_VALUE_RE.exec(text)) if (m.index + m[0].length > after) extras.errorRefs.set(m[1], m[2])
    tail = text.slice(-EXTRAS_TAIL)
  }
  const data = entryData(buf, entry)
  if (entry.method === 0) scan(data)
  else {
    await new Promise<void>((resolve, reject) => {
      const inflate = createInflateRaw()
      inflate.on('data', scan)
      inflate.on('error', reject)
      inflate.on('end', () => resolve())
      inflate.end(data)
    })
  }
  return extras
}
