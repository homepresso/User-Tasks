import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClient } from '@/lib/cron-auth'
import { kickQueueProcessor } from '@/lib/process-queue'
import { normalizeScheduleConfig, getDueOccurrence, describeSchedule } from '@/lib/workflow-schedule'
import { chunked, keysetPages } from './keyset-pages'

/**
 * Cron sweep for schedule-triggered workflows.
 *
 * Scans active workflows with trigger_type = 'schedule', reads the schedule
 * from the trigger node's config (published version when one exists, matching
 * how the other trigger enqueuers resolve nodes), and enqueues each workflow
 * whose most recent occurrence hasn't fired yet. schedule_last_fired_at makes
 * this exactly-once per occurrence no matter how often the sweep runs — so the
 * schedule granularity users actually get equals this cron's frequency.
 */

/**
 * Schedule trigger configs of published versions, by version id. Versions are
 * immutable once published, so a warm process reads each version's nodes
 * once instead of every workflow's nodes every minute (pen test SC-F9).
 * Bounded; the oldest entries go first.
 */
const versionConfigs = new Map<string, unknown>()
const VERSION_CONFIG_CACHE_MAX = 5_000

/** Test hook. */
export function resetScheduleConfigCacheForTests(): void {
  versionConfigs.clear()
}

function scheduleTriggerConfig(nodes: unknown): unknown {
  if (!Array.isArray(nodes)) return undefined
  const trigger = nodes.find((node: any) => node && typeof node === 'object' && node.type === 'schedule') as { config?: unknown } | undefined
  return trigger?.config
}

/**
 * The schedule trigger config of each workflow on a page: its published
 * version's (cached per version id; one read per chunk of uncached versions)
 * or, for a workflow without a usable published version, its draft nodes'
 * (one read per chunk of those workflows). Workflows are listed without
 * `nodes`, so the sweep no longer reads every draft each minute.
 */
async function loadScheduleConfigs(supabase: any, workflows: Array<{ id: string; published_version_id?: string | null }>): Promise<Map<string, unknown>> {
  const configs = new Map<string, unknown>()
  const missing = [...new Set(workflows.map((w) => w.published_version_id).filter((id): id is string => !!id && !versionConfigs.has(id)))]
  await Promise.all(chunked(missing, 100).map(async (ids) => {
    const { data } = await supabase.from('workflow_versions').select('id, nodes').in('id', ids)
    for (const version of (data ?? []) as Array<{ id: string; nodes?: unknown }>) {
      if (!Array.isArray(version.nodes)) continue
      versionConfigs.set(version.id, scheduleTriggerConfig(version.nodes) ?? null)
      while (versionConfigs.size > VERSION_CONFIG_CACHE_MAX) versionConfigs.delete(versionConfigs.keys().next().value as string)
    }
  }))
  const drafts: string[] = []
  for (const workflow of workflows) {
    const versionId = workflow.published_version_id
    if (versionId && versionConfigs.has(versionId)) configs.set(workflow.id, versionConfigs.get(versionId) ?? undefined)
    else drafts.push(workflow.id)
  }
  await Promise.all(chunked(drafts, 100).map(async (ids) => {
    const { data } = await supabase.from('workflows').select('id, nodes').in('id', ids)
    for (const row of (data ?? []) as Array<{ id: string; nodes?: unknown }>) configs.set(row.id, scheduleTriggerConfig(row.nodes))
  }))
  return configs
}

/** Workflows per page. */
const SCHEDULE_PAGE_SIZE = 200

/** One schedule sweep. Throws when the workflow list cannot be read. */
export async function processScheduledWorkflows(options: { supabase?: SupabaseClient; now?: Date } = {}) {
  const supabase = options.supabase ?? createServiceClient()
  const now = options.now ?? new Date()

  // Every active schedule workflow, in id keyset pages: one unpaged select
  // was cut at the data API's 1,000 rows (in no order), so schedules past the
  // cut never fired.
  const pages = keysetPages<any>(() => (supabase as any)
    .from('workflows')
    .select('id, tenant_id, name, published_version_id, schedule_last_fired_at')
    .eq('trigger_type', 'schedule')
    .eq('is_active', true), SCHEDULE_PAGE_SIZE)

  let fired = 0
  let skipped = 0
  const results: Array<{ workflow_id: string; name: string; schedule: string; fired_for?: string }> = []

  let checked = 0

  for await (const workflows of pages) {
  checked += workflows.length
  const triggerConfigs = await loadScheduleConfigs(supabase, workflows)
  for (const workflow of workflows) {
    try {
      const config = normalizeScheduleConfig(triggerConfigs.get(workflow.id))
      if (!config) { skipped++; continue }

      const due = getDueOccurrence(config, now, workflow.schedule_last_fired_at)
      if (!due) { skipped++; continue }

      // Claim the occurrence BEFORE enqueueing so two overlapping sweeps can't
      // both fire it: the compare-and-set update succeeds for exactly one.
      let claim = (supabase as any)
        .from('workflows')
        .update({ schedule_last_fired_at: due.toISOString() })
        .eq('id', workflow.id)
      claim = workflow.schedule_last_fired_at
        ? claim.eq('schedule_last_fired_at', workflow.schedule_last_fired_at)
        : claim.is('schedule_last_fired_at', null)
      const { data: claimed } = await claim.select('id')
      if (!claimed?.length) { skipped++; continue }

      const { error: enqueueError } = await (supabase as any).rpc('enqueue_workflow', {
        p_workflow_id: workflow.id,
        p_tenant_id: workflow.tenant_id,
        p_task_id: null,
        p_trigger_type: 'schedule',
        p_trigger_data: {
          _version_id: workflow.published_version_id ?? null,
          schedule_occurrence: due.toISOString(),
          schedule_description: describeSchedule(config),
        },
        p_priority: 0,
        p_delay_seconds: 0,
      })
      if (enqueueError) {
        // The occurrence was claimed but nothing was queued: hand the claim
        // back (only if it is still ours) so the next sweep fires it,
        // instead of counting a run that never happened.
        await (supabase as any)
          .from('workflows')
          .update({ schedule_last_fired_at: workflow.schedule_last_fired_at ?? null })
          .eq('id', workflow.id)
          .eq('schedule_last_fired_at', due.toISOString())
        throw new Error(`could not queue the ${due.toISOString()} occurrence: ${enqueueError.message}`)
      }
      fired++
      results.push({ workflow_id: workflow.id, name: workflow.name, schedule: describeSchedule(config), fired_for: due.toISOString() })
    } catch (err: any) {
      console.error(`[process-schedules] workflow ${workflow.id} failed:`, err?.message)
      skipped++
    }
  }

  }

  if (fired > 0) kickQueueProcessor()

  return { ok: true as const, checked, fired, skipped, results }
}
