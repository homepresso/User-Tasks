/**
 * Task rules — when a User Task that several people respond to is decided,
 * and with which outcome. Client-safe (no server imports): the designer, the
 * validation, the docs / MCP / AI builder, the task page and the engine all
 * use this one model and this one evaluator.
 *
 * THE MODEL (node config `task_rules`, stored on the task as
 * metadata.task_rules):
 *
 *   groups     named sets of qualified responders, each "anyone who matches
 *              one of these" (a person, a role, a team, a job title, a
 *              directory group, the starter's manager (chain level), people
 *              managers, people from a variable). Membership is worked out
 *              among the task's assignees when the task is created (and for
 *              people added later) — see task-rules-runtime.ts.
 *   decisions  an ordered list "outcome X when <condition>". Conditions are
 *              thresholds (a count, a percentage, majority, two thirds,
 *              three quarters, everyone — of the eligible people or of the
 *              votes cast, optionally weighted, optionally within a group),
 *              plurality ("the most chosen outcome"), "everyone has
 *              responded", AND / OR groups and, for old configs only, an
 *              expression. The first decision whose condition holds decides
 *              (a veto is simply a decision listed first: "Rejected as soon
 *              as anyone in Legal rejects").
 *   stages     optional ordered approval levels: a person takes part in the
 *              first stage whose groups they match; a stage's people get the
 *              task when the stage opens; the stage passes when its
 *              condition holds and the last stage passing decides
 *              `stages_outcome`. Decisions apply at every stage (vetoes).
 *   options    every edge case, explicit: when to decide (as soon as a
 *              condition holds, only once the outcome can no longer change,
 *              or once everyone responded), abstain outcomes, changing a
 *              response, impossible rules, ties, overlapping groups,
 *              separation of duties (the starter / requester), people who
 *              were redirected or added later, people who left, the
 *              deadline (fallback outcome, decide on the votes so far, or
 *              escalate to people whose response decides).
 *
 * EVALUATION works on a TALLY, not on the responses: people bucketed by
 * (their groups, stage, response, active, excluded) with a count and a
 * weight sum — the database aggregates it in one statement
 * (task_rule_tally, 20270203140000) so a task given to 10,000 people is
 * evaluated in one query, and the evaluator's work depends on the number of
 * buckets (distinct group combinations x outcomes), not on people. Each
 * condition is evaluated three ways: holds now, can still hold (some future
 * responses make it true), must hold (holds whatever the people still
 * waited on do). That gives early decisions, "can no longer be met"
 * (impossible), and "decide only when certain".
 *
 * OLD CONFIGS (completion_rule first_response | all_complete | consensus +
 * min_responses | unanimous | custom + custom_rule_expression /
 * custom_rule_outcome) are mapped onto this model by legacyTaskRules and run
 * through the same evaluator, with the same results.
 */

/* ───────────────────────────── Model ───────────────────────────── */

export const TASK_RULES_VERSION = 1

export const QUALIFIER_TYPES = ['user', 'role', 'team', 'job_title', 'directory_group', 'starter_manager', 'people_manager', 'variable'] as const
export type QualifierType = (typeof QUALIFIER_TYPES)[number]

export type Qualifier =
  | { type: 'user'; id: string; name?: string }
  /** Holders of a role (roles.id or its slug, e.g. "manager") — user_roles. */
  | { type: 'role'; id: string; name?: string }
  /** Members of a team (user_teams); include_subteams walks teams.parent_id. */
  | { type: 'team'; id: string; name?: string; include_subteams?: boolean }
  /** user_memberships.job_title of this workspace: equals (default) or contains, case-insensitive. */
  | { type: 'job_title'; value: string; match?: 'equals' | 'contains' }
  /** An Entra ID group's members (read when the task is created). */
  | { type: 'directory_group'; id: string; name?: string }
  /** The starter's manager (level 1), their manager (level 2)…; up_to: any of levels 1..level. */
  | { type: 'starter_manager'; level?: number; up_to?: boolean }
  /** Anyone with at least one direct report (user_memberships.manager_user_id). */
  | { type: 'people_manager' }
  /** People from a {{variable}}: user ids, emails or a list of them. */
  | { type: 'variable'; value: string }

export interface RuleGroup {
  id: string
  label: string
  /** Anyone matching one of these. */
  any_of: Qualifier[]
  /** Vote weight of the group's members (the highest of a person's groups; default 1). */
  weight?: number
}

export type Fraction = 'majority' | 'two_thirds' | 'three_quarters' | 'all'

export interface ThresholdCondition {
  type: 'threshold'
  /** The outcome counted, or '*' — any one outcome reaching the threshold (the decision's outcome is then '$met'). */
  outcome: string
  /** A group id; absent: everyone taking part (in a stage condition: the stage's people). */
  group?: string
  /** Exactly one of count, percent or fraction. */
  count?: number
  percent?: number
  fraction?: Fraction
  /** Base of a percent / fraction: the eligible people (default) or the votes cast. */
  of?: 'eligible' | 'votes'
  /** Sum vote weights instead of counting people. */
  weighted?: boolean
  /** Votes needed before a votes-cast percentage counts (responses, abstentions included). */
  quorum?: number
}

export interface PluralityCondition {
  type: 'plurality'
  group?: string
  /** Responses needed first: a number, or 'all' (everyone responded). Default 1. */
  quorum?: number | 'all'
  /** The leader must have strictly more votes than the runner-up. */
  strict?: boolean
}

export interface RespondedCondition { type: 'all_responded'; group?: string }
export interface AndCondition { type: 'and'; all: RuleCondition[] }
export interface OrCondition { type: 'or'; any: RuleCondition[] }
/** Old custom rules only (custom_rule_expression): response_count, assignee_count, outcome_counts, outcome_<slug>_count. */
export interface ExpressionCondition { type: 'expression'; expression: string }
/** Old configs with an unknown rule only: decided by any response. */
export interface AlwaysCondition { type: 'always' }

export type RuleCondition =
  | ThresholdCondition | PluralityCondition | RespondedCondition
  | AndCondition | OrCondition | ExpressionCondition | AlwaysCondition

export interface RuleDecision {
  id: string
  /** An outcome of the task, or '$met' (the outcome that met a '*' threshold), '$leading' (the most chosen), '$latest' (old configs). */
  outcome: string
  when: RuleCondition
  label?: string
  /** Old custom rules: the outcome expression (custom_rule_outcome). */
  outcome_expression?: string
  /** Old unanimous rule: record task_unanimous_failed when this decision decides. */
  marks?: 'unanimous_failed'
}

export interface RuleStage {
  id: string
  label: string
  /** Groups whose people take part in this stage (empty: everyone not placed in a later stage's groups). */
  groups: string[]
  /** The stage passes when this holds (counting this stage's people only). */
  pass: RuleCondition
}

export type DecideWhen = 'when_met' | 'when_certain' | 'when_all_responded'
export type TieAction = 'outcome_order' | 'latest' | 'outcome' | 'wait'
export type DeadlineAction = 'none' | 'outcome' | 'best_effort' | 'escalate'

export interface TaskRuleOptions {
  /** Decide as soon as a decision's condition holds (default), only when the outcome can no longer change, or once everyone responded. */
  decide: DecideWhen
  /** Outcomes that mean "no opinion": they count as a response (quorum) but for no outcome. */
  abstain_outcomes: string[]
  /** Abstentions stay in the base of percentages (default: they leave it). */
  abstain_in_base: boolean
  /** People may change their response until the task is decided (default true). */
  allow_change: boolean
  /** A person in several groups counts in each (default) or towards one group only. */
  overlap: 'each_group' | 'once'
  /** The person who started the workflow (and the requester): their response counts, does not count, or is refused. */
  self_approval: 'allow' | 'not_counted' | 'blocked'
  /** The requester (who must not approve their own request), e.g. {{form.requester_email}}. */
  requester?: string
  /** A redirected / escalated person takes over the original person's groups and weight (default) or counts as themselves. */
  redirects: 'inherit' | 'own'
  /** People added after the task started: they count by their own groups (default) or not at all. */
  late_joiners: 'count' | 'ignore'
  /** People who left (deactivated / removed): their responses keep counting (default) or are dropped. Waiting on them stops either way. */
  departed: 'keep_votes' | 'drop_votes'
  /** No decision can be reached any more. at_start: when it is already impossible as the task is created. */
  on_impossible: { action: 'outcome' | 'wait'; outcome?: string; at_start: 'warn' | 'fail_step' }
  /** Two outcomes tie (a '$leading' / '$met' decision, or a deadlock once everyone responded). */
  on_tie: { action: TieAction; outcome?: string }
  /** When the rule is not met by the task's due date. */
  deadline: {
    action: DeadlineAction
    outcome?: string
    escalate_to?: Qualifier[]
    /** The escalation people's first response decides (default); else they join with their own groups. */
    escalation_decides?: boolean
  }
}

export interface TaskRules {
  version: number
  groups: RuleGroup[]
  decisions: RuleDecision[]
  stages?: RuleStage[]
  /** The outcome when the last stage passes. */
  stages_outcome?: string
  options: TaskRuleOptions
  /** The preset the builder last applied (display only). */
  preset?: string
  /** Mapped from an old completion_rule (display / docs). */
  legacy?: string
}

/** The group every escalation person is put in (deadline action 'escalate'). */
export const ESCALATION_GROUP = '__escalation'

export const DEFAULT_RULE_OPTIONS: TaskRuleOptions = {
  decide: 'when_met',
  abstain_outcomes: [],
  abstain_in_base: false,
  allow_change: true,
  overlap: 'each_group',
  self_approval: 'allow',
  redirects: 'inherit',
  late_joiners: 'count',
  departed: 'keep_votes',
  on_impossible: { action: 'wait', at_start: 'warn' },
  on_tie: { action: 'outcome_order' },
  deadline: { action: 'none' },
}

/* ─────────────────────────── Normalising ─────────────────────────── */

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '')
const num = (v: unknown): number | undefined => {
  if (v === null || v === undefined || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {})
const oneOf = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? v as T : fallback)

export function normaliseQualifier(raw: unknown): Qualifier | null {
  const r = obj(raw)
  const name = str(r.name) || undefined
  switch (r.type) {
    case 'user': case 'role': case 'directory_group': {
      const id = str(r.id)
      return id ? { type: r.type, id, ...(name ? { name } : {}) } as Qualifier : null
    }
    case 'team': {
      const id = str(r.id)
      return id ? { type: 'team', id, ...(name ? { name } : {}), ...(r.include_subteams === true ? { include_subteams: true } : {}) } : null
    }
    case 'job_title': {
      const value = str(r.value)
      return value ? { type: 'job_title', value, ...(r.match === 'contains' ? { match: 'contains' as const } : {}) } : null
    }
    case 'starter_manager': {
      const level = Math.max(1, Math.min(10, Math.floor(num(r.level) ?? 1)))
      return { type: 'starter_manager', ...(level !== 1 ? { level } : {}), ...(r.up_to === true ? { up_to: true } : {}) }
    }
    case 'people_manager': return { type: 'people_manager' }
    case 'variable': {
      const value = str(r.value)
      return value ? { type: 'variable', value } : null
    }
    default: return null
  }
}

function normaliseCondition(raw: unknown, depth = 0): RuleCondition | null {
  const r = obj(raw)
  if (depth > 8) return null
  switch (r.type) {
    case 'threshold': {
      const outcome = str(r.outcome)
      if (!outcome) return null
      const c: ThresholdCondition = { type: 'threshold', outcome }
      const group = str(r.group); if (group) c.group = group
      const count = num(r.count); const percent = num(r.percent)
      const fraction = oneOf(r.fraction, ['majority', 'two_thirds', 'three_quarters', 'all'] as const, undefined as unknown as Fraction)
      if (fraction) c.fraction = fraction
      else if (percent !== undefined) c.percent = percent
      else c.count = count ?? 1
      if (r.of === 'votes') c.of = 'votes'
      if (r.weighted === true) c.weighted = true
      const quorum = num(r.quorum); if (quorum !== undefined && quorum > 0) c.quorum = Math.floor(quorum)
      return c
    }
    case 'plurality': {
      const c: PluralityCondition = { type: 'plurality' }
      const group = str(r.group); if (group) c.group = group
      if (r.quorum === 'all') c.quorum = 'all'
      else { const q = num(r.quorum); if (q !== undefined && q > 0) c.quorum = Math.floor(q) }
      if (r.strict === true) c.strict = true
      return c
    }
    case 'all_responded': {
      const group = str(r.group)
      return { type: 'all_responded', ...(group ? { group } : {}) }
    }
    case 'and': case 'or': {
      const list = (Array.isArray(r.all) ? r.all : Array.isArray(r.any) ? r.any : Array.isArray(r.conditions) ? r.conditions : [])
        .map((c) => normaliseCondition(c, depth + 1)).filter((c): c is RuleCondition => !!c)
      return r.type === 'and' ? { type: 'and', all: list } : { type: 'or', any: list }
    }
    case 'expression': return { type: 'expression', expression: str(r.expression) }
    case 'always': return { type: 'always' }
    default: return null
  }
}

/** A rules object from config / metadata / an import, with every option filled in. Null when there is none. */
export function normaliseTaskRules(raw: unknown): TaskRules | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const groups: RuleGroup[] = (Array.isArray(r.groups) ? r.groups : []).map((g, i) => {
    const o = obj(g)
    const weight = num(o.weight)
    return {
      id: str(o.id) || `g${i + 1}`,
      label: str(o.label) || str(o.id) || `Group ${i + 1}`,
      any_of: (Array.isArray(o.any_of) ? o.any_of : []).map(normaliseQualifier).filter((q): q is Qualifier => !!q),
      ...(weight !== undefined && weight > 0 && weight !== 1 ? { weight } : {}),
    }
  })
  const decisions: RuleDecision[] = (Array.isArray(r.decisions) ? r.decisions : []).map((d, i) => {
    const o = obj(d)
    const when = normaliseCondition(o.when)
    if (!when) return null
    return {
      id: str(o.id) || `d${i + 1}`,
      outcome: str(o.outcome),
      when,
      ...(str(o.label) ? { label: str(o.label) } : {}),
      ...(str(o.outcome_expression) ? { outcome_expression: str(o.outcome_expression) } : {}),
      ...(o.marks === 'unanimous_failed' ? { marks: 'unanimous_failed' as const } : {}),
    }
  }).filter((d): d is RuleDecision => !!d)
  const stages: RuleStage[] = (Array.isArray(r.stages) ? r.stages : []).map((s, i) => {
    const o = obj(s)
    const pass = normaliseCondition(o.pass)
    if (!pass) return null
    return {
      id: str(o.id) || `s${i + 1}`,
      label: str(o.label) || `Stage ${i + 1}`,
      groups: (Array.isArray(o.groups) ? o.groups : []).map(str).filter(Boolean),
      pass,
    }
  }).filter((s): s is RuleStage => !!s)
  const o = obj(r.options)
  const imp = obj(o.on_impossible)
  const tie = obj(o.on_tie)
  const dl = obj(o.deadline)
  const options: TaskRuleOptions = {
    decide: oneOf(o.decide, ['when_met', 'when_certain', 'when_all_responded'] as const, 'when_met'),
    abstain_outcomes: (Array.isArray(o.abstain_outcomes) ? o.abstain_outcomes : []).map(str).filter(Boolean),
    abstain_in_base: o.abstain_in_base === true,
    allow_change: o.allow_change !== false,
    overlap: oneOf(o.overlap, ['each_group', 'once'] as const, 'each_group'),
    self_approval: oneOf(o.self_approval, ['allow', 'not_counted', 'blocked'] as const, 'allow'),
    ...(str(o.requester) ? { requester: str(o.requester) } : {}),
    redirects: oneOf(o.redirects, ['inherit', 'own'] as const, 'inherit'),
    late_joiners: oneOf(o.late_joiners, ['count', 'ignore'] as const, 'count'),
    departed: oneOf(o.departed, ['keep_votes', 'drop_votes'] as const, 'keep_votes'),
    on_impossible: {
      action: oneOf(imp.action, ['outcome', 'wait'] as const, 'wait'),
      ...(str(imp.outcome) ? { outcome: str(imp.outcome) } : {}),
      at_start: oneOf(imp.at_start, ['warn', 'fail_step'] as const, 'warn'),
    },
    on_tie: {
      action: oneOf(tie.action, ['outcome_order', 'latest', 'outcome', 'wait'] as const, 'outcome_order'),
      ...(str(tie.outcome) ? { outcome: str(tie.outcome) } : {}),
    },
    deadline: {
      action: oneOf(dl.action, ['none', 'outcome', 'best_effort', 'escalate'] as const, 'none'),
      ...(str(dl.outcome) ? { outcome: str(dl.outcome) } : {}),
      ...(Array.isArray(dl.escalate_to) ? { escalate_to: dl.escalate_to.map(normaliseQualifier).filter((q): q is Qualifier => !!q) } : {}),
      ...(dl.escalation_decides === false ? { escalation_decides: false } : {}),
    },
  }
  return {
    version: TASK_RULES_VERSION,
    groups,
    decisions,
    ...(stages.length ? { stages, ...(str(r.stages_outcome) ? { stages_outcome: str(r.stages_outcome) } : {}) } : {}),
    options,
    ...(str(r.preset) ? { preset: str(r.preset) } : {}),
    ...(str(r.legacy) ? { legacy: str(r.legacy) } : {}),
  }
}

/* ─────────────────────── Old completion rules ─────────────────────── */

export const LEGACY_COMPLETION_RULES = ['first_response', 'all_complete', 'consensus', 'unanimous', 'custom'] as const

/**
 * An old completion_rule config as task rules (same results):
 *  - first_response: the first response decides (concurrent firsts: the responder's own outcome);
 *  - all_complete: everyone responds, the most chosen outcome wins (ties: outcome order);
 *  - consensus: once min_responses (default half the people, rounded up) responded, an outcome
 *    that strictly leads wins; a tie waits for everyone, then outcome order;
 *  - unanimous: everyone responds; one outcome → it; disagreement → the most chosen, and
 *    task_unanimous_failed is recorded;
 *  - custom: custom_rule_expression (else everyone responded), outcome custom_rule_outcome (else the most chosen).
 * An unknown rule is decided by any response (as before).
 */
export function legacyTaskRules(meta: Record<string, unknown> | null | undefined, eligible?: number): TaskRules {
  const m = meta ?? {}
  const rule = str(m.completion_rule) || 'first_response'
  const options: TaskRuleOptions = { ...DEFAULT_RULE_OPTIONS, on_tie: { action: 'outcome_order' } }
  const base = { version: TASK_RULES_VERSION, groups: [], options, legacy: rule }
  switch (rule) {
    case 'first_response':
      return { ...base, options: { ...options, on_tie: { action: 'latest' } }, decisions: [{ id: 'first', outcome: '$met', when: { type: 'threshold', outcome: '*', count: 1 }, label: 'First response' }] }
    case 'all_complete':
      return { ...base, decisions: [{ id: 'all', outcome: '$leading', when: { type: 'all_responded' }, label: 'Everyone responded' }] }
    case 'consensus': {
      const min = num(m.min_responses)
      const quorum = min !== undefined && min > 0 ? Math.floor(min) : Math.max(1, Math.ceil((eligible ?? 1) / 2))
      return {
        ...base,
        decisions: [
          { id: 'lead', outcome: '$leading', when: { type: 'plurality', quorum, strict: true }, label: `A clear leader after ${quorum} response${quorum === 1 ? '' : 's'}` },
          { id: 'all', outcome: '$leading', when: { type: 'all_responded' }, label: 'Everyone responded (tie)' },
        ],
      }
    }
    case 'unanimous':
      return {
        ...base,
        decisions: [
          { id: 'unanimous', outcome: '$met', when: { type: 'threshold', outcome: '*', fraction: 'all' }, label: 'Everyone chose the same outcome' },
          { id: 'disagreed', outcome: '$leading', when: { type: 'all_responded' }, label: 'Everyone responded (no unanimity)', marks: 'unanimous_failed' },
        ],
      }
    case 'custom': {
      const expression = str(m.custom_rule_expression)
      const outcomeExpr = str(m.custom_rule_outcome)
      return {
        ...base,
        decisions: [{
          id: 'custom', outcome: '$leading',
          when: expression ? { type: 'expression', expression } : { type: 'all_responded' },
          label: expression ? 'Custom rule' : 'Everyone responded',
          ...(outcomeExpr ? { outcome_expression: outcomeExpr } : {}),
        }],
      }
    }
    default:
      return { ...base, decisions: [{ id: 'any', outcome: '$latest', when: { type: 'always' }, label: 'Any response' }] }
  }
}

/** Does this node config / task metadata carry explicit task rules? */
export function hasTaskRules(configOrMeta: Record<string, unknown> | null | undefined): boolean {
  const r = configOrMeta?.task_rules
  return !!r && typeof r === 'object' && !Array.isArray(r) && (Array.isArray((r as any).decisions) && (r as any).decisions.length > 0 || Array.isArray((r as any).stages) && (r as any).stages.length > 0)
}

/** The rules a task / step runs: its task_rules, else its old completion_rule mapped. */
export function effectiveTaskRules(configOrMeta: Record<string, unknown> | null | undefined, eligible?: number): TaskRules {
  if (hasTaskRules(configOrMeta)) return normaliseTaskRules(configOrMeta!.task_rules)!
  return legacyTaskRules(configOrMeta, eligible)
}

/* ───────────────────────────── Tally ───────────────────────────── */

/** People with the same groups, stage, response and status (one row of task_rule_tally). */
export interface RuleTallyBucket {
  groups: string[]
  stage: number
  /** Their response; null: not responded yet. */
  outcome: string | null
  /** Still an active member of the workspace (false: deactivated / removed / left the task). */
  active: boolean
  /** Separation of duties: the starter / requester (their response does not count). */
  excluded: boolean
  count: number
  /** Sum of the people's vote weights. */
  weight: number
}

export interface RuleTally {
  buckets: RuleTallyBucket[]
  /** Responses that do not count (people not taking part, excluded people), by outcome. */
  uncounted?: Record<string, number>
  /** Old task with no rule snapshot: everyone is in one group-less bucket set. */
  legacy?: boolean
}

/** A legacy tally from a list of responses and a head count (old tasks, unit tests). */
export function tallyFromResponses(responses: Array<{ outcome: string }>, assigneeCount: number): RuleTally {
  const byOutcome = new Map<string, number>()
  for (const r of responses) byOutcome.set(String(r.outcome), (byOutcome.get(String(r.outcome)) ?? 0) + 1)
  const buckets: RuleTallyBucket[] = [...byOutcome].map(([outcome, count]) => ({ groups: [], stage: 0, outcome, active: true, excluded: false, count, weight: count }))
  const pending = Math.max(0, assigneeCount - responses.length)
  if (pending) buckets.push({ groups: [], stage: 0, outcome: null, active: true, excluded: false, count: pending, weight: pending })
  return { buckets, legacy: true }
}

/* ─────────────────────────── Evaluation ─────────────────────────── */

export interface RuleProgressItem {
  /** "Approved", "Legal: Approved" … */
  label: string
  have: number
  need: number
  met: boolean
  /** The group label it waits on, when not met. */
  group?: string
  /** percent / weight details, e.g. "60% of votes cast". */
  note?: string
}

export interface RuleEvaluation {
  status: 'decided' | 'waiting' | 'advance' | 'impossible'
  outcome?: string
  /** What decided it (decision / stage / impossible / tie / deadline) — goes to the timeline. */
  decided_by?: { kind: 'decision' | 'stage' | 'impossible' | 'tie' | 'deadline' | 'escalation'; id: string; label: string }
  /** The next stage (status 'advance'). */
  advance_to?: number
  /** Old unanimous rule disagreement. */
  marks?: 'unanimous_failed'
  /** Counted responses by outcome (abstentions included), all responses, eligible and still waited on. */
  counts: { responses: number; counted: number; eligible: number; pending: number; outcome_counts: Record<string, number>; abstained: number }
  progress: RuleProgressItem[]
  /** Group labels (or "everyone") the rule still waits on. */
  waiting_on: string[]
  /** One line: "Approved: 3 of 5 · Legal: 0 of 1 · waiting on Legal". */
  summary: string
  /** Why it cannot be decided any more (status 'impossible'). */
  reason?: string
}

export interface EvaluateInput {
  rules: TaskRules
  tally: RuleTally
  /** The task's outcomes, in order (tie order). */
  outcomes: string[]
  /** The outcome of the response being recorded (ties 'latest', old '$latest'). */
  latestOutcome?: string | null
  /** The open stage (0-based). */
  stage?: number
  /** The deadline passed and the action is best_effort: people still waited on no longer count. */
  bestEffort?: boolean
  /** Evaluates an old custom expression (task-completion passes resolveExpression; absent → the fallback). */
  expression?: (expression: string, variables: Record<string, unknown>) => unknown
}

interface Tri { now: boolean; can: boolean; must: boolean; met?: Set<string>; leading?: string[] }

const norm = (s: string) => s.trim().toLowerCase()

function needFor(c: ThresholdCondition, base: number): number {
  if (c.count !== undefined) return Math.max(0, c.count)
  if (c.fraction) {
    switch (c.fraction) {
      case 'majority': return Math.floor(base / 2) + 1
      case 'two_thirds': return Math.ceil((2 * base) / 3 - 1e-9)
      case 'three_quarters': return Math.ceil((3 * base) / 4 - 1e-9)
      case 'all': return base
    }
  }
  const p = Math.max(0, Math.min(100, c.percent ?? 100))
  return Math.ceil((p / 100) * base - 1e-9)
}

/** Ratio test for votes-cast thresholds. */
function ratioOk(c: ThresholdCondition, yes: number, cast: number): boolean {
  if (cast <= 0) return false
  if (c.count !== undefined) return yes >= c.count
  if (c.fraction === 'majority') return yes * 2 > cast
  if (c.fraction === 'all') return yes >= cast
  return yes >= needFor(c, cast)
}

const FRACTION_WORDS: Record<Fraction, string> = { majority: 'a majority', two_thirds: 'two thirds', three_quarters: 'three quarters', all: 'everyone' }

export function evaluateTaskRules(input: EvaluateInput): RuleEvaluation {
  const { rules, tally } = input
  const opts = rules.options
  const stage = Math.max(0, input.stage ?? 0)
  const stages = rules.stages ?? []
  const groupLabel = new Map(rules.groups.map((g) => [g.id, g.label]))
  groupLabel.set(ESCALATION_GROUP, 'Escalation')
  const abstain = new Set(opts.abstain_outcomes.map(norm))

  // Outcome order: the task's outcomes, then any other seen.
  const order: string[] = []
  const canonical = new Map<string, string>()
  const addOutcome = (o: string) => { const k = norm(o); if (!canonical.has(k)) { canonical.set(k, o); order.push(o) } }
  for (const o of input.outcomes) if (str(o)) addOutcome(o)
  for (const b of tally.buckets) if (b.outcome) addOutcome(b.outcome)
  const canon = (o: string) => canonical.get(norm(o)) ?? o

  // People who count, per bucket.
  interface B { groups: Set<string>; stage: number; outcome: string | null; abstained: boolean; pending: boolean; count: number; weight: number }
  const counted: B[] = []
  let responses = 0
  let abstained = 0
  const outcomeCounts: Record<string, number> = {}
  for (const b of tally.buckets) {
    if (b.count <= 0) continue
    if (b.outcome) {
      responses += b.count
      const key = canon(b.outcome)
      outcomeCounts[key] = (outcomeCounts[key] ?? 0) + b.count
    }
    if (b.excluded) continue
    if (!b.active && (!b.outcome || opts.departed === 'drop_votes')) continue
    if (!b.outcome && input.bestEffort) continue
    const isAbstain = !!b.outcome && abstain.has(norm(b.outcome))
    if (isAbstain) abstained += b.count
    counted.push({ groups: new Set(b.groups), stage: b.stage, outcome: b.outcome ? canon(b.outcome) : null, abstained: isAbstain, pending: !b.outcome, count: b.count, weight: b.weight || b.count })
  }
  for (const [o, n] of Object.entries(tally.uncounted ?? {})) { responses += n; outcomeCounts[canon(o)] = (outcomeCounts[canon(o)] ?? 0) + n }

  const inScope = (b: B, group: string | undefined, stageScope: number | null) =>
    (stageScope === null || b.stage === stageScope) && (!group || b.groups.has(group))

  /** Sums for a scope: votes per outcome, abstentions, cast, pending, total. */
  function sums(group: string | undefined, stageScope: number | null, weighted: boolean) {
    const per = new Map<string, number>()
    let cast = 0, abst = 0, pending = 0, total = 0, responded = 0
    for (const b of counted) {
      if (!inScope(b, group, stageScope)) continue
      const v = weighted ? b.weight : b.count
      total += v
      if (b.pending) { pending += v; continue }
      responded += b.count
      if (b.abstained) { abst += v; continue }
      cast += v
      per.set(b.outcome!, (per.get(b.outcome!) ?? 0) + v)
    }
    return { per, cast, abst, pending, total, responded }
  }

  const progress: RuleProgressItem[] = []
  const progressKeys = new Set<string>()
  const pushProgress = (item: RuleProgressItem) => {
    const key = `${item.label}|${item.need}`
    if (progressKeys.has(key)) return
    progressKeys.add(key)
    progress.push(item)
  }

  function threshold(c: ThresholdCondition, stageScope: number | null, record: boolean): Tri {
    const weighted = c.weighted === true
    const s = sums(c.group, stageScope, weighted)
    // '*' with no outcome known yet (no outcomes configured, nobody responded): a stand-in outcome keeps "can still be met" right.
    const outcomesToTest = c.outcome === '*' ? (order.length ? order : ['\u0000any']) : [canon(c.outcome)]
    const met = new Set<string>()
    let can = false, must = false
    let best: { have: number; need: number; outcome: string } | null = null
    for (const o of outcomesToTest) {
      const yes = s.per.get(o) ?? 0
      let now: boolean, canO: boolean, mustO: boolean, need: number
      if (c.of === 'votes' && c.count === undefined) {
        const q = c.quorum ?? 1
        const respondedNow = s.cast + s.abst
        now = respondedNow >= q && ratioOk(c, yes, s.cast)
        canO = (respondedNow + s.pending >= q) && (ratioOk(c, yes + s.pending, s.cast + s.pending) || ratioOk(c, yes, s.cast))
        mustO = respondedNow >= q && ratioOk(c, yes, s.cast + s.pending)
        need = Math.max(1, needFor(c, Math.max(1, s.cast)))
      } else {
        // Base: the eligible people (abstentions leave it unless abstain_in_base).
        const baseNow = opts.abstain_in_base ? s.total : s.total - s.abst
        need = needFor(c, baseNow)
        const ok = (y: number, base: number) => { const n = needFor(c, base); return base > 0 && n > 0 && y >= n }
        now = ok(yes, baseNow)
        if (c.count !== undefined) {
          canO = yes + s.pending >= need && need > 0
          mustO = now
        } else {
          // Pending people may vote this outcome (yes grows) or, when abstentions leave the base, abstain (base shrinks).
          canO = ok(yes + s.pending, baseNow) || (!opts.abstain_in_base && ok(yes, baseNow - s.pending))
          mustO = now
        }
      }
      if (now) met.add(o)
      if (canO) can = true
      if (mustO) must = true
      if (!best || (yes / Math.max(1, need)) > (best.have / Math.max(1, best.need))) best = { have: yes, need, outcome: o }
    }
    if (record && best) {
      const groupName = c.group ? groupLabel.get(c.group) ?? c.group : undefined
      const outcomeName = c.outcome === '*' ? 'Same outcome' : canon(c.outcome)
      const note = c.of === 'votes' && c.count === undefined
        ? `${c.fraction ? FRACTION_WORDS[c.fraction] : `${c.percent}%`} of votes cast`
        : weighted ? 'weighted votes' : undefined
      pushProgress({ label: groupName ? `${groupName} (${outcomeName})` : outcomeName, have: best.have, need: best.need, met: met.size > 0, ...(groupName ? { group: groupName } : {}), ...(note ? { note } : {}) })
    }
    return { now: met.size > 0, can, must, met }
  }

  function plurality(c: PluralityCondition, stageScope: number | null, record: boolean): Tri {
    const s = sums(c.group, stageScope, false)
    const ranked = [...s.per.entries()].sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0]))
    const top = ranked[0]?.[1] ?? 0
    const second = ranked[1]?.[1] ?? 0
    const leaders = ranked.filter(([, n]) => n === top && n > 0).map(([o]) => o)
    const responded = s.cast + s.abst
    const quorumOk = c.quorum === 'all' ? s.pending === 0 && responded > 0 : responded >= (c.quorum ?? 1)
    const leads = c.strict ? top > second : top > 0
    const now = quorumOk && leads
    const quorumCan = c.quorum === 'all' ? true : responded + s.pending >= (c.quorum ?? 1)
    const can = now || (quorumCan && s.pending > 0)
    const must = now && (s.pending === 0 || top - second > s.pending)
    if (record) {
      const need = c.quorum === 'all' ? responded + s.pending : (c.quorum ?? 1)
      pushProgress({ label: c.group ? `${groupLabel.get(c.group) ?? c.group}: responses` : 'Responses', have: responded, need, met: quorumOk, ...(c.group ? { group: groupLabel.get(c.group) ?? c.group } : {}), ...(c.strict ? { note: 'a clear leader wins' } : {}) })
    }
    return { now, can, must, leading: leaders }
  }

  function allResponded(c: RespondedCondition, stageScope: number | null, record: boolean): Tri {
    const s = sums(c.group, stageScope, false)
    const total = s.responded + s.pending
    const now = s.pending === 0 && total > 0
    if (record) pushProgress({ label: c.group ? `${groupLabel.get(c.group) ?? c.group}: responded` : 'Responded', have: s.responded, need: total, met: now, ...(c.group ? { group: groupLabel.get(c.group) ?? c.group } : {}) })
    return { now, can: total > 0, must: now }
  }

  function expressionLeaf(c: ExpressionCondition, record: boolean): Tri {
    const s = sums(undefined, null, false)
    const eligible = s.responded + s.pending
    const fallback = s.pending === 0
    let now = fallback
    if (c.expression && input.expression) {
      try {
        const result = input.expression(c.expression, expressionVariables())
        const normalized = String(result ?? '').trim().toLowerCase()
        now = result === true || normalized === 'true' || (Number(result) > 0 && normalized !== '')
      } catch { now = fallback }
    }
    if (record) pushProgress({ label: 'Custom rule', have: s.responded, need: eligible, met: now })
    return { now, can: now || s.pending > 0, must: now && s.pending === 0 }
  }

  function expressionVariables(): Record<string, unknown> {
    const s = sums(undefined, null, false)
    const variables: Record<string, unknown> = { response_count: responses, assignee_count: s.responded + s.pending, outcome_counts: outcomeCounts }
    for (const [key, count] of Object.entries(outcomeCounts)) variables[`outcome_${slug(key)}_count`] = count
    return variables
  }

  /** "Once" overlap: can the threshold leaves of an AND be met with each vote counted towards one group only? */
  function overlapFeasible(leaves: ThresholdCondition[], stageScope: number | null, withPending: boolean): boolean {
    const demands = leaves.map((c) => {
      const s = sums(c.group, stageScope, false)
      const base = opts.abstain_in_base ? s.total : s.total - s.abst
      return needFor(c, base)
    })
    const supplies: Array<{ b: B; cap: number }> = counted
      .filter((b) => (stageScope === null || b.stage === stageScope) && !b.abstained && (withPending ? true : !b.pending))
      .map((b) => ({ b, cap: b.count }))
    return maxFlowMeets(supplies.map((s) => s.cap), demands, (i, j) => {
      const b = supplies[i].b
      const c = leaves[j]
      return inScope(b, c.group, stageScope) && (b.pending || norm(b.outcome!) === norm(c.outcome))
    })
  }

  function cond(c: RuleCondition, stageScope: number | null, record: boolean): Tri {
    switch (c.type) {
      case 'threshold': return threshold(c, stageScope, record)
      case 'plurality': return plurality(c, stageScope, record)
      case 'all_responded': return allResponded(c, stageScope, record)
      case 'expression': return expressionLeaf(c, record)
      case 'always': return { now: !!input.latestOutcome, can: true, must: !!input.latestOutcome }
      case 'and': {
        if (!c.all.length) return { now: false, can: false, must: false }
        const parts = c.all.map((x) => cond(x, stageScope, record))
        let now = parts.every((p) => p.now)
        let can = parts.every((p) => p.can)
        const must = parts.every((p) => p.must)
        if (opts.overlap === 'once') {
          const leaves = c.all.filter((x): x is ThresholdCondition => x.type === 'threshold' && !!x.group && x.outcome !== '*' && !x.weighted && x.of !== 'votes')
          if (leaves.length >= 2) {
            now = now && overlapFeasible(leaves, stageScope, false)
            can = can && overlapFeasible(leaves, stageScope, true)
          }
        }
        const met = new Set<string>(); const leading: string[] = []
        for (const p of parts) { p.met?.forEach((o) => met.add(o)); if (p.leading) leading.push(...p.leading) }
        return { now, can, must: must && now, met, leading }
      }
      case 'or': {
        if (!c.any.length) return { now: false, can: false, must: false }
        const parts = c.any.map((x) => cond(x, stageScope, record))
        const met = new Set<string>(); const leading: string[] = []
        for (const p of parts) if (p.now) { p.met?.forEach((o) => met.add(o)); if (p.leading) leading.push(...p.leading) }
        return { now: parts.some((p) => p.now), can: parts.some((p) => p.can), must: parts.some((p) => p.must), met, leading }
      }
    }
  }

  /** Pick one outcome among tied candidates; null when the tie action is 'wait'. */
  function breakTie(cands: string[]): string | null {
    const unique = [...new Set(cands.map(canon))]
    if (unique.length === 1) return unique[0]
    if (!unique.length) return null
    const t = opts.on_tie
    if (t.action === 'wait') return null
    if (t.action === 'outcome' && t.outcome) return canon(t.outcome)
    if (t.action === 'latest' && input.latestOutcome && unique.some((o) => norm(o) === norm(input.latestOutcome!))) return canon(input.latestOutcome)
    return [...unique].sort((a, b) => rank(a) - rank(b))[0]
  }
  const rank = (o: string) => { const i = order.findIndex((x) => norm(x) === norm(o)); return i === -1 ? Number.MAX_SAFE_INTEGER : i }

  function leadingOverall(): string[] {
    const s = sums(undefined, null, false)
    const top = Math.max(0, ...s.per.values())
    return top > 0 ? [...s.per.entries()].filter(([, n]) => n === top).map(([o]) => o) : []
  }

  function resolveOutcome(d: RuleDecision, t: Tri): string | null {
    if (d.outcome_expression && input.expression) {
      try {
        const resolved = String(input.expression(d.outcome_expression, expressionVariables()) ?? '').trim()
        if (resolved) return resolved
      } catch { /* the most chosen below */ }
    }
    switch (d.outcome) {
      case '$met': return breakTie([...(t.met ?? [])])
      case '$leading': {
        const leaders = t.leading?.length ? t.leading : leadingOverall()
        // Old configs: nobody counted (e.g. a credential's response) → the responder's outcome, as before.
        if (!leaders.length) return rules.legacy ? input.latestOutcome ?? null : null
        return breakTie(leaders)
      }
      case '$latest': return input.latestOutcome ?? null
      default: return d.outcome ? canon(d.outcome) : null
    }
  }

  const all = sums(undefined, null, false)
  const counts = {
    responses,
    counted: all.responded,
    eligible: all.responded + all.pending,
    pending: all.pending,
    outcome_counts: outcomeCounts,
    abstained,
  }

  const decisionLabel = (d: RuleDecision) => d.label || describeDecision(d, rules)
  const finish = (e: Omit<RuleEvaluation, 'counts' | 'progress' | 'waiting_on' | 'summary'> & { waiting?: string[] }): RuleEvaluation => {
    const waiting = e.status === 'decided' ? [] : e.waiting ?? []
    const parts = progress.map((p) => `${p.label}: ${p.have} of ${p.need}${p.met ? ' ✓' : ''}`)
    const tail = e.status === 'decided'
      ? `decided ${e.outcome}`
      : e.status === 'impossible' ? 'cannot be met any more' : waiting.length ? `waiting on ${joinWords(waiting)}` : 'waiting'
    const { waiting: _w, ...rest } = e
    void _w
    return { ...rest, counts, progress, waiting_on: waiting, summary: [...parts, tail].join(' · ') }
  }

  // Decisions, in order.
  const evaluated = rules.decisions.map((d) => ({ d, t: cond(d.when, null, true) }))
  const waitingOn = (conds: RuleCondition[], stageScope: number | null): string[] => {
    const out = new Set<string>()
    const walk = (c: RuleCondition) => {
      if (c.type === 'and') return c.all.forEach(walk)
      if (c.type === 'or') return c.any.forEach(walk)
      const t = cond(c, stageScope, false)
      if (t.now || !t.can) return
      const g = 'group' in c && c.group ? groupLabel.get(c.group) ?? c.group : stageScope !== null && stages[stageScope] ? stages[stageScope].label : 'everyone'
      out.add(g)
    }
    conds.forEach(walk)
    return [...out]
  }

  const everyoneDone = all.pending === 0
  const decideNow = (i: number): boolean => {
    const { t } = evaluated[i]
    if (opts.decide === 'when_all_responded') return everyoneDone && t.now
    if (opts.decide === 'when_certain') return t.must && evaluated.slice(0, i).every((e) => !e.t.can)
    return t.now
  }
  for (let i = 0; i < evaluated.length; i++) {
    const { d, t } = evaluated[i]
    if (!decideNow(i)) continue
    const outcome = resolveOutcome(d, t)
    if (!outcome) continue
    return finish({ status: 'decided', outcome, decided_by: { kind: 'decision', id: d.id, label: decisionLabel(d) }, ...(d.marks ? { marks: d.marks } : {}) })
  }

  // Stages.
  let stageCan = false
  let stageWaiting: string[] = []
  if (stages.length) {
    const s = Math.min(stage, stages.length - 1)
    const current = stages[s]
    const t = cond(current.pass, s, true)
    if (t.now && (opts.decide !== 'when_certain' || t.must)) {
      if (s >= stages.length - 1) {
        const outcome = rules.stages_outcome ? canon(rules.stages_outcome) : breakTie(leadingOverall())
        if (outcome) return finish({ status: 'decided', outcome, decided_by: { kind: 'stage', id: current.id, label: `${current.label} passed` } })
      } else {
        return finish({ status: 'advance', advance_to: s + 1, decided_by: { kind: 'stage', id: current.id, label: `${current.label} passed` }, waiting: [stages[s + 1].label] })
      }
    }
    stageCan = t.can
    stageWaiting = waitingOn([current.pass], s)
  }

  const anyDecisionCan = evaluated.some((e) => e.t.can)
  if (!anyDecisionCan && !stageCan) {
    // A deadlock once everyone responded with tied leaders: the tie action decides, if set.
    const leaders = leadingOverall()
    if (everyoneDone && leaders.length > 1 && opts.on_tie.action !== 'wait') {
      const outcome = breakTie(leaders)
      if (outcome) return finish({ status: 'decided', outcome, decided_by: { kind: 'tie', id: 'tie', label: `Tie between ${joinWords(leaders)}` } })
    }
    const reason = describeImpossible(rules, counts)
    if (opts.on_impossible.action === 'outcome' && opts.on_impossible.outcome) {
      return finish({ status: 'decided', outcome: canon(opts.on_impossible.outcome), decided_by: { kind: 'impossible', id: 'impossible', label: `The rule can no longer be met: ${reason}` } })
    }
    return finish({ status: 'impossible', reason })
  }

  // Still waiting: on whom.
  // Whom it waits on: every decision that can still be reached (a veto's group included).
  const waiting = stages.length ? stageWaiting : waitingOn(evaluated.filter((e) => e.t.can).map((e) => e.d.when), null)
  return finish({ status: 'waiting', waiting })
}

function describeImpossible(rules: TaskRules, counts: RuleEvaluation['counts']): string {
  if (!counts.eligible) return 'nobody can respond'
  return counts.pending ? `not enough qualified people are left (${counts.pending} still to respond)` : 'everyone has responded'
}

/** Max-flow feasibility: supplies (bucket people) → demands (thresholds); edge(i, j) when bucket i can serve threshold j. */
export function maxFlowMeets(supplies: number[], demands: number[], edge: (i: number, j: number) => boolean): boolean {
  const need = demands.reduce((a, b) => a + b, 0)
  if (need === 0) return true
  const S = 0, n = supplies.length, m = demands.length, T = n + m + 1
  const size = T + 1
  const cap: number[][] = Array.from({ length: size }, () => new Array(size).fill(0))
  supplies.forEach((s, i) => { cap[S][1 + i] = s })
  demands.forEach((d, j) => { cap[1 + n + j][T] = d })
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) if (edge(i, j)) cap[1 + i][1 + n + j] = Number.MAX_SAFE_INTEGER
  let flow = 0
  for (;;) {
    const prev = new Array(size).fill(-1)
    prev[S] = S
    const queue = [S]
    while (queue.length && prev[T] === -1) {
      const u = queue.shift()!
      for (let v = 0; v < size; v++) if (prev[v] === -1 && cap[u][v] > 0) { prev[v] = u; queue.push(v) }
    }
    if (prev[T] === -1) break
    let add = Number.MAX_SAFE_INTEGER
    for (let v = T; v !== S; v = prev[v]) add = Math.min(add, cap[prev[v]][v])
    for (let v = T; v !== S; v = prev[v]) { cap[prev[v]][v] -= add; cap[v][prev[v]] += add }
    flow += add
    if (flow >= need) return true
  }
  return flow >= need
}

function slug(value: string): string {
  return value.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

/* ─────────────────────────── Plain words ─────────────────────────── */

export function joinWords(parts: string[], word = 'and'): string {
  if (parts.length <= 1) return parts[0] ?? ''
  return `${parts.slice(0, -1).join(', ')} ${word} ${parts[parts.length - 1]}`
}

export function describeQualifier(q: Qualifier): string {
  switch (q.type) {
    case 'user': return q.name || 'a specific person'
    case 'role': return `${q.name || q.id} (role)`
    case 'team': return `${q.name || 'a team'} (team${q.include_subteams ? ' and sub-teams' : ''})`
    case 'job_title': return q.match === 'contains' ? `job title containing "${q.value}"` : `job title "${q.value}"`
    case 'directory_group': return `${q.name || q.id} (directory group)`
    case 'starter_manager': {
      const level = q.level ?? 1
      if (level === 1) return "the starter's manager"
      return q.up_to ? `the starter's managers up to ${level} levels up` : `the starter's level-${level} manager`
    }
    case 'people_manager': return 'people managers'
    case 'variable': return `people in ${q.value}`
  }
}

function amountWords(c: ThresholdCondition): string {
  if (c.count !== undefined) return c.count === 1 ? 'anyone' : `${c.count} people`
  if (c.fraction) return FRACTION_WORDS[c.fraction]
  return `${c.percent}%`
}

export function describeCondition(c: RuleCondition, rules: Pick<TaskRules, 'groups'>, depth = 0): string {
  const g = (id?: string) => (id ? rules.groups.find((x) => x.id === id)?.label ?? id : '')
  switch (c.type) {
    case 'threshold': {
      const what = c.outcome === '*' ? 'the same outcome' : c.outcome
      const basis = c.of === 'votes' && c.count === undefined ? ' of the votes cast' : ''
      const weight = c.weighted ? ' (weighted votes)' : ''
      const quorum = c.quorum ? ` (at least ${c.quorum} responses)` : ''
      if (c.count === 1) return `anyone${c.group ? ` in ${g(c.group)}` : ''}${weight} chooses ${what}`
      if (c.fraction === 'all' && !basis) return `everyone${c.group ? ` in ${g(c.group)}` : ''} chooses ${what}`
      const who = c.count !== undefined
        ? `${c.count} ${c.group ? `of ${g(c.group)}` : 'people'}`
        : `${amountWords(c)}${basis || ` of ${c.group ? g(c.group) : 'the people'}`}${basis && c.group ? ` in ${g(c.group)}` : ''}`
      return `${who}${weight} choose ${what}${quorum}`
    }
    case 'plurality': {
      const after = c.quorum === 'all' ? 'once everyone responded' : c.quorum && c.quorum > 1 ? `after ${c.quorum} responses` : ''
      return `${c.strict ? 'an outcome clearly leads' : 'the most chosen outcome'}${c.group ? ` in ${g(c.group)}` : ''}${after ? ` ${after}` : ''}`
    }
    case 'all_responded': return c.group ? `everyone in ${g(c.group)} has responded` : 'everyone has responded'
    case 'expression': return c.expression ? `the custom rule ${c.expression} holds` : 'everyone has responded'
    case 'always': return 'anyone responds'
    case 'and': case 'or': {
      const list = (c.type === 'and' ? c.all : c.any).map((x) => describeCondition(x, rules, depth + 1))
      const text = joinWords(list, c.type === 'and' ? 'and' : 'or')
      return depth > 0 && list.length > 1 ? `(${text})` : text
    }
  }
}

export function describeDecision(d: RuleDecision, rules: Pick<TaskRules, 'groups' | 'options'>): string {
  const outcome = d.outcome === '$met' ? 'That outcome' : d.outcome === '$leading' ? 'The most chosen outcome' : d.outcome === '$latest' ? 'Their outcome' : d.outcome
  const isVeto = d.when.type === 'threshold' && d.when.count === 1 && d.outcome !== '$met'
  return `${outcome} ${isVeto ? 'as soon as' : 'when'} ${describeCondition(d.when, rules)}`
}

/** The designer's live summary sentence. */
export function describeTaskRules(rules: TaskRules): string {
  const parts: string[] = []
  for (const d of rules.decisions) parts.push(`${describeDecision(d, rules)}.`)
  if (rules.stages?.length) {
    const steps = rules.stages.map((s) => `${s.label}: ${describeCondition(s.pass, rules)}`)
    parts.push(`In order — ${steps.join(', then ')}; ${rules.stages_outcome ?? 'the most chosen outcome'} once the last stage passes.`)
  }
  const o = rules.options
  if (o.decide === 'when_certain') parts.push('Decided only once the outcome can no longer change.')
  if (o.decide === 'when_all_responded') parts.push('Decided once everyone has responded.')
  if (o.on_impossible.action === 'outcome' && o.on_impossible.outcome) parts.push(`If it can no longer be met: ${o.on_impossible.outcome}.`)
  if (o.on_tie.action === 'outcome' && o.on_tie.outcome) parts.push(`Ties: ${o.on_tie.outcome}.`)
  if (o.abstain_outcomes.length) parts.push(`${joinWords(o.abstain_outcomes, 'or')} count${o.abstain_outcomes.length === 1 ? 's' : ''} as no opinion.`)
  if (o.self_approval !== 'allow') parts.push(o.self_approval === 'blocked' ? 'The requester cannot respond.' : "The requester's response does not count.")
  if (o.overlap === 'once') parts.push('Someone in several groups counts once.')
  if (!o.allow_change) parts.push('Responses cannot be changed.')
  if (o.deadline.action === 'outcome' && o.deadline.outcome) parts.push(`Not decided by the due date: ${o.deadline.outcome}.`)
  if (o.deadline.action === 'best_effort') parts.push(`At the due date it is decided on the responses so far${o.deadline.outcome ? ` (else ${o.deadline.outcome})` : ''}.`)
  if (o.deadline.action === 'escalate') parts.push(`At the due date it escalates to ${joinWords((o.deadline.escalate_to ?? []).map(describeQualifier)) || 'the escalation people'}${o.deadline.escalation_decides === false ? '' : ', whose response decides'}.`)
  return parts.join(' ')
}

/* ─────────────────────────── Validation ─────────────────────────── */

export interface RuleProblem { level: 'error' | 'warning'; message: string }

const SPECIAL_OUTCOMES = new Set(['$met', '$leading', '$latest'])

/**
 * Problems with a rules config. `outcomes` are the step's outcomes; `groupSizes` (designer: how many
 * of the assignees match each group, when known) and `assignees` (how many people the list reaches,
 * when known) add capacity warnings ("only 3 people match Directors; the rule needs 5").
 */
export function taskRulesProblems(raw: unknown, outcomes: string[], sizes: { groupSizes?: Record<string, number>; assignees?: number | null } = {}): RuleProblem[] {
  const problems: RuleProblem[] = []
  const rules = normaliseTaskRules(raw)
  if (!rules) return [{ level: 'error', message: 'Task rules must be an object' }]
  const error = (message: string) => problems.push({ level: 'error', message })
  const warn = (message: string) => problems.push({ level: 'warning', message })
  const known = new Set(outcomes.map(norm))
  const checkOutcome = (o: string | undefined, where: string) => {
    if (!o) { error(`${where}: choose an outcome`); return }
    if (SPECIAL_OUTCOMES.has(o)) return
    if (outcomes.length && !known.has(norm(o))) error(`${where}: "${o}" is not an outcome of this step`)
  }
  const groupIds = new Set(rules.groups.map((g) => g.id))
  groupIds.add(ESCALATION_GROUP)
  const seen = new Set<string>()
  for (const g of rules.groups) {
    if (seen.has(g.id)) error(`Two groups have the id "${g.id}"`)
    seen.add(g.id)
    if (!g.any_of.length) error(`Group "${g.label}" needs at least one person, role, team, job title or other qualifier`)
  }
  if (!rules.decisions.length && !rules.stages?.length) error('Add at least one decision (or stages)')

  const checkCondition = (c: RuleCondition, where: string, hasMet: { v: boolean }) => {
    switch (c.type) {
      case 'threshold': {
        if (c.outcome === '*') hasMet.v = true
        else checkOutcome(c.outcome, where)
        if (c.group && !groupIds.has(c.group)) error(`${where}: unknown group "${c.group}"`)
        if (c.count !== undefined && (!Number.isInteger(c.count) || c.count < 1)) error(`${where}: the count must be a whole number of at least 1`)
        if (c.percent !== undefined && (c.percent <= 0 || c.percent > 100)) error(`${where}: the percentage must be between 1 and 100`)
        if (c.count !== undefined && c.of === 'votes') warn(`${where}: a count does not depend on the votes cast (the base is ignored)`)
        if (c.count !== undefined && sizes.groupSizes && c.group && sizes.groupSizes[c.group] !== undefined && sizes.groupSizes[c.group] < c.count) {
          const label = rules.groups.find((g) => g.id === c.group)?.label ?? c.group
          const n = sizes.groupSizes[c.group]
          warn(`Only ${n} ${n === 1 ? 'person matches' : 'people match'} ${label}; the rule needs ${c.count}`)
        }
        if (c.count !== undefined && !c.group && typeof sizes.assignees === 'number' && sizes.assignees > 0 && sizes.assignees < c.count) {
          warn(`The step reaches about ${sizes.assignees} ${sizes.assignees === 1 ? 'person' : 'people'}; the rule needs ${c.count}`)
        }
        break
      }
      case 'plurality': case 'all_responded':
        if (c.group && !groupIds.has(c.group)) error(`${where}: unknown group "${c.group}"`)
        break
      case 'and': case 'or': {
        const list = c.type === 'and' ? c.all : c.any
        if (!list.length) error(`${where}: an empty ${c.type === 'and' ? 'AND' : 'OR'} group`)
        list.forEach((x) => checkCondition(x, where, hasMet))
        break
      }
      case 'expression':
        if (!c.expression) warn(`${where}: an empty custom rule waits for everyone`)
        break
      case 'always': break
    }
  }
  rules.decisions.forEach((d, i) => {
    const where = `Decision ${i + 1}`
    const hasMet = { v: false }
    checkCondition(d.when, where, hasMet)
    if (d.outcome === '$met' && !hasMet.v) error(`${where}: "the outcome that met it" needs a "same outcome" threshold`)
    else if (!d.outcome_expression) checkOutcome(d.outcome, where)
  })
  rules.stages?.forEach((s, i) => {
    const where = `Stage ${i + 1} (${s.label})`
    for (const g of s.groups) if (!groupIds.has(g)) error(`${where}: unknown group "${g}"`)
    checkCondition(s.pass, where, { v: false })
  })
  if (rules.stages?.length) checkOutcome(rules.stages_outcome, 'Stages outcome')
  const o = rules.options
  if (o.on_impossible.action === 'outcome') checkOutcome(o.on_impossible.outcome, 'When the rule cannot be met')
  if (o.on_tie.action === 'outcome') checkOutcome(o.on_tie.outcome, 'Ties')
  if (o.deadline.action === 'outcome') checkOutcome(o.deadline.outcome, 'At the due date')
  if (o.deadline.action === 'best_effort' && o.deadline.outcome) checkOutcome(o.deadline.outcome, 'At the due date')
  if (o.deadline.action === 'escalate' && !(o.deadline.escalate_to ?? []).length) error('At the due date: choose who it escalates to')
  for (const a of o.abstain_outcomes) checkOutcome(a, 'No-opinion outcomes')
  if (o.decide === 'when_certain' && o.allow_change) warn('"Only when certain" treats responses already given as final (changes are still allowed until it is decided)')
  return problems
}

/* ─────────────────────────── Presets ─────────────────────────── */

export const RULE_PRESETS = ['any_one', 'all', 'majority', 'n_of_m', 'consensus', 'n_of_group'] as const
export type RulePreset = (typeof RULE_PRESETS)[number]

export const RULE_PRESET_LABELS: Record<RulePreset, string> = {
  any_one: 'Any one',
  all: 'All must approve',
  majority: 'Majority',
  n_of_m: 'N of M',
  consensus: 'Consensus',
  n_of_group: 'N from a group',
}

export const RULE_PRESET_HELP: Record<RulePreset, string> = {
  any_one: 'The first response decides.',
  all: 'Everyone must choose the approve outcome; any other response decides at once.',
  majority: 'More than half of the people decide; a tie follows the tie setting.',
  n_of_m: 'A number of people must approve; rejected once that can no longer happen.',
  consensus: 'Everyone must choose the same outcome; while they disagree it stays open (people can change their response).',
  n_of_group: 'A number of people from a role, team or job title must approve (e.g. 2 directors or VPs).',
}

/**
 * A preset as task rules. `approve` / `reject` are outcomes of the step (default: the first and the second);
 * `n` the count (n_of_m, n_of_group); `group` the qualifiers of n_of_group.
 */
export function presetTaskRules(preset: RulePreset, input: { outcomes: string[]; approve?: string; reject?: string; n?: number; group?: { label: string; any_of: Qualifier[] } }): TaskRules {
  const approve = input.approve || input.outcomes[0] || 'Approved'
  const reject = input.reject || input.outcomes.find((o) => o !== approve) || 'Rejected'
  const others = input.outcomes.filter((o) => norm(o) !== norm(approve))
  const n = Math.max(1, Math.floor(input.n ?? 2))
  const base = { version: TASK_RULES_VERSION, groups: [] as RuleGroup[], preset, options: { ...DEFAULT_RULE_OPTIONS } }
  const vetoes = (group?: string): RuleDecision[] => (others.length ? others : [reject]).map((o, i) => ({
    id: `veto${i + 1}`, outcome: o, when: { type: 'threshold', outcome: o, count: 1, ...(group ? { group } : {}) },
  }))
  switch (preset) {
    case 'any_one':
      return { ...base, options: { ...base.options, on_tie: { action: 'latest' } }, decisions: [{ id: 'first', outcome: '$met', when: { type: 'threshold', outcome: '*', count: 1 } }] }
    case 'all':
      return { ...base, decisions: [...vetoes(), { id: 'all', outcome: approve, when: { type: 'threshold', outcome: approve, fraction: 'all' } }] }
    case 'majority':
      return {
        ...base,
        options: { ...base.options, on_impossible: { action: 'outcome', outcome: reject, at_start: 'warn' }, on_tie: { action: 'outcome', outcome: reject } },
        decisions: input.outcomes.length ? input.outcomes.map((o, i) => ({ id: `maj${i + 1}`, outcome: o, when: { type: 'threshold', outcome: o, fraction: 'majority' } })) : [
          { id: 'maj1', outcome: approve, when: { type: 'threshold', outcome: approve, fraction: 'majority' } },
          { id: 'maj2', outcome: reject, when: { type: 'threshold', outcome: reject, fraction: 'majority' } },
        ],
      }
    case 'n_of_m':
      return {
        ...base,
        options: { ...base.options, on_impossible: { action: 'outcome', outcome: reject, at_start: 'warn' } },
        decisions: [{ id: 'n', outcome: approve, when: { type: 'threshold', outcome: approve, count: n } }],
      }
    case 'consensus':
      return { ...base, options: { ...base.options, allow_change: true }, decisions: [{ id: 'consensus', outcome: '$met', when: { type: 'threshold', outcome: '*', fraction: 'all' } }] }
    case 'n_of_group': {
      const group: RuleGroup = { id: 'approvers', label: input.group?.label || 'Approvers', any_of: input.group?.any_of ?? [] }
      return {
        ...base,
        groups: [group],
        options: { ...base.options, on_impossible: { action: 'outcome', outcome: reject, at_start: 'warn' } },
        decisions: [{ id: 'n', outcome: approve, when: { type: 'threshold', outcome: approve, count: n, group: group.id } }],
      }
    }
  }
}

/** Every outcome the rules name (import / rename checks). */
export function outcomesInRules(rules: TaskRules): string[] {
  const out = new Set<string>()
  const walk = (c: RuleCondition) => {
    if (c.type === 'threshold' && c.outcome !== '*') out.add(c.outcome)
    if (c.type === 'and') c.all.forEach(walk)
    if (c.type === 'or') c.any.forEach(walk)
  }
  for (const d of rules.decisions) { if (!SPECIAL_OUTCOMES.has(d.outcome) && d.outcome) out.add(d.outcome); walk(d.when) }
  for (const s of rules.stages ?? []) walk(s.pass)
  if (rules.stages_outcome) out.add(rules.stages_outcome)
  const o = rules.options
  for (const x of [o.on_impossible.outcome, o.on_tie.outcome, o.deadline.outcome, ...o.abstain_outcomes]) if (x) out.add(x)
  return [...out]
}

/** Every qualifier the rules use (dependencies on import / export: people, roles, teams). */
export function qualifiersInRules(rules: TaskRules): Qualifier[] {
  return [...rules.groups.flatMap((g) => g.any_of), ...(rules.options.deadline.escalate_to ?? [])]
}
