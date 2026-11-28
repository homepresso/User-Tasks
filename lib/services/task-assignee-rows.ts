/* eslint-disable @typescript-eslint/no-explicit-any -- any Supabase-shaped client */

/**
 * task_assignees rows for a set of tasks, bounded per task, for screens that
 * SHOW assignees (task rows, the tracker, run stages, the process view).
 *
 * One task can have thousands of rows (a User Task given to everyone in the
 * workspace — lib/tasks/multi-assignee.ts). A single in(task_id) read is cut
 * at the data API's max_rows (1,000) across ALL the tasks, so one big task
 * hid every other task's people. Here: one read while the whole set fits;
 * past BULK_CAP, each task is read on its own with at most `perTask` rows
 * plus an exact count, so labels can say "Alex and 9,999 others".
 */

export const ASSIGNEE_ROWS_BULK_CAP = 1000
export const ASSIGNEE_ROWS_PER_TASK = 25

export interface BoundedAssigneeRows {
  rows: any[]
  /** Rows each task has in total (≥ the rows returned for it). */
  totals: Map<string, number>
}

export async function boundedAssigneeRows(db: any, input: {
  taskIds: string[]
  columns: string
  /** Filter by workspace (service-role reads); omit on RLS reads that are already scoped. */
  tenantId?: string | null
  perTask?: number
}): Promise<BoundedAssigneeRows> {
  const ids = [...new Set(input.taskIds.filter(Boolean))]
  const totals = new Map<string, number>()
  if (!ids.length) return { rows: [], totals }
  const perTask = input.perTask ?? ASSIGNEE_ROWS_PER_TASK
  const base = () => db.from('task_assignees')
  let bulk = base().select(input.columns).in('task_id', ids)
  if (input.tenantId) bulk = bulk.eq('tenant_id', input.tenantId)
  // max_rows may cap the read at BULK_CAP itself: a full page means "maybe more".
  const { data } = await bulk.limit(ASSIGNEE_ROWS_BULK_CAP)
  const rows = (data ?? []) as any[]
  if (rows.length < ASSIGNEE_ROWS_BULK_CAP) {
    for (const r of rows) totals.set(String(r.task_id), (totals.get(String(r.task_id)) ?? 0) + 1)
    return { rows, totals }
  }
  // Too many for one read: per task, a few rows and the count.
  const out: any[] = []
  const queue = [...ids]
  const worker = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      let page = base().select(input.columns).eq('task_id', id)
      let count = base().select('task_id', { count: 'exact', head: true }).eq('task_id', id)
      if (input.tenantId) { page = page.eq('tenant_id', input.tenantId); count = count.eq('tenant_id', input.tenantId) }
      const [{ data: some }, { count: total }] = await Promise.all([page.limit(perTask), count])
      const list = (some ?? []) as any[]
      out.push(...list)
      totals.set(id, Math.max(total ?? 0, list.length))
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, ids.length) }, worker))
  return { rows: out, totals }
}
