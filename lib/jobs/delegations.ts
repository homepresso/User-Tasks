/**
 * Out of office / delegation (F4) — the background part (job
 * 'process-delegations', every 5 minutes; also run inline for one person when
 * they or their manager / an admin change their out of office or
 * delegations).
 *
 *  - START: a person's delegation became active (out of office turned on or
 *    its window began) → their open, individually assigned tasks that the
 *    resolver now sends on (same rules, order, chains and safeguards as a new
 *    assignment: lib/tasks/delegation-server routeWithSnapshot) move to the
 *    delegate when the delegation has include_existing. activated_at marks
 *    it done.
 *  - END: a delegation stopped applying (out of office off, window over,
 *    disabled) → the tasks it moved that are still open, still with the
 *    delegate and untouched since (not started, not accepted, no response by
 *    the delegate) go back when return_on_end; the rest stay ('kept') and the
 *    original is told. Deleted delegations' moves are returned the same way.
 *  - Each move: the task row (queue decision for the new person), the log,
 *    the original's read-only invite (removed when it comes back), a
 *    'delegated' timeline event; one summary notification (+ email) per
 *    person per run instead of one per task.
 *
 * Batched: at most MAX_MOVES_PER_RUN moves per run; activated_at is only set
 * once a person's open tasks are all handled, so the next run continues.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClient } from '@/lib/cron-auth'
import { writeLifecycleEvent } from '@/lib/lifecycle-events'
import { keysetPages } from './keyset-pages'
import { acceptanceForAssignee } from '@/lib/tasks/queue-rules-server'
import { QUEUE_TASK_COLUMNS, queueFactsFromTask } from '@/lib/tasks/queue-rules'
import { delegationActive, isOutOfOffice, type DelegationRow } from '@/lib/tasks/delegation'
import {
  blockedFromTask, DELEGATION_COLUMNS, isMissingDelegationSchema, loadDelegationSnapshot, recordDelegatedAssignments,
  routeWithSnapshot, type DelegationMove,
} from '@/lib/tasks/delegation-server'

/* eslint-disable @typescript-eslint/no-explicit-any -- service-role rows */

export const MAX_MOVES_PER_RUN = 500
export const INLINE_MOVE_CAP = 200
const OPEN_TASK_COLUMNS = `id, tenant_id, title, status, assignee_id, assignment_mode, assignment_type, allow_delegate, workflow_run_id, started_at, accepted_at, acceptance_status, deleted_at, ${QUEUE_TASK_COLUMNS}`

export interface PersonSyncResult {
  moved: number
  returned: number
  kept: number
  /** More work left (the cap was reached). */
  more: boolean
}

interface Budget { left: number; deadline: number }

const nowIso = () => new Date().toISOString()

async function displayNames(db: any, ids: string[]): Promise<Map<string, { name: string; email: string | null }>> {
  const out = new Map<string, { name: string; email: string | null }>()
  if (!ids.length) return out
  const { data } = await db.from('users').select('id, display_name, email').in('id', ids)
  for (const r of (data ?? []) as any[]) out.set(String(r.id), { name: String(r.display_name || r.email || 'Someone'), email: r.email ?? null })
  return out
}

/** One bell notification (and an email) per person. Never throws. */
export async function notifyPeople(db: any, tenantId: string, notes: Array<{ user_id: string; title: string; body: string; email?: boolean }>): Promise<void> {
  const list = notes.filter((n) => n.user_id)
  if (!list.length) return
  try {
    await db.from('notifications').insert(list.map((n) => ({ user_id: n.user_id, tenant_id: tenantId, type: 'delegation', title: n.title.slice(0, 500), body: n.body.slice(0, 2000) })))
    const emailTo = list.filter((n) => n.email !== false)
    if (!emailTo.length) return
    const people = await displayNames(db, [...new Set(emailTo.map((n) => n.user_id))])
    const [{ sendEmail }, { appUrlOrLocalhost }] = await Promise.all([import('@/lib/email'), import('@/lib/config/bootstrap')])
    const link = `${appUrlOrLocalhost().replace(/\/$/, '')}/settings/out-of-office`
    const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string)
    for (const n of emailTo) {
      const to = people.get(n.user_id)?.email
      if (!to) continue
      await sendEmail({ to, subject: n.title.slice(0, 200), body: `<p>${esc(n.body)}</p><p><a href="${esc(link)}">Out of office and delegations</a></p>` }).catch(() => undefined)
    }
  } catch (error) {
    console.warn('[delegations] notify failed:', error instanceof Error ? error.message : error)
  }
}

/** The run's starter of each task (one read). */
async function startersOf(db: any, tasks: any[]): Promise<Map<string, string>> {
  const runIds = [...new Set(tasks.map((t) => t.workflow_run_id).filter(Boolean).map(String))]
  const out = new Map<string, string>()
  for (let i = 0; i < runIds.length; i += 200) {
    const { data } = await db.from('workflow_runs').select('id, started_by').in('id', runIds.slice(i, i + 200))
    for (const r of (data ?? []) as any[]) if (r.started_by) out.set(String(r.id), String(r.started_by))
  }
  return out
}

/** Give one open task to the delegate (only while it is still the original's). */
async function moveTask(db: any, task: any, move: DelegationMove): Promise<boolean> {
  const facts = queueFactsFromTask(task, { assignedBy: null, origins: ['reassign'] })
  const acceptance = await acceptanceForAssignee(db, move.to, facts, undefined, { tenantId: String(task.tenant_id) })
  const { data, error } = await db.from('tasks').update({ assignee_id: move.to, acceptance_status: acceptance, accepted_at: acceptance === 'accepted' ? nowIso() : null })
    .eq('id', task.id).eq('tenant_id', task.tenant_id).eq('assignee_id', move.from).not('status', 'in', '(completed,cancelled)').select('id')
  if (error || !data?.length) return false
  await recordDelegatedAssignments(db, { tenantId: String(task.tenant_id), taskId: String(task.id), title: task.title, moves: [move], actorId: null, kind: 'moved', quiet: true })
  return true
}

/**
 * START for one person: move their open, individually assigned tasks that
 * their active delegations (with include_existing) now send on.
 */
async function startFor(db: any, tenantId: string, userId: string, active: DelegationRow[], budget: Budget): Promise<{ moved: number; more: boolean; byDelegate: Map<string, number> }> {
  const byDelegate = new Map<string, number>()
  const moving = active.filter((d) => d.include_existing !== false && !d.activated_at)
  if (!moving.length) return { moved: 0, more: false, byDelegate }
  const snapshot = await loadDelegationSnapshot(db, { tenantId, userIds: [userId] })
  if (!snapshot) return { moved: 0, more: false, byDelegate }
  // Only the rules that are starting (and allow moving existing tasks) take open tasks.
  const allowed = new Set(moving.map((d) => d.id))
  let moved = 0
  let after: string | null = null
  for (;;) {
    if (budget.left <= 0 || Date.now() > budget.deadline) return { moved, more: true, byDelegate }
    let query = db.from('tasks').select(OPEN_TASK_COLUMNS).eq('tenant_id', tenantId).eq('assignee_id', userId).is('deleted_at', null)
      .not('status', 'in', '(completed,cancelled)')
    if (after) query = query.gt('id', after)
    const { data, error } = await query.order('id', { ascending: true }).limit(Math.min(200, budget.left))
    if (error) throw new Error(error.message)
    const tasks = (data ?? []) as any[]
    if (!tasks.length) break
    after = String(tasks[tasks.length - 1].id)
    const starters = await startersOf(db, tasks)
    for (const task of tasks) {
      if (task.assignment_mode === 'collaborative' || task.assignment_mode === 'team') continue
      const routed = routeWithSnapshot(snapshot, {
        userIds: [userId], facts: queueFactsFromTask(task, { assignedBy: null, origins: ['reassign'] }),
        allowDelegate: task.allow_delegate !== false,
        blockedIds: blockedFromTask(task, [task.workflow_run_id ? starters.get(String(task.workflow_run_id)) ?? null : null]),
      })
      const move = routed.moves[0]
      if (!move || !allowed.has(move.delegation_id)) continue
      if (await moveTask(db, task, move)) {
        moved++
        budget.left--
        byDelegate.set(move.to, (byDelegate.get(move.to) ?? 0) + 1)
      }
      if (budget.left <= 0) return { moved, more: true, byDelegate }
    }
    if (tasks.length < 200) break
  }
  return { moved, more: false, byDelegate }
}

/** Whether the delegate has touched the task since the move (started, accepted, responded). */
async function touchedSince(db: any, task: any, log: any): Promise<boolean> {
  const since = Date.parse(log.created_at)
  const after = (v: string | null | undefined) => Boolean(v) && Date.parse(String(v)) > since
  if (task.status !== 'todo') return true
  if (after(task.started_at)) return true
  if (after(task.accepted_at) && task.acceptance_status === 'accepted') {
    // An automatic accept (their queue rules) happens at the move itself: within a minute counts as untouched.
    if (Date.parse(String(task.accepted_at)) - since > 60_000) return true
  }
  const { data } = await db.from('task_responses').select('id').eq('task_id', task.id).eq('user_id', log.to_user).gte('responded_at', log.created_at).limit(1)
  return Boolean(data?.length)
}

/** Return one moved task (or mark it kept / closed). */
async function settleLog(db: any, log: any, returnIt: boolean): Promise<'returned' | 'kept' | 'closed'> {
  const { data: task } = await db.from('tasks').select(OPEN_TASK_COLUMNS).eq('id', log.task_id).maybeSingle()
  const settle = async (status: 'returned' | 'kept' | 'closed') => {
    await db.from('task_delegation_log').update({ status, settled_at: nowIso() }).eq('id', log.id).eq('status', 'active')
    return status
  }
  if (!task || task.deleted_at || task.status === 'completed' || task.status === 'cancelled') return settle('closed')
  if (String(task.assignee_id) !== String(log.to_user)) return settle('closed')
  if (!returnIt || (await touchedSince(db, task, log))) return settle('kept')
  const facts = queueFactsFromTask(task, { assignedBy: null, origins: ['reassign'] })
  const acceptance = await acceptanceForAssignee(db, log.from_user, facts, undefined, { tenantId: String(task.tenant_id) })
  const { data: updated } = await db.from('tasks').update({ assignee_id: log.from_user, acceptance_status: acceptance, accepted_at: acceptance === 'accepted' ? nowIso() : null })
    .eq('id', task.id).eq('assignee_id', log.to_user).not('status', 'in', '(completed,cancelled)').select('id')
  if (!updated?.length) return settle('kept')
  if (log.viewer_added) {
    await db.from('task_viewers').delete().eq('task_id', task.id).eq('principal_type', 'user').eq('principal_id', log.from_user)
  }
  await writeLifecycleEvent({
    supabase: db as SupabaseClient, tenantId: String(task.tenant_id), taskId: String(task.id), eventType: 'delegated', actorId: null,
    metadata: { from: log.to_user, to: log.from_user, delegation_id: log.delegation_id ?? null, reason: 'delegation_ended', returned: true, message: 'returned to the original assignee (the delegation ended)' },
  })
  return settle('returned')
}

/** END for some log rows: return the untouched, keep the rest. */
async function endLogs(db: any, logs: any[], returnIt: (log: any) => boolean, budget: Budget, tally: Map<string, { returned: number; kept: number; delegate: string }>): Promise<boolean> {
  for (const log of logs) {
    if (budget.left <= 0 || Date.now() > budget.deadline) return true
    const outcome = await settleLog(db, log, returnIt(log))
    budget.left--
    if (outcome === 'closed') continue
    const key = `${log.from_user}`
    const t = tally.get(key) ?? { returned: 0, kept: 0, delegate: String(log.to_user) }
    if (outcome === 'returned') t.returned++
    else t.kept++
    tally.set(key, t)
  }
  return false
}

async function activeLogs(db: any, filter: (q: any) => any, limit: number): Promise<any[]> {
  const { data, error } = await filter(db.from('task_delegation_log').select('id, tenant_id, task_id, delegation_id, from_user, to_user, viewer_added, created_at').eq('status', 'active'))
    .order('created_at', { ascending: true }).limit(limit)
  if (error) throw new Error(error.message)
  return (data ?? []) as any[]
}

/**
 * Bring one person's delegations up to date: start the ones that became
 * active, end the ones that stopped. Used by the job and inline by the
 * services (capped).
 */
export async function syncDelegationsForPerson(db: any, tenantId: string, userId: string, options: { cap?: number; deadline?: number; now?: Date; notify?: boolean } = {}): Promise<PersonSyncResult> {
  const budget: Budget = { left: options.cap ?? INLINE_MOVE_CAP, deadline: options.deadline ?? Date.now() + 20_000 }
  const now = options.now ?? new Date()
  const { data: rowsData, error } = await db.from('task_delegations').select(DELEGATION_COLUMNS).eq('tenant_id', tenantId).eq('delegator_id', userId)
  if (error) throw error
  const rows = ((rowsData ?? []) as any[]).map((r) => ({ ...r, conditions: Array.isArray(r.conditions) ? r.conditions : [] })) as DelegationRow[]
  const { data: ooo } = await db.from('out_of_office').select('enabled, starts_at, ends_at').eq('tenant_id', tenantId).eq('user_id', userId).maybeSingle()
  const away = isOutOfOffice(ooo, now)
  const active = rows.filter((d) => delegationActive(d, away, now))
  const ending = rows.filter((d) => d.activated_at && !delegationActive(d, away, now))

  // END first: tasks going back before new rules take them.
  const tally = new Map<string, { returned: number; kept: number; delegate: string }>()
  let more = false
  for (const d of ending) {
    const logs = await activeLogs(db, (q) => q.eq('delegation_id', d.id), Math.max(1, budget.left))
    const cut = await endLogs(db, logs, () => d.return_on_end !== false, budget, tally)
    if (cut) { more = true; continue }
    const remaining = await activeLogs(db, (q) => q.eq('delegation_id', d.id), 1)
    if (remaining.length) { more = true; continue }
    await db.from('task_delegations').update({ activated_at: null, ended_at: now.toISOString() }).eq('id', d.id)
  }

  const started = await startFor(db, tenantId, userId, active, budget)
  if (!started.more) {
    const newly = active.filter((d) => !d.activated_at).map((d) => d.id)
    if (newly.length) await db.from('task_delegations').update({ activated_at: now.toISOString(), ended_at: null }).in('id', newly)
  }
  more ||= started.more

  if (options.notify !== false) {
    const people = await displayNames(db, [userId, ...started.byDelegate.keys(), ...[...tally.values()].map((t) => t.delegate)])
    const name = (id: string) => people.get(id)?.name ?? 'someone'
    const notes: Array<{ user_id: string; title: string; body: string }> = []
    for (const [to, n] of started.byDelegate) {
      notes.push({ user_id: userId, title: `${n} task${n === 1 ? '' : 's'} moved to ${name(to)}`, body: `Your out of office / delegation is on: ${n} open task${n === 1 ? '' : 's'} moved to ${name(to)}. You can still view ${n === 1 ? 'it' : 'them'}.` })
      notes.push({ user_id: to, title: `${n} task${n === 1 ? '' : 's'} delegated to you by ${name(userId)}`, body: `${name(userId)} is away or has delegated their tasks: ${n} open task${n === 1 ? ' is' : 's are'} now yours.` })
    }
    for (const t of tally.values()) {
      if (t.returned) notes.push({ user_id: userId, title: `${t.returned} task${t.returned === 1 ? '' : 's'} returned to you`, body: `Your delegation to ${name(t.delegate)} ended: ${t.returned} untouched task${t.returned === 1 ? '' : 's'} came back to you.` })
      if (t.kept) notes.push({ user_id: userId, title: `${t.kept} task${t.kept === 1 ? '' : 's'} stayed with ${name(t.delegate)}`, body: `Your delegation to ${name(t.delegate)} ended: ${t.kept} task${t.kept === 1 ? '' : 's'} they had already started (or that stay with them) did not come back.` })
    }
    await notifyPeople(db, tenantId, notes)
  }
  const returned = [...tally.values()].reduce((n, t) => n + t.returned, 0)
  const kept = [...tally.values()].reduce((n, t) => n + t.kept, 0)
  return { moved: started.moved, returned, kept, more }
}

/**
 * The delegation's moved tasks when it is deleted: return the untouched
 * (return_on_end) or keep them all. Capped; the job returns the rest of a
 * deleted delegation's moves (log rows whose delegation_id became null).
 */
export async function endDelegationNow(db: any, delegation: Pick<DelegationRow, 'id' | 'return_on_end'>, options: { cap?: number } = {}): Promise<{ returned: number; kept: number }> {
  const budget: Budget = { left: options.cap ?? INLINE_MOVE_CAP, deadline: Date.now() + 20_000 }
  const tally = new Map<string, { returned: number; kept: number; delegate: string }>()
  const logs = await activeLogs(db, (q) => q.eq('delegation_id', delegation.id), budget.left)
  await endLogs(db, logs, () => delegation.return_on_end !== false, budget, tally)
  if (delegation.return_on_end === false) {
    // Nothing comes back: settle the rest without reading each task.
    await db.from('task_delegation_log').update({ status: 'kept', settled_at: nowIso() }).eq('delegation_id', delegation.id).eq('status', 'active')
  }
  return { returned: [...tally.values()].reduce((n, t) => n + t.returned, 0), kept: [...tally.values()].reduce((n, t) => n + t.kept, 0) }
}

export const DELEGATE_REMOVED_REASON = 'The delegate was deactivated or removed from the workspace'

/**
 * The delegates left the workspace (deactivated or removed): switch off every
 * enabled delegation naming them (enabled=false, disabled_reason), give the
 * untouched tasks it moved back to the delegator (return_on_end) and tell the
 * delegator (bell + email), audited. Called where members are deactivated
 * (lib/directory-sync revokeDirectoryAccess: Team page, SCIM, directory sync)
 * and by the job as a safety net. Never throws; returns how many were switched off.
 */
export async function disableDelegationsToRemovedDelegates(db: any, tenantId: string, delegateIds: readonly string[], reason = DELEGATE_REMOVED_REASON): Promise<number> {
  const ids = [...new Set(delegateIds.filter(Boolean).map(String))]
  if (!ids.length || !tenantId || !db) return 0
  try {
    const rows: DelegationRow[] = []
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await db.from('task_delegations').select(DELEGATION_COLUMNS).eq('tenant_id', tenantId).eq('enabled', true).in('delegate_id', ids.slice(i, i + 200))
      if (error) throw error
      rows.push(...((data ?? []) as any[]).map((r) => ({ ...r, conditions: Array.isArray(r.conditions) ? r.conditions : [] })))
    }
    if (!rows.length) return 0
    const now = nowIso()
    const names = await displayNames(db, [...new Set(rows.flatMap((d) => [d.delegator_id, d.delegate_id]))])
    const { writeAudit } = await import('@/lib/audit-log')
    let disabled = 0
    for (const d of rows) {
      const { data: updated } = await db.from('task_delegations').update({ enabled: false, disabled_reason: reason.slice(0, 500), disabled_at: now })
        .eq('id', d.id).eq('enabled', true).select('id')
      if (!updated?.length) continue
      disabled++
      if (d.activated_at) {
        await endDelegationNow(db, d)
        await db.from('task_delegations').update({ activated_at: null, ended_at: now }).eq('id', d.id)
      }
      await writeAudit({
        supabase: db, tenantId, actorId: null, objectType: 'delegation', objectId: d.id, action: 'toggle',
        summary: `Switched off a delegation of ${names.get(d.delegator_id)?.name ?? 'someone'}: ${reason}`,
        metadata: { delegator_id: d.delegator_id, delegate_id: d.delegate_id, reason, automatic: true },
      })
    }
    const byDelegator = new Map<string, Set<string>>()
    for (const d of rows) byDelegator.set(d.delegator_id, new Set([...(byDelegator.get(d.delegator_id) ?? []), d.delegate_id]))
    await notifyPeople(db, tenantId, [...byDelegator].map(([delegator, delegates]) => {
      const who = [...delegates].map((id) => names.get(id)?.name ?? 'your delegate').join(', ')
      return {
        user_id: delegator,
        title: `Your delegation to ${who} was switched off`,
        body: `${who} is no longer an active member of the workspace, so tasks no longer go to them. Untouched tasks they had came back to you. Choose another delegate under Out of office.`,
      }
    }))
    return disabled
  } catch (error) {
    if (!isMissingDelegationSchema(error)) console.warn('[delegations] switching off delegations to removed delegates failed:', error instanceof Error ? error.message : error)
    return 0
  }
}

/** Safety net: delegates who are no longer active members (deactivated, removed, or a path that skipped the hook). */
async function inactiveDelegates(db: any, tenantId: string, delegateIds: string[]): Promise<string[]> {
  const out: string[] = []
  for (let i = 0; i < delegateIds.length; i += 200) {
    const part = delegateIds.slice(i, i + 200)
    const [{ data: memberships }, { data: homes }] = await Promise.all([
      db.from('user_memberships').select('user_id, is_active').eq('tenant_id', tenantId).in('user_id', part),
      db.from('users').select('id').eq('tenant_id', tenantId).in('id', part),
    ])
    const membership = new Map(((memberships ?? []) as any[]).map((r) => [String(r.user_id), r.is_active !== false]))
    const home = new Set(((homes ?? []) as any[]).map((r) => String(r.id)))
    for (const id of part) {
      const active = membership.has(id) ? membership.get(id) : home.has(id)
      if (!active) out.push(id)
    }
  }
  return out
}

/** The job: every person whose delegations may need starting or ending, and deleted delegations' moves. */
export async function processDelegations(options: { supabase?: SupabaseClient; deadline?: number; now?: Date } = {}): Promise<{ people: number; moved: number; returned: number; kept: number; more: boolean; switched_off: number; unavailable?: boolean }> {
  const db = (options.supabase ?? createServiceClient()) as any
  const now = options.now ?? new Date()
  const deadline = options.deadline ?? Date.now() + 25_000
  const out = { people: 0, moved: 0, returned: 0, kept: 0, more: false, switched_off: 0 }
  let budgetLeft = MAX_MOVES_PER_RUN
  try {
    // Who to look at: people with an enabled delegation, or one still marked active.
    const people = new Map<string, { tenantId: string; userId: string; rows: DelegationRow[] }>()
    for await (const page of keysetPages<any>(() => db.from('task_delegations').select(DELEGATION_COLUMNS).or('enabled.eq.true,activated_at.not.is.null'), 1000)) {
      for (const r of page) {
        const key = `${r.tenant_id}:${r.delegator_id}`
        const entry = people.get(key) ?? { tenantId: String(r.tenant_id), userId: String(r.delegator_id), rows: [] }
        entry.rows.push({ ...r, conditions: Array.isArray(r.conditions) ? r.conditions : [] })
        people.set(key, entry)
      }
    }
    // Safety net: switch off delegations whose delegate left the workspace.
    const delegatesByTenant = new Map<string, Set<string>>()
    for (const p of people.values()) for (const d of p.rows) if (d.enabled) delegatesByTenant.set(p.tenantId, new Set([...(delegatesByTenant.get(p.tenantId) ?? []), d.delegate_id]))
    for (const [tenantId, ids] of delegatesByTenant) {
      const gone = await inactiveDelegates(db, tenantId, [...ids])
      if (!gone.length) continue
      out.switched_off += await disableDelegationsToRemovedDelegates(db, tenantId, gone)
      const goneSet = new Set(gone)
      for (const p of people.values()) {
        if (p.tenantId !== tenantId) continue
        p.rows = p.rows.map((d) => (goneSet.has(d.delegate_id) && d.enabled ? { ...d, enabled: false, activated_at: null } : d))
      }
    }
    // Out of office for everyone with an out-of-office rule (one read per workspace).
    const byTenant = new Map<string, string[]>()
    for (const p of people.values()) if (p.rows.some((d) => d.applies === 'out_of_office')) byTenant.set(p.tenantId, [...(byTenant.get(p.tenantId) ?? []), p.userId])
    const awayRows = new Map<string, any>()
    for (const [tenantId, ids] of byTenant) {
      for (let i = 0; i < ids.length; i += 200) {
        const { data } = await db.from('out_of_office').select('tenant_id, user_id, enabled, starts_at, ends_at').eq('tenant_id', tenantId).in('user_id', ids.slice(i, i + 200))
        for (const r of (data ?? []) as any[]) awayRows.set(`${r.tenant_id}:${r.user_id}`, r)
      }
    }
    for (const [key, p] of people) {
      if (Date.now() > deadline || budgetLeft <= 0) { out.more = true; break }
      const away = isOutOfOffice(awayRows.get(key), now)
      const due = p.rows.some((d) => {
        const on = delegationActive(d, away, now)
        return (on && !d.activated_at) || (!on && Boolean(d.activated_at))
      })
      if (!due) continue
      const result = await syncDelegationsForPerson(db, p.tenantId, p.userId, { cap: budgetLeft, deadline, now })
      out.people++
      out.moved += result.moved; out.returned += result.returned; out.kept += result.kept
      budgetLeft -= result.moved + result.returned + result.kept
      out.more ||= result.more
    }
    // Moves of deleted delegations: return the untouched.
    if (budgetLeft > 0 && Date.now() < deadline) {
      const orphans = await activeLogs(db, (q) => q.is('delegation_id', null), Math.min(budgetLeft, 200))
      const tally = new Map<string, { returned: number; kept: number; delegate: string }>()
      out.more ||= await endLogs(db, orphans, () => true, { left: budgetLeft, deadline }, tally)
      for (const t of tally.values()) { out.returned += t.returned; out.kept += t.kept }
    }
    return out
  } catch (error) {
    if (isMissingDelegationSchema(error)) return { ...out, unavailable: true }
    throw error
  }
}
