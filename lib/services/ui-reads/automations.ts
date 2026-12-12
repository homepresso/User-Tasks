import { z } from 'zod'
import { isoDateTime } from '@/lib/zod-datetime'
import type { RunTask } from '@/lib/run-tasks'
import { getDb } from '../context'
import { serviceRoleClient } from '../_shared'
import { resolveAssigneeTargets as resolveRuleAssignees } from '@/lib/tasks/multi-assignee-runtime'
import { assigneeTargetsOf } from '@/lib/tasks/multi-assignee'
import { resolveRuleGroups } from '@/lib/tasks/task-rules-runtime'
import { normaliseTaskRules } from '@/lib/tasks/task-rules'
import { normalizeAgentSettings } from '@/lib/assistants/config'
import { canDesignObject } from '../design-access'
import { canAccessObject, deniedObjectIds, filterAccessibleObjects, applyIdFilter } from '../object-access'
import { getDirectoryCapabilities, searchDirectoryEntraGroups } from '../directory-groups'
import { applyScope, queueJobInScope, resolveRunScope, runInScope, runScopeFilter } from '../run-visibility'
import { fetchLiveInstanceCounts } from '@/lib/workflow-live-counts'
import { normalizeScheduleConfig, type ScheduleConfig } from '@/lib/workflow-schedule'
import { check, defineRead, id, NO_ARGS, type UiRead } from './define'
import { applyWorkflowListQuery, MAX_WORKFLOW_SEARCH } from '@/lib/automations/workflow-list-page'
import { MAX_QUEUE_SEARCH, STATUS_CHIPS, TRIGGER_GROUPS, type QueueTriggerGroup } from '@/lib/automations/queue-filters'

type RunTimes = { id: string; started_at?: string | null; completed_at?: string | null }

/**
 * The completed sibling run to compare a run with: the one whose duration is
 * closest to the run's (the most recent one when the run has no duration
 * yet; the first sibling when none has a duration).
 */
export function closestDurationRun<T extends RunTimes>(run: RunTimes, siblings: T[]): T | null {
  if (!siblings.length) return null
  const durationFor = (candidate: RunTimes) => {
    if (!candidate?.started_at || !candidate?.completed_at) return null
    return new Date(candidate.completed_at).getTime() - new Date(candidate.started_at).getTime()
  }
  const currentDuration = durationFor(run)
  const candidates = siblings
    .map((candidate) => ({ candidate, duration: durationFor(candidate) }))
    .filter((entry) => entry.duration != null)
  if (!candidates.length) return siblings[0] ?? null
  return candidates.sort((a, b) => {
    const aDelta = Math.abs((a.duration ?? 0) - (currentDuration ?? a.duration ?? 0))
    const bDelta = Math.abs((b.duration ?? 0) - (currentDuration ?? b.duration ?? 0))
    return aDelta - bDelta
  })[0]?.candidate ?? null
}

/* eslint-disable @typescript-eslint/no-explicit-any -- rows as the browser read them */

/** Run columns the process view needs every poll (no trace / results / variables / checkpoint). */
const PROCESS_VIEW_RUN_LIGHT = 'id, workflow_id, tenant_id, task_id, status, started_at, completed_at, error, event_id, paused_at, paused_node_id, version_id, title, trace_id, sla_label, sla_due_at, sla_warning_at, sla_status, sla_warning_triggered_at, sla_breached_triggered_at, sla_last_evaluated_at, sla_metadata, migrated_to_run_id, migrated_from_run_id, started_by, started_via, form_submission_id'
/** The run's state written when a segment pauses or ends. */
const PROCESS_VIEW_RUN_HEAVY = 'execution_trace, node_results, variables, pause_variables'
/** Workflow fields the run page uses; the definition (nodes, edges …) comes from the version. */
const PROCESS_VIEW_WORKFLOW_COLUMNS = 'id, tenant_id, name, description, trigger_type, is_active, user_variables, swimlanes, sections, updated_at, published_version_id'
/**
 * Statuses during which a run's trace, results and variables only change
 * together with its state key (processViewRunKey): a running segment writes
 * them when it pauses or ends; a waiting run when it resumes, is cancelled or
 * moved. (A waiting run's pause_variables can change alone: re-read.)
 */
const PROCESS_VIEW_RUNNING: ReadonlySet<string> = new Set(['running', 'pending', 'queued'])
const PROCESS_VIEW_WAITING: ReadonlySet<string> = new Set(['waiting_for_event', 'waiting', 'paused'])

/** The run's state key: changes whenever the engine writes its trace / results (pause, resume, end). */
export function processViewRunKey(run: Record<string, any>): string {
  return JSON.stringify([run.status, run.paused_node_id ?? null, run.event_id ?? null, run.paused_at ?? null, run.completed_at ?? null, run.error ?? null, run.version_id ?? null, run.migrated_to_run_id ?? null])
}


/**
 * Automations: workflow list/builder/runs/queue/schedules, business rules,
 * the workflow designer's pickers, and the live log tail's polling fallback.
 * Every /automations route requires workflows.view (lib/route-permissions);
 * the queue requires workflows.view_runs.
 */

const VIEW = 'workflows.view'
/** Run history/detail pages sit under /automations (workflows.view); view_runs also reads runs. */
const RUNS = ['workflows.view', 'workflows.view_runs'] as const
/** Queue / run lists: view_queue (involved + granted) or view_runs (all; implies view_queue). */
const QUEUE = ['workflows.view_queue', 'workflows.view_runs'] as const

const RUNS_PAGE_SIZE = 25

/** List columns only: definitions (nodes/edges) stay on the server — node_count is maintained by a trigger, run_count by the engine. */
const WORKFLOW_LIST_COLUMNS = 'id, name, description, trigger_type, is_active, run_count, last_run_at, node_count, tags, published_version_id, created_at, updated_at'

const uuidList = z.array(z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)).max(100).optional()
/** Queue page arguments (lib/automations/queue-filters QueueReadFilters + paging). */
const QUEUE_LIST_ARGS = z.object({
  view: z.enum(['active', 'attention', 'completed', 'all']).default('active'),
  statuses: z.array(z.enum(STATUS_CHIPS.map((c) => c.value) as [string, ...string[]])).max(20).optional(),
  search: z.string().max(MAX_QUEUE_SEARCH).optional(),
  workflowIds: uuidList,
  startedBy: uuidList,
  assigneeIds: uuidList,
  dateField: z.enum(['created', 'started', 'updated']).optional(),
  dateFrom: isoDateTime({ offset: true }).optional(),
  dateTo: isoDateTime({ offset: true }).optional(),
  sla: z.array(z.enum(['on_track', 'warning', 'breached'])).max(3).optional(),
  triggers: z.array(z.enum(TRIGGER_GROUPS.map((g) => g.value) as [QueueTriggerGroup, ...QueueTriggerGroup[]])).max(10).optional(),
  versionIds: uuidList,
  hasErrors: z.boolean().optional(),
  sort: z.enum(['created_at', 'started_at', 'status']).optional(),
  dir: z.enum(['asc', 'desc']).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
}).optional()

/** Selects the designer's retention-policy pickers use (fixed list, not free text). */
const ACTIVE_TASK_ARGS = z.object({
  search: z.string().max(200).optional(),
  assignee: z.string().uuid().nullable().optional(),
  workflow: z.string().uuid().nullable().optional(),
  waiting: z.enum(['1d', '3d', '1w']).nullable().optional(),
  sla: z.enum(['overdue', 'due_soon', 'on_track', 'none']).nullable().optional(),
  priority: z.enum(['critical', 'high', 'medium', 'low']).nullable().optional(),
  unassigned: z.boolean().optional(),
  page: z.number().int().min(1).max(10_000).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
}).optional()

const RETENTION_POLICY_SELECTS = [
  'id, name, description, applies_to',
  'id, name, description, policy_mode, applies_to',
  'id, name, description, policy_mode, duration_value, duration_unit, exact_date, applies_to',
] as const

/**
 * Log sources the live tail polls (hooks/use-live-logs): table + the
 * timestamp column used for ordering and the `since` window. Not every log
 * table has `created_at`: integration_call_logs uses `started_at` (HTTP call
 * start), and agent_runs prefers `started_at` for parity with its detail page.
 */
const LOG_SOURCES = {
  workflow: { table: 'workflow_logs', ts: 'created_at' },
  audit: { table: 'object_audit_log', ts: 'created_at' },
  integration: { table: 'integration_call_logs', ts: 'started_at' },
  agent: { table: 'agent_runs', ts: 'started_at' },
} as const

function extractScheduleConfig(nodes: unknown): ScheduleConfig | null {
  if (!Array.isArray(nodes)) return null
  const trigger = nodes.find((node: any) => node && typeof node === 'object' && node.type === 'schedule') as { config?: unknown } | undefined
  return normalizeScheduleConfig(trigger?.config)
}

export const reads = {
  /** Agent versions the published workflow's Run Agent steps are pinned to (designer badge). */
  'automations.agentPins': defineRead({
    args: z.object({ workflowId: id }),
    perm: VIEW,
    run: async (ctx, { workflowId }) => {
      const { getWorkflowAgentPins } = await import('@/lib/services/workflows')
      return getWorkflowAgentPins(ctx, workflowId)
    },
  }),

  // ─── Workflow list / builder ───

  'automations.list': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('workflows')
        // List columns only: definitions (nodes/edges) stay on the server —
        // node_count is maintained by a trigger, run_count by the engine.
        .select(WORKFLOW_LIST_COLUMNS)
        .order('updated_at', { ascending: false })
      return ((data ?? []) as any[]).map((wf) => ({ ...wf, tags: wf.tags ?? null }))
    },
  }),

  /**
   * One page of the Workflows list (lib/automations/workflow-list-page.ts):
   * search / status / trigger / tag filters, sort, .range() and an exact count.
   */
  'automations.listPage': defineRead({
    args: z.object({
      q: z.string().max(MAX_WORKFLOW_SEARCH).optional(),
      status: z.enum(['all', 'active', 'inactive']).optional(),
      trigger: z.string().regex(/^[a-z0-9_]{1,80}$/).nullish(),
      tag: z.string().min(1).max(80).nullish(),
      sort: z.enum(['name', 'updated_at', 'run_count', 'status', 'trigger_type', 'nodes']).optional(),
      dir: z.enum(['asc', 'desc']).optional(),
      page: z.number().int().min(1).max(100_000),
      size: z.number().int().min(1).max(100),
    }),
    perm: VIEW,
    run: async (ctx, args) => {
      const db = getDb(ctx) as any
      const base = db.from('workflows').select(WORKFLOW_LIST_COLUMNS, { count: 'exact' })
      const { data, count, error } = await applyWorkflowListQuery(base, args)
      if (error) {
        // Past the last page (e.g. after a delete): no rows, and the total so the list can step back.
        if (error.code !== 'PGRST103') throw new Error(error.message)
        const { count: total } = await applyWorkflowListQuery(db.from('workflows').select('id', { count: 'exact', head: true }), { ...args, page: 1 })
        return { rows: [] as any[], total: (total ?? 0) as number, page: args.page, size: args.size }
      }
      const rows = ((data ?? []) as any[]).map((wf) => ({ ...wf, tags: wf.tags ?? null }))
      return { rows, total: (count ?? rows.length) as number, page: args.page, size: args.size }
    },
  }),

  /** The Workflows list's filter options over every workflow: tags, trigger types and the total. */
  'automations.listFacets': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      // One aggregate in the database (migration 20270218120000; RLS applies):
      // the old select read every workflow and was cut at 1,000 rows (pen test SC-F9).
      const facets = await (getDb(ctx) as any).rpc('workflow_list_facets')
      if (!facets.error) {
        const row = (Array.isArray(facets.data) ? facets.data[0] : facets.data) ?? {}
        return {
          tags: ((row.tags ?? []) as unknown[]).map(String),
          triggers: ((row.triggers ?? []) as unknown[]).map(String),
          total: Number(row.total ?? 0),
        }
      }
      if (facets.error.code !== 'PGRST202' && facets.error.code !== '42883') throw new Error(facets.error.message)
      const { data, error } = await (getDb(ctx) as any).from('workflows').select('trigger_type, tags')
      if (error) throw new Error(error.message)
      const tags = new Set<string>()
      const triggers = new Set<string>()
      for (const wf of (data ?? []) as any[]) {
        if (wf.trigger_type) triggers.add(String(wf.trigger_type))
        for (const tag of Array.isArray(wf.tags) ? wf.tags : []) tags.add(String(tag))
      }
      return { tags: [...tags].sort(), triggers: [...triggers].sort(), total: (data ?? []).length as number }
    },
  }),

  'automations.tagDefinitions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('tag_definitions').select('id, name, color').order('name')
      return (data ?? []) as any[]
    },
  }),

  /** The builder page: workflow, recent runs, custom activities, published version, live instance badge. */
  'automations.builder': defineRead({
    args: z.object({ id }),
    perm: VIEW,
    run: async (ctx, { id }) => {
      const db = getDb(ctx) as any
      const { data: workflow } = await db.from('workflows').select('*').eq('id', id).maybeSingle()
      if (!workflow) return null

      const publishedVersionId = workflow.published_version_id
      const [{ data: runs }, { data: customActivities }, versionResult, liveCounts] = await Promise.all([
        // The builder only shows a run count; never pull node_results/execution_trace here.
        db.from('workflow_runs').select('id, status, started_at, completed_at').eq('workflow_id', id).order('started_at', { ascending: false }).limit(10),
        // No source code: steps run the action from the library, never from the designer.
        db.from('custom_workflow_activities').select('id, name, description, key, status, enabled, runtime, version, icon_name, color, manifest, signature, tags').eq('status', 'active').order('name'),
        publishedVersionId
          ? db.from('workflow_versions').select('version_number').eq('id', publishedVersionId).maybeSingle()
          : Promise.resolve({ data: null }),
        // Live (waiting / paused) instances per version, for the header badge.
        fetchLiveInstanceCounts(db, workflow.tenant_id, id),
      ])
      const publishedVersionNumber = (versionResult?.data?.version_number ?? null) as number | null
      const liveInstances = liveCounts.reduce((sum, r) => sum + r.instances, 0)
      const liveOnOlder = liveCounts.filter((r) => r.version_id !== publishedVersionId).reduce((sum, r) => sum + r.instances, 0)
      // Save / test in the designer: workflows.edit, or an Edit grant on this workflow (design-access.ts).
      const canDesign = await canDesignObject(ctx, 'workflow', String(workflow.id))
      return { workflow: workflow as any, runs: (runs ?? []) as any[], customActivities: (customActivities ?? []) as any[], publishedVersionNumber, liveInstances, liveOnOlder, canDesign }
    },
  }),

  /**
   * A workflow's graph for the form designer's "Workflow data" (the form page
   * opened from a User Task with ?workflow=<id>&step=<node id>): nodes, edges
   * and input variables only — no runs, no secrets beyond the definition the
   * person may already view.
   */
  'automations.stepContext': defineRead({
    args: z.object({ id, step: z.string().min(1).max(100) }),
    perm: VIEW,
    run: async (ctx, { id: workflowId, step }) => {
      const db = getDb(ctx) as any
      const { data: workflow } = await db.from('workflows').select('*').eq('id', workflowId).maybeSingle()
      if (!workflow) return null
      const nodes = (Array.isArray(workflow.nodes) ? workflow.nodes : []) as any[]
      const node = nodes.find((n) => n?.id === step)
      if (!node) return null
      return { id: String(workflow.id), name: String(workflow.name ?? ''), step: { id: String(node.id), label: String(node.label ?? ''), type: String(node.type ?? '') }, nodes, edges: (Array.isArray(workflow.edges) ? workflow.edges : []) as any[], variables: (Array.isArray(workflow.user_variables) ? workflow.user_variables : []) as any[] }
    },
  }),

  'automations.scheduled': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('workflows')
        .select('id, name, is_active, nodes, published_version_id, schedule_last_fired_at, updated_at, tags')
        .eq('trigger_type', 'schedule')
        .order('name')
      // Only the schedule trigger's config goes back, not the whole definition.
      return ((data ?? []) as any[]).map(({ nodes, ...wf }) => ({ ...wf, tags: wf.tags ?? [], config: extractScheduleConfig(nodes) })) as Array<{
        id: string; name: string; is_active: boolean | null; published_version_id: string | null
        schedule_last_fired_at: string | null; updated_at: string | null; config: ScheduleConfig | null; tags: string[]
      }>
    },
  }),

  /** What a workflow touches: run/task/webhook counts and the tables, references and child workflows its nodes name. */
  'automations.dependencies': defineRead({
    args: z.object({ workflowId: id }),
    perm: VIEW,
    run: async (ctx, { workflowId }) => {
      const db = getDb(ctx) as any
      const deps = {
        runs: 0, tasks: 0, webhooks: 0,
        customTables: [] as { id: string; name: string }[],
        references: [] as { id: string; name: string }[],
        childWorkflows: [] as { id: string; name: string }[],
        /** Tables / references the viewer may not see (object grants): counted, never named. */
        restricted: 0,
      }
      const [{ count: runCount }, { count: taskCount }, { count: whCount }, { data: definition }] = await Promise.all([
        db.from('workflow_runs').select('id', { count: 'exact', head: true }).eq('workflow_id', workflowId),
        db.from('tasks').select('id', { count: 'exact', head: true }).eq('source_workflow_id', workflowId),
        db.from('workflow_webhooks').select('id', { count: 'exact', head: true }).eq('workflow_id', workflowId),
        db.from('workflows').select('nodes').eq('id', workflowId).maybeSingle(),
      ])
      deps.runs = runCount ?? 0
      deps.tasks = taskCount ?? 0
      deps.webhooks = whCount ?? 0
      const workflowNodes: any[] = Array.isArray(definition?.nodes) ? definition.nodes : []

      const tableIds = new Set<string>()
      const refIds = new Set<string>()
      const childWfIds = new Set<string>()
      for (const node of workflowNodes) {
        const config = node?.config ?? {}
        if (config.table_id) tableIds.add(config.table_id)
        if (config.reference_id) refIds.add(config.reference_id)
        if (node.type === 'trigger_workflow' && config.workflow_id) childWfIds.add(config.workflow_id)
        if (node.type === 'call_reference' && config.referenceId) refIds.add(config.referenceId)
        if (node.type === 'update_data_table' && config.tableId) tableIds.add(config.tableId)
      }

      const [tables, refs, children] = await Promise.all([
        tableIds.size > 0 ? db.from('custom_tables').select('id, name').in('id', [...tableIds]) : { data: [] },
        refIds.size > 0 ? db.from('integration_references').select('id, name, integration_id').in('id', [...refIds]) : { data: [] },
        childWfIds.size > 0 ? db.from('workflows').select('id, name').in('id', [...childWfIds]) : { data: [] },
      ])
      // Object grants: a restricted table, or a reference of a restricted integration, is not named.
      const [deniedTables, deniedIntegrations] = await Promise.all([deniedObjectIds(ctx, 'data_table', 'view'), deniedObjectIds(ctx, 'integration', 'view')])
      const tableRows = (tables.data ?? []) as Array<{ id: string; name: string }>
      const refRows = (refs.data ?? []) as Array<{ id: string; name: string; integration_id?: string | null }>
      deps.customTables = tableRows.filter((t) => !deniedTables.has(String(t.id))).map((t) => ({ id: t.id, name: t.name }))
      deps.references = refRows.filter((r) => !deniedIntegrations.has(String(r.integration_id ?? ''))).map((r) => ({ id: r.id, name: r.name }))
      deps.restricted = (tableRows.length - deps.customTables.length) + (refRows.length - deps.references.length)
      deps.childWorkflows = children.data ?? []
      return deps
    },
  }),

  'automations.webhook': defineRead({
    args: z.object({ workflowId: id }),
    perm: VIEW,
    run: async (ctx, { workflowId }) => {
      const { data } = await (getDb(ctx) as any).from('workflow_webhooks')
        .select('*')
        .eq('workflow_id', workflowId)
        .limit(1)
        .maybeSingle()
      return data as any
    },
  }),

  /** The signed-in user's current workspace (current_tenant_id ?? tenant_id), as the session resolved it. */
  'automations.currentTenant': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => ({ tenantId: ctx.tenantId }),
  }),

  'automations.nodeFavorites': defineRead({
    args: z.object({ tenantId: id }),
    perm: VIEW,
    run: async (ctx, { tenantId }) => {
      const { data } = await (getDb(ctx) as any).from('node_favorites').select('node_type').eq('tenant_id', tenantId)
      return ((data ?? []) as Array<{ node_type: string }>).map((r) => r.node_type)
    },
  }),

  /** All published versions, newest first, with live instance counts per version. */
  'automations.versionHistory': defineRead({
    args: z.object({ workflowId: id }),
    perm: VIEW,
    run: async (ctx, { workflowId }) => {
      const db = getDb(ctx) as any
      const { data } = await db.from('workflow_versions')
        .select('*')
        .eq('workflow_id', workflowId)
        .order('version_number', { ascending: false })
      const versions = (data ?? []) as any[]
      const tenantId = (versions[0] as { tenant_id?: string } | undefined)?.tenant_id
      const counts = tenantId ? await fetchLiveInstanceCounts(db, tenantId, workflowId) : []
      return {
        versions,
        liveCounts: Object.fromEntries(counts.filter((r) => r.version_id).map((r) => [r.version_id as string, r.instances])) as Record<string, number>,
      }
    },
  }),

  /** Versions a live instance can be migrated to (migration wizard). */
  'automations.migrationVersions': defineRead({
    args: z.object({ workflowId: id }),
    perm: VIEW,
    run: async (ctx, { workflowId }) => {
      const { data } = await (getDb(ctx) as any).from('workflow_versions')
        .select('id, version_number, is_active, published_at, nodes, edges')
        .eq('workflow_id', workflowId)
        .order('version_number', { ascending: false })
      return (data ?? []) as any[]
    },
  }),

  // ─── Runs ───

  'automations.workflowMeta': defineRead({
    args: z.object({ id }),
    perm: RUNS,
    run: async (ctx, { id }) => {
      const { data } = await (getDb(ctx) as any).from('workflows')
        .select('id, name, trigger_type, is_active')
        .eq('id', id)
        .maybeSingle()
      return data as { id: string; name: string; trigger_type: string; is_active: boolean | null } | null
    },
  }),

  'automations.workflowRuns': defineRead({
    args: z.object({
      workflowId: id,
      status: z.string().max(50).optional(),
      sortKey: z.enum(['started_at', 'duration', 'status']),
      sortDir: z.enum(['asc', 'desc']),
      page: z.number().int().min(0).max(10_000),
    }),
    perm: RUNS,
    run: async (ctx, { workflowId, status, sortKey, sortDir, page }) => {
      let query = (getDb(ctx) as any).from('workflow_runs')
        .select('id, status, title, error, started_at, completed_at, task_id, trace_id, sla_label, sla_due_at, sla_status, started_via', { count: 'exact' })
        .eq('workflow_id', workflowId)
        .range(page * RUNS_PAGE_SIZE, page * RUNS_PAGE_SIZE + RUNS_PAGE_SIZE - 1)
      if (status) query = query.eq('status', status)
      // duration is computed in the browser (completed_at - started_at), so it orders by started_at here.
      query = query.order(sortKey === 'status' ? 'status' : 'started_at', { ascending: sortDir === 'asc' })
      const { data, count } = await query
      return { rows: (data ?? []) as any[], total: (count ?? 0) as number }
    },
  }),

  /** Quick stats over the workflow's latest 1000 runs (computed here, not in the browser). */
  'automations.workflowRunStats': defineRead({
    args: z.object({ workflowId: id }),
    perm: RUNS,
    run: async (ctx, { workflowId }) => {
      const { data } = await (getDb(ctx) as any).from('workflow_runs')
        .select('status, started_at, completed_at, sla_due_at, sla_status')
        .eq('workflow_id', workflowId)
        .limit(1000)
      const rows = (data ?? []) as Array<{ status: string; started_at: string | null; completed_at: string | null }>
      const completed = rows.filter((r) => r.status === 'completed').length
      const failed = rows.filter((r) => r.status === 'failed').length
      const running = rows.filter((r) => r.status === 'running' || r.status === 'processing').length
      // Average duration for completed runs only
      const durations = rows
        .filter((r) => r.status === 'completed' && r.started_at && r.completed_at)
        .map((r) => new Date(r.completed_at!).getTime() - new Date(r.started_at!).getTime())
      const avgDuration = durations.length > 0 ? Math.round(durations.reduce((s, d) => s + d, 0) / durations.length) : 0
      const successRate = (completed + failed) > 0 ? Math.round((completed / (completed + failed)) * 100) : 0
      return { total: rows.length, completed, failed, running, avgDuration, successRate }
    },
  }),

  /**
   * Run detail (process viewer): the run (or, for a queue job id, the
   * workflow's latest run), the definition of the version it executes, its
   * logs, and the closest-duration completed sibling run for comparison.
   *
   * Live polls (lib/automations/process-view-poll) pass `known` — what the
   * page already has — and get only what changed: the definition is sent
   * once per version (definitionKey), the run's trace / results / variables
   * only when its state key changed or it has finished (runKey), logs
   * after the last one seen (logsAfter, while the run key is unchanged), and
   * the comparison run is not re-read while the run is live. `unchanged`
   * lists the parts left out; the page merges them from its previous answer.
   */
  'automations.processView': defineRead({
    args: z.object({
      id,
      known: z.object({
        definitionKey: z.string().max(200).optional(),
        runKey: z.string().max(2000).optional(),
        logsAfter: z.string().max(64).optional(),
      }).optional(),
    }),
    // The run (or queue job) must be in the person's run scope (run-visibility).
    perm: QUEUE,
    run: async (ctx, { id, known }) => {
      const db = getDb(ctx) as any
      const scope = await resolveRunScope(ctx)
      let run: any = null
      let workflow: any = null
      let logs: any[] = []
      let compareRun: any = null

      // Explicit columns: never the run's checkpoint (rewritten on every
      // step of a live run) nor the workflow's draft definition (read below
      // only for a run without a version).
      const { data: runData } = await db.from('workflow_runs').select(`${PROCESS_VIEW_RUN_LIGHT}, workflow:workflows(${PROCESS_VIEW_WORKFLOW_COLUMNS})`).eq('id', id).maybeSingle()
      if (runData) {
        if (!runInScope(scope, runData)) return null
        run = runData
        workflow = runData.workflow
      } else {
        const { data: job } = await db.from('workflow_queue').select(`*, workflow:workflows(${PROCESS_VIEW_WORKFLOW_COLUMNS})`).eq('id', id).maybeSingle()
        if (job && !queueJobInScope(scope, job)) return null
        if (job) {
          workflow = job.workflow
          const { data: jobRun } = await applyScope(db.from('workflow_runs')
            .select(PROCESS_VIEW_RUN_LIGHT)
            .eq('workflow_id', job.workflow_id), runScopeFilter(scope))
            .order('started_at', { ascending: false })
            .limit(1)
            .maybeSingle()
          run = jobRun
        }
      }

      if (!workflow) return null
      if (run) delete run.workflow
      const unchanged: Array<'definition' | 'run' | 'compare'> = []

      // The run's trace, results and variables: only when they can have
      // changed. A running segment writes them when it pauses or ends —
      // together with its status — so while the state key is the one the
      // page has, the page's copy is current.
      const runKey = run ? processViewRunKey(run) : null
      const runLive = run ? PROCESS_VIEW_RUNNING.has(String(run.status)) || PROCESS_VIEW_WAITING.has(String(run.status)) : false
      if (run) {
        if (known?.runKey && known.runKey === runKey && runLive) {
          // Waiting: a completed Parallel wait is stored in pause_variables
          // without a state change — that column is read again.
          unchanged.push('run')
          if (PROCESS_VIEW_WAITING.has(String(run.status))) {
            const { data: waiting } = await db.from('workflow_runs').select('pause_variables').eq('id', run.id).maybeSingle()
            run.pause_variables = waiting?.pause_variables ?? null
          }
        } else {
          const { data: heavy } = await db.from('workflow_runs').select(PROCESS_VIEW_RUN_HEAVY).eq('id', run.id).maybeSingle()
          Object.assign(run, heavy ?? {})
        }
      }

      // Draw the definition the run executes (its version), not the current
      // draft; sent once per version (or draft edit).
      let versionNumber: number | null = null
      const definitionKey = run?.version_id ? `version:${run.version_id}` : `draft:${workflow.id}:${workflow.updated_at ?? ''}`
      if (run?.version_id) {
        const sameDefinition = known?.definitionKey === definitionKey
        const { data: versionRow } = await db.from('workflow_versions')
          .select(sameDefinition ? 'id, version_number' : 'id, version_number, nodes, edges, swimlanes, sections')
          .eq('id', run.version_id)
          .maybeSingle()
        if (versionRow) {
          versionNumber = versionRow.version_number
          if (sameDefinition) unchanged.push('definition')
          else workflow = { ...workflow, nodes: versionRow.nodes ?? [], edges: versionRow.edges ?? [], swimlanes: versionRow.swimlanes ?? workflow.swimlanes, sections: versionRow.sections ?? workflow.sections }
        }
      }
      if (!versionNumber && !unchanged.includes('definition')) {
        // No version (or it is gone): the draft.
        if (known?.definitionKey === definitionKey) unchanged.push('definition')
        else {
          const { data: draft } = await db.from('workflows').select('nodes, edges').eq('id', workflow.id).maybeSingle()
          workflow = { ...workflow, nodes: draft?.nodes ?? workflow.nodes ?? [], edges: draft?.edges ?? workflow.edges ?? [] }
        }
      }

      let logsMode: 'all' | 'after' = 'all'
      if (run) {
        // Logs: after the page's last one while the run's state is the
        // same (a segment's logs are written when it pauses or ends); all of
        // them otherwise.
        const incremental = Boolean(known?.logsAfter && known.runKey === runKey)
        logsMode = incremental ? 'after' : 'all'
        let logQuery = db.from('workflow_logs').select('*').eq('run_id', run.id)
        if (incremental) logQuery = logQuery.gt('created_at', known!.logsAfter)
        // Completed sibling runs with their times only: the closest in
        // duration is picked here and only that one's trace and results are
        // read. (All 25 used to come with execution_trace and node_results —
        // megabytes per poll of this view, every 2 s while the run is live.)
        // Not re-read by live polls: the page keeps the one it has.
        const skipCompare = Boolean(known && runLive)
        if (skipCompare) unchanged.push('compare')
        const [{ data: logData }, { data: siblingRuns }] = await Promise.all([
          logQuery.order('created_at', { ascending: true }),
          skipCompare ? Promise.resolve({ data: [] }) : applyScope(db.from('workflow_runs')
            .select('id, started_at, completed_at')
            .eq('workflow_id', run.workflow_id), runScopeFilter(scope))
            .neq('id', run.id)
            .eq('status', 'completed')
            .not('completed_at', 'is', null)
            .order('started_at', { ascending: false })
            .limit(25),
        ])
        logs = logData ?? []

        const closest = skipCompare ? null : closestDurationRun(run, (siblingRuns ?? []) as RunTimes[])
        if (closest) {
          const { data: compareData } = await applyScope(db.from('workflow_runs')
            .select('id, workflow_id, status, started_at, completed_at, error, title, execution_trace, node_results')
            .eq('workflow_id', run.workflow_id), runScopeFilter(scope))
            .eq('id', closest.id)
            .maybeSingle()
          compareRun = compareData ?? null
        }
      }

      // The run's User Tasks: who has each, history, and per task whether
      // this viewer may open / act on it (lib/services/run-tasks.ts). Step
      // labels from the definition in hand, else read only when the run has tasks.
      let tasks: RunTask[] = []
      if (run) {
        const { loadRunTasks, labelsOf, runStepLabels } = await import('../run-tasks')
        const labels = unchanged.includes('definition')
          ? () => runStepLabels(db, ctx.tenantId, run)
          : labelsOf(workflow.nodes ?? [])
        tasks = await loadRunTasks(ctx, { id: run.id, workflow_id: run.workflow_id ?? null }, { labels })
      }

      // Who started it (the header's "Started by"): name, and the email for viewers who may see members' details.
      let startedBy: { id: string; name: string; avatar_url: string | null; email?: string } | null = null
      if (run?.started_by) {
        const { memberEmailVisibility } = await import('../member-emails')
        const { data: starter } = await (await serviceRoleClient(ctx) as any).from('users').select('id, display_name, email, avatar_url').eq('id', run.started_by).maybeSingle()
        if (starter) {
          const email = memberEmailVisibility(ctx)(String(starter.id), starter.email)
          startedBy = { id: String(starter.id), name: String(starter.display_name || (starter.email ? String(starter.email).split('@')[0] : '') || 'Someone'), avatar_url: starter.avatar_url ?? null, ...(email ? { email } : {}) }
        }
      }

      return { workflow, run, logs, compareRun, versionNumber, tasks, startedBy, definitionKey, runKey, logsMode, unchanged }
    },
  }),

  /**
   * Timeline (lib/services/run-timeline): a run — `{ runId }`, or `{ taskId }`
   * for the run of a task (else that task's own history) — as a readable
   * story. Open to every signed-in member: the service shows only runs the
   * person may see (run scope → full; can_view_run_progress → progress) and
   * tasks they may view; anything else is not found.
   */
  'automations.timeline': defineRead({
    args: z.object({ runId: id.optional(), taskId: id.optional() }).refine((a) => Boolean(a.runId) !== Boolean(a.taskId), 'Give runId or taskId'),
    run: async (ctx, { runId, taskId }) => {
      const { getTimeline } = await import('../run-timeline')
      return getTimeline(ctx, runId ? { runId } : { taskId: taskId! })
    },
  }),

  /**
   * Queue page: one page of queue items for a view + filters (filtered,
   * sorted and paged in the database), view counts and status totals
   * (lib/services/workflow-queue-list).
   */
  'automations.queue': defineRead({
    args: QUEUE_LIST_ARGS,
    // Everything with view_runs; involved runs + granted workflows with
    // view_queue (lib/services/run-visibility — the one scoping rule).
    perm: QUEUE,
    run: async (ctx, args) => {
      const { listQueuePage } = await import('../workflow-queue-list')
      return listQueuePage(ctx, args ?? { view: 'active' })
    },
  }),

  /**
   * Queue page → Active tasks: open human tasks in the person's scope
   * (everything with tasks.view_all; else their own, their reporting chain's
   * and the workflows they manage — lib/services/active-tasks), with what
   * they may do on each (take ownership, reassign).
   */
  'automations.activeTasks': defineRead({
    args: ACTIVE_TASK_ARGS,
    perm: ['tasks.view_own', 'tasks.view_all', 'workflows.view_queue', 'workflows.view_runs'],
    run: async (ctx, args) => {
      const { listActiveTasks } = await import('../active-tasks')
      return listActiveTasks(ctx, args ?? {})
    },
  }),

  /** The queue's advanced filter options: workflows, versions, starters and assignees in the person's scope. */
  'automations.queueFacets': defineRead({
    args: NO_ARGS,
    perm: QUEUE,
    run: async (ctx) => {
      const { queueFacets } = await import('../workflow-queue-list')
      return queueFacets(ctx)
    },
  }),

  /** Nodes of the version a run executes, else the workflow's draft (queue "go to node"). */
  'automations.definitionNodes': defineRead({
    args: z.object({ workflowId: id, versionId: id.optional() }),
    perm: 'workflows.view_runs',
    run: async (ctx, { workflowId, versionId }) => {
      const db = getDb(ctx) as any
      const { data } = versionId
        ? await db.from('workflow_versions').select('nodes').eq('id', versionId).maybeSingle()
        : await db.from('workflows').select('nodes').eq('id', workflowId).maybeSingle()
      return (Array.isArray(data?.nodes) ? data.nodes : null) as any[] | null
    },
  }),

  // ─── Business rules ───

  'automations.decisionTables': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('decision_tables').select('*').order('updated_at', { ascending: false })
      return (data ?? []) as any[]
    },
  }),

  'automations.decisionTable': defineRead({
    args: z.object({ id }),
    perm: VIEW,
    run: async (ctx, { id }) => {
      const { data } = await (getDb(ctx) as any).from('decision_tables').select('*').eq('id', id).maybeSingle()
      return data as any
    },
  }),

  // ─── Designer pickers (node config panel) ───

  'automations.workflowOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('workflows').select('id, name, trigger_type, user_variables, is_active').order('name')
      return (data ?? []) as { id: string; name: string; trigger_type: string; user_variables: any; is_active: boolean | null }[]
    },
  }),

  /**
   * A workflow's User Task steps (outcomes, fields an action may fill) and its
   * input variables — the "Workflow task" action builder in apps and forms
   * (lib/services/workflow-task-actions.ts).
   */
  'automations.workflowTaskSteps': defineRead({
    args: z.object({ id }),
    perm: VIEW,
    run: async (ctx, { id: workflowId }) => (await import('../workflow-task-actions')).workflowTaskSteps(ctx, workflowId),
  }),

  /** Workflows an error / SLA trigger can watch (all but other triggers of that kind). */
  'automations.triggerSourceWorkflows': defineRead({
    args: z.object({ exclude: z.enum(['workflow_error', 'workflow_sla']) }),
    perm: VIEW,
    run: async (ctx, { exclude }) => {
      const { data } = await (getDb(ctx) as any).from('workflows')
        .select('id, name, trigger_type, is_active')
        .neq('trigger_type', exclude)
        .order('name')
      return (data ?? []) as any[]
    },
  }),

  /** id + name of the tenant's data tables (RLS scoped), for designer / viewer card summaries. Any page with a workflow canvas needs it. */
  'automations.dataTableNames': defineRead({
    args: NO_ARGS,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('custom_tables').select('id, name')
      return filterAccessibleObjects(ctx, 'data_table', (data ?? []) as { id: string; name: string }[])
    },
  }),

  'automations.decisionTableOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('decision_tables').select('id, name, description, inputs, outputs').order('name')
      return (data ?? []) as any[]
    },
  }),

  'automations.userOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('users').select('id, display_name, email').order('display_name')
      return (data ?? []) as any[]
    },
  }),

  'automations.teamOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { withOrigin } = await import('../teams')
      const db = getDb(ctx) as any
      let { data, error } = await db.from('teams').select('id, name, source, source_label, origin').order('name')
      if (error) ({ data } = await db.from('teams').select('id, name').order('name'))
      return ((data ?? []) as any[]).map((t) => {
        const team = withOrigin(t)
        return { id: team.id, name: team.name, origin: team.origin, origin_label: team.origin_label }
      })
    },
  }),

  /** User Task "AAD Group" assignment: offered only when Entra ID is configured (lib/services/directory-groups). */
  'directory.capabilities': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: (ctx) => getDirectoryCapabilities(ctx),
  }),

  /** The AAD group picker: synced Entra groups, else a live Microsoft Graph search. */
  'directory.entraGroups': defineRead({
    args: z.object({ search: z.string().max(100).optional(), cursor: z.string().max(4000).nullish() }),
    // Searching the directory through the workspace's Graph credentials is a design-time picker.
    perm: ['workflows.edit', 'workflows.create', 'settings.view'],
    run: (ctx, args) => searchDirectoryEntraGroups(ctx, { search: args.search ?? null, cursor: args.cursor ?? null, limit: 25 }),
  }),

  /**
   * The User Task designer's preview line ("Goes to about 37 people"): how
   * many distinct active people of this workspace the step's fixed targets
   * reach (people, teams, roles, everyone, all teams). Variables, the
   * starter's manager and directory groups are only known at run time and
   * are not counted. A number only — never who.
   */
  'automations.assigneeEstimate': defineRead({
    args: z.object({
      targets: z.array(z.object({
        type: z.enum(['user', 'team', 'role', 'everyone', 'all_teams']),
        id: z.string().max(200).optional(),
      })).max(500),
    }),
    perm: ['workflows.edit', 'workflows.create'],
    run: async (ctx, { targets }) => {
      if (!ctx.tenantId || !targets.length) return { count: 0 }
      const [{ serviceRoleClient }, { resolveAssigneeTargets }, { assigneeTargetsOf }] = await Promise.all([
        import('../_shared'), import('@/lib/tasks/multi-assignee-runtime'), import('@/lib/tasks/multi-assignee'),
      ])
      const db = await serviceRoleClient(ctx)
      const fixed = assigneeTargetsOf({ assignees: targets })
      const { userIds } = await resolveAssigneeTargets(db as any, ctx.tenantId, fixed, { resolveValue: () => null })
      return { count: userIds.length }
    },
  }),

  /**
   * The task rules builder's capacity warnings ("only 3 people match
   * Directors; the rule needs 5"): how many of the people the step's fixed
   * targets reach match each rule group. Groups using run-time qualifiers
   * (the starter's manager, variables, directory groups) are null (unknown).
   * Numbers only — never who.
   */
  'automations.taskRuleEstimate': defineRead({
    args: z.object({
      targets: z.array(z.object({
        type: z.enum(['user', 'team', 'role', 'everyone', 'all_teams']),
        id: z.string().max(200).optional(),
      })).max(500),
      groups: z.array(z.object({ id: z.string().max(100), any_of: z.array(z.record(z.string(), z.unknown())).max(50) })).max(50),
    }),
    perm: ['workflows.edit', 'workflows.create'],
    run: async (ctx, { targets, groups }) => {
      if (!ctx.tenantId || !targets.length) return { people: 0, groups: {} as Record<string, number | null> }
      const db = await serviceRoleClient(ctx)
      const { userIds } = await resolveRuleAssignees(db as any, ctx.tenantId, assigneeTargetsOf({ assignees: targets }), { resolveValue: () => null })
      const rules = normaliseTaskRules({ groups: groups.map((g) => ({ ...g, label: g.id })), decisions: [] })!
      const runtimeOnly = new Set(['starter_manager', 'variable', 'directory_group'])
      const known = { ...rules, groups: rules.groups.filter((g) => !g.any_of.some((q) => runtimeOnly.has(q.type))) }
      const groupsOf = await resolveRuleGroups(db as any, ctx.tenantId, known, userIds, { resolveValue: () => null })
      const counts: Record<string, number | null> = {}
      for (const g of rules.groups) counts[g.id] = known.groups.some((k) => k.id === g.id) ? 0 : null
      for (const set of groupsOf.values()) for (const id of set) counts[id] = (counts[id] ?? 0) + 1
      return { people: userIds.length, groups: counts }
    },
  }),

  'automations.roleOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('roles').select('id, name, slug, is_system').order('is_system', { ascending: false }).order('name')
      return (data ?? []) as any[]
    },
  }),

  'automations.emailTemplateOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('email_templates').select('id, name, subject').order('name')
      return (data ?? []) as Array<{ id: string; name: string; subject: string }>
    },
  }),

  /** A Send Email / User Task step's template: its variables for the mapping table (lib/email-editor/variables.ts). */
  'automations.emailTemplateVariables': defineRead({
    args: z.object({ templateId: id }),
    perm: VIEW,
    run: async (ctx, { templateId }) => (await import('../email-templates')).getEmailTemplateVariables(ctx, templateId),
  }),

  'automations.agentOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('agents').select('id, name, is_active, integration_id, model, output_config, version').order('name')
      // Binding an agent into a workflow: the designer's own Execute grant on restricted agents.
      return filterAccessibleObjects(ctx, 'agent', (data ?? []) as any[], 'execute')
    },
  }),

  /**
   * The Agent's profiles (id + name only) for the Agent error trigger's
   * profile filter. assistant_settings is readable by people who manage the
   * Agent only (RLS stays the boundary): others get the Default profile and
   * `restricted: true` (the panel says so; the trigger still matches saved ids).
   */
  'automations.agentProfileOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const { data: row } = await (getDb(ctx) as any).from('assistant_settings').select('capabilities').eq('tenant_id', ctx.tenantId).maybeSingle()
      const profiles = row ? normalizeAgentSettings(row.capabilities).profiles : []
      return {
        restricted: !row,
        profiles: [{ id: 'default', name: 'Default profile' }, ...profiles.map((p) => ({ id: String(p.id), name: String(p.name ?? '') || 'Profile' }))],
      }
    },
  }),

  'automations.retentionPolicyOptions': defineRead({
    args: z.object({ select: z.enum(RETENTION_POLICY_SELECTS) }),
    perm: VIEW,
    run: async (ctx, { select }) => {
      const { data } = await (getDb(ctx) as any).from('retention_policies').select(select).order('name').limit(200)
      return (data ?? []) as any[]
    },
  }),

  /** Data tables by name, optionally with their column definitions. */
  'automations.tableOptions': defineRead({
    args: z.object({ columns: z.boolean().optional(), limit: z.number().int().min(1).max(1000).optional() }).optional(),
    perm: VIEW,
    run: async (ctx, args) => {
      let query = (getDb(ctx) as any).from('custom_tables').select(args?.columns ? 'id, name, columns' : 'id, name').order('name')
      const hidden = await deniedObjectIds(ctx, 'data_table', 'view')
      query = applyIdFilter(query, hidden)
      if (args?.limit) query = query.limit(args.limit)
      const { data } = await query
      return (data ?? []) as any[]
    },
  }),

  /** Latest rows of a data table (row pickers). */
  'automations.tableRows': defineRead({
    args: z.object({ tableId: id, withCreatedAt: z.boolean().optional(), limit: z.number().int().min(1).max(500) }),
    perm: 'data.view', // table rows are data (was workflows.view)
    run: async (ctx, { tableId, withCreatedAt, limit }) => {
      if (!(await canAccessObject(ctx, 'data_table', tableId, 'view'))) return []
      const { data } = await (getDb(ctx) as any).from('custom_table_rows')
        .select(withCreatedAt ? 'id, data, created_at' : 'id, data')
        .eq('table_id', tableId)
        .order('created_at', { ascending: false })
        .limit(limit)
      return (data ?? []) as any[]
    },
  }),

  'automations.referenceInputs': defineRead({
    args: z.object({ id }),
    perm: VIEW,
    run: async (ctx, { id }) => {
      const { data } = await (getDb(ctx) as any).from('integration_references').select('id, inputs, integration_id').eq('id', id).maybeSingle()
      if (!data || !(await canAccessObject(ctx, 'integration', data.integration_id, 'view'))) return null
      return { id: data.id, inputs: data.inputs } as any
    },
  }),

  /** Integrations + references for the server-event reference picker. */
  'automations.referencePicker': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const db = getDb(ctx) as any
      const [intRes, refRes, hidden] = await Promise.all([
        db.from('integrations').select('id, name, type, is_active').order('name'),
        db.from('integration_references').select('id, name, integration_id, request_config').order('name'),
        deniedObjectIds(ctx, 'integration', 'execute'),
      ])
      return {
        integrations: ((intRes.data ?? []) as any[]).filter((i) => !hidden.has(String(i.id))),
        references: ((refRes.data ?? []) as any[]).filter((r) => !hidden.has(String(r.integration_id))),
      }
    },
  }),

  /**
   * Templates of an e-signature integration (the E-signature steps' template
   * picker): a searchable page from the provider, through the same adapter
   * as the actions. The integration must belong to the current workspace.
   */
  'automations.esignTemplates': defineRead({
    args: z.object({ integration_id: id, search: z.string().max(200).optional(), cursor: z.string().max(500).optional() }),
    perm: VIEW,
    run: async (ctx, args) => {
      const { loadEsignIntegration } = await import('@/lib/esign/service')
      const { EsignError } = await import('@/lib/esign/types')
      // Object grants: listing a restricted integration's templates calls it (Execute).
      if (!(await canAccessObject(ctx, 'integration', args.integration_id, 'execute'))) {
        return { ok: false as const, error: 'Integration not found', templates: [], next_cursor: null }
      }
      try {
        const loaded = await loadEsignIntegration(getDb(ctx) as any, ctx.tenantId, args.integration_id, { timeoutMs: 20_000 })
        const page = await loaded.adapter.listTemplates(loaded.ctx, { search: args.search, cursor: args.cursor ?? null, page_size: 50 })
        return { ok: true as const, provider: loaded.provider, ...page }
      } catch (error) {
        if (error instanceof EsignError) return { ok: false as const, error: error.message, templates: [], next_cursor: null }
        throw error
      }
    },
  }),

  /** Active integrations + every reference, for the call-reference node. */
  'automations.callReferenceOptions': defineRead({
    args: NO_ARGS,
    perm: VIEW,
    run: async (ctx) => {
      const db = getDb(ctx) as any
      const [intRes, refRes, hidden] = await Promise.all([
        db.from('integrations').select('id, name, type, is_active, config, tags').eq('is_active', true).order('name'),
        db.from('integration_references').select('*').order('name'),
        deniedObjectIds(ctx, 'integration', 'execute'),
      ])
      return {
        integrations: ((intRes.data ?? []) as any[]).filter((i) => !hidden.has(String(i.id))),
        references: ((refRes.data ?? []) as any[]).filter((r) => !hidden.has(String(r.integration_id))),
      }
    },
  }),

  // ─── Live log tail (settings → logs) ───

  /** Polling fallback for the live log tail: one source's rows since the tail started. */
  /** The form a workflow starts from: the draft (Test runner, workflows.edit) or the published version (Run dialog). */
  'automations.startForm': defineRead({
    args: z.object({ workflow_id: id, draft: z.boolean().optional() }),
    perm: VIEW,
    run: async (ctx, args) => (await import('../workflow-start-form')).getWorkflowStartForm(ctx, args.workflow_id, { draft: args.draft === true }),
  }),

  /** The forms that start a workflow (trigger form + button "Start workflow" actions), with their page paths. */
  'automations.workflowForms': defineRead({
    args: z.object({ workflow_id: id }),
    perm: VIEW,
    run: async (ctx, args) => (await import('../workflow-start-form')).getWorkflowFormEntries(ctx, args.workflow_id),
  }),

  'automations.liveLogs': defineRead({
    args: z.object({
      source: z.enum(Object.keys(LOG_SOURCES) as [keyof typeof LOG_SOURCES, ...(keyof typeof LOG_SOURCES)[]]),
      since: z.string().max(40),
    }),
    perm: 'settings.view',
    run: async (ctx, { source, since }) => {
      const { table, ts } = LOG_SOURCES[source]
      return check(await (getDb(ctx) as any).from(table)
        .select('*')
        .gte(ts, since)
        .order(ts, { ascending: false })
        .limit(100)) as any[] ?? []
    },
  }),
} satisfies Record<string, UiRead<any, any>>
