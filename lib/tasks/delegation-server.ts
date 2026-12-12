/**
 * Out of office and delegation (F4) — the server side of routing.
 *
 * routeAssignees is THE routing function: every path that gives a task to a
 * person calls it with the people the task is meant for, BEFORE its queue
 * decision, insert / update and notifications, and uses the ids it returns
 * (__tests__/delegation-assignment-paths.test.ts enumerates the paths and
 * fails when one doesn't). It batch-loads the delegations (following
 * chains), who is out of office, which delegates are active members and the
 * org context the conditions need, then decides with the pure resolver
 * (lib/tasks/delegation.ts).
 *
 * After the write, recordDelegatedAssignments records each move: a
 * task_delegation_log row, the original person's read-only task_viewers
 * invite (so visibility rules don't change: the delegate is the assignee, the
 * original sees it as an invited viewer), a 'delegated' lifecycle event and a
 * bell notification for the original.
 *
 * Never throws and never blocks an assignment: without the migration
 * (20270208100000) or on any read error, the task goes to the person it was
 * meant for, as before.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { writeLifecycleEvent } from '@/lib/lifecycle-events'
import { loadAssigneeProfiles, loadQueueOrgContexts } from './queue-rules-server'
import type { QueueOrgContext, QueueTaskFacts } from './queue-rules'
import {
  delegationOrgNeeds, isOutOfOffice, MAX_DELEGATION_HOPS, routeAssignee as resolveRoute,
  type DelegationHop, type DelegationRow, type OutOfOfficeRow, type RouteSkipReason,
} from './delegation'

/* eslint-disable @typescript-eslint/no-explicit-any -- any Supabase-shaped client */

const CHUNK = 200

const uniqueIds = (ids: ReadonlyArray<string | null | undefined>) =>
  [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length > 0))]

/** The delegation tables are missing (migration 20270208100000 not applied). */
export function isMissingDelegationSchema(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null
  const code = String(e?.code ?? '')
  const message = String(e?.message ?? e ?? '')
  return code === '42P01' || code === 'PGRST205' || code === 'PGRST202'
    || (/(task_delegations|out_of_office|task_delegation_log)/.test(message) && /(does not exist|not find|schema cache|unknown)/i.test(message))
}

/**
 * A client that can read the delegation tables (service role) for paths
 * that hold a member's own client; falls back to the given client.
 */
export async function delegationDb(fallback?: any): Promise<any> {
  try {
    const { createServiceClient } = await import('@/lib/cron-auth')
    return createServiceClient()
  } catch {
    return fallback
  }
}

export interface DelegationMove {
  /** The person the task was meant for. */
  from: string
  /** Who gets it. */
  to: string
  chain: DelegationHop[]
  /** The delegator's rule that sent it on (the first hop). */
  delegation_id: string
}

export interface RoutedAssignees {
  /** Who gets the task, de-duplicated, in the order of the input. */
  ids: string[]
  /** Original → who gets it (only for ids that moved). */
  routed: Map<string, string>
  moves: DelegationMove[]
  /** Delegations that applied but were not followed (the task stayed). */
  skipped: Array<{ userId: string; reason: RouteSkipReason }>
}

export interface RouteAssigneesInput {
  tenantId: string | null | undefined
  userIds: ReadonlyArray<string | null | undefined>
  facts: QueueTaskFacts
  /** tasks.allow_delegate / the step's delegation setting (false: never delegated). */
  allowDelegate?: boolean | null
  /** Never delegate to these: the run's starter / requester, task-rule exclusions. */
  blockedIds?: ReadonlyArray<string | null | undefined>
  /** The person making this assignment: giving a task to yourself is never re-routed. */
  actorId?: string | null
  now?: Date | number | null
}

export interface DelegationSnapshot {
  delegationsByUser: Map<string, DelegationRow[]>
  away: Set<string>
  activeMembers: Set<string>
  orgByUser: Map<string, QueueOrgContext> | null
  timeZoneByUser: Map<string, string | null> | null
}

async function rows(query: PromiseLike<{ data: any; error: any }>): Promise<any[]> {
  const { data, error } = await query
  if (error) throw error
  return (data ?? []) as any[]
}

function normaliseRow(r: any): DelegationRow {
  return {
    id: String(r.id), tenant_id: r.tenant_id, delegator_id: String(r.delegator_id), delegate_id: String(r.delegate_id),
    mode: r.mode ?? 'reassign', applies: r.applies === 'window' ? 'window' : 'out_of_office',
    starts_at: r.starts_at ?? null, ends_at: r.ends_at ?? null, match: r.match === 'any' ? 'any' : 'all',
    conditions: Array.isArray(r.conditions) ? r.conditions : [], position: Number(r.position ?? 0),
    include_existing: r.include_existing !== false, return_on_end: r.return_on_end !== false,
    source: r.source ?? 'self', note: r.note ?? null, enabled: r.enabled !== false, disabled_reason: r.disabled_reason ?? null, disabled_at: r.disabled_at ?? null,
    activated_at: r.activated_at ?? null, ended_at: r.ended_at ?? null, created_at: r.created_at ?? null,
  }
}

export const DELEGATION_COLUMNS = 'id, tenant_id, delegator_id, delegate_id, mode, applies, starts_at, ends_at, match, conditions, position, include_existing, return_on_end, source, note, enabled, disabled_reason, disabled_at, activated_at, ended_at, created_at'

/**
 * Everything routing needs for these people, loaded once: their enabled
 * delegations and those of every delegate down the chain (MAX hops), who is
 * out of office, which delegates are active members, and the org context /
 * time zones the conditions use. Null when nobody has a delegation.
 * Throws on read errors (the caller falls back to no routing).
 */
export async function loadDelegationSnapshot(db: any, input: { tenantId: string; userIds: string[]; assignerId?: string | null }): Promise<DelegationSnapshot | null> {
  const delegationsByUser = new Map<string, DelegationRow[]>()
  const loaded = new Set<string>()
  let frontier = input.userIds
  for (let round = 0; round <= MAX_DELEGATION_HOPS && frontier.length; round++) {
    const ask = frontier.filter((id) => !loaded.has(id))
    if (!ask.length) break
    for (const id of ask) loaded.add(id)
    const found: DelegationRow[] = []
    for (let i = 0; i < ask.length; i += CHUNK) {
      const part = ask.slice(i, i + CHUNK)
      for (const r of await rows(db.from('task_delegations').select(DELEGATION_COLUMNS).eq('tenant_id', input.tenantId).eq('enabled', true).in('delegator_id', part))) {
        found.push(normaliseRow(r))
      }
    }
    if (!found.length && round === 0) return null
    for (const d of found) {
      const list = delegationsByUser.get(d.delegator_id) ?? []
      list.push(d)
      delegationsByUser.set(d.delegator_id, list)
    }
    frontier = uniqueIds(found.map((d) => d.delegate_id))
  }
  if (!delegationsByUser.size) return null

  const all = [...delegationsByUser.values()].flat()
  const awayCandidates = uniqueIds(all.filter((d) => d.applies === 'out_of_office').map((d) => d.delegator_id))
  const delegates = uniqueIds(all.map((d) => d.delegate_id))
  const away = new Set<string>()
  for (let i = 0; i < awayCandidates.length; i += CHUNK) {
    for (const r of await rows(db.from('out_of_office').select('user_id, enabled, starts_at, ends_at').eq('tenant_id', input.tenantId).eq('enabled', true).in('user_id', awayCandidates.slice(i, i + CHUNK)))) {
      if (isOutOfOffice(r as OutOfOfficeRow)) away.add(String(r.user_id))
    }
  }
  const activeMembers = new Set<string>()
  for (let i = 0; i < delegates.length; i += CHUNK) {
    const part = delegates.slice(i, i + CHUNK)
    const inactive = new Set<string>()
    for (const r of await rows(db.from('user_memberships').select('user_id, is_active').eq('tenant_id', input.tenantId).in('user_id', part))) {
      if (r.is_active !== false) activeMembers.add(String(r.user_id))
      else inactive.add(String(r.user_id))
    }
    // Single-workspace people may have no membership row: their home workspace counts.
    const missing = part.filter((id) => !activeMembers.has(id) && !inactive.has(id))
    if (missing.length) {
      for (const r of await rows(db.from('users').select('id').eq('tenant_id', input.tenantId).in('id', missing))) activeMembers.add(String(r.id))
    }
  }
  const delegators = [...delegationsByUser.keys()]
  const needs = delegationOrgNeeds(all)
  const orgByUser = needs.reporting || needs.teams || needs.units || needs.projects
    ? await loadQueueOrgContexts(db, { tenantId: input.tenantId, assignerId: input.assignerId ?? null, assigneeIds: delegators, needs })
    : null
  const usesTime = all.some((d) => d.conditions.some((c) => c.field === 'day_of_week' || c.field === 'working_hours'))
  const timeZoneByUser = usesTime
    ? new Map([...(await loadAssigneeProfiles(db, delegators))].map(([id, p]) => [id, p.timeZone]))
    : null
  return { delegationsByUser, away, activeMembers, orgByUser, timeZoneByUser }
}

/** Route with a snapshot already loaded (the job routes many tasks per snapshot). */
export function routeWithSnapshot(snapshot: DelegationSnapshot | null, input: Omit<RouteAssigneesInput, 'tenantId'> & { userIds: ReadonlyArray<string | null | undefined> }): RoutedAssignees {
  const ids = uniqueIds(input.userIds)
  const out: RoutedAssignees = { ids: [], routed: new Map(), moves: [], skipped: [] }
  const seen = new Set<string>()
  const blocked = new Set(uniqueIds(input.blockedIds ?? []).flatMap((id) => [id, id.toLowerCase()]))
  for (const id of ids) {
    let target = id
    if (snapshot && id !== input.actorId) {
      const result = resolveRoute({
        assigneeId: id, facts: input.facts, delegationsByUser: snapshot.delegationsByUser, away: snapshot.away,
        activeMembers: snapshot.activeMembers, blocked, allowDelegate: input.allowDelegate,
        orgByUser: snapshot.orgByUser, timeZoneByUser: snapshot.timeZoneByUser, now: input.now,
      })
      if (result.skipped) out.skipped.push({ userId: id, reason: result.skipped })
      if (result.userId !== id && result.chain.length) {
        target = result.userId
        out.routed.set(id, target)
        out.moves.push({ from: id, to: target, chain: result.chain, delegation_id: result.chain[0].delegation_id })
      }
    }
    if (!seen.has(target)) { seen.add(target); out.ids.push(target) }
  }
  return out
}

/**
 * THE routing function: who gets a task meant for these people. Call it at
 * every assignment path before the queue decision and the write; use `ids`.
 */
export async function routeAssignees(db: any, input: RouteAssigneesInput): Promise<RoutedAssignees> {
  const ids = uniqueIds(input.userIds)
  const identity: RoutedAssignees = { ids, routed: new Map(), moves: [], skipped: [] }
  if (!ids.length || !input.tenantId || !db) return identity
  const candidates = ids.filter((id) => id !== input.actorId)
  if (!candidates.length) return identity
  try {
    const snapshot = await loadDelegationSnapshot(db, { tenantId: input.tenantId, userIds: candidates, assignerId: input.facts.assigned_by_user_id ?? null })
    if (!snapshot) return identity
    return routeWithSnapshot(snapshot, input)
  } catch (error) {
    if (!isMissingDelegationSchema(error)) console.warn('[delegation] routing skipped:', error instanceof Error ? error.message : error)
    return identity
  }
}

/** routeAssignees for one person: who gets it, and the move (null: not delegated). */
export async function routeAssignee(db: any, input: Omit<RouteAssigneesInput, 'userIds'> & { userId: string | null | undefined }): Promise<{ userId: string | null; move: DelegationMove | null; skipped: RouteSkipReason | null }> {
  if (!input.userId) return { userId: input.userId ?? null, move: null, skipped: null }
  const result = await routeAssignees(db, { ...input, userIds: [input.userId] })
  return { userId: result.ids[0] ?? input.userId, move: result.moves[0] ?? null, skipped: result.skipped[0]?.reason ?? null }
}

/** The facts' "never to" list for a task: the run's starter and requesters, task-rule exclusions. */
export function blockedFromTask(task: Record<string, any> | null | undefined, extra: ReadonlyArray<string | null | undefined> = []): string[] {
  const meta = (task?.metadata && typeof task.metadata === 'object' ? task.metadata : {}) as Record<string, any>
  const ctx = (meta.rule_context && typeof meta.rule_context === 'object' ? meta.rule_context : {}) as Record<string, any>
  return uniqueIds([
    ...extra,
    typeof ctx.starter_id === 'string' ? ctx.starter_id : null,
    ...(Array.isArray(ctx.requester_ids) ? ctx.requester_ids.map(String) : []),
    typeof meta.started_by === 'string' ? meta.started_by : null,
  ])
}

/** The run's starter of a workflow task (workflow_runs.started_by / initiator), or null. */
export async function runStarterOf(db: any, task: Record<string, any> | null | undefined): Promise<string | null> {
  const runId = task?.workflow_run_id
  if (!runId) return null
  try {
    const { data } = await db.from('workflow_runs').select('started_by').eq('id', runId).maybeSingle()
    return data?.started_by ? String(data.started_by) : null
  } catch { return null }
}

async function names(db: any, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (!ids.length) return out
  try {
    for (const r of await rows(db.from('users').select('id, display_name, email').in('id', ids))) out.set(String(r.id), String(r.display_name || r.email || 'Someone'))
  } catch { /* names are cosmetic */ }
  return out
}

export interface RecordMovesInput {
  tenantId: string
  taskId: string
  title?: string | null
  moves: ReadonlyArray<DelegationMove>
  actorId?: string | null
  /** 'routed': at assignment; 'moved': the job moved an open task when the delegation started. */
  kind?: 'routed' | 'moved'
  /** Skip the per-task bell notification for the original (the job sends one summary). */
  quiet?: boolean
}

/**
 * After the write: log each move, give the original read access (a
 * task_viewers invite, unless they already have one), write the 'delegated'
 * timeline event and tell the original. Never throws.
 */
export async function recordDelegatedAssignments(db: any, input: RecordMovesInput): Promise<void> {
  const moves = input.moves.filter((m) => m.from && m.to && m.from !== m.to)
  if (!moves.length || !input.taskId || !input.tenantId || !db) return
  try {
    const who = await names(db, uniqueIds(moves.flatMap((m) => [m.from, m.to])))
    const { data: existing } = await db.from('task_viewers').select('principal_id').eq('task_id', input.taskId).eq('principal_type', 'user').in('principal_id', moves.map((m) => m.from))
    const hasViewer = new Set(((existing ?? []) as any[]).map((r) => String(r.principal_id)))
    for (const move of moves) {
      let viewerAdded = false
      if (!hasViewer.has(move.from)) {
        const { error } = await db.from('task_viewers').insert({
          tenant_id: input.tenantId, task_id: input.taskId, principal_type: 'user', principal_id: move.from,
          invited_by: input.actorId ?? null, include_subtasks: true, note: `Delegated to ${who.get(move.to) ?? 'a colleague'} (out of office / delegation)`,
        })
        viewerAdded = !error
        if (!error) hasViewer.add(move.from)
      }
      const { error: logError } = await db.from('task_delegation_log').insert({
        tenant_id: input.tenantId, task_id: input.taskId, delegation_id: move.delegation_id, from_user: move.from, to_user: move.to,
        chain: move.chain, kind: input.kind ?? 'routed', status: 'active', viewer_added: viewerAdded, actor_id: input.actorId ?? null,
      })
      if (logError && !isMissingDelegationSchema(logError)) console.warn('[delegation] log write failed:', logError.message)
      await writeLifecycleEvent({
        supabase: db as SupabaseClient, tenantId: input.tenantId, taskId: input.taskId, eventType: 'delegated', actorId: input.actorId ?? null,
        metadata: {
          from: move.from, to: move.to, from_name: who.get(move.from) ?? null, to_name: who.get(move.to) ?? null,
          delegation_id: move.delegation_id, chain: move.chain, reason: input.kind === 'moved' ? 'delegation_started' : 'routed',
          message: `delegated from ${who.get(move.from) ?? 'someone'} to ${who.get(move.to) ?? 'someone'}`,
        },
      })
    }
    if (!input.quiet) {
      const title = String(input.title ?? 'a task')
      const notes = moves.map((m) => ({
        user_id: m.from, tenant_id: input.tenantId, type: 'task_assigned', task_id: input.taskId,
        title: `Delegated to ${who.get(m.to) ?? 'your delegate'}: ${title}`.slice(0, 500),
        body: `A task for you went to ${who.get(m.to) ?? 'your delegate'} under your out of office / delegation. You can still view it.`,
      }))
      await db.from('notifications').insert(notes)
    }
  } catch (error) {
    console.warn('[delegation] recording the move failed:', error instanceof Error ? error.message : error)
  }
}

/** The delegated-to title prefix for the delegate's own notification ("Delegated to you (for A): …"). */
export async function delegatedTitle(db: any, move: DelegationMove | null | undefined, title: string): Promise<string> {
  if (!move) return title
  const who = await names(db, [move.from])
  return `Delegated to you (for ${who.get(move.from) ?? 'a colleague'}): ${title}`.slice(0, 500)
}
