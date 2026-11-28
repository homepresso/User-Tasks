/**
 * Merge cells into one data-table row without losing a concurrent writer's
 * change.
 *
 * A row's cells are one jsonb value (custom_table_rows.data). Reading it,
 * merging in memory and writing the whole value back loses updates: two
 * writers that change different columns at the same moment both start from
 * the same copy, and the second write puts the first one's column back to
 * what it was — no error, the change is just gone. Here the write only
 * applies while the row is unchanged since it was read (updated_at, which
 * trg_custom_rows_updated moves on every update); otherwise the row is read
 * again and the merge repeated.
 */
import type { SupabaseClient } from '@supabase/supabase-js'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows are free-form JSON */

const MERGE_ATTEMPTS = 12

export class RowMergeConflictError extends Error {
  constructor() {
    super('The row is being changed by several writers at once; the update could not be applied. Try again.')
    this.name = 'RowMergeConflictError'
  }
}

export interface RowMergeResult {
  /** False when the row does not exist (nothing was written). */
  found: boolean
  /** The row's cells after the merge. */
  data: Record<string, any>
  /** The updated row (`returning` columns), when found. */
  row: Record<string, any> | null
}

export async function mergeRowData(
  supabase: SupabaseClient,
  scope: { tenantId: string; rowId: string; tableId?: string },
  /** The row's new cells from its current ones (called again on every retry). */
  merge: (existing: Record<string, any>) => Record<string, any>,
  options: { extra?: Record<string, unknown>; returning?: string } = {},
): Promise<RowMergeResult> {
  const scoped = (query: any) => {
    let q = query.eq('tenant_id', scope.tenantId).eq('id', scope.rowId)
    if (scope.tableId) q = q.eq('table_id', scope.tableId)
    return q
  }
  for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
    const { data: existing, error: readError } = await scoped((supabase.from('custom_table_rows') as any).select('data, updated_at')).maybeSingle()
    if (readError) throw new Error(readError.message)
    if (!existing) return { found: false, data: merge({}), row: null }
    const data = merge((existing.data as Record<string, any> | null) ?? {})
    let write = scoped((supabase.from('custom_table_rows') as any).update({ ...(options.extra ?? {}), data }))
    write = existing.updated_at == null ? write.is('updated_at', null) : write.eq('updated_at', existing.updated_at)
    const { data: written, error } = await write.select(options.returning ?? 'id')
    if (error) throw new Error(error.message)
    if (written?.length) return { found: true, data, row: written[0] }
    // Someone else wrote in between: read again. A short, growing, jittered
    // pause keeps a burst of writers from colliding on every round.
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 15 * (attempt + 1)))
  }
  throw new RowMergeConflictError()
}
