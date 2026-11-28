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
