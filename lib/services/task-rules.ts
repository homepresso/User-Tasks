/**
 * Task rule progress for the task page, the Process view, REST and MCP
 * (lib/tasks/task-rules.ts): the rule's state in plain words ("Approved: 3
 * of 5 · Legal (Approved): 0 of 1 · waiting on Legal"), the counts and who
 * it waits on — computed live from the tally (one statement per task, one
 * per 200 tasks for the Process view), never from every response. Closed
 * tasks show the recorded decision (which condition decided it).
 *
 * Access: the caller must be able to see the task (the RLS read below, the
 * same rule as the task page — 20270202110000); the counts are then read
 * with the service-role client. Group labels and counts only: never who
 * responded what (the task page's own response list shows that, as before).
 */

import { getDb, type AnySupabaseClient, type ServiceContext } from './context'
import { serviceRoleClient } from './_shared'
import { effectiveTaskRules, evaluateTaskRules, hasTaskRules, type RuleEvaluation } from '@/lib/tasks/task-rules'
import { legacyTally, loadRuleTallies, loadTaskRuleContext } from '@/lib/tasks/task-rules-runtime'
import { ruleExpression } from '@/lib/task-completion'

/* eslint-disable @typescript-eslint/no-explicit-any -- task rows are untyped here */

export interface TaskRuleProgress {
  /** open: waiting / impossible; decided: the recorded decision. */
  state: 'waiting' | 'impossible' | 'decided'
  summary: string
  progress: RuleEvaluation['progress']
  waiting_on: string[]
  counts: RuleEvaluation['counts'] | null
  /** The rule as configured ('task_rules') or the old completion rule. */
  rule: string
  outcome?: string | null
  /** Which condition decided it (decided). */
  decided_by?: string | null
  stage?: { index: number; label: string; of: number } | null
}

const CLOSED = new Set(['completed', 'cancelled'])

function isRulesCandidate(task: any): boolean {
  const meta = task?.metadata ?? {}
  return hasTaskRules(meta) || task?.assignment_mode === 'collaborative'
}

function fromDecision(task: any): TaskRuleProgress | null {
  const d = task.metadata?.rule_decision
  if (!d) return null
  return {
    state: 'decided', summary: String(d.summary ?? ''), progress: Array.isArray(d.progress) ? d.progress : [], waiting_on: [],
    counts: d.counts ?? null, rule: hasTaskRules(task.metadata) ? 'task_rules' : String(task.metadata?.completion_rule ?? 'first_response'),
    outcome: d.outcome ?? task.outcome ?? null, decided_by: d.condition ?? null,
  }
}

function shape(task: any, evaluation: RuleEvaluation, stage: number): TaskRuleProgress {
  const rules = effectiveTaskRules(task.metadata ?? {})
  const stages = rules.stages ?? []
  return {
    state: evaluation.status === 'impossible' ? 'impossible' : 'waiting',
    summary: evaluation.summary,
    progress: evaluation.progress,
    waiting_on: evaluation.waiting_on,
    counts: evaluation.counts,
    rule: hasTaskRules(task.metadata) ? 'task_rules' : String(task.metadata?.completion_rule ?? 'first_response'),
    stage: stages.length ? { index: stage, label: stages[Math.min(stage, stages.length - 1)].label, of: stages.length } : null,
  }
}

/** One task's progress, or null (not visible, not a task several people respond to). */
export async function getTaskRuleProgress(ctx: ServiceContext, taskId: string): Promise<TaskRuleProgress | null> {
  const { data: visible } = await (getDb(ctx) as any).from('tasks').select('id').eq('id', taskId).maybeSingle()
  if (!visible) return null
  const db = await serviceRoleClient(ctx)
  const { data: task } = await (db as any).from('tasks')
    .select('id, tenant_id, status, outcome, metadata, available_outcomes, assigned_team_id, assignment_mode')
    .eq('id', taskId).eq('tenant_id', ctx.tenantId).maybeSingle()
  if (!task || !isRulesCandidate(task)) return null
  if (CLOSED.has(String(task.status))) return fromDecision(task)
  const ruleCtx = await loadTaskRuleContext(db as any, task)
  return shape(task, evaluateTaskRules({ rules: ruleCtx.rules, tally: ruleCtx.tally, outcomes: task.available_outcomes ?? [], stage: ruleCtx.stage, expression: ruleExpression }), ruleCtx.stage)
}

/** Progress of several tasks (Process view): one tally statement per 200 open tasks. */
export async function taskRuleProgressFor(db: AnySupabaseClient, tasks: any[]): Promise<Map<string, TaskRuleProgress>> {
  const out = new Map<string, TaskRuleProgress>()
  const candidates = tasks.filter(isRulesCandidate)
  const open = candidates.filter((t) => !CLOSED.has(String(t.status)))
  for (const t of candidates) if (CLOSED.has(String(t.status))) { const p = fromDecision(t); if (p) out.set(String(t.id), p) }
  if (!open.length) return out
  const tallies = await loadRuleTallies(db as any, open.map((t) => String(t.id)))
  const stages = new Map<string, number>()
  const explicit = open.filter((t) => hasTaskRules(t.metadata)).map((t) => String(t.id))
  if (explicit.length) {
    const { data } = await (db as any).from('task_rule_state').select('task_id, stage').in('task_id', explicit)
    for (const r of (data ?? []) as any[]) stages.set(String(r.task_id), Number(r.stage ?? 0))
  }
  for (const t of open) {
    const tally = tallies.get(String(t.id)) ?? (tallies.size === 0 && open.length <= 20 ? (await legacyTally(db as any, t)).tally : null)
    if (!tally) continue
    const eligible = tally.buckets.filter((b) => !b.excluded && (b.active || b.outcome)).reduce((a, b) => a + b.count, 0)
    const rules = effectiveTaskRules(t.metadata ?? {}, eligible)
    const stage = stages.get(String(t.id)) ?? 0
    out.set(String(t.id), shape(t, evaluateTaskRules({ rules, tally, outcomes: t.available_outcomes ?? [], stage, expression: ruleExpression }), stage))
  }
  return out
}
