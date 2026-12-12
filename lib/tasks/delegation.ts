/**
 * Out of office, task delegation and routing rules (F4) — the pure part.
 *
 * A delegation says "tasks that would come to the delegator go to the
 * delegate". It applies while the delegator is out of office
 * (applies 'out_of_office') or in a window (applies 'window': starts_at ..
 * ends_at, ends_at null = permanent). With conditions (the queue-rule
 * grammar, lib/tasks/queue-rules.ts QUEUE_FIELD_SPECS: workflow, form,
 * priority, source, team…) it is a routing rule ("tasks from workflow X go
 * to Y"); without, it takes every task. For one person, the rules with
 * conditions are tried first (by position), then the "all" rules (the main
 * delegate is the fallback): the first active, matching rule whose delegate
 * may take the task wins.
 *
 * Mode 'reassign': the delegate becomes the assignee; the original keeps
 * read access through a task_viewers invite (lib/tasks/delegation-server.ts).
 *
 * Safeguards, always:
 *  - the task (step) disallows delegation (tasks.allow_delegate false): it
 *    stays with the person it was for;
 *  - never to a blocked person: the run's starter / requester, people the
 *    task rules exclude (separation of duties) — that rule is skipped and
 *    the next one tried;
 *  - never to someone who is not an active member of the workspace;
 *  - chains (A → B → C) are followed up to MAX_DELEGATION_HOPS; a loop
 *    (A → B → A) or a longer chain leaves the task with the ORIGINAL person.
 *
 * Client-safe: the out-of-office page previews routing through here too.
 */

import { z } from 'zod'
import {
  conditionMatches, conditionSchema, MAX_RULE_CONDITIONS, queueRulesOrgNeeds,
  type QueueCondition, type QueueEvalContext, type QueueOrgContext, type QueueRules, type QueueTaskFacts,
} from './queue-rules'

export const MAX_DELEGATION_HOPS = 5
/** Delegations (rules) per person. */
export const MAX_DELEGATIONS_PER_PERSON = 50
export const OOO_MESSAGE_MAX = 500
export const DELEGATION_NOTE_MAX = 1000

export type DelegationApplies = 'out_of_office' | 'window'
export type DelegationSource = 'self' | 'manager' | 'admin'

export interface DelegationRow {
  id: string
  tenant_id?: string
  delegator_id: string
  delegate_id: string
  mode?: string
  applies: DelegationApplies
  starts_at: string | null
  ends_at: string | null
  match: 'all' | 'any'
  conditions: QueueCondition[]
  position: number
  include_existing?: boolean
  return_on_end?: boolean
  source?: DelegationSource
  note?: string | null
  enabled: boolean
  /** Switched off automatically (the delegate was deactivated / removed). */
  disabled_reason?: string | null
  disabled_at?: string | null
  activated_at?: string | null
  ended_at?: string | null
  created_at?: string | null
}

export interface OutOfOfficeRow {
  tenant_id?: string
  user_id: string
  enabled: boolean
  starts_at: string | null
  ends_at: string | null
  message: string | null
  set_by?: string | null
  updated_at?: string | null
}

const time = (value: string | null | undefined): number | null => {
  if (!value) return null
  const t = Date.parse(value)
  return Number.isFinite(t) ? t : null
}

const nowMs = (now?: Date | number | null) => (now instanceof Date ? now.getTime() : typeof now === 'number' ? now : Date.now())

/** Whether the window holds at `now` (start null = already started; end null = open-ended; end exclusive). */
export function windowActive(startsAt: string | null | undefined, endsAt: string | null | undefined, now?: Date | number | null): boolean {
  const t = nowMs(now)
  const start = time(startsAt)
  const end = time(endsAt)
  if (start !== null && t < start) return false
  if (end !== null && t >= end) return false
  return true
}

/** Out of office is on: enabled and inside its window. */
export function isOutOfOffice(row: Pick<OutOfOfficeRow, 'enabled' | 'starts_at' | 'ends_at'> | null | undefined, now?: Date | number | null): boolean {
  return Boolean(row?.enabled) && windowActive(row!.starts_at, row!.ends_at, now)
}

/** Whether the delegation applies at `now` (enabled; out of office on, or inside its window). */
export function delegationActive(d: Pick<DelegationRow, 'enabled' | 'applies' | 'starts_at' | 'ends_at'>, awayNow: boolean, now?: Date | number | null): boolean {
  if (!d.enabled) return false
  if (d.applies === 'out_of_office') return awayNow
  return windowActive(d.starts_at, d.ends_at, now)
}

/** Whether the delegation's conditions hold for the task ([] = every task). */
export function delegationMatches(d: Pick<DelegationRow, 'match' | 'conditions'>, facts: QueueTaskFacts, ctx: QueueEvalContext = {}): boolean {
  const conditions = Array.isArray(d.conditions) ? d.conditions : []
  if (!conditions.length) return true
  const test = (c: QueueCondition) => conditionMatches(c, facts, ctx)
  return d.match === 'any' ? conditions.some(test) : conditions.every(test)
}

/** One person's rules in the order they are tried: with conditions first (by position), then "all" rules (by position). */
export function orderDelegations<T extends Pick<DelegationRow, 'conditions' | 'position' | 'created_at' | 'id'>>(rows: readonly T[]): T[] {
  const key = (d: T) => (Array.isArray(d.conditions) && d.conditions.length ? 0 : 1)
  return [...rows].sort((a, b) => key(a) - key(b) || (a.position ?? 0) - (b.position ?? 0) || String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')) || a.id.localeCompare(b.id))
}

/** Which org data the delegations' conditions need (the server loads only that). */
export function delegationOrgNeeds(rows: readonly Pick<DelegationRow, 'conditions' | 'match'>[]): ReturnType<typeof queueRulesOrgNeeds> {
  const asRules: QueueRules = {
    version: 2, default: 'add',
    rules: rows.map((d, i) => ({ id: `d${i}`, enabled: true, match: d.match, conditions: Array.isArray(d.conditions) ? d.conditions : [], then: 'add' as const })),
  }
  return queueRulesOrgNeeds(asRules)
}

/* ── Routing ────────────────────────────────────────────────────────── */

export interface DelegationHop { from: string; to: string; delegation_id: string }

export type RouteSkipReason = 'not_allowed' | 'loop' | 'too_many_hops'

export interface RouteResult {
  /** Who gets the task (the original when nothing applies). */
  userId: string
  /** The hops taken (empty: not delegated). */
  chain: DelegationHop[]
  /** Why delegation that applied did not happen (the task stays with the original). */
  skipped?: RouteSkipReason
  /** Rules that applied but were passed over (blocked or unavailable delegate). */
  passedOver?: Array<{ delegation_id: string; delegate_id: string; reason: 'blocked' | 'unavailable' }>
}

export interface RouteInput {
  /** The person the task was for. */
  assigneeId: string
  facts: QueueTaskFacts
  /** Each person's delegations (any order; inactive ones are ignored). */
  delegationsByUser: ReadonlyMap<string, readonly DelegationRow[]>
  /** People out of office now. */
  away: ReadonlySet<string>
  /** Active members of the workspace (a delegate outside it is skipped). Absent: not checked. */
  activeMembers?: ReadonlySet<string> | null
  /** Never delegate to these (the run's starter / requester, task-rule exclusions). */
  blocked?: ReadonlySet<string> | null
  /** tasks.allow_delegate / the step's delegation setting: false → never delegated. */
  allowDelegate?: boolean | null
  /** Org context per delegator (org conditions); missing → they don't match. */
  orgByUser?: ReadonlyMap<string, QueueOrgContext> | null
  timeZoneByUser?: ReadonlyMap<string, string | null> | null
  now?: Date | number | null
}

const lower = (id: string) => id.toLowerCase()

/** The first rule of `person` that sends this task on, and to whom (null: none applies). */
function nextHop(person: string, input: RouteInput, passedOver: NonNullable<RouteResult['passedOver']>): DelegationHop | null {
  const rows = input.delegationsByUser.get(person) ?? input.delegationsByUser.get(lower(person)) ?? []
  if (!rows.length) return null
  const away = input.away.has(person) || input.away.has(lower(person))
  const ctx: QueueEvalContext = { assigneeId: person, org: input.orgByUser?.get(person) ?? null, timeZone: input.timeZoneByUser?.get(person) ?? null }
  for (const d of orderDelegations(rows)) {
    if (d.mode && d.mode !== 'reassign') continue
    if (!delegationActive(d, away, input.now)) continue
    if (!delegationMatches(d, input.facts, ctx)) continue
    const to = String(d.delegate_id)
    if (lower(to) === lower(person)) continue
    if (input.blocked && (input.blocked.has(to) || input.blocked.has(lower(to)))) { passedOver.push({ delegation_id: d.id, delegate_id: to, reason: 'blocked' }); continue }
    if (input.activeMembers && !(input.activeMembers.has(to) || input.activeMembers.has(lower(to)))) { passedOver.push({ delegation_id: d.id, delegate_id: to, reason: 'unavailable' }); continue }
    return { from: person, to, delegation_id: d.id }
  }
  return null
}

/**
 * Who gets a task meant for `assigneeId`: follows the delegations (up to
 * MAX_DELEGATION_HOPS); a loop or a longer chain leaves it with the original.
 */
export function routeAssignee(input: RouteInput): RouteResult {
  const original = input.assigneeId
  if (!original) return { userId: original, chain: [] }
  const passedOver: NonNullable<RouteResult['passedOver']> = []
  if (input.allowDelegate === false) {
    // Say so only when a delegation would have applied.
    const would = nextHop(original, { ...input, blocked: null }, [])
    return { userId: original, chain: [], ...(would ? { skipped: 'not_allowed' as const } : {}) }
  }
  const chain: DelegationHop[] = []
  const seen = new Set([lower(original)])
  let current = original
  for (;;) {
    const hop = nextHop(current, input, passedOver)
    if (!hop) break
    if (seen.has(lower(hop.to))) return { userId: original, chain: [], skipped: 'loop', ...(passedOver.length ? { passedOver } : {}) }
    if (chain.length >= MAX_DELEGATION_HOPS) return { userId: original, chain: [], skipped: 'too_many_hops', ...(passedOver.length ? { passedOver } : {}) }
    chain.push(hop)
    seen.add(lower(hop.to))
    current = hop.to
  }
  return { userId: current, chain, ...(passedOver.length ? { passedOver } : {}) }
}

/* ── Validation (services, API, the out-of-office page) ─────────────── */

const isoDate = z.string().max(40).refine((v) => Number.isFinite(Date.parse(v)), 'Not a date / time.')

export const delegationInputSchema = z.object({
  delegate_id: z.string().uuid('Choose the person who gets the tasks.'),
  applies: z.enum(['out_of_office', 'window']).default('out_of_office'),
  starts_at: isoDate.nullable().optional(),
  ends_at: isoDate.nullable().optional(),
  match: z.enum(['all', 'any']).default('all'),
  conditions: z.array(conditionSchema).max(MAX_RULE_CONDITIONS).default([]),
  position: z.number().int().min(0).max(10_000).optional(),
  include_existing: z.boolean().default(true),
  return_on_end: z.boolean().default(true),
  note: z.string().trim().max(DELEGATION_NOTE_MAX).nullable().optional(),
  enabled: z.boolean().default(true),
}).strict().superRefine((d, ctx) => {
  const start = time(d.starts_at ?? null)
  const end = time(d.ends_at ?? null)
  if (start !== null && end !== null && end <= start) ctx.addIssue({ code: 'custom', message: 'The end must be after the start.', path: ['ends_at'] })
})
export type DelegationInput = z.infer<typeof delegationInputSchema>

export const outOfOfficeInputSchema = z.object({
  enabled: z.boolean(),
  starts_at: isoDate.nullable().optional(),
  ends_at: isoDate.nullable().optional(),
  message: z.string().trim().max(OOO_MESSAGE_MAX).nullable().optional(),
}).strict().superRefine((d, ctx) => {
  const start = time(d.starts_at ?? null)
  const end = time(d.ends_at ?? null)
  if (start !== null && end !== null && end <= start) ctx.addIssue({ code: 'custom', message: 'The end must be after the start.', path: ['ends_at'] })
})
export type OutOfOfficeInput = z.infer<typeof outOfOfficeInputSchema>

/** The first validation message of a zod error (services' 400s). */
export function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0]
  if (!issue) return 'Invalid input.'
  const where = issue.path.length ? `${issue.path.join('.')}: ` : ''
  return `${where}${issue.message}`
}

/* ── Labels ─────────────────────────────────────────────────────────── */

export const DELEGATION_APPLIES_LABELS: Record<DelegationApplies, string> = {
  out_of_office: 'While out of office',
  window: 'Between dates / permanently',
}

/** "until 12 Dec", "from 3 Dec until 12 Dec", "until turned off". */
export function describeWindow(startsAt: string | null | undefined, endsAt: string | null | undefined, options: { now?: Date | number | null; timeZone?: string | null; locale?: string } = {}): string {
  const fmt = (v: string) => new Date(v).toLocaleDateString(options.locale ?? 'en-US', { day: 'numeric', month: 'short', ...(options.timeZone ? { timeZone: options.timeZone } : {}) })
  const start = time(startsAt ?? null)
  const upcoming = start !== null && start > nowMs(options.now)
  const from = upcoming ? `from ${fmt(startsAt!)} ` : ''
  return endsAt ? `${from}until ${fmt(endsAt)}` : `${from}until turned off`
}
