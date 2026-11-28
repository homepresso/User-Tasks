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

/** Published nodes of a page of workflows: one read per chunk of versions (it was one per workflow, every minute). */
async function loadVersionNodes(supabase: any, workflows: Array<{ published_version_id?: string | null }>): Promise<Map<string, unknown[]>> {
  const nodesByVersion = new Map<string, unknown[]>()
  const versionIds = [...new Set(workflows.map((workflow) => workflow.published_version_id).filter((id): id is string => !!id))]
  await Promise.all(chunked(versionIds, 100).map(async (ids) => {
    const { data } = await supabase.from('workflow_versions').select('id, nodes').in('id', ids)
    for (const version of (data ?? []) as Array<{ id: string; nodes?: unknown }>) {
      if (Array.isArray(version.nodes)) nodesByVersion.set(version.id, version.nodes)
    }
  }))
  return nodesByVersion
}

function resolveNodes(nodesByVersion: Map<string, unknown[]>, workflow: { nodes?: unknown; published_version_id?: string | null }): unknown[] {
  const versionNodes = workflow.published_version_id ? nodesByVersion.get(workflow.published_version_id) : undefined
  if (versionNodes) return versionNodes
  return Array.isArray(workflow.nodes) ? (workflow.nodes as unknown[]) : []
}

/** Workflows per page (each row carries its draft `nodes`, so pages are kept small). */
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
    .select('id, tenant_id, name, nodes, published_version_id, schedule_last_fired_at')
    .eq('trigger_type', 'schedule')
    .eq('is_active', true), SCHEDULE_PAGE_SIZE)

  let fired = 0
  let skipped = 0
  const results: Array<{ workflow_id: string; name: string; schedule: string; fired_for?: string }> = []

  let checked = 0

  for await (const workflows of pages) {
  checked += workflows.length
  const nodesByVersion = await loadVersionNodes(supabase, workflows)
  for (const workflow of workflows) {
    try {
      const nodes = resolveNodes(nodesByVersion, workflow)
      const triggerNode = nodes.find((node: any) => node && typeof node === 'object' && node.type === 'schedule') as { config?: unknown } | undefined
      const config = normalizeScheduleConfig(triggerNode?.config)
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
