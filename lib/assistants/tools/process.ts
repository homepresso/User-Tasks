/**
 * get_process_context (server side): "what happens next?" answered from the
 * workflow itself. Loads the definition actually running (the run's version,
 * else the published version, else — for a builder — the draft), the current
 * step, names (people, teams, tables, decision tables with their rules
 * summarised) and the history so far, then describes it with the
 * deterministic walker (lib/assistants/process.ts).
 *
 * Permissions: a task's run only when the person can see that run's progress
 * (can_view_run_progress, as the process view / Home progress do); a form's
 * workflow and a builder's workflow only with workflows.view. Nothing else is
 * returned than plain descriptions (no raw config or secrets).
 *
 * Run values follow the timeline's rule (lib/services/run-timeline.ts): only
 * `full` access (the run is in the person's run scope) resolves labels,
 * conditions and emails against the run's variables and shows other people's
 * decision notes. `progress` access (they started it, a task in it, an
 * invite) sees steps and people with placeholders, and only their own notes;
 * decision-table rules are summarised only with workflows.view. User names
 * are looked up among this workspace's members only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ServiceContext } from '@/lib/services/context'
import { runTimelineAccess } from '@/lib/services/run-timeline'
import type { AssistantToolDef } from '../engine'
import { describeProcess, plainExpression, type ProcessHistoryEntry, type ProcessInput, type ProcessNames } from '../process'
import { deniedObjectIds, deniedObjectIdsForUser } from '@/lib/services/object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped rows */

export type ProcessTarget =
  | { kind: 'task'; taskId: string }
  | { kind: 'form'; formId: string }
  | { kind: 'workflow'; workflowId: string }
  | { kind: 'run'; runId: string }

export interface ProcessDeps {
  db: SupabaseClient
  tenantId: string
  userId: string
  permissions: ReadonlySet<string>
  /** The person's service context: decides full vs progress access to a run (runTimelineAccess). Without it, full needs workflows.view_runs. */
  ctx?: ServiceContext
}

/** How much of a run the person may see: 'full' (values, others' notes) or 'progress' (steps and people). */
async function runAccess(deps: ProcessDeps, run: { id: string; workflow_id: string | null }): Promise<'full' | 'progress' | null> {
  if (deps.ctx) {
    try { return await runTimelineAccess(deps.ctx, deps.db as any, run) } catch { return null }
  }
  if (!(await canViewRun(deps, run.id))) return null
  return deps.permissions.has('workflows.view_runs') ? 'full' : 'progress'
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function canViewRun(deps: ProcessDeps, runId: string): Promise<boolean> {
  const { data, error } = await (deps.db as any).rpc('can_view_run_progress', { p_run_id: runId, p_user_id: deps.userId })
  return !error && data === true
}

async function definitionFor(deps: ProcessDeps, workflowId: string, versionId: string | null, draft = false) {
  const db = deps.db as any
  const { data: wf } = await db.from('workflows').select('id, name, description, nodes, edges, published_version_id').eq('id', workflowId).eq('tenant_id', deps.tenantId).maybeSingle()
  if (!wf) return null
  const vid = versionId ?? (draft ? null : wf.published_version_id)
  if (vid) {
    const { data: v } = await db.from('workflow_versions').select('version_number, nodes, edges').eq('id', vid).maybeSingle()
    if (v) return { name: String(wf.name), description: wf.description ?? null, version: v.version_number ?? null, nodes: v.nodes ?? [], edges: v.edges ?? [] }
  }
  return { name: String(wf.name), description: wf.description ?? null, version: null, nodes: wf.nodes ?? [], edges: wf.edges ?? [] }
}

/** Names for the people, teams, tables, decision tables and workflows a definition mentions (this workspace only). */
async function namesFor(deps: ProcessDeps, nodes: any[], extraUserIds: string[], options: { rules?: boolean } = {}): Promise<ProcessNames> {
  const db = deps.db as any
  const ids = (key: string) => [...new Set(nodes.map((n) => n?.config?.[key]).filter((v) => typeof v === 'string' && UUID.test(v)))]
  const userIds = [...new Set([...ids('assignee_id'), ...extraUserIds.filter((v) => UUID.test(v))])].slice(0, 200)
  // Members of this workspace only: a run variable holding another workspace's user id names nobody.
  const memberIds = async (): Promise<string[]> => {
    if (!userIds.length) return []
    const { data } = await db.from('user_memberships').select('user_id').eq('tenant_id', deps.tenantId).in('user_id', userIds)
    return ((data ?? []) as any[]).map((m) => String(m.user_id))
  }
  const members = await memberIds()
  const showRules = options.rules !== false
  const [users, teams, tables, dts, wfs] = await Promise.all([
    members.length ? db.from('users').select('id, display_name, email').in('id', members) : { data: [] },
    ids('team_id').length ? db.from('teams').select('id, name').eq('tenant_id', deps.tenantId).in('id', ids('team_id')) : { data: [] },
    ids('table_id').length ? db.from('custom_tables').select('id, name').eq('tenant_id', deps.tenantId).in('id', ids('table_id')) : { data: [] },
    ids('decision_table_id').length ? db.from('decision_tables').select('id, name, rules').eq('tenant_id', deps.tenantId).in('id', ids('decision_table_id')) : { data: [] },
    ids('workflow_id').length ? db.from('workflows').select('id, name').eq('tenant_id', deps.tenantId).in('id', ids('workflow_id')) : { data: [] },
  ])
  const ruleText = (r: any) => {
    const conds = (Array.isArray(r?.conditions) ? r.conditions : []).map((c: any) => `${c.inputKey} ${c.operator === 'equals' ? 'is' : String(c.operator ?? 'is').replace(/_/g, ' ')} ${c.valueInputKey ? c.valueInputKey : plainExpression(c.value)}`).join(' and ')
    const outs = Object.entries(r?.outputs ?? {}).slice(0, 3).map(([k, v]) => `${k} = ${String(v).slice(0, 40)}`).join(', ')
    return `${conds || 'otherwise'} → ${outs || r?.label || 'a result'}`
  }
  // Security trimming (object grants): restricted tables the person holds no grant on aren't named.
  const tableRows = (tables.data ?? []) as any[]
  const hiddenTables = !tableRows.length ? new Set<string>()
    : deps.ctx ? await deniedObjectIds(deps.ctx, 'data_table')
      : deps.permissions.has('team.change_roles') ? new Set<string>() : await deniedObjectIdsForUser(db, deps.tenantId, deps.userId, 'data_table')
  return {
    users: new Map(((users.data ?? []) as any[]).map((u) => [String(u.id), String(u.display_name || u.email)])),
    teams: new Map(((teams.data ?? []) as any[]).map((t) => [String(t.id), String(t.name)])),
    tables: new Map(tableRows.filter((t) => !hiddenTables.has(String(t.id))).map((t) => [String(t.id), String(t.name)])),
    workflows: new Map(((wfs.data ?? []) as any[]).map((t) => [String(t.id), String(t.name)])),
    decisionTables: new Map(((dts.data ?? []) as any[]).map((t) => [String(t.id), { name: String(t.name), rules: showRules ? (Array.isArray(t.rules) ? t.rules : []).filter((r: any) => r?.enabled !== false).slice(0, 10).map(ruleText) : [] }])),
  }
}

/** The process description for a target, or { error } when the person can't see it. */
export async function processContext(deps: ProcessDeps, target: ProcessTarget): Promise<Record<string, unknown>> {
  const db = deps.db as any
  if (target.kind === 'task' || target.kind === 'run') {
    let runId: string | null = null
    let stepId: string | null = null
    let workflowId: string | null = null
    if (target.kind === 'task') {
      const { data: task } = await db.from('tasks').select('workflow_id, workflow_step_id, workflow_run_id').eq('id', target.taskId).eq('tenant_id', deps.tenantId).maybeSingle()
      if (!task?.workflow_id) return { error: 'This task is not part of a workflow' }
      runId = task.workflow_run_id ?? null; stepId = task.workflow_step_id ?? null; workflowId = task.workflow_id
    } else runId = target.runId
    if (!runId) return { error: 'You can\'t see this process' }
    const { data: run } = await db.from('workflow_runs').select('id, workflow_id, version_id, variables, paused_node_id, status').eq('id', runId).eq('tenant_id', deps.tenantId).maybeSingle()
    if (!run) return { error: 'You can\'t see this process' }
    const access = await runAccess(deps, { id: String(run.id), workflow_id: run.workflow_id ?? null })
    if (!access) return { error: 'You can\'t see this process' }
    const full = access === 'full'
    workflowId = run.workflow_id ?? workflowId
    const def = await definitionFor(deps, String(workflowId), run.version_id ?? null)
    if (!def) return { error: 'The workflow was not found' }
    const { data: done } = await db.from('tasks').select('title, workflow_step_id, outcome, outcome_notes, actioned_by, completed_at, status').eq('workflow_run_id', runId).eq('tenant_id', deps.tenantId).not('completed_at', 'is', null).order('completed_at', { ascending: true }).limit(20)
    // progress: no run values at all (placeholders, as the timeline shows them).
    const vars = full && run.variables && typeof run.variables === 'object' ? run.variables : null
    const names = await namesFor(deps, def.nodes, [...((done ?? []) as any[]).map((t) => t.actioned_by), ...Object.values(vars ?? {}).filter((v): v is string => typeof v === 'string')].filter(Boolean), { rules: deps.permissions.has('workflows.view') })
    const history: ProcessHistoryEntry[] = ((done ?? []) as any[]).map((t) => ({
      step: String(full ? t.title ?? 'A step' : def.nodes.find((n: any) => n?.id === t.workflow_step_id)?.label ?? 'A step'),
      by: names.users?.get(String(t.actioned_by)) ?? null,
      at: t.completed_at ? String(t.completed_at).slice(0, 10) : null,
      outcome: t.outcome ?? null,
      // Someone else's decision note is theirs: only with full access (as the timeline).
      comment: full || String(t.actioned_by ?? '') === deps.userId ? t.outcome_notes ?? null : null,
    }))
    return { process: describeProcess({ workflow: def, nodes: def.nodes, edges: def.edges, currentNodeId: stepId ?? run.paused_node_id ?? null, variables: vars, names, history }), ...(full ? {} : { note: 'You can see this run\'s progress, not its values: placeholders stand for the run\'s data.' }) }
  }
  if (!deps.permissions.has('workflows.view')) return { error: 'You need permission to view workflows to see the process behind this' }
  if (target.kind === 'form') {
    const { data: wfs } = await db.from('workflows').select('id, name, nodes').eq('tenant_id', deps.tenantId).eq('trigger_type', 'form_submitted').limit(200)
    const starts = ((wfs ?? []) as any[]).filter((w) => (Array.isArray(w.nodes) ? w.nodes : []).some((n: any) => n?.type === 'form_submitted' && n?.config?.form_id === target.formId))
    if (!starts.length) return { process: null, note: 'No workflow starts from this form.' }
    const out = []
    for (const w of starts.slice(0, 3)) {
      const def = await definitionFor(deps, String(w.id), null)
      if (def) out.push(describeProcess({ workflow: def, nodes: def.nodes, edges: def.edges, fromStart: true, names: await namesFor(deps, def.nodes, []) } as ProcessInput))
    }
    return { processes: out }
  }
  const def = await definitionFor(deps, target.workflowId, null, true)
  if (!def) return { error: 'The workflow was not found' }
  return { process: describeProcess({ workflow: { ...def, name: `${def.name} (draft)` }, nodes: def.nodes, edges: def.edges, names: await namesFor(deps, def.nodes, []) }) }
}

export function processTool(deps: ProcessDeps, target: ProcessTarget): AssistantToolDef {
  return {
    name: 'get_process_context',
    requires: { anyOf: ['tasks.view_own', 'tasks.view_all', 'forms.submit', 'workflows.view', 'workflows.view_runs'] },
    description: 'Describe the process behind this screen from the workflow itself: where the person is now, what happens after each outcome of the current step (next steps and who they go to, conditions and rules, emails, data writes, waits, parallel branches) and the history so far. Call it for "what happens next", "who approves after me", "what if I decline" questions and answer concretely from it.',
    parameters: { type: 'object', properties: {}, required: [] },
    mode: 'read',
    label: () => 'Reading the process',
    run: async () => ({ result: await processContext(deps, target) }),
  }
}
