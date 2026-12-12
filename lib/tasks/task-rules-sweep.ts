import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClient } from '@/lib/cron-auth'
import { writeLifecycleEvent } from '@/lib/lifecycle-events'
import { enqueueResume } from '@/lib/workflow-resume-queue'
import { firstResponses, recordRuleDecision, ruleDecisionRecord, ruleExpression, type ResumePayload } from '@/lib/task-completion'
import { decideAcceptanceForAssignees } from './queue-rules-server'
import { blockedFromTask, recordDelegatedAssignments, routeAssignees } from './delegation-server'
import { queueFactsFromTask } from './queue-rules'
import { insertInBatches } from './multi-assignee-runtime'
import {
  ESCALATION_GROUP, normaliseTaskRules, type RuleDecision, type RuleEvaluation, type TaskRules,
} from './task-rules'
import {
  escalationPeople, evaluateWithContext, insertRuleVoters, isMissingRulesSchema, loadTaskRuleContext, openNextStage,
  planRuleVoters, stageFor, weightFor, resolveRuleGroups,
} from './task-rules-runtime'

/* eslint-disable @typescript-eslint/no-explicit-any -- service-role rows */

/**
 * Task rules decided OUTSIDE a response (lib/tasks/task-rules.ts):
 *
 *  - recheckTaskRules: someone taking part was deactivated / removed (the
 *    user_memberships trigger asks for it), people were redirected / added,
 *    or the rule was impossible when the task was created — evaluate again:
 *    it may now be decided ("can no longer be met" → the fallback outcome),
 *    a stage may pass, or it waits;
 *  - the deadline (the task's due date): a fallback outcome, a decision on
 *    the responses so far, or an escalation to people whose response
 *    decides;
 *  - processTaskRuleChecks: the escalations job's pass over task_rules_due
 *    (every 5 minutes);
 *  - syncRuleVoters: after a redirect / invite — a redirected person takes
 *    over the original person's groups (or counts as themselves), people
 *    added later count by their own groups (or not at all);
 *  - recordIgnoredResponse: a response that arrives after the decision is
 *    recorded in the timeline, not counted.
 *
 * A decision here closes the task with the same conditional write as a
 * response (only while it is open — exactly one decision, one resume) and
 * queues the run's resume.
 */

const OPEN = ['draft', 'todo', 'in_progress', 'blocked']

async function loadTask(db: SupabaseClient, taskId: string): Promise<Record<string, any> | null> {
  const { data } = await (db as any).from('tasks').select('*').eq('id', taskId).maybeSingle()
  return data ?? null
}

/** Close the task with the rule's decision (only while open) and queue the resume. False: someone else closed it first. */
export async function decideTaskByRule(db: SupabaseClient, task: Record<string, any>, evaluation: RuleEvaluation, outcome: string, via: string): Promise<boolean> {
  const taskId = String(task.id)
  const tenantId = String(task.tenant_id)
  const now = new Date().toISOString()
  const decision = ruleDecisionRecord(evaluation, outcome, now)
  const meta = (task.metadata ?? {}) as Record<string, any>
  const { data: closed, error } = await (db as any).from('tasks').update({
    status: 'completed', outcome, outcome_notes: null, actioned_by: null, actioned_at: now, completed_at: now,
    metadata: { ...meta, response_count: evaluation.counts.responses, outcome_counts: evaluation.counts.outcome_counts, rule_summary: evaluation.summary, rule_decision: decision },
  }).eq('id', taskId).eq('tenant_id', tenantId).not('status', 'in', '(completed,cancelled)').select('id')
  if (error) throw new Error(`Could not complete the task: ${error.message}`)
  if (!closed?.length) return false
  await recordRuleDecision(db, { tenantId, taskId, actorId: null, explicit: true, eligible: evaluation.counts.eligible, decision, via })
  if (task.event_id) {
    const resume: ResumePayload = {
      outcome, outcome_notes: '', actioned_by: null, actioned_by_name: 'Task rules',
      completed_by: '', completed_by_name: 'Task rules', completed_by_email: '', completed_at: now,
      actioned_on_behalf_of: '', actioned_on_behalf_of_name: '', on_behalf_note: '',
      user_task_id: taskId, response_count: evaluation.counts.responses, outcome_counts: evaluation.counts.outcome_counts,
      task_data: (meta.template_values ?? {}) as Record<string, unknown>, attachments: [],
      responses: await firstResponses(db, taskId), rule_decision: decision,
    }
    try {
      await enqueueResume({ tenantId, eventId: String(task.event_id), variables: { ...resume }, supabase: db } as any)
    } catch (e) {
      await writeLifecycleEvent({ supabase: db, tenantId, taskId, eventType: 'task_rule_resume_failed', actorId: null, metadata: { error: e instanceof Error ? e.message : String(e) } })
    }
  }
  return true
}

/** Evaluate a rules task again (no new response). Returns what happened. */
export async function recheckTaskRules(db: SupabaseClient, taskId: string, reason: string, options: { bestEffort?: boolean } = {}): Promise<'decided' | 'advanced' | 'waiting' | 'impossible' | 'closed'> {
  const task = await loadTask(db, taskId)
  await (db as any).from('task_rule_state').update({ recheck_at: null, updated_at: new Date().toISOString() }).eq('task_id', taskId).then(() => undefined, () => undefined)
  if (!task || !OPEN.includes(String(task.status))) return 'closed'
  const ctx = await loadTaskRuleContext(db, task)
  const evaluation = evaluateWithContext(ctx, task, { bestEffort: options.bestEffort, expression: ruleExpression })
  const tenantId = String(task.tenant_id)
  if (evaluation.status === 'decided' && evaluation.outcome) {
    return (await decideTaskByRule(db, task, evaluation, evaluation.outcome, reason)) ? 'decided' : 'closed'
  }
  if (evaluation.status === 'advance' && evaluation.advance_to !== undefined) {
    const added = await openNextStage(db, task, evaluation.advance_to - 1, (ids) => decideAcceptanceForAssignees(db, { tenantId, assigneeIds: ids, facts: { ...queueFactsFromTask(task, { assignedBy: null, origins: ['workflow'] }), assignment: 'collaborative' } }))
    if (added) await writeLifecycleEvent({ supabase: db, tenantId, taskId, eventType: 'task_rule_stage', actorId: null, metadata: { stage: evaluation.advance_to, passed: evaluation.decided_by?.label ?? null, added: added.length, via: reason } })
    // The new stage may already be decidable (e.g. nobody in it): look again once.
    return added ? 'advanced' : 'waiting'
  }
  const meta = (task.metadata ?? {}) as Record<string, any>
  const firstImpossible = evaluation.status === 'impossible' && !meta.rule_impossible_at
  if (firstImpossible) await writeLifecycleEvent({ supabase: db, tenantId, taskId, eventType: 'task_rule_impossible', actorId: null, metadata: { reason: evaluation.reason ?? null, summary: evaluation.summary, via: reason } })
  await (db as any).from('tasks').update({ metadata: { ...meta, rule_summary: evaluation.summary, ...(firstImpossible ? { rule_impossible_at: new Date().toISOString() } : {}) } })
    .eq('id', taskId).not('status', 'in', '(completed,cancelled)')
  return evaluation.status === 'impossible' ? 'impossible' : 'waiting'
}

/** The deadline action of a rules task whose due date passed. */
export async function runRuleDeadline(db: SupabaseClient, taskId: string): Promise<string> {
  const now = new Date().toISOString()
  // Claim the deadline (only one sweep runs it).
  const { data: claimed } = await (db as any).from('task_rule_state').update({ deadline_handled_at: now, updated_at: now })
    .eq('task_id', taskId).is('deadline_handled_at', null).is('decided_at', null).select('task_id')
  if (!claimed?.length) return 'skipped'
  const task = await loadTask(db, taskId)
  if (!task || !OPEN.includes(String(task.status))) return 'closed'
  const rules = normaliseTaskRules(task.metadata?.task_rules)
  if (!rules) return 'none'
  const tenantId = String(task.tenant_id)
  const dl = rules.options.deadline
  const note = async (metadata: Record<string, unknown>) => writeLifecycleEvent({ supabase: db, tenantId, taskId, eventType: 'task_rule_deadline', actorId: null, metadata })
  if (dl.action === 'none') return 'none'
  const ctx = await loadTaskRuleContext(db, task)
  if (dl.action === 'outcome' && dl.outcome) {
    const evaluation = evaluateWithContext(ctx, task, { expression: ruleExpression })
    const decided: RuleEvaluation = { ...evaluation, status: 'decided', outcome: dl.outcome, decided_by: { kind: 'deadline', id: 'deadline', label: `Not decided by the due date: ${dl.outcome}` } }
    await note({ action: 'outcome', outcome: dl.outcome, summary: evaluation.summary })
    return (await decideTaskByRule(db, task, decided, dl.outcome, 'deadline')) ? 'decided' : 'closed'
  }
  if (dl.action === 'best_effort') {
    const evaluation = evaluateWithContext(ctx, task, { bestEffort: true, expression: ruleExpression })
    await note({ action: 'best_effort', summary: evaluation.summary })
    if (evaluation.status === 'decided' && evaluation.outcome) {
      const decided: RuleEvaluation = { ...evaluation, decided_by: { kind: 'deadline', id: evaluation.decided_by?.id ?? 'deadline', label: `At the due date, on the responses so far: ${evaluation.decided_by?.label ?? evaluation.outcome}` } }
      return (await decideTaskByRule(db, task, decided, evaluation.outcome, 'deadline')) ? 'decided' : 'closed'
    }
    if (dl.outcome) {
      const decided: RuleEvaluation = { ...evaluation, status: 'decided', outcome: dl.outcome, decided_by: { kind: 'deadline', id: 'deadline', label: `At the due date the responses so far decide nothing: ${dl.outcome}` } }
      return (await decideTaskByRule(db, task, decided, dl.outcome, 'deadline')) ? 'decided' : 'closed'
    }
    return 'waiting'
  }
  if (dl.action === 'escalate') return escalate(db, task, rules)
  return 'none'
}

/** Deadline escalation: the escalation people join (group __escalation) and get the task; their first response decides unless configured otherwise. */
async function escalate(db: SupabaseClient, task: Record<string, any>, rules: TaskRules): Promise<string> {
  const taskId = String(task.id)
  const tenantId = String(task.tenant_id)
  const logs: Array<{ level: string; message: string }> = []
  const starter = task.metadata?.rule_context?.starter_id ?? null
  const resolved = await escalationPeople(db, tenantId, rules, { resolveValue: () => null, startedBy: starter, logs: logs as any })
  // Out of office / delegation: an escalation person who delegated sends it to their delegate.
  const routed = await routeAssignees(db, {
    tenantId, userIds: resolved,
    facts: { ...queueFactsFromTask(task, { assignedBy: null, origins: ['workflow', 'escalation'] }), assignment: 'collaborative' },
    allowDelegate: task.allow_delegate !== false, blockedIds: blockedFromTask(task),
  })
  const people = routed.ids
  if (!people.length) {
    await writeLifecycleEvent({ supabase: db, tenantId, taskId, eventType: 'task_rule_deadline', actorId: null, metadata: { action: 'escalate', escalated: 0, warnings: logs.map((l) => l.message).slice(0, 10) } })
    return 'nobody'
  }
  const { data: state } = await (db as any).from('task_rule_state').select('stage').eq('task_id', taskId).maybeSingle()
  const stage = Number(state?.stage ?? 0)
  const decides = rules.options.deadline.escalation_decides !== false
  // Their own groups too (when they do not decide alone, they count as themselves).
  const groupsOf = decides ? new Map<string, Set<string>>() : await resolveRuleGroups(db, tenantId, rules, people, { resolveValue: () => null, startedBy: starter })
  const { data: existing } = await (db as any).from('task_rule_voters').select('user_id').eq('task_id', taskId).in('user_id', people)
  const already = new Set(((existing ?? []) as any[]).map((r) => String(r.user_id)))
  const fresh = people.filter((id) => !already.has(id))
  await insertRuleVoters(db, tenantId, taskId, fresh.map((id) => {
    const groups = new Set([ESCALATION_GROUP, ...(groupsOf.get(id) ?? [])])
    return { user_id: id, groups: [...groups].sort(), stage, weight: weightFor(rules, groups), excluded: false }
  }), 'escalation')
  if (already.size) {
    // Someone already taking part: add the escalation group to their row.
    for (const id of already) {
      const { data: row } = await (db as any).from('task_rule_voters').select('groups').eq('task_id', taskId).eq('user_id', id).maybeSingle()
      const groups = new Set<string>([...(row?.groups ?? []), ESCALATION_GROUP])
      await (db as any).from('task_rule_voters').update({ groups: [...groups].sort(), removed_at: null }).eq('task_id', taskId).eq('user_id', id)
    }
  }
  const { data: onTask } = await (db as any).from('task_assignees').select('user_id').eq('task_id', taskId).in('user_id', people)
  const assigned = new Set(((onTask ?? []) as any[]).map((r) => String(r.user_id)))
  const add = people.filter((id) => !assigned.has(id))
  const now = new Date().toISOString()
  await insertInBatches(db, 'task_assignees', add.map((id) => ({ tenant_id: tenantId, task_id: taskId, user_id: id, role: 'collaborator', acceptance_status: 'accepted', accepted_at: now })))
  await insertInBatches(db, 'notifications', add.map((id) => ({ user_id: id, tenant_id: tenantId, type: 'task_assigned', title: `Escalated to you: ${String(task.title ?? 'a task')}`.slice(0, 500), body: 'This task was not decided by its due date and was escalated to you.', task_id: taskId })))
  const addedSet = new Set(add)
  const moves = routed.moves.filter((m) => addedSet.has(m.to))
  if (moves.length) await recordDelegatedAssignments(db, { tenantId, taskId, title: task.title ?? null, moves, actorId: null, kind: 'routed' })
  // The escalation decision goes first: any escalation person's response decides.
  const meta = (task.metadata ?? {}) as Record<string, any>
  if (decides) {
    const escalation: RuleDecision = { id: 'escalation', outcome: '$met', when: { type: 'threshold', outcome: '*', count: 1, group: ESCALATION_GROUP }, label: 'Escalation decides' }
    const nextRules: TaskRules = { ...rules, decisions: [escalation, ...rules.decisions.filter((d) => d.id !== 'escalation')] }
    await (db as any).from('tasks').update({ metadata: { ...meta, task_rules: nextRules } }).eq('id', taskId).not('status', 'in', '(completed,cancelled)')
  }
  await writeLifecycleEvent({ supabase: db, tenantId, taskId, eventType: 'task_rule_deadline', actorId: null, metadata: { action: 'escalate', escalated: people.length, added: add.length, decides } })
  return 'escalated'
}

/** The escalations job's pass: rechecks, deadlines, and closing the state of closed tasks. */
export async function processTaskRuleChecks(options: { supabase?: SupabaseClient; limit?: number } = {}): Promise<{ checked: number; decided: number; deadlines: number; closed: number; unavailable?: boolean }> {
  const db = options.supabase ?? (createServiceClient() as any)
  const { data, error } = await (db as any).rpc('task_rules_due', { p_limit: options.limit ?? 100 })
  if (error) {
    if (isMissingRulesSchema(error)) return { checked: 0, decided: 0, deadlines: 0, closed: 0, unavailable: true }
    throw new Error(error.message)
  }
  let decided = 0, deadlines = 0, closed = 0
  const list = (data ?? []) as Array<{ task_id: string; reason: string }>
  for (const row of list) {
    try {
      if (row.reason === 'closed') {
        await (db as any).from('task_rule_state').update({ decided_at: new Date().toISOString(), decision: { kind: 'closed' }, recheck_at: null }).eq('task_id', row.task_id).is('decided_at', null)
        closed++
      } else if (row.reason === 'recheck') {
        if ((await recheckTaskRules(db, row.task_id, 'recheck')) === 'decided') decided++
      } else {
        deadlines++
        if ((await runRuleDeadline(db, row.task_id)) === 'decided') decided++
      }
    } catch (e) {
      console.error('[task-rules] check failed', row.task_id, e instanceof Error ? e.message : e)
      // Do not retry a broken task every pass: push it back an hour.
      await (db as any).from('task_rule_state').update({ recheck_at: new Date(Date.now() + 3_600_000).toISOString() }).eq('task_id', row.task_id).then(() => undefined, () => undefined)
    }
  }
  return { checked: list.length, decided, deadlines, closed }
}

/**
 * People joined / left a rules task (redirect, invite). `redirectedFrom`: the person who redirected
 * (their seat moves to the first new person when the rule says redirected people inherit). Never throws.
 */
export async function syncRuleVoters(db: SupabaseClient, taskId: string, change: { added: string[]; removed: string[]; redirectedFrom?: string | null }): Promise<void> {
  try {
    const task = await loadTask(db, taskId)
    const rules = normaliseTaskRules(task?.metadata?.task_rules)
    if (!task || !rules || !OPEN.includes(String(task.status))) return
    const tenantId = String(task.tenant_id)
    const { data: state, error: stateError } = await (db as any).from('task_rule_state').select('stage').eq('task_id', taskId).maybeSingle()
    if (stateError || !state) return
    const stage = Number(state.stage ?? 0)
    const now = new Date().toISOString()
    let added = [...new Set(change.added.map((id) => id.toLowerCase()))]
    const removed = [...new Set(change.removed.map((id) => id.toLowerCase()))]
    const { data: responded } = removed.length ? await (db as any).from('task_responses').select('user_id').eq('task_id', taskId).in('user_id', removed) : { data: [] }
    const respondedSet = new Set(((responded ?? []) as any[]).map((r) => String(r.user_id).toLowerCase()))
    const { data: existingRows } = added.length ? await (db as any).from('task_rule_voters').select('user_id, removed_at').eq('task_id', taskId).in('user_id', added) : { data: [] }
    const existing = new Map(((existingRows ?? []) as any[]).map((r) => [String(r.user_id).toLowerCase(), r]))
    // Someone who left and comes back takes their own seat again.
    for (const id of added.filter((x) => existing.has(x))) await (db as any).from('task_rule_voters').update({ removed_at: null }).eq('task_id', taskId).eq('user_id', id)
    added = added.filter((x) => !existing.has(x))

    const from = change.redirectedFrom ? change.redirectedFrom.toLowerCase() : null
    if (from && rules.options.redirects === 'inherit' && added.length && removed.includes(from) && !respondedSet.has(from)) {
      // The first new person takes over the redirecting person's seat (groups, stage, weight, exclusion).
      const heir = added.shift()!
      await (db as any).from('task_rule_voters').update({ user_id: heir, source: 'redirect', stands_for: from, removed_at: null }).eq('task_id', taskId).eq('user_id', from)
    }
    const leaving = removed.filter((id) => !(from && id === from && rules.options.redirects === 'inherit' && !respondedSet.has(id) && change.added.length))
    if (leaving.length) await (db as any).from('task_rule_voters').update({ removed_at: now }).eq('task_id', taskId).in('user_id', leaving).is('removed_at', null)
    if (added.length && rules.options.late_joiners === 'count') {
      const starter = task.metadata?.rule_context?.starter_id ?? null
      const requesters = (task.metadata?.rule_context?.requester_ids ?? []) as string[]
      const plan = await planRuleVoters(db, tenantId, rules, added, { resolveValue: () => null, startedBy: starter, excludedIds: [...(starter ? [starter] : []), ...requesters] })
      // They join the stage that is open now (or a later one their groups place them in).
      await insertRuleVoters(db, tenantId, taskId, plan.voters.map((v) => ({ ...v, stage: Math.max(stage, stageFor(rules, new Set(v.groups))) })), from ? 'redirect' : 'late')
    }
    await recheckTaskRules(db, taskId, from ? 'redirect' : 'people_changed')
  } catch (e) {
    console.error('[task-rules] voter sync failed', taskId, e instanceof Error ? e.message : e)
  }
}

/** A response after the task was decided: in the timeline, not counted. Only for people on a rules task. Never throws. */
export async function recordIgnoredResponse(db: SupabaseClient, input: { taskId: string; tenantId: string; userId: string | null; actorId: string | null; outcome: string; via: string }): Promise<string | null> {
  try {
    if (!input.userId) return null
    const { data: state } = await (db as any).from('task_rule_state').select('decided_at, decision').eq('task_id', input.taskId).eq('tenant_id', input.tenantId).maybeSingle()
    if (!state?.decided_at) return null
    const { data: voter } = await (db as any).from('task_rule_voters').select('user_id').eq('task_id', input.taskId).eq('user_id', input.userId).maybeSingle()
    if (!voter) return null
    await writeLifecycleEvent({
      supabase: db, tenantId: input.tenantId, taskId: input.taskId, eventType: 'task_response_ignored', actorId: input.actorId,
      metadata: { outcome: input.outcome, reason: 'after_decision', decided: state.decision?.outcome ?? null, via: input.via, ...(input.actorId !== input.userId ? { on_behalf_of: input.userId } : {}) },
    })
    return String(state.decision?.outcome ?? '')
  } catch {
    return null
  }
}
