/**
 * The server's streaming .xlsx reader (lib/data-import/xlsx-stream) gives
 * what the whole-workbook reader (lib/data-import/xlsx, still the browser
 * preview's) gives, on a workbook with every kind of cell the import meets.
 */
import { describe, expect, it } from 'vitest'
import ExcelJS from 'exceljs'
import { parseXlsx } from '@/lib/data-import/xlsx'
import { parseXlsxStreaming } from '@/lib/data-import/xlsx-stream'

async function varied(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook()
  const notes = wb.addWorksheet('Notes')
  notes.getCell('A1').value = 'not this one'
  const ws = wb.addWorksheet('Orders')
  // Data starts at C3: leading empty rows and columns are dropped.
  ws.getRow(3).values = [, , 'Order', 'Amount', 'Paid', 'Due', 'Stamp', 'Total', 'Label', 'Flag', 'Rich', 'Link', 'Err', 'Merged', 'Spare'] as any
  const rows = [
    ['A-1', 10.5, true, new Date(Date.UTC(2026, 10, 1)), new Date(Date.UTC(2026, 10, 1, 13, 45, 0))],
    ['A-2', 0, false, new Date(Date.UTC(2026, 0, 31)), null],
    ['  spaced  ', -3, null, null, new Date(Date.UTC(2025, 5, 15, 8, 0, 0))],
    ['', 1234567.891, true, new Date(Date.UTC(2024, 1, 29)), null],
  ]
  rows.forEach((r, i) => {
    const n = 4 + i
    ;['C', 'D', 'E', 'F', 'G'].forEach((col, j) => { if (r[j] !== null) ws.getCell(`${col}${n}`).value = r[j] as any })
    ws.getCell(`F${n}`).numFmt = 'yyyy-mm-dd'
    ws.getCell(`G${n}`).numFmt = 'yyyy-mm-dd hh:mm'
    ws.getCell(`H${n}`).value = { formula: `D${n}*2`, result: (Number(r[1]) || 0) * 2 } as any
    ws.getCell(`I${n}`).value = { formula: `C${n}&"!"`, result: `${r[0]}!` } as any
    ws.getCell(`J${n}`).value = { formula: `D${n}>0`, result: Number(r[1]) > 0 } as any
  })
  ws.getCell('K4').value = { richText: [{ text: 'bold ', font: { bold: true } }, { text: 'plain' }] }
  ws.getCell('L4').value = { text: 'example', hyperlink: 'https://example.com' }
  ws.getCell('M4').value = { error: '#DIV/0!' } as any
  ws.getCell('N4').value = 'merged value'
  ws.mergeCells('N4:N6')
  ws.getCell('H8').value = { formula: 'SUM(H4:H7)', result: 2469156.782 } as any
  ws.getCell('C9').value = 'after blank row'
  ws.getCell('O12').value = 'far corner'
  ws.getCell('M5').value = { formula: '1/0', result: { error: '#DIV/0!' } } as any
  ws.getCell('N8').value = 'wide merge'
  ws.mergeCells('N8:O9')
  ws.getCell('F9').value = { formula: 'TODAY()', result: new Date(Date.UTC(2026, 10, 28)) } as any
  ws.getCell('F9').numFmt = 'yyyy-mm-dd'
  ws.getCell('D9').value = { sharedFormula: 'H4', result: 21 } as any
  return new Uint8Array(await wb.xlsx.writeBuffer() as ArrayBuffer)
}

describe('streaming .xlsx reader parity', () => {
  it('a named sheet: same headers, rows, sheets and sheet', async () => {
    const bytes = await varied()
    const whole = await parseXlsx(bytes, { sheet: 'Orders' })
    const streamed = await parseXlsxStreaming(bytes, { sheet: 'Orders' })
    expect(streamed).toEqual(whole)
    expect(whole.headers[0]).toBe('Order')
    expect(whole.rows.length).toBeGreaterThan(4)
  })

  it('the default sheet is the workbook\'s first', async () => {
    const bytes = await varied()
    expect(await parseXlsxStreaming(bytes)).toEqual(await parseXlsx(bytes))
  })

  it('same errors for a missing sheet and an empty one', async () => {
    const wb = new ExcelJS.Workbook()
    wb.addWorksheet('Empty')
    wb.addWorksheet('Data').getCell('A1').value = 'x'
    const bytes = new Uint8Array(await wb.xlsx.writeBuffer() as ArrayBuffer)
    for (const sheet of ['Nope', 'Empty']) {
      const a = await parseXlsx(bytes, { sheet }).catch((e) => e.message)
      const b = await parseXlsxStreaming(bytes, { sheet }).catch((e) => e.message)
      expect(b).toBe(a)
    }
    await expect(parseXlsxStreaming(new TextEncoder().encode('PK no zip'))).rejects.toThrow(/not a readable .xlsx/)
  })

  it('a workbook of numbers only (no shared strings part)', async () => {
    const wb = new ExcelJS.Workbook()
    const ws = wb.addWorksheet('Nums')
    ws.addRow([1, 2, 3])
    ws.addRow([4.5, -6, 7e10])
    const bytes = new Uint8Array(await wb.xlsx.writeBuffer() as ArrayBuffer)
    const whole = await parseXlsx(bytes)
    expect(await parseXlsxStreaming(bytes)).toEqual(whole)
  })
})
