import { getServiceDb } from '@/lib/providers/db'
import { CONFIDENTIAL_FILES_BUCKET, LEGACY_TASK_FILES_BUCKET } from '@/lib/storage/buckets'
import { keysetPages } from '@/lib/jobs/keyset-pages'
import { enqueueDataTableEventWorkflows, invalidateDataTableTriggerCache } from '@/lib/data-table-workflow-triggers'
import { deactivateWorkflowsReferencingAgent } from '@/lib/agent-references'
import { internalAppUrl, processorSecret } from '@/lib/config/bootstrap'
import { getStorageProviderFor } from '@/lib/providers/storage'
import type { SupabaseStorageClient } from '@/lib/providers/storage/supabase'
import { isSafeStorageKey } from '@/lib/storage/buckets'

export type DeletionTargetType =
  | 'workflow'
  | 'report'
  | 'data_table'
  | 'integration'
  | 'decision_table'
  | 'agent'
  | 'workflow_activity'
  | 'retention_policy'
  | 'data_row'

type DeletionJob = {
  id: string
  tenant_id: string
  target_type: DeletionTargetType
  target_id: string
  payload: any
}

function createServiceClient() {
  return getServiceDb()
}

export function kickDeletionProcessor() {
  const baseUrl = internalAppUrl()
  fetch(`${baseUrl}/api/deletions/process`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(processorSecret()
        ? { 'X-Processor-Secret': processorSecret()! }
        : {}),
    },
    // A kicked pass drains for a while and kicks the next one while jobs are left (app/api/deletions/process).
    body: JSON.stringify({ batch_size: DELETION_KICK.batchSize, budget_ms: DELETION_KICK.budgetMs, concurrency: DELETION_KICK.concurrency, continue: true }),
  }).catch(() => {
    // Best effort only. Scheduled processing can catch up.
  })
}

export async function enqueueDeletionJob(
  supabase: any,
  input: {
    tenantId: string
    createdBy?: string | null
    targetType: DeletionTargetType
    targetId: string
    payload?: Record<string, unknown>
  },
) {
  const { error } = await (supabase as any).from('deletion_queue').insert({
    tenant_id: input.tenantId,
    created_by: input.createdBy ?? null,
    target_type: input.targetType,
    target_id: input.targetId,
    payload: input.payload ?? {},
  })
  if (error) throw error
}

/**
 * Remove data-table file objects through the storage provider: the private
 * bucket, and the legacy public copies (task-files, same keys). Like before, failures don't block the row delete; keys that
 * aren't valid object keys are skipped.
 */
async function removeTaskFiles(supabase: SupabaseStorageClient, paths: string[]) {
  const keys = paths.filter((p) => isSafeStorageKey(p))
  if (keys.length === 0) return
  try {
    const storage = await getStorageProviderFor(supabase)
    await storage.delete(CONFIDENTIAL_FILES_BUCKET, keys)
    await storage.delete(LEGACY_TASK_FILES_BUCKET, keys)
  } catch (error) {
    console.warn('[deletion-queue] could not remove stored files:', (error as Error).message)
  }
}

/**
 * The worker runs with the service role and a job's target_id / payload are
 * whatever was queued (deletion_queue accepts inserts from signed-in members
 * who hold a delete permission, so a row can be written straight through the
 * REST API). Every hard delete is therefore scoped to the job's tenant, and
 * stored files are only removed from the folder of a table of that tenant.
 */
function fileKeysOf(data: unknown, tableId: string): string[] {
  const prefix = `data-tables/${tableId}/`
  const keys: string[] = []
  if (data && typeof data === 'object') {
    for (const value of Object.values(data as Record<string, any>)) {
      if (value && typeof value === 'object' && typeof value.path === 'string' && value.url && value.path.startsWith(prefix)) {
        keys.push(value.path)
      }
    }
  }
  return keys
}

async function hardDeleteCustomTable(supabase: any, tenantId: string, tableId: string) {
  const { data: table } = await (supabase as any).from('custom_tables').select('id').eq('id', tableId).eq('tenant_id', tenantId).maybeSingle()
  if (!table) return
  // Stored files of every row, a page at a time: one unpaged select was cut
  // at the data API's 1,000 rows, so the files of later rows were left in
  // storage with nothing pointing at them.
  const pages = keysetPages<{ id: string; data: unknown }>(() =>
    (supabase as any).from('custom_table_rows').select('id, data').eq('table_id', tableId).eq('tenant_id', tenantId))
  for await (const rows of pages) {
    const filePathsToDelete: string[] = []
    for (const row of rows) filePathsToDelete.push(...fileKeysOf(row.data, tableId))
    await removeTaskFiles(supabase, filePathsToDelete)
  }
  await (supabase as any).from('custom_table_rows').delete().eq('table_id', tableId).eq('tenant_id', tenantId)
  const { error } = await (supabase as any).from('custom_tables').delete().eq('id', tableId).eq('tenant_id', tenantId)
  if (error) throw error
}

async function hardDeleteDataRow(supabase: any, tenantId: string, rowId: string, payload?: any) {
  // The stored row (of this tenant) decides what is deleted. The queued
  // payload is only used when the row is already gone (replace-all imports
  // delete first), and then only for a table of this tenant.
  const { data: stored } = await (supabase as any)
    .from('custom_table_rows')
    .select('table_id, tenant_id, data')
    .eq('id', rowId)
    .eq('tenant_id', tenantId)
    .maybeSingle()

  let row: { table_id: string; data: Record<string, any> } | null = stored?.table_id
    ? { table_id: String(stored.table_id), data: (stored.data as Record<string, any>) ?? {} }
    : null
  if (!row) {
    const rowData = payload?.row_data && typeof payload.row_data === 'object' ? payload.row_data as Record<string, any> : null
    const tableId = typeof payload?.table_id === 'string' ? payload.table_id : null
    if (!rowData || !tableId) return
    const { data: table } = await (supabase as any).from('custom_tables').select('id').eq('id', tableId).eq('tenant_id', tenantId).maybeSingle()
    if (!table) return
    row = { table_id: tableId, data: rowData }
  }

  await removeTaskFiles(supabase, fileKeysOf(row.data, row.table_id))

  const { error } = await (supabase as any).from('custom_table_rows').delete().eq('id', rowId).eq('tenant_id', tenantId)
  if (error) throw error

  await enqueueDataTableEventWorkflows({
    supabase,
    tenantId,
    tableId: row.table_id,
    rowId,
    rowData: row.data,
    eventType: 'deleted',
  })
}

async function hardDeleteIntegration(supabase: any, tenantId: string, integrationId: string) {
  await (supabase as any).from('integration_references').delete().eq('integration_id', integrationId).eq('tenant_id', tenantId)
  const { error } = await (supabase as any).from('integrations').delete().eq('id', integrationId).eq('tenant_id', tenantId)
  if (error) throw error
}

/**
 * hardDeleteAgent — delete an agent, first deactivating any workflow that
 * references it in a run_agent node so those workflows can't run broken
 * against a phantom agent_id.
 */
async function hardDeleteAgent(supabase: any, tenantId: string, agentId: string) {
  await deactivateWorkflowsReferencingAgent(supabase, tenantId, agentId)
  const { error } = await (supabase as any).from('agents').delete().eq('id', agentId).eq('tenant_id', tenantId)
  if (error) throw error
}

export async function processDeletionJob(supabase: any, job: DeletionJob) {
  if (!job.tenant_id || !job.target_id) return
  if (job.target_type === 'data_table') {
    await hardDeleteCustomTable(supabase, job.tenant_id, job.target_id)
    return
  }

  if (job.target_type === 'data_row') {
    await hardDeleteDataRow(supabase, job.tenant_id, job.target_id, job.payload)
    return
  }

  if (job.target_type === 'integration') {
    await hardDeleteIntegration(supabase, job.tenant_id, job.target_id)
    return
  }

  if (job.target_type === 'workflow') {
    await hardDeleteWorkflow(supabase, job.tenant_id, job.target_id)
    return
  }

  if (job.target_type === 'agent') {
    await hardDeleteAgent(supabase, job.tenant_id, job.target_id)
    return
  }

  const directTableMap: Partial<Record<DeletionTargetType, string>> = {
    report: 'reports',
    decision_table: 'decision_tables',
    workflow_activity: 'custom_workflow_activities',
    retention_policy: 'retention_policies',
  }

  const table = directTableMap[job.target_type]
  if (table) {
    const { error } = await (supabase as any).from(table).delete().eq('id', job.target_id).eq('tenant_id', job.tenant_id)
    if (error) throw error
  }
}

/**
 * hardDeleteWorkflow — wipe a workflow and the tasks it spawned.
 *
 * Tasks link back to the workflow whose User Task step created them via
 * tasks.workflow_id (ON DELETE SET NULL — workflow_source_id is only for
 * tasks ingested from external engines). Deleting just the workflow row leaves
 * orphaned tasks sitting in the user's queue referencing a phantom
 * workflow_step_id. Soft-delete them here so they disappear from the
 * task list while staying auditable. Hard deletion would lose the
 * completion history we use for capacity/reporting.
 */
async function hardDeleteWorkflow(supabase: any, tenantId: string, workflowId: string) {
  const nowIso = new Date().toISOString()

  // Soft-delete every task spawned by this workflow that isn't
  // already gone. The WHERE on tenant_id is belt-and-braces — the
  // worker runs as service_role so RLS isn't filtering for us.
  const { error: tasksError } = await supabase
    .from('tasks')
    .update({ deleted_at: nowIso })
    .eq('tenant_id', tenantId)
    .eq('workflow_id', workflowId)
    .is('deleted_at', null)
  if (tasksError) throw new Error(`Soft-delete workflow tasks failed: ${tasksError.message}`)

  const { error } = await supabase.from('workflows').delete().eq('id', workflowId).eq('tenant_id', tenantId)
  if (error) throw error
  invalidateDataTableTriggerCache(tenantId)
}

/** Jobs one kicked pass may run, its time budget and its parallel lanes (see kickDeletionProcessor). */
export const DELETION_KICK = { batchSize: 1_000, budgetMs: 25_000, concurrency: 4 } as const

/**
 * Runs queued deletions: up to `batchSize` jobs, `concurrency` at a time
 * (claims are FOR UPDATE SKIP LOCKED, so lanes and other processors never
 * share a job), until the queue is empty or `budgetMs` is spent. `more` says
 * pending jobs were (probably) left: the caller should run another pass.
 *
 * Before: 10 jobs per pass, one at a time — with the 10-minute schedule and
 * 5 per kick that is ~1,440 jobs a day for the whole instance, while one
 * bulk delete or replace-import queues up to thousands of row jobs (and
 * every workspace's deletions wait behind them, first in first out).
 */
export async function processDeletionQueueBatch(options?: { batchSize?: number; workerId?: string; budgetMs?: number; concurrency?: number }) {
  const supabase = createServiceClient()
  const batchSize = Math.max(1, Math.floor(Number(options?.batchSize) || 10))
  const concurrency = Math.min(8, Math.max(1, Math.floor(Number(options?.concurrency) || 1)))
  const budgetMs = Number(options?.budgetMs)
  const deadline = Number.isFinite(budgetMs) && budgetMs > 0 ? Date.now() + budgetMs : Number.POSITIVE_INFINITY
  const workerId = options?.workerId ?? `deletion-worker-${Date.now()}`
  const results: Array<Record<string, unknown>> = []
  let started = 0
  let drained = false

  const lane = async () => {
    while (!drained && started < batchSize && Date.now() < deadline) {
      started += 1
      const { data: job, error: claimError } = await supabase.rpc('claim_next_deletion_job', { p_worker_id: workerId })
      if (claimError || !job || !(job as any).id) {
        drained = true
        break
      }

      try {
        await processDeletionJob(supabase, job as DeletionJob)
        await supabase.rpc('complete_deletion_job', { p_job_id: (job as any).id })
        results.push({ job_id: (job as any).id, status: 'completed', target_type: (job as any).target_type })
      } catch (error: any) {
        await supabase.rpc('fail_deletion_job', { p_job_id: (job as any).id, p_error: error?.message ?? 'Deletion failed' })
        results.push({ job_id: (job as any).id, status: 'failed', error: error?.message ?? 'Deletion failed' })
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, lane))

  return {
    processed: results.length,
    results,
    worker_id: workerId,
    /** Stopped at the job limit or the time budget, not at an empty queue. */
    more: !drained,
  }
}
