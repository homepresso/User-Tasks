import type { SupabaseClient } from '@supabase/supabase-js'
import { chunked, keysetAll } from '@/lib/jobs/keyset-pages'
import { escapeLikePattern } from '@/lib/utils'
import { resolveAssigneeTargets, flattenAssigneeValues, insertInBatches, ASSIGNEE_PAGE, type ResolveDeps } from './multi-assignee-runtime'
import type { AssigneeTarget } from './multi-assignee'
import { queueFactsFromTask } from './queue-rules'
import { blockedFromTask, recordDelegatedAssignments, routeAssignees, type DelegationMove } from './delegation-server'
import {
  ESCALATION_GROUP, describeQualifier, effectiveTaskRules, evaluateTaskRules, hasTaskRules, normaliseTaskRules,
  tallyFromResponses, type Qualifier, type RuleEvaluation, type RuleTally, type RuleTallyBucket, type TaskRules,
} from './task-rules'

/* eslint-disable @typescript-eslint/no-explicit-any -- service-role rows */

/**
 * Task rules on the server (lib/tasks/task-rules.ts has the model and the
 * evaluator; 20270203140000 the tables and the tally):
 *
 *  - resolveRuleGroups: which of a task's people qualify for each rule group
 *    (people, roles, teams and sub-teams, job titles, directory groups, the
 *    starter's manager chain, people managers, variables) — set-based reads,
 *    never one query per person;
 *  - planRuleVoters: groups, weight, stage and separation-of-duties
 *    exclusion for each person, and the in-memory tally used to check the
 *    rule can be met before the task is created;
 *  - insertRuleVoters / ensureRuleState: the snapshot (task_rule_voters,
 *    task_rule_state);
 *  - loadRuleTally: the tally in one statement (task_rule_tally), or null
 *    before the migration (callers then use the old paged read);
 *  - ruleResponseCheck: who may respond and whether a response counts
 *    (changes off, the starter / requester blocked);
 *  - openNextStage: a stage passed — the next stage's people get the task
 *    (exactly once, guarded by the state row);
 *  - evaluateTaskRulesFor: the rules + tally + stage of a task → the evaluation.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+$/

export interface RuleLog { level: 'info' | 'warn'; message: string }

async function rows(query: PromiseLike<{ data: any; error: any }>): Promise<any[]> {
  const { data, error } = await query
  if (error) throw new Error(error.message)
  return (data ?? []) as any[]
}

/** Is this error "the task rules migration is not applied" (missing table / function)? */
export function isMissingRulesSchema(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null
  const code = String(e?.code ?? '')
  const message = String(e?.message ?? e ?? '')
  return code === '42P01' || code === '42883' || code === 'PGRST202' || code === 'PGRST205'
    || /task_rule_(voters|state|tally|tallies)|task_rules_due/.test(message) && /(does not exist|not find|schema cache|unknown)/i.test(message)
}

/* ───────────────────────── Qualifiers → people ───────────────────────── */

async function jobTitleHolders(db: SupabaseClient, tenantId: string, value: string, match: 'equals' | 'contains'): Promise<Set<string>> {
  const pattern = match === 'contains' ? `%${escapeLikePattern(value)}%` : escapeLikePattern(value)
  const found = await keysetAll<any>(() => (db as any).from('user_memberships').select('id, user_id').eq('tenant_id', tenantId).eq('is_active', true).ilike('job_title', pattern), ASSIGNEE_PAGE)
  return new Set(found.map((m) => String(m.user_id).toLowerCase()))
}

async function peopleManagers(db: SupabaseClient, tenantId: string): Promise<Set<string>> {
  const lines = await keysetAll<any>(() => (db as any).from('user_memberships').select('id, manager_user_id').eq('tenant_id', tenantId).not('manager_user_id', 'is', null), ASSIGNEE_PAGE)
  return new Set(lines.map((l) => String(l.manager_user_id).toLowerCase()))
}

/** The starter's managers, nearest first (cycle-safe, at most `depth` levels). */
export async function starterManagerChain(db: SupabaseClient, tenantId: string, starter: unknown, depth: number): Promise<string[]> {
  const chain: string[] = []
  let current = typeof starter === 'string' && UUID_RE.test(starter) ? starter.toLowerCase() : ''
  const seen = new Set<string>(current ? [current] : [])
  while (current && chain.length < depth) {
    const [m] = await rows((db as any).from('user_memberships').select('manager_user_id').eq('tenant_id', tenantId).eq('user_id', current).limit(1))
    const next = m?.manager_user_id ? String(m.manager_user_id).toLowerCase() : ''
    if (!next || seen.has(next)) break
    seen.add(next)
    chain.push(next)
    current = next
  }
  return chain
}

async function subteamIds(db: SupabaseClient, tenantId: string, rootId: string): Promise<string[]> {
  const teams = await keysetAll<any>(() => (db as any).from('teams').select('id, parent_id').eq('tenant_id', tenantId), ASSIGNEE_PAGE)
  const children = new Map<string, string[]>()
  for (const t of teams) if (t.parent_id) children.set(String(t.parent_id), [...(children.get(String(t.parent_id)) ?? []), String(t.id)])
  const out = new Set<string>([rootId])
  const queue = [rootId]
  while (queue.length && out.size < 5000) {
    for (const child of children.get(queue.shift()!) ?? []) if (!out.has(child)) { out.add(child); queue.push(child) }
  }
  return [...out]
}

/** People a qualifier matches (active people of the workspace; lower-case ids). */
export async function qualifierPeople(db: SupabaseClient, tenantId: string, q: Qualifier, deps: ResolveDeps & { logs?: RuleLog[] }): Promise<Set<string>> {
  const viaTargets = async (targets: AssigneeTarget[]) => {
    const resolved = await resolveAssigneeTargets(db, tenantId, targets, deps)
    for (const line of resolved.logs) deps.logs?.push({ level: line.level === 'warn' ? 'warn' : 'info', message: `Rule group ${describeQualifier(q)}: ${line.message}` })
    return new Set(resolved.userIds.map((id) => id.toLowerCase()))
  }
  switch (q.type) {
    case 'user': return viaTargets([{ type: 'user', id: q.id }])
    case 'role': return viaTargets([{ type: 'role', id: q.id }])
    case 'directory_group': return viaTargets([{ type: 'directory_group', id: q.id, ...(q.name ? { name: q.name } : {}) }])
    case 'variable': return viaTargets([{ type: 'variable', value: q.value }])
    case 'team': {
      const ids = q.include_subteams ? await subteamIds(db, tenantId, q.id) : [q.id]
      return viaTargets(ids.map((id) => ({ type: 'team', id })))
    }
    case 'job_title': return jobTitleHolders(db, tenantId, q.value, q.match ?? 'equals')
    case 'people_manager': return peopleManagers(db, tenantId)
    case 'starter_manager': {
      const level = q.level ?? 1
      const chain = await starterManagerChain(db, tenantId, deps.startedBy, level)
      if (chain.length < level && !q.up_to) deps.logs?.push({ level: 'warn', message: `Rule group ${describeQualifier(q)}: the starter has ${chain.length ? `only ${chain.length} level${chain.length === 1 ? '' : 's'} of` : 'no'} manager${chain.length === 1 ? '' : 's'} in the reporting lines` })
      return new Set(q.up_to ? chain : chain.slice(level - 1, level))
    }
  }
}

/** For each person of `people`: the rule groups they qualify for. */
export async function resolveRuleGroups(db: SupabaseClient, tenantId: string, rules: TaskRules, people: string[], deps: ResolveDeps & { logs?: RuleLog[] }): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  const wanted = new Set(people.map((p) => p.toLowerCase()))
  for (const id of wanted) out.set(id, new Set())
  for (const group of rules.groups) {
    let matched = 0
    for (const q of group.any_of) {
      let set: Set<string>
      try { set = await qualifierPeople(db, tenantId, q, deps) } catch (error) {
        deps.logs?.push({ level: 'warn', message: `Rule group ${group.label}: ${describeQualifier(q)} could not be resolved (${error instanceof Error ? error.message : String(error)})` })
        continue
      }
      // Iterate the smaller side: a role of 10,000 against 12 people, or the reverse.
      if (set.size <= wanted.size) { for (const id of set) if (wanted.has(id) && !out.get(id)!.has(group.id)) { out.get(id)!.add(group.id); matched++ } }
      else for (const id of wanted) if (set.has(id) && !out.get(id)!.has(group.id)) { out.get(id)!.add(group.id); matched++ }
    }
    void matched
  }
  return out
}

/** People ids of a variable / expression value (ids and emails of this workspace's users). */
export async function peopleFromValue(db: SupabaseClient, value: unknown): Promise<string[]> {
  const tokens = flattenAssigneeValues(value)
  const ids = tokens.filter((t) => UUID_RE.test(t)).map((t) => t.toLowerCase())
  const emails = tokens.filter((t) => !UUID_RE.test(t) && EMAIL_RE.test(t)).map((t) => t.toLowerCase())
  for (const part of chunked(emails, 200)) {
    for (const u of await rows((db as any).from('users').select('id, email').in('email', part))) ids.push(String(u.id).toLowerCase())
  }
  return [...new Set(ids)]
}

/* ─────────────────────────── The snapshot ─────────────────────────── */

export interface PlannedVoter { user_id: string; groups: string[]; stage: number; weight: number; excluded: boolean; /** Delegation: whose seat this is (the person it was meant for). */ stands_for?: string }

export interface RuleVoterPlan {
  voters: PlannedVoter[]
  /** People who take part from the start (stage 0): they get the task now. */
  firstStage: string[]
  /** People no stage takes (they do not get the task). */
  unplaced: string[]
  /** Each group's size among the people (designer warnings, run log). */
  groupSizes: Record<string, number>
  /** The tally with nobody responded yet (the "can it be met?" check before the task is created). */
  tally: RuleTally
  logs: RuleLog[]
}

/** Stage of a person: the first stage whose groups they match (a stage with no groups takes anyone); -1: none. */
export function stageFor(rules: TaskRules, groups: Set<string>): number {
  const stages = rules.stages ?? []
  if (!stages.length) return 0
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i]
    if (!s.groups.length || s.groups.some((g) => groups.has(g))) return i
  }
  return -1
}

export function weightFor(rules: TaskRules, groups: Set<string>): number {
  let w = 0
  for (const g of rules.groups) if (groups.has(g.id)) w = Math.max(w, g.weight ?? 1)
  return w || 1
}

/** A tally from a voter plan (nobody responded): buckets by (groups, stage, excluded). */
export function tallyFromVoters(voters: Array<Pick<PlannedVoter, 'groups' | 'stage' | 'weight' | 'excluded'>>): RuleTally {
  const map = new Map<string, RuleTallyBucket>()
  for (const v of voters) {
    const key = `${[...v.groups].sort().join(',')}|${v.stage}|${v.excluded}`
    const b = map.get(key)
    if (b) { b.count++; b.weight += v.weight } else map.set(key, { groups: [...v.groups].sort(), stage: v.stage, outcome: null, active: true, excluded: v.excluded, count: 1, weight: v.weight })
  }
  return { buckets: [...map.values()] }
}

/**
 * Groups, stage, weight and exclusion for each resolved person. `excludedIds`: the starter /
 * requester when self-approval is not allowed.
 */
export async function planRuleVoters(db: SupabaseClient, tenantId: string, rules: TaskRules, people: string[], deps: ResolveDeps & { excludedIds?: string[] }): Promise<RuleVoterPlan> {
  const logs: RuleLog[] = []
  const groupsOf = rules.groups.length ? await resolveRuleGroups(db, tenantId, rules, people, { ...deps, logs }) : new Map<string, Set<string>>()
  const excluded = new Set((deps.excludedIds ?? []).map((id) => id.toLowerCase()))
  const voters: PlannedVoter[] = []
  const firstStage: string[] = []
  const unplaced: string[] = []
  const groupSizes: Record<string, number> = Object.fromEntries(rules.groups.map((g) => [g.id, 0]))
  for (const raw of people) {
    const id = raw.toLowerCase()
    const groups = groupsOf.get(id) ?? new Set<string>()
    const stage = stageFor(rules, groups)
    if (stage < 0) { unplaced.push(id); continue }
    const isExcluded = rules.options.self_approval !== 'allow' && excluded.has(id)
    for (const g of groups) if (!isExcluded) groupSizes[g] = (groupSizes[g] ?? 0) + 1
    voters.push({ user_id: id, groups: [...groups].sort(), stage, weight: weightFor(rules, groups), excluded: isExcluded })
    if (stage === 0) firstStage.push(id)
  }
  for (const g of rules.groups) {
    logs.push({ level: groupSizes[g.id] ? 'info' : 'warn', message: `Rule group ${g.label}: ${groupSizes[g.id]} of the ${voters.length.toLocaleString('en-US')} ${voters.length === 1 ? 'person' : 'people'} on the task` })
  }
  if (unplaced.length) logs.push({ level: 'warn', message: `${unplaced.length} ${unplaced.length === 1 ? 'person matches' : 'people match'} no stage's groups: they do not get the task` })
  const excludedCount = voters.filter((v) => v.excluded).length
  if (excludedCount) logs.push({ level: 'info', message: `Separation of duties: the starter / requester is on the task; ${rules.options.self_approval === 'blocked' ? 'they cannot respond' : 'their response does not count'}` })
  return { voters, firstStage, unplaced, groupSizes, tally: tallyFromVoters(voters), logs }
}

/** Write the snapshot (in batches). Returns an error message, if any (e.g. the migration is not applied). */
export async function insertRuleVoters(db: SupabaseClient, tenantId: string, taskId: string, voters: PlannedVoter[], source: 'assigned' | 'late' | 'redirect' | 'escalation' = 'assigned'): Promise<{ message: string; missingSchema: boolean } | null> {
  const rowsToInsert = voters.map((v) => ({ task_id: taskId, tenant_id: tenantId, user_id: v.user_id, groups: v.groups, stage: v.stage, weight: v.weight, excluded: v.excluded, source, ...(voters.some((x) => x.stands_for) ? { stands_for: v.stands_for ?? null } : {}) }))
  const error = await insertInBatches(db, 'task_rule_voters', rowsToInsert)
  return error ? { message: error.message, missingSchema: isMissingRulesSchema(error) } : null
}

export async function ensureRuleState(db: SupabaseClient, tenantId: string, taskId: string, patch: Record<string, unknown> = {}): Promise<boolean> {
  const { error } = await (db as any).from('task_rule_state').upsert({ task_id: taskId, tenant_id: tenantId, ...patch, updated_at: new Date().toISOString() }, { onConflict: 'task_id' })
  return !error
}

export async function loadRuleState(db: SupabaseClient, taskId: string): Promise<{ stage: number; decided_at: string | null; deadline_handled_at: string | null; decision: any } | null> {
  const { data, error } = await (db as any).from('task_rule_state').select('stage, decided_at, deadline_handled_at, decision').eq('task_id', taskId).maybeSingle()
  if (error || !data) return null
  return { stage: Number(data.stage ?? 0), decided_at: data.decided_at ?? null, deadline_handled_at: data.deadline_handled_at ?? null, decision: data.decision ?? null }
}

/* ───────────────────────────── The tally ───────────────────────────── */

/** A task_rule_tally result as a RuleTally. */
export function parseTally(raw: any): RuleTally | null {
  if (!raw || typeof raw !== 'object') return null
  if (raw.legacy) {
    const buckets: RuleTallyBucket[] = Object.entries((raw.responses ?? {}) as Record<string, number>)
      .map(([outcome, n]) => ({ groups: [], stage: 0, outcome: String(outcome), active: true, excluded: false, count: Number(n), weight: Number(n) }))
    const responded = buckets.reduce((a, b) => a + b.count, 0)
    const pending = Math.max(0, Number(raw.base ?? 1) - responded)
    if (pending) buckets.push({ groups: [], stage: 0, outcome: null, active: true, excluded: false, count: pending, weight: pending })
    return { buckets, legacy: true }
  }
  const buckets: RuleTallyBucket[] = (Array.isArray(raw.buckets) ? raw.buckets : []).map((b: any) => ({
    groups: Array.isArray(b.g) ? b.g.map(String) : [],
    stage: Number(b.s ?? 0),
    outcome: b.o === null || b.o === undefined ? null : String(b.o),
    active: b.a !== false,
    excluded: b.x === true,
    count: Number(b.n ?? 0),
    weight: Number(b.w ?? b.n ?? 0),
  }))
  const uncounted: Record<string, number> = {}
  for (const [o, n] of Object.entries((raw.outside ?? {}) as Record<string, number>)) uncounted[o] = Number(n)
  return { buckets, uncounted }
}

/** The task's tally in one statement; null when the function is missing (before 20270203140000) or the client has no rpc. */
export async function loadRuleTally(db: SupabaseClient, taskId: string): Promise<RuleTally | null> {
  if (typeof (db as any)?.rpc !== 'function') return null
  const { data, error } = await (db as any).rpc('task_rule_tally', { p_task_id: taskId })
  if (error) {
    if (isMissingRulesSchema(error)) return null
    throw new Error(`Could not count the task's responses: ${error.message}`)
  }
  return parseTally(data)
}

/** Tallies of several tasks (process view), one statement; empty when unavailable. */
export async function loadRuleTallies(db: SupabaseClient, taskIds: string[]): Promise<Map<string, RuleTally>> {
  const out = new Map<string, RuleTally>()
  if (!taskIds.length || typeof (db as any)?.rpc !== 'function') return out
  for (const part of chunked(taskIds, 200)) {
    const { data, error } = await (db as any).rpc('task_rule_tallies', { p_task_ids: part })
    if (error) return out
    for (const row of (data ?? []) as any[]) {
      const tally = parseTally(row.tally)
      if (tally) out.set(String(row.task_id), tally)
    }
  }
  return out
}

/**
 * The old way (before the tally function): every response in keyset pages and the head count
 * (team members / collaborators). Old completion rules keep working without the migration.
 */
export async function legacyTally(db: SupabaseClient, task: Record<string, any>, pageSize = 1000): Promise<{ tally: RuleTally; responses: number }> {
  const taskId = String(task.id)
  const all: Array<{ outcome: string }> = []
  for (let after: string | null = null; ; ) {
    let page = (db as any).from('task_responses').select('user_id, outcome').eq('task_id', taskId)
    if (after) page = page.gt('user_id', after)
    const { data } = await page.order('user_id', { ascending: true }).limit(pageSize)
    const list = (data ?? []) as any[]
    all.push(...list)
    if (list.length < pageSize) break
    after = String(list[list.length - 1].user_id)
  }
  let assigneeCount = 1
  if (task.assigned_team_id) {
    const { count } = await (db as any).from('user_teams').select('*', { count: 'exact', head: true }).eq('team_id', task.assigned_team_id)
    assigneeCount = count ?? 1
  }
  const { count: collabCount } = await (db as any).from('task_assignees').select('*', { count: 'exact', head: true }).eq('task_id', taskId)
  if (collabCount && collabCount > 0) assigneeCount = Math.max(assigneeCount, collabCount)
  return { tally: tallyFromResponses(all, assigneeCount), responses: all.length }
}

/* ─────────────────────────── Evaluating ─────────────────────────── */

export interface TaskRuleContext {
  rules: TaskRules
  explicit: boolean
  tally: RuleTally
  stage: number
}

/** Rules, tally and stage of a task (the tally function, else the old paged read). */
export async function loadTaskRuleContext(db: SupabaseClient, task: Record<string, any>): Promise<TaskRuleContext> {
  const meta = (task.metadata ?? {}) as Record<string, any>
  const explicit = hasTaskRules(meta)
  // Tasks without task_rules (an old completion rule, a single assignee) must always complete:
  // any tally failure falls back to the old paged read. Rules tasks fail closed (the error stands).
  const tally = explicit
    ? (await loadRuleTally(db, String(task.id))) ?? (await legacyTally(db, task)).tally
    : (await loadRuleTally(db, String(task.id)).catch(() => null)) ?? (await legacyTally(db, task)).tally
  const eligible = tally.buckets.filter((b) => !b.excluded && (b.active || b.outcome)).reduce((a, b) => a + b.count, 0)
  const rules = effectiveTaskRules(meta, eligible)
  const state = explicit ? await loadRuleState(db, String(task.id)) : null
  return { rules, explicit, tally, stage: state?.stage ?? 0 }
}

export function evaluateWithContext(ctx: TaskRuleContext, task: Record<string, any>, extra: { latestOutcome?: string | null; bestEffort?: boolean; expression?: (e: string, v: Record<string, unknown>) => unknown } = {}): RuleEvaluation {
  return evaluateTaskRules({
    rules: ctx.rules,
    tally: ctx.tally,
    outcomes: Array.isArray(task.available_outcomes) ? task.available_outcomes.map(String) : [],
    stage: ctx.stage,
    latestOutcome: extra.latestOutcome ?? null,
    bestEffort: extra.bestEffort,
    expression: extra.expression,
  })
}

/* ─────────────────────────── Responding ─────────────────────────── */

/** A response the rules refuse (changes off, separation of duties). */
export class TaskRuleRefusedError extends Error {
  constructor(message: string, readonly reason: 'changes_off' | 'separation_of_duties') {
    super(message)
    this.name = 'TaskRuleRefusedError'
  }
}

export interface ResponseCheck {
  /** Their earlier response (changing it). */
  previousOutcome: string | null
  /** Their response is recorded but does not count (excluded, not taking part). */
  counts: boolean
  note: string | null
}

/** May `userId` respond to this rules task, and does it count? Throws TaskRuleRefusedError. */
export async function ruleResponseCheck(db: SupabaseClient, task: Record<string, any>, userId: string): Promise<ResponseCheck> {
  const meta = (task.metadata ?? {}) as Record<string, any>
  const rules = normaliseTaskRules(meta.task_rules)
  if (!rules) return { previousOutcome: null, counts: true, note: null }
  const [voterRes, previousRes] = await Promise.all([
    (db as any).from('task_rule_voters').select('excluded, removed_at').eq('task_id', String(task.id)).eq('user_id', userId).maybeSingle(),
    (db as any).from('task_responses').select('outcome').eq('task_id', String(task.id)).eq('user_id', userId).maybeSingle(),
  ])
  const previousOutcome = previousRes?.data?.outcome ? String(previousRes.data.outcome) : null
  if (previousOutcome && !rules.options.allow_change) throw new TaskRuleRefusedError(`You already responded (${previousOutcome}); responses cannot be changed on this task`, 'changes_off')
  // Before the migration (no voters table) every assignee counts.
  if (voterRes?.error) return { previousOutcome, counts: true, note: null }
  const voter = voterRes?.data
  if (voter?.excluded) {
    if (rules.options.self_approval === 'blocked') throw new TaskRuleRefusedError('You started or requested this, so you cannot respond to it (separation of duties)', 'separation_of_duties')
    return { previousOutcome, counts: false, note: 'Separation of duties: your response is recorded but does not count' }
  }
  if (!voter) return { previousOutcome, counts: false, note: 'You are not one of the people this task\'s rule counts: your response is recorded but does not count' }
  return { previousOutcome, counts: true, note: null }
}

/* ─────────────────────────── Stages ─────────────────────────── */

/** Voters of a stage who are not on the task yet, keyset by user id. */
async function stageVoters(db: SupabaseClient, taskId: string, stage: number): Promise<string[]> {
  const out: string[] = []
  for (let after: string | null = null; ; ) {
    let q = (db as any).from('task_rule_voters').select('user_id').eq('task_id', taskId).eq('stage', stage).is('removed_at', null)
    if (after) q = q.gt('user_id', after)
    const { data, error } = await q.order('user_id', { ascending: true }).limit(ASSIGNEE_PAGE)
    if (error) throw new Error(error.message)
    const list = (data ?? []) as any[]
    out.push(...list.map((r) => String(r.user_id)))
    if (list.length < ASSIGNEE_PAGE) break
    after = String(list[list.length - 1].user_id)
  }
  return out
}

/**
 * Stage `from` passed: move to `from + 1` (only one caller wins, by the state row) and give its
 * people the task (task_assignees, notifications). Returns the people added, or null when someone
 * else already opened it.
 */
export async function openNextStage(db: SupabaseClient, task: Record<string, any>, from: number, decide: (ids: string[]) => Promise<Map<string, 'pending' | 'accepted'>>): Promise<string[] | null> {
  const taskId = String(task.id)
  const tenantId = String(task.tenant_id)
  const { data: moved, error } = await (db as any).from('task_rule_state')
    .update({ stage: from + 1, updated_at: new Date().toISOString() })
    .eq('task_id', taskId).eq('stage', from).is('decided_at', null).select('task_id')
  if (error || !moved?.length) return null
  const ids = await stageVoters(db, taskId, from + 1)
  const existing = new Set<string>()
  for (const part of chunked(ids, 200)) {
    for (const r of await rows((db as any).from('task_assignees').select('user_id').eq('task_id', taskId).in('user_id', part))) existing.add(String(r.user_id))
  }
  let added = ids.filter((id) => !existing.has(id))
  // Out of office / delegation: a seat whose person delegated moves to the delegate (stands_for: whose seat).
  const moves = added.length ? await delegateSeats(db, task, added, ids) : []
  if (moves.length) {
    const moved = new Map(moves.map((m) => [m.from, m.to]))
    added = [...new Set(added.map((id) => moved.get(id) ?? id))].filter((id) => !existing.has(id))
  }
  const decisions = added.length ? await decide(added) : new Map<string, 'pending' | 'accepted'>()
  const now = new Date().toISOString()
  await insertInBatches(db, 'task_assignees', added.map((id) => {
    const accepted = decisions.get(id) === 'accepted'
    return { tenant_id: tenantId, task_id: taskId, user_id: id, role: 'collaborator', acceptance_status: accepted ? 'accepted' : 'pending', accepted_at: accepted ? now : null }
  }))
  if (moves.length) await recordDelegatedAssignments(db, { tenantId, taskId, title: task.title ?? null, moves, actorId: null })
  const rules = normaliseTaskRules(task.metadata?.task_rules)
  const label = rules?.stages?.[from + 1]?.label ?? `Stage ${from + 2}`
  await insertInBatches(db, 'notifications', added.map((id) => ({
    user_id: id, tenant_id: tenantId, type: 'task_assigned',
    title: `Your response is needed: ${String(task.title ?? 'a task')}`.slice(0, 500),
    body: `${label} of this task is open.`, task_id: taskId,
  })))
  return added
}

/**
 * Route rule seats through delegation (lib/tasks/delegation-server.ts): each
 * person of `people` who delegated hands their seat (groups, stage, weight)
 * to the delegate, unless the delegate already has a seat. Returns the moves.
 */
export async function delegateSeats(db: SupabaseClient, task: Record<string, any>, people: string[], seated: string[] = []): Promise<DelegationMove[]> {
  const tenantId = String(task.tenant_id)
  const { data: excludedRows } = await (db as any).from('task_rule_voters').select('user_id').eq('task_id', task.id).eq('excluded', true)
  const routed = await routeAssignees(db, {
    tenantId, userIds: people,
    facts: { ...queueFactsFromTask(task, { assignedBy: null, origins: ['workflow'] }), assignment: 'collaborative' },
    allowDelegate: task.allow_delegate !== false,
    blockedIds: blockedFromTask(task, ((excludedRows ?? []) as any[]).map((r) => String(r.user_id))),
  })
  if (!routed.moves.length) return []
  const taken = new Set(seated.map((id) => id.toLowerCase()))
  const out: DelegationMove[] = []
  for (const move of routed.moves) {
    if (taken.has(move.to.toLowerCase())) continue
    const { data: existing } = await (db as any).from('task_rule_voters').select('user_id').eq('task_id', task.id).eq('user_id', move.to).maybeSingle()
    if (existing) continue
    const { error } = await (db as any).from('task_rule_voters').update({ user_id: move.to, source: 'redirect', stands_for: move.from }).eq('task_id', task.id).eq('user_id', move.from)
    if (error && !isMissingRulesSchema(error)) continue
    taken.add(move.to.toLowerCase())
    out.push(move)
  }
  return out
}

/** The escalation people (deadline action 'escalate'): resolved from the rule's escalate_to. */
export async function escalationPeople(db: SupabaseClient, tenantId: string, rules: TaskRules, deps: ResolveDeps & { logs?: RuleLog[] }): Promise<string[]> {
  const out = new Set<string>()
  for (const q of rules.options.deadline.escalate_to ?? []) {
    try { for (const id of await qualifierPeople(db, tenantId, q, deps)) out.add(id) } catch (error) {
      deps.logs?.push({ level: 'warn', message: `Escalation ${describeQualifier(q)}: ${error instanceof Error ? error.message : String(error)}` })
    }
  }
  return [...out]
}

export { ESCALATION_GROUP }
