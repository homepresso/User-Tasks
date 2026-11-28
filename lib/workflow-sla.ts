import type { SupabaseClient } from '@supabase/supabase-js'
import { getServiceDb } from '@/lib/providers/db'
import { startRun } from '@/lib/processing/dispatch'
import { kickQueueProcessor } from '@/lib/process-queue'
import { chunked, keysetPages } from '@/lib/jobs/keyset-pages'

const ACTIVE_RUN_STATUSES = ['running', 'paused', 'waiting_for_event'] as const

type WorkflowSlaEventType = 'warning' | 'breached'

function createServiceRoleClient() {
  return getServiceDb({ anonFallback: true })
}

function normalizeTriggerNodeConfig(workflow: any, version: any) {
  const versionNodes = Array.isArray(version?.nodes) ? version.nodes : []
  const workflowNodes = Array.isArray(workflow?.nodes) ? workflow.nodes : []
  return (
    versionNodes.find((node: any) => node?.type === 'workflow_sla')?.config
    ?? version?.trigger_config
    ?? workflowNodes.find((node: any) => node?.type === 'workflow_sla')?.config
    ?? workflow?.trigger_config
    ?? {}
  ) as Record<string, any>
}

function matchesConfiguredWorkflow(config: Record<string, any>, run: any) {
  const scope = config.workflow_scope === 'specific' ? 'specific' : 'all'
  const workflowIds = Array.isArray(config.workflow_ids)
    ? config.workflow_ids.filter(Boolean)
    : config.workflow_id
      ? [config.workflow_id]
      : []
  if (scope !== 'specific') return true
  return workflowIds.includes(run.workflow_id)
}

function matchesConfiguredEvent(config: Record<string, any>, eventType: WorkflowSlaEventType) {
  const eventTypes = Array.isArray(config.event_types) ? config.event_types.filter(Boolean) : []
  if (eventTypes.length === 0) return true
  return eventTypes.includes(eventType)
}

function buildVariables(run: any, workflow: any, eventType: WorkflowSlaEventType) {
  return {
    workflow_sla_event: eventType,
    workflow_sla_status: eventType === 'warning' ? 'warning' : 'breached',
    workflow_sla_label: run.sla_label ?? null,
    workflow_sla_due_at: run.sla_due_at ?? null,
    workflow_sla_warning_at: run.sla_warning_at ?? null,
    workflow_sla_run_id: run.id,
    workflow_sla_run_title: run.title ?? null,
    workflow_sla_run_status: run.status,
    workflow_sla_workflow_id: run.workflow_id,
    workflow_sla_workflow_name: workflow?.name ?? null,
    workflow_sla_task_id: run.task_id ?? null,
    workflow_sla_event_at: new Date().toISOString(),
  }
}

/** A run's next SLA state: the row changes, the events to fire, and whether anything but the evaluation time changed. */
function evaluateRun(run: any, nowIso: string) {
  const now = new Date(nowIso)
  const dueAt = run.sla_due_at ? new Date(run.sla_due_at) : null
  const warningAt = run.sla_warning_at ? new Date(run.sla_warning_at) : null

  let nextStatus = run.sla_status || 'none'
  if (!dueAt) nextStatus = 'none'
  else if (dueAt.getTime() <= now.getTime()) nextStatus = 'breached'
  else if (warningAt && warningAt.getTime() <= now.getTime()) nextStatus = 'warning'
  else nextStatus = 'on_track'

  const updates: Record<string, any> = {
    sla_status: nextStatus,
    sla_last_evaluated_at: nowIso,
  }
  const events: WorkflowSlaEventType[] = []

  if (nextStatus === 'warning' && !run.sla_warning_triggered_at) {
    updates.sla_warning_triggered_at = nowIso
    events.push('warning')
  }
  if (nextStatus === 'breached' && !run.sla_breached_triggered_at) {
    updates.sla_breached_triggered_at = nowIso
    events.push('breached')
  }

  const changed = events.length > 0 || nextStatus !== (run.sla_status || 'none')
  return { run: { ...run, ...updates }, updates, events, changed }
}

/**
 * Queue an SLA handler workflow (trigger type workflow_sla; the event's
 * details are its start data), awaited. The sweep used to start it as an
 * unawaited run inside the tick: on a serverless platform the invocation
 * ends when the tick answers, so the handler stopped part-way (its run left
 * `running`) while the run's SLA event was already marked as triggered. Run
 * here only when the queue refuses the job.
 */
async function fireSlaWorkflow(
  supabase: SupabaseClient,
  workflowId: string,
  tenantId: string,
  variables: Record<string, unknown>,
): Promise<'queued' | 'ran' | 'failed'> {
  const { error } = await (supabase.rpc as any)('enqueue_workflow', {
    p_workflow_id: workflowId,
    p_tenant_id: tenantId,
    p_trigger_type: 'workflow_sla',
    p_trigger_data: variables,
    p_priority: 0,
  })
  if (!error) return 'queued'
  try {
    await startRun({ supabase, workflowId, tenantId, variables, initiator: { userId: null, via: 'event' }, wait: false })
    return 'ran'
  } catch (startError) {
    console.error(`[workflow-sla] could not start SLA workflow ${workflowId}: ${error.message}; ${(startError as Error)?.message ?? startError}`)
    return 'failed'
  }
}

export async function processWorkflowSlaTriggers(options?: { supabase?: SupabaseClient }) {
  const supabase = options?.supabase ?? createServiceRoleClient()
  const nowIso = new Date().toISOString()
  const db = supabase as any

  // Every active run with an SLA, in id keyset pages: one unpaged select was
  // cut at the data API's 1,000 rows (in no order), so runs past the cut
  // never warned or breached.
  const pages = keysetPages<any>(() => db
    .from('workflow_runs')
    .select('id, tenant_id, workflow_id, task_id, title, status, sla_label, sla_due_at, sla_warning_at, sla_status, sla_warning_triggered_at, sla_breached_triggered_at, sla_last_evaluated_at, sla_metadata')
    .in('status', [...ACTIVE_RUN_STATUSES])
    .not('sla_due_at', 'is', null))

  // Looked up once per sweep, as pages need them (.in() lists in chunks).
  const workflowMap = new Map<string, any>()
  const triggerMap = new Map<string, any[]>()
  const versionMap = new Map<string, any>()

  const loadLookups = async (runs: any[]) => {
    const workflowIds = [...new Set<string>(runs.map((run: any) => run.workflow_id).filter(Boolean))].filter((id) => !workflowMap.has(id))
    const tenantIds = [...new Set<string>(runs.map((run: any) => run.tenant_id).filter(Boolean))].filter((id) => !triggerMap.has(id))
    const slaWorkflows: any[] = []
    await Promise.all([
      ...chunked(workflowIds).map(async (ids) => {
        const { data, error } = await db.from('workflows').select('id, tenant_id, name').in('id', ids)
        if (error) throw new Error(error.message)
        for (const workflow of data ?? []) workflowMap.set(workflow.id, workflow)
      }),
      ...chunked(tenantIds).map(async (ids) => {
        const { data, error } = await db.from('workflows').select('id, tenant_id, name, nodes, trigger_config, published_version_id').in('tenant_id', ids).eq('trigger_type', 'workflow_sla').eq('is_active', true)
        if (error) throw new Error(error.message)
        slaWorkflows.push(...(data ?? []))
      }),
    ])
    for (const id of tenantIds) triggerMap.set(id, [])
    for (const workflow of slaWorkflows) triggerMap.get(workflow.tenant_id)?.push(workflow)
    const versionIds = [...new Set<string>(slaWorkflows.map((workflow: any) => workflow.published_version_id).filter(Boolean))].filter((id) => !versionMap.has(id))
    await Promise.all(chunked(versionIds).map(async (ids) => {
      const { data, error } = await db.from('workflow_versions').select('id, nodes, trigger_config').in('id', ids)
      if (error) throw new Error(error.message)
      for (const version of data ?? []) versionMap.set(version.id, version)
    }))
  }

  let evaluated = 0
  let triggered = 0
  let queued = 0
  let warnings = 0
  let breaches = 0

  for await (const runs of pages) {
    evaluated += runs.length
    const evaluations = runs.map((run: any) => evaluateRun(run, nowIso))

    // Runs whose state did not change only get their evaluation time, in one
    // UPDATE per chunk (it was one round trip per run, every sweep).
    const unchangedIds = evaluations.filter((e) => !e.changed).map((e) => String(e.run.id))
    for (const ids of chunked(unchangedIds)) {
      await db.from('workflow_runs').update({ sla_last_evaluated_at: nowIso }).in('id', ids)
    }

    const changed = evaluations.filter((e) => e.changed)
    if (changed.some((e) => e.events.length)) await loadLookups(changed.filter((e) => e.events.length).map((e) => e.run))

    for (const { run: updatedRun, updates, events } of changed) {
      // An event fires only for the sweep whose write set its "triggered"
      // mark: two sweeps at once (the tick and a manual run of the endpoint)
      // both read the run before either wrote, and both used to fire it.
      let write = db.from('workflow_runs').update(updates).eq('id', updatedRun.id)
      if (events.includes('warning')) write = write.is('sla_warning_triggered_at', null)
      if (events.includes('breached')) write = write.is('sla_breached_triggered_at', null)
      if (!events.length) {
        await write
        continue
      }
      const { data: marked, error: markError } = await write.select('id')
      if (markError) throw new Error(markError.message)
      if (!marked?.length) continue

      const sourceWorkflow = workflowMap.get(updatedRun.workflow_id)
      const triggerWorkflows = triggerMap.get(updatedRun.tenant_id) ?? []
      for (const eventType of events as WorkflowSlaEventType[]) {
        for (const triggerWorkflow of triggerWorkflows) {
          const config = normalizeTriggerNodeConfig(triggerWorkflow, versionMap.get(triggerWorkflow.published_version_id))
          if (!matchesConfiguredWorkflow(config, updatedRun)) continue
          if (!matchesConfiguredEvent(config, eventType)) continue
          const outcome = await fireSlaWorkflow(supabase, triggerWorkflow.id, updatedRun.tenant_id, buildVariables(updatedRun, sourceWorkflow, eventType))
          if (outcome === 'queued') queued += 1
          if (outcome !== 'failed') triggered += 1
        }

        if (eventType === 'warning') warnings += 1
        if (eventType === 'breached') breaches += 1
      }
    }
  }

  if (queued > 0) kickQueueProcessor()

  return { ok: true, evaluated, triggered, warnings, breaches }
}
