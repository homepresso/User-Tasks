/**
 * New data-table rows written by callers that insert directly (Agent tools,
 * the document → table step): the same cell typing (lib/data-table-coerce.ts)
 * and system-cell auto-fill as the data table service and the workflow
 * engine — the next ID numbers (one reservation for the batch) and
 * `date_created` under its KEY, never the "Date Created" label.
 *
 * These callers keep their own access model (an Agent's table grants and
 * creator vouching; a workflow step's run), so they do not go through the
 * service's ServiceContext checks; this module is the shared write rule.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- supabase-js client, free-form row data */

import { coerceRowCells, type CoercibleColumn } from './data-table-coerce'
import { hasSystemIdColumn, needsRowNumber, reserveRowNumbers } from './data-table-row-numbers'

export interface NewRowWarning { row: number; column: string; message: string }

export async function prepareNewRows(
  supabase: any,
  table: { id: string; columns: unknown },
  tenantId: string,
  rows: Array<Record<string, unknown>>,
): Promise<{ rows: Array<Record<string, unknown>>; warnings: NewRowWarning[] }> {
  const columns = (Array.isArray(table.columns) ? table.columns : []).filter((c: any) => c && (c.key || c.name)) as CoercibleColumn[]
  const warnings: NewRowWarning[] = []
  const out = rows.map((row, i) => {
    const typed = coerceRowCells(row, columns)
    for (const w of typed.warnings) warnings.push({ row: i, ...w })
    return typed.data
  })
  if (hasSystemIdColumn(columns)) {
    const pending = out.filter((r) => needsRowNumber(r))
    if (pending.length) {
      let next = await reserveRowNumbers(supabase, table.id, tenantId, pending.length)
      for (const r of pending) r.id = next++
    }
  }
  if (columns.some((c) => c.key === 'date_created')) {
    const today = new Date().toISOString().slice(0, 10)
    for (const r of out) if (!r.date_created && !r['Date Created']) r.date_created = today
  }
  return { rows: out, warnings }
}

/** Warnings as `cell_warnings` for a tool / step result (row index only when several rows). */
export function cellWarningsOutput(warnings: NewRowWarning[], several: boolean): Array<{ row?: number; column: string; message: string }> {
  return warnings.map((w) => (several ? w : { column: w.column, message: w.message }))
}
