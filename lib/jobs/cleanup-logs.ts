import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClient } from '@/lib/cron-auth'
import {
  EVENT_STREAM_PURGE_BATCH,
  EVENT_STREAM_PURGE_MAX_BATCHES,
  eventStreamRetentionHours,
} from '@/lib/log-export/retention'
import { keysetAll } from './keyset-pages'
import { limitValue } from '@/lib/limits/state'

/**
 * Cleanup expired observability logs based on per-tenant retention policy.
 * Call via cron (daily) or manually.
 *
 * Respects `tenants.log_retention_days` (default 365). Cleans:
 *   - workflow_logs (by created_at)
 *   - integration_call_logs (by started_at — the table has no created_at)
 *
 * Purges the event_stream export outbox past
 * `tenants.settings.event_stream_retention_hours` (default 72h, max 168h) in
 * id-bounded batches via purge_event_stream() so no single delete holds
 * long locks.
 *
 * Also purges agent execution history (agent_runs older than
 * `tenants.agent_run_retention_days`, default 90) and finished queue rows —
 * workflow_queue completed/dead, agent_queue completed/failed/dead — older
 * than QUEUE_RETENTION_DAYS (default 7), in batches via purge_queue_history().
 *
 * Also deletes form submissions older than their form's
 * `submission_retention_days` (forms without one keep them; forms on legal
 * hold or with a retention policy are skipped).
 *
 * Also purges step effect records older than 30 days and relayed test-run
 * events older than a day (lib/workflow-checkpoints.ts, lib/processing/dispatch.ts).
 *
 * Also cancels designer test runs left waiting for more than 24 hours
 * (lib/workflow-test-runs.ts — never a production run) and their open tasks.
 *
 * Does NOT delete workflow_runs or object_audit_log —
 * those are retained indefinitely as audit records. Operators can manually
 * archive if needed.
 */

// Finished queue rows are transient scheduling state — keep a short window
// for debugging then purge regardless of tenant log retention.
function queueRetentionDays(): number {
  return limitValue('jobs.queue_retention_days')
}
const QUEUE_PURGE_BATCH = 5000
const QUEUE_PURGE_MAX_BATCHES = 200

/**
 * Workspaces purged at the same time, each one statement at a time: at most
 * this many database requests in flight (the self-hosted pool is 10
 * connections by default, shared with the web requests).
 */
const TENANT_CONCURRENCY = 4
/** Stop starting workspaces this long before the deadline. */
const DEADLINE_MARGIN_MS = 3_000

/**
 * `deadline` (epoch ms): when the caller stops waiting (the scheduler tick's
 * job deadline; a serverless function is killed soon after). The
 * instance-wide purges run first and the per-workspace purges last, stopping
 * at the deadline; the workspace the pass starts from rotates daily, so a
 * pass that runs out of time does not leave the same workspaces unpurged
 * every day.
 */
export async function cleanupExpiredLogs(options: { supabase?: SupabaseClient; deadline?: number } = {}) {
  const supabase = options.supabase ?? createServiceClient()
  const outOfTime = () => options.deadline !== undefined && Date.now() >= options.deadline - DEADLINE_MARGIN_MS

  // Timestamp column each log table is aged by.
  const tables = [
    ['workflow_logs', 'created_at'],
    ['integration_call_logs', 'started_at'],
  ] as const
  const totals: Record<string, number> = {}
  for (const [t] of tables) totals[t] = 0
  totals['agent_runs'] = 0
  totals['agent_queue'] = 0
  totals['workflow_queue'] = 0
  totals['event_stream'] = 0

  const daysAgoIso = (days: number) => {
    const cutoff = new Date()
    cutoff.setDate(cutoff.getDate() - days)
    return cutoff.toISOString()
  }

  const purge = async (table: string, tenantId: string, cutoffIso: string, column = 'created_at') => {
    try {
      const { count, error: countError } = await (supabase as any)
        .from(table)
        .select('*', { count: 'exact', head: true })
        .eq('tenant_id', tenantId)
        .lt(column, cutoffIso)
      if (countError) throw countError

      if ((count ?? 0) > 0) {
        const { error } = await (supabase as any).from(table)
          .delete()
          .eq('tenant_id', tenantId)
          .lt(column, cutoffIso)
        if (error) throw error
        totals[table] += count ?? 0
      }
    } catch (err) {
      console.warn(`[cleanup-logs] ${table} failed for tenant ${tenantId}:`, err)
    }
  }

  const purgeEventStream = async (tenantId: string, settings: unknown) => {
    const cutoffIso = new Date(Date.now() - eventStreamRetentionHours(settings) * 3600_000).toISOString()
    try {
      for (let i = 0; i < EVENT_STREAM_PURGE_MAX_BATCHES; i++) {
        const { data, error } = await supabase.rpc('purge_event_stream', {
          p_tenant_id: tenantId,
          p_before: cutoffIso,
          p_batch_size: EVENT_STREAM_PURGE_BATCH,
        })
        if (error) throw error
        const deleted = Number(data ?? 0)
        totals['event_stream'] += deleted
        if (deleted < EVENT_STREAM_PURGE_BATCH) break
      }
    } catch (err) {
      console.warn(`[cleanup-logs] event_stream failed for tenant ${tenantId}:`, err)
    }
  }

  // Finished workflow_queue / agent_queue rows, all tenants, in batches.
  try {
    const before = new Date(Date.now() - queueRetentionDays() * 86_400_000).toISOString()
    for (let i = 0; i < QUEUE_PURGE_MAX_BATCHES; i++) {
      const { data, error } = await supabase.rpc('purge_queue_history', {
        p_before: before,
        p_batch_size: QUEUE_PURGE_BATCH,
      })
      if (error?.code === 'PGRST202') {
        // purge_queue_history not migrated yet: one unbatched delete per table.
        for (const [table, statuses] of [
          ['workflow_queue', ['completed', 'dead']],
          ['agent_queue', ['completed', 'failed', 'dead']],
        ] as const) {
          const { count } = await (supabase as any).from(table)
            .delete({ count: 'exact' }).in('status', statuses).lt('created_at', before)
          totals[table] += count ?? 0
        }
        break
      }
      if (error) throw error
      const purged = (data ?? {}) as { workflow_queue?: number; agent_queue?: number }
      const workflowRows = Number(purged.workflow_queue ?? 0)
      const agentRows = Number(purged.agent_queue ?? 0)
      totals['workflow_queue'] += workflowRows
      totals['agent_queue'] += agentRows
      if (workflowRows < QUEUE_PURGE_BATCH && agentRows < QUEUE_PURGE_BATCH) break
    }
  } catch (err) {
    console.warn('[cleanup-logs] queue purge failed:', err)
  }

  // Step effect records (idempotency keys of performed emails / data-table
  // writes, lib/workflow-checkpoints.ts) after 30 days, and relayed test-run
  // events left over after a day (migration 20270125100000; skipped before).
  try {
    const { data } = await (supabase as any).rpc('purge_step_effects', { p_before: daysAgoIso(30), p_batch_size: 50_000 })
    totals['workflow_step_effects'] = Number(data ?? 0)
    const { data: relay } = await (supabase as any).rpc('purge_run_event_relay', { p_before: daysAgoIso(1) })
    totals['workflow_run_event_relay'] = Number(relay ?? 0)
  } catch (err) {
    console.warn('[cleanup-logs] step effect purge failed:', err)
  }

  // One-time run secrets already shown or past their expiry (lib/services/workflow-run-secrets.ts;
  // migration 20270211100000 — skipped before it).
  try {
    const { purgeRunSecrets } = await import('@/lib/services/workflow-run-secrets')
    totals['workflow_run_secrets'] = await purgeRunSecrets(supabase)
  } catch (err) {
    console.warn('[cleanup-logs] run secret purge failed:', err)
  }

  // Form submissions past their form's submission_retention_days (forms
  // without one keep theirs), with the stored files only they hold. Forms on
  // legal hold and forms governed by a retention policy (lib/jobs/retention
  // purges those) are skipped. Missing table / columns (migrations
  // 20261116000000 / 20261213000000 not applied yet) → skipped.
  totals['form_submissions'] = 0
  try {
    const { data: forms, error } = await (supabase as any).from('forms')
      .select('id, tenant_id, submission_retention_days').not('submission_retention_days', 'is', null)
      .eq('legal_hold', false).is('retention_policy_id', null)
    if (error) throw error
    const { purgeFormSubmissions } = await import('@/lib/services/form-governance')
    for (const form of (forms ?? []) as Array<{ id: string; tenant_id: string; submission_retention_days: number }>) {
      const result = await purgeFormSubmissions(supabase as any, {
        tenantId: form.tenant_id, formId: form.id, before: daysAgoIso(form.submission_retention_days),
        reason: `Keep submissions (${form.submission_retention_days} days): deleted`,
        metadata: { submission_retention_days: form.submission_retention_days },
      })
      totals['form_submissions'] += result.submissions
    }
  } catch (err) {
    console.warn('[cleanup-logs] form submissions purge failed:', err)
  }

  // Designer test runs paused (Save & Test at a User Task) for more than
  // STALE_TEST_RUN_HOURS: the Test runner was closed without cleaning up.
  totals['stale_test_runs'] = 0
  totals['stale_test_run_tasks'] = 0
  try {
    const { cancelStaleTestRuns } = await import('@/lib/workflow-test-runs')
    const stale = await cancelStaleTestRuns(supabase, new Date())
    totals['stale_test_runs'] += stale.runs.length
    totals['stale_test_run_tasks'] += stale.tasks.length
  } catch (err) {
    console.warn('[cleanup-logs] stale test run cleanup failed:', err)
  }

  // OAuth hygiene (tenant-agnostic; the rotation design guarantees dead rows):
  //   - expired authorization codes past a 1-day forensic window
  //   - access/refresh tokens 30 days past expiry or revocation (keeps the
  //     refresh-reuse-detection chain alive for the 30-day refresh TTL)
  //   - consumed/expired connect-state rows
  totals['oauth_authorization_codes'] = 0
  totals['oauth_tokens'] = 0
  totals['oauth_connect_states'] = 0
  try {
    const codeCut = daysAgoIso(1)
    const { count: c1 } = await (supabase as any)
      .from('oauth_authorization_codes').select('*', { count: 'exact', head: true }).lt('expires_at', codeCut)
    if ((c1 ?? 0) > 0) { await (supabase as any).from('oauth_authorization_codes').delete().lt('expires_at', codeCut); totals['oauth_authorization_codes'] += c1 ?? 0 }

    const tokCut = daysAgoIso(30)
    const { count: c2 } = await (supabase as any)
      .from('oauth_tokens').select('*', { count: 'exact', head: true }).or(`expires_at.lt.${tokCut},revoked_at.lt.${tokCut}`)
    if ((c2 ?? 0) > 0) { await (supabase as any).from('oauth_tokens').delete().or(`expires_at.lt.${tokCut},revoked_at.lt.${tokCut}`); totals['oauth_tokens'] += c2 ?? 0 }

    const stateCut = daysAgoIso(1)
    const { count: c3 } = await (supabase as any)
      .from('oauth_connect_states').select('*', { count: 'exact', head: true }).lt('expires_at', stateCut)
    if ((c3 ?? 0) > 0) { await (supabase as any).from('oauth_connect_states').delete().lt('expires_at', stateCut); totals['oauth_connect_states'] += c3 ?? 0 }
  } catch (err) {
    console.warn('[cleanup-logs] oauth purge failed:', err)
  }

  // Per-workspace purges, last (see `deadline` above). Every workspace is
  // read, in id keyset pages: one unpaged select was cut at the data API's
  // 1,000 rows, so workspaces past the cut were never purged.
  type TenantRow = { id: string; log_retention_days?: number | null; agent_run_retention_days?: number | null; settings?: unknown }
  let tenants: TenantRow[] = []
  try {
    tenants = await keysetAll<TenantRow>(() => supabase
      .from('tenants')
      .select('id, log_retention_days, agent_run_retention_days, settings'), 1000)
  } catch (err) {
    console.warn('[cleanup-logs] could not list workspaces:', err)
  }
  // Start from a different workspace each day (golden-ratio stride over the id order).
  const day = Math.floor(Date.now() / 86_400_000)
  const offset = tenants.length ? Math.floor(((day * 0.6180339887) % 1) * tenants.length) : 0
  const ordered = [...tenants.slice(offset), ...tenants.slice(0, offset)]

  const purgeTenant = async (tenant: TenantRow) => {
    const cutoffIso = daysAgoIso(tenant.log_retention_days ?? 365)
    for (const [table, column] of tables) await purge(table, tenant.id, cutoffIso, column)
    // agent_runs — per-tenant retention (default 90 when null).
    await purge('agent_runs', tenant.id, daysAgoIso(tenant.agent_run_retention_days ?? 90))
    await purgeEventStream(tenant.id, tenant.settings)
  }

  let tenantsDone = 0
  let next = 0
  await Promise.all(Array.from({ length: Math.min(TENANT_CONCURRENCY, ordered.length) }, async () => {
    while (next < ordered.length && !outOfTime()) {
      const tenant = ordered[next++]
      await purgeTenant(tenant)
      tenantsDone++
    }
  }))
  if (tenantsDone < ordered.length) {
    console.warn(`[cleanup-logs] out of time: ${tenantsDone} of ${ordered.length} workspaces purged this pass (the rest are first in line on later days)`)
  }

  return {
    cleaned: totals,
    total: Object.values(totals).reduce((s, c) => s + c, 0),
    workspaces: { total: ordered.length, purged: tenantsDone },
  }
}
