/**
 * System ID numbers for data-table rows (the `id` number column).
 *
 * Numbers come from a per-table counter in the database
 * (reserve_data_row_numbers, migration 20270203110000): one statement hands
 * out `count` consecutive numbers, so inserts at the same moment never share
 * one. Before the migration is applied the old rule is used (largest ID + 1,
 * read from the newest row), which is racy but keeps inserts working.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- supabase-js client */

const MISSING_FUNCTION = new Set(['PGRST202', '42883'])

/** Whether a table's columns include the system ID number column. */
export function hasSystemIdColumn(columns: unknown): boolean {
  return Array.isArray(columns) && columns.some((col: any) => col?.key === 'id' && col?.type === 'number')
}

/** Whether a row's data leaves its system ID to be filled in. */
export function needsRowNumber(data: Record<string, unknown> | null | undefined): boolean {
  const id = data?.id
  return id === undefined || id === null || id === ''
}

/**
 * Reserve `count` consecutive row numbers for a table; returns the first.
 * `tenantId` scopes the fallback read only (the function checks the caller).
 * `recount` restarts after the largest ID left (after replacing every row).
 */
export async function reserveRowNumbers(
  supabase: any, tableId: string, tenantId: string | null | undefined, count = 1,
  options: { recount?: boolean } = {},
): Promise<number> {
  const n = Math.max(1, Math.floor(count))
  // Clients without rpc (test doubles, some adapters) use the fallback.
  if (typeof supabase?.rpc === 'function') {
    const result = await supabase.rpc('reserve_data_row_numbers', { p_table_id: tableId, p_count: n, ...(options.recount ? { p_recount: true } : {}) })
    const data = result?.data
    const error = result?.error
    if (!error && data !== null && data !== undefined && Number.isFinite(Number(data))) return Number(data)
    if (error && !MISSING_FUNCTION.has(String(error.code))) {
      throw new Error(`Could not number the new row: ${error.message ?? error.code ?? 'unknown error'}`)
    }
  }
  // Pre-migration fallback: newest row's ID + 1.
  let query = supabase.from('custom_table_rows').select('data').eq('table_id', tableId)
  if (tenantId) query = query.eq('tenant_id', tenantId)
  const { data: latest } = await query.order('created_at', { ascending: false }).limit(1)
  return (Array.isArray(latest) && latest.length ? Number(latest[0]?.data?.id) || 0 : 0) + 1
}
