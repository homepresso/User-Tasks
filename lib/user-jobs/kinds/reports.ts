import { z } from 'zod'
import { requirePerm, ServiceError } from '@/lib/services/context'
import { audit } from '@/lib/services/_shared'
import { defineJobKind } from '../define'
import { limitValue } from '@/lib/limits/state'

/*
 * Report table → Excel (components/reports/report-export.tsx). The browser
 * sends the rows it shows (already flattened to column label → value) as the
 * job input, as it posted them to /api/reports/export; building the workbook
 * runs in the job. reports.view, as before.
 */

/** Rows per export (instance limit reports.export_max_rows, default 100,000; per workspace). */
export function maxReportRows(tenantId?: string | null): number {
  return limitValue('reports.export_max_rows', { tenantId })
}
/** Columns per export (instance limit reports.export_max_columns, default 200). */
export function maxReportColumns(): number {
  return limitValue('reports.export_max_columns')
}

type Cell = string | number | boolean | null

function cell(value: unknown): Cell {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
  return JSON.stringify(value)
}

export function reportFileName(raw: unknown): string {
  const name = String(raw ?? '').replace(/[^\w.\- ]+/g, '').trim().slice(0, 100)
  return name || 'report'
}

/** Header + rows as an .xlsx (shared with the synchronous /api/reports/export). */
export async function buildReportWorkbook(columns: string[], rows: unknown[]): Promise<Uint8Array> {
  const sheetRows: Cell[][] = [columns, ...rows.map((row) => (Array.isArray(row) ? row : []).slice(0, columns.length).map(cell))]
  const xl = await import('@/lib/excel')
  return new Uint8Array(await xl.workbookToBuffer(xl.buildWorkbook([{ name: 'Report', arrays: sheetRows }])))
}

export const reportExportJob = defineJobKind({
  kind: 'report.export',
  effect: 'download',
  maxAttempts: 2,
  input: { maxBytes: 20 * 1024 * 1024 },
  params: z.object({ filename: z.string().max(200).default('report') }),
  title: (p) => `Excel export “${reportFileName(p.filename)}”`,
  authorize: (ctx) => requirePerm(ctx, 'reports.view'),
  async run({ ctx, params, progress, readInput }) {
    const input = await readInput()
    if (!input) throw ServiceError.validation('The report rows are missing')
    let body: { columns?: unknown; rows?: unknown }
    try {
      body = JSON.parse(new TextDecoder().decode(input))
    } catch {
      throw ServiceError.validation('Invalid report rows')
    }
    const columns = Array.isArray(body.columns) ? body.columns.map((c) => String(c ?? '')) : null
    const rows = Array.isArray(body.rows) ? body.rows : null
    const maxColumns = maxReportColumns()
    const maxRows = maxReportRows(ctx.tenantId)
    if (!columns || columns.length === 0 || columns.length > maxColumns || !rows || rows.length > maxRows) {
      throw ServiceError.validation(`columns (1-${maxColumns}) and rows (up to ${maxRows}) are required`)
    }
    await progress(20, `Building the workbook (${rows.length.toLocaleString('en')} rows)`)
    const bytes = await buildReportWorkbook(columns, rows)
    await audit(ctx, { objectType: 'report', objectId: 'excel', action: 'export', summary: `Exported "${reportFileName(params.filename)}" to Excel (${rows.length} rows)`, metadata: { rows: rows.length, columns: columns.length } })
    return {
      file: { name: `${reportFileName(params.filename)}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: bytes },
      counts: { rows: rows.length },
      summary: `${rows.length.toLocaleString('en')} row${rows.length === 1 ? '' : 's'}`,
    }
  },
})
