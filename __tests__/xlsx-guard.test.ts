/**
 * .xlsx size check before ExcelJS loads a workbook (2026-11-28 review): the
 * 10 MB upload cap is on the compressed file, and ExcelJS built the whole
 * workbook in memory before the row limit was checked (an 8.5 MB, 150,000-row
 * workbook: 1.5 GB of memory, 6.7 s). Now rows / cells are counted while
 * the sheets stream through inflate.
 */
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { assertXlsxWithinLimits, XLSX_GUARD_LIMITS } from '@/lib/data-import/xlsx-guard'
import { ImportFileError } from '@/lib/data-import/parse'
import { readImportFile } from '@/lib/services/data-import'

async function workbook(rows: number, cols: number): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Data')
  ws.addRow(Array.from({ length: cols }, (_, i) => `Col ${i}`))
  for (let r = 0; r < rows; r++) ws.addRow(Array.from({ length: cols }, (_, c) => `r${r}c${c}`))
  return new Uint8Array(await wb.xlsx.writeBuffer() as ArrayBuffer)
}

describe('assertXlsxWithinLimits', () => {
  it('passes a workbook under the limits', async () => {
    await expect(assertXlsxWithinLimits(await workbook(300, 5), { ...XLSX_GUARD_LIMITS, maxSheetRows: 400, maxCells: 2_000 })).resolves.toBeUndefined()
  })

  it('refuses a sheet over the row limit, before parsing it', async () => {
    const err = await assertXlsxWithinLimits(await workbook(1_200, 2), { ...XLSX_GUARD_LIMITS, maxSheetRows: 1_000 }).catch((e) => e)
    expect(err).toBeInstanceOf(ImportFileError)
    expect(err.message).toMatch(/more than 50,000 rows/)
  })

  it('refuses a workbook over the cell limit', async () => {
    const err = await assertXlsxWithinLimits(await workbook(200, 20), { ...XLSX_GUARD_LIMITS, maxCells: 1_000 }).catch((e) => e)
    expect(err.message).toMatch(/more than 1,000 cells/)
  })

  it('refuses a workbook that unpacks past the byte limit', async () => {
    const err = await assertXlsxWithinLimits(await workbook(200, 20), { ...XLSX_GUARD_LIMITS, maxInflatedBytes: 10_000 }).catch((e) => e)
    expect(err.message).toMatch(/too large once unpacked/)
  })

  it('refuses bytes that are not a zip', async () => {
    await expect(assertXlsxWithinLimits(new TextEncoder().encode('PK not really a zip'))).rejects.toBeInstanceOf(ImportFileError)
  })

  it('the import still reads an ordinary workbook', async () => {
    const parsed = await readImportFile(await workbook(250, 4), { file_name: 'orders.xlsx' } as never)
    expect(parsed.headers).toEqual(['Col 0', 'Col 1', 'Col 2', 'Col 3'])
    expect(parsed.rows).toHaveLength(250)
  })
})

/* ── Pen test 2026-12-09 IMP-4 / IMP-5 / IMP-6 ── */

import { writeZip } from '@/lib/packages/zip'
import { vi } from 'vitest'

const XLSX_PARTS: Array<[string, string]> = [
  ['[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/></Types>'],
  ['_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
  ['xl/workbook.xml', '<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="S" sheetId="1" r:id="rId1"/></sheets></workbook>'],
  ['xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>'],
  ['xl/worksheets/sheet1.xml', '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>'],
]
/** PoC imp-xlsx-sharedstrings: a tiny sheet with `n` shared strings. */
function sharedStringsBomb(n: number): Uint8Array {
  const sst = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${'<si><t>a</t></si>'.repeat(n)}</sst>`
  return writeZip([...XLSX_PARTS, ['xl/sharedStrings.xml', sst] as [string, string]].map(([path, data]) => ({ path, data: Buffer.from(data) })))
}

describe('shared strings, the ExcelJS loader and agent files', () => {
  it('counts shared strings against the cell budget (IMP-6)', async () => {
    await expect(assertXlsxWithinLimits(sharedStringsBomb(500), { ...XLSX_GUARD_LIMITS, maxCells: 1_000 })).resolves.toBeUndefined()
    const err = await assertXlsxWithinLimits(sharedStringsBomb(5_000), { ...XLSX_GUARD_LIMITS, maxCells: 1_000 }).catch((e) => e)
    expect(err.message).toMatch(/more than 1,000 text values/)
    // Within the budget, but far more strings than cells (the PoC's shape).
    const padded = await assertXlsxWithinLimits(sharedStringsBomb(20_000), XLSX_GUARD_LIMITS).catch((e) => e)
    expect(padded.message).toMatch(/20,000 text values but only 1 cells/)
  })

  it('loadWorkbook runs the guard itself (IMP-5)', async () => {
    vi.resetModules()
    vi.doMock('@/lib/limits/state', async (orig) => {
      const real = await orig<typeof import('@/lib/limits/state')>()
      return { ...real, limitValue: (key: string, o?: any) => (key === 'imports.xlsx_max_cells' ? 1_000 : real.limitValue(key, o)) }
    })
    const { loadWorkbook } = await import('@/lib/excel')
    await expect(loadWorkbook(await workbook(200, 20))).rejects.toThrow(/more than 1,000 cells/)
    await expect(loadWorkbook(sharedStringsBomb(5_000))).rejects.toThrow(/text values/)
    await expect(loadWorkbook(await workbook(10, 3))).resolves.toBeTruthy()
    await expect(loadWorkbook(new TextEncoder().encode('a,b\n1,2'))).rejects.toThrow(/Not a readable \.xlsx workbook/)
    vi.doUnmock('@/lib/limits/state')
    vi.resetModules()
  })

  it('agent / assistant Word files unpack through the bounded reader (IMP-4)', async () => {
    const { extractFileText } = await import('@/lib/agent-files')
    const head = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>'
    const body = Buffer.alloc(80 * 1024 * 1024, 0x20); body.write(head, 0)
    const zip = Buffer.from(writeZip([{ path: '[Content_Types].xml', data: Buffer.from('<Types/>') }, { path: 'word/document.xml', data: body }]))
    // Lie about the unpacked size in both headers (the PoC).
    for (let i = 0; i + 4 <= zip.length; i++) {
      const sig = zip.readUInt32LE(i)
      if (sig === 0x02014b50 && zip.readUInt32LE(i + 24) > 1048576) zip.writeUInt32LE(4096, i + 24)
      if (sig === 0x04034b50 && zip.readUInt32LE(i + 22) > 1048576) zip.writeUInt32LE(4096, i + 22)
    }
    await expect(extractFileText({ name: 'bomb.docx', mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: new Uint8Array(zip) })).rejects.toThrow(/too large when unpacked/)
    const ok = writeZip([{ path: 'word/document.xml', data: Buffer.from(`${head}Hello</w:t></w:r></w:p></w:body></w:document>`) }])
    await expect(extractFileText({ name: 'ok.docx', mime_type: 'x', bytes: ok })).resolves.toBe('Hello')
  })
})
