/**
 * Out of office, task delegations and routing rules (F4): who may change
 * what, validation, audit and notifications. Routing itself is
 * lib/tasks/delegation-server.ts (every assignment path); moving existing
 * tasks when a delegation starts / returning them when it ends is
 * lib/jobs/delegations.ts (run inline here after a change, capped, and by the
 * 5-minute job).
 *
 * Who may change a person's out of office and delegations:
 *  - the person themselves (any member with tasks.view_own);
 *  - anyone above them in the reporting lines (user_memberships.manager_user_id);
 *  - tasks.manage_delegations (Owner and Admin by default), for anyone.
 * A change made for someone else is audited with the basis and the person is
 * notified (bell + email). The delegate must be an active member of the
 * workspace who can complete tasks, and not the person themselves.
 *
 * Until migration 20270208100000 is applied, reads answer as "not out of
 * office, no delegations" with migration_pending, and writes answer 503.
 */

import { loadReportingIndex, isInManagerChain } from '@/lib/reporting-lines'
import {
  delegationActive, delegationInputSchema, firstIssue, isOutOfOffice, MAX_DELEGATIONS_PER_PERSON, outOfOfficeInputSchema,
  orderDelegations, type DelegationRow, type OutOfOfficeRow,
} from '@/lib/tasks/delegation'
import { DELEGATION_COLUMNS, isMissingDelegationSchema } from '@/lib/tasks/delegation-server'
import { endDelegationNow, INLINE_MOVE_CAP, notifyPeople, syncDelegationsForPerson } from '@/lib/jobs/delegations'
import { hasPerm, requireAny, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { memberPermissions } from './object-access'
import { audit, dbError, serviceRoleClient } from './_shared'

/* eslint-disable @typescript-eslint/no-explicit-any -- the delegation tables are not in the generated types yet */

export const DELEGATIONS_MIGRATION = '20270208100000_out_of_office_delegations'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ManageBasis = 'self' | 'manager' | 'admin'

export interface PersonRef { id: string; display_name: string | null; email: string | null }

export type DelegationStatus = 'active' | 'scheduled' | 'waiting_for_out_of_office' | 'ended' | 'disabled'

export interface DelegationView extends DelegationRow {
  delegator: PersonRef
  delegate: PersonRef
  status: DelegationStatus
  /** Applies right now. */
  active: boolean
  /** Open tasks it moved that are still with the delegate. */
  moved_open: number
}

export interface OutOfOfficeView {
  user: PersonRef
  enabled: boolean
  /** Out of office right now (enabled and inside its window). */
  active: boolean
  starts_at: string | null
  ends_at: string | null
  message: string | null
  set_by: PersonRef | null
  updated_at: string | null
  /** The main delegate (out of office, every task), if any. */
  delegate: PersonRef | null
  delegate_delegation_id: string | null
  /** Every delegation and routing rule of this person, in the order they are tried. */
  delegations: DelegationView[]
  /** Delegations naming this person as the delegate (tasks that come to them). */
  delegated_to_me: DelegationView[]
  /** How the caller may manage this person (null: they may only read their own). */
  basis: ManageBasis
  migration_pending?: boolean
}

function pending(): ServiceError {
  return new ServiceError('internal', `Out of office and delegations need migration ${DELEGATIONS_MIGRATION} (apply it first)`, { status: 503 })
}

function wrap(error: unknown): never {
  if (isMissingDelegationSchema(error)) throw pending()
  throw error instanceof ServiceError ? error : dbError(error as any)
}

async function people(db: AnySupabaseClient, ids: Array<string | null | undefined>): Promise<Map<string, PersonRef>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))]
  const out = new Map<string, PersonRef>()
  if (!unique.length) return out
  const { data } = await (db as any).from('users').select('id, display_name, email').in('id', unique)
  for (const r of (data ?? []) as any[]) out.set(String(r.id), { id: String(r.id), display_name: r.display_name ?? null, email: r.email ?? null })
  return out
}

const ref = (map: Map<string, PersonRef>, id: string | null | undefined): PersonRef => (id ? map.get(id) ?? { id, display_name: null, email: null } : { id: '', display_name: null, email: null })
const nameOf = (p: PersonRef | null | undefined) => p?.display_name || p?.email || 'someone'

/** Whether a person is a member of the workspace (active membership, or their home workspace without a row). */
async function memberState(db: AnySupabaseClient, tenantId: string, userId: string): Promise<'active' | 'inactive' | 'none'> {
  const [{ data: membership }, { data: home }] = await Promise.all([
    (db as any).from('user_memberships').select('is_active').eq('tenant_id', tenantId).eq('user_id', userId).maybeSingle(),
    (db as any).from('users').select('id').eq('id', userId).eq('tenant_id', tenantId).maybeSingle(),
  ])
  if (membership) return membership.is_active === false ? 'inactive' : 'active'
  return home ? 'active' : 'none'
}

/**
 * How the caller may manage `subjectId`'s out of office and delegations:
 * self, manager (reporting lines) or admin (tasks.manage_delegations).
 */
export async function manageBasis(ctx: ServiceContext, db: AnySupabaseClient, subjectId: string): Promise<ManageBasis> {
  requireAny(ctx, ['tasks.view_own', 'tasks.view_all'])
  if (!UUID.test(subjectId)) throw ServiceError.validation('user_id must be a user id')
  if (ctx.actorId && subjectId === ctx.actorId) return 'self'
  if ((await memberState(db, ctx.tenantId, subjectId)) === 'none') throw ServiceError.notFound('That person is not a member of this workspace')
  if (hasPerm(ctx, 'tasks.manage_delegations')) return 'admin'
  if (ctx.actorId) {
    const index = await loadReportingIndex(db, ctx.tenantId)
    if (isInManagerChain(index, ctx.actorId, subjectId)) return 'manager'
  }
  throw ServiceError.forbidden("Forbidden: you can manage out of office and delegations for yourself, the people below you in the reporting lines, or anyone with \"Manage others' delegations and out of office\"")
}

function subjectOf(ctx: ServiceContext, userId: string | null | undefined): string {
  const id = typeof userId === 'string' && userId.trim() ? userId.trim() : ctx.actorId
  if (!id) throw ServiceError.validation('user_id is required (this credential is not bound to a person)')
  return id
}

/** The delegate must be an active member who can complete tasks, and not the person themselves. */
async function requireEligibleDelegate(db: AnySupabaseClient, tenantId: string, delegatorId: string, delegateId: string): Promise<void> {
  if (!UUID.test(delegateId)) throw ServiceError.validation('delegate_id must be a user id')
  if (delegateId === delegatorId) throw ServiceError.validation('Choose someone else: a person cannot delegate to themselves')
  const state = await memberState(db, tenantId, delegateId)
  if (state !== 'active') throw ServiceError.validation('The delegate must be an active member of this workspace')
  const perms = await memberPermissions(db, tenantId, delegateId)
  if (perms && !perms.has('tasks.complete')) throw ServiceError.validation('The delegate cannot complete tasks (their role has no "Complete tasks")')
}

function statusOf(d: DelegationRow, awayNow: boolean, now: number): DelegationStatus {
  if (!d.enabled) return 'disabled'
  if (d.applies === 'out_of_office') return awayNow ? 'active' : 'waiting_for_out_of_office'
  if (d.ends_at && Date.parse(d.ends_at) <= now) return 'ended'
  if (d.starts_at && Date.parse(d.starts_at) > now) return 'scheduled'
  return 'active'
}

async function loadRows(db: AnySupabaseClient, tenantId: string, filter: (q: any) => any): Promise<DelegationRow[]> {
  const { data, error } = await filter((db as any).from('task_delegations').select(DELEGATION_COLUMNS).eq('tenant_id', tenantId))
  if (error) wrap(error)
  return ((data ?? []) as any[]).map((r) => ({ ...r, conditions: Array.isArray(r.conditions) ? r.conditions : [] }))
}

async function awaySet(db: AnySupabaseClient, tenantId: string, ids: string[]): Promise<Map<string, OutOfOfficeRow>> {
  const out = new Map<string, OutOfOfficeRow>()
  for (let i = 0; i < ids.length; i += 200) {
    const { data, error } = await (db as any).from('out_of_office').select('user_id, enabled, starts_at, ends_at, message, set_by, updated_at').eq('tenant_id', tenantId).in('user_id', ids.slice(i, i + 200))
    if (error) wrap(error)
    for (const r of (data ?? []) as any[]) out.set(String(r.user_id), r)
  }
  return out
}

async function movedOpenCounts(db: AnySupabaseClient, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (!ids.length) return out
  const { data } = await (db as any).from('task_delegation_log').select('delegation_id').eq('status', 'active').in('delegation_id', ids).limit(5000)
  for (const r of (data ?? []) as any[]) out.set(String(r.delegation_id), (out.get(String(r.delegation_id)) ?? 0) + 1)
  return out
}

async function views(db: AnySupabaseClient, tenantId: string, rows: DelegationRow[]): Promise<DelegationView[]> {
  const now = Date.now()
  const who = await people(db, rows.flatMap((d) => [d.delegator_id, d.delegate_id]))
  const away = await awaySet(db, tenantId, [...new Set(rows.map((d) => d.delegator_id))])
  const moved = await movedOpenCounts(db, rows.map((d) => d.id))
  return rows.map((d) => {
    const awayNow = isOutOfOffice(away.get(d.delegator_id), now)
    return {
      ...d, delegator: ref(who, d.delegator_id), delegate: ref(who, d.delegate_id),
      status: statusOf(d, awayNow, now), active: delegationActive(d, awayNow, now), moved_open: moved.get(d.id) ?? 0,
    }
  })
}

/** A person's out of office and delegations (yourself by default). */
export async function getOutOfOffice(ctx: ServiceContext, input: { user_id?: string | null } = {}): Promise<OutOfOfficeView> {
  const db = await serviceRoleClient(ctx)
  const subject = subjectOf(ctx, input.user_id)
  const basis = await manageBasis(ctx, db, subject)
  const who = await people(db, [subject])
  try {
    const { data: row, error } = await (db as any).from('out_of_office').select('user_id, enabled, starts_at, ends_at, message, set_by, updated_at').eq('tenant_id', ctx.tenantId).eq('user_id', subject).maybeSingle()
    if (error) throw error
    const own = orderDelegations(await loadRows(db, ctx.tenantId, (q) => q.eq('delegator_id', subject)))
    const incoming = await loadRows(db, ctx.tenantId, (q) => q.eq('delegate_id', subject).eq('enabled', true))
    const [ownViews, incomingViews] = await Promise.all([views(db, ctx.tenantId, own), views(db, ctx.tenantId, incoming)])
    const main = ownViews.find((d) => d.applies === 'out_of_office' && !d.conditions.length) ?? null
    const setBy = row?.set_by ? (await people(db, [row.set_by])).get(row.set_by) ?? null : null
    return {
      user: ref(who, subject), enabled: Boolean(row?.enabled), active: isOutOfOffice(row), starts_at: row?.starts_at ?? null, ends_at: row?.ends_at ?? null,
      message: row?.message ?? null, set_by: setBy, updated_at: row?.updated_at ?? null,
      // A switched-off main delegate (they left the workspace) gets no tasks: shown on the page with its reason, not as the delegate.
      delegate: main?.enabled ? main.delegate : null, delegate_delegation_id: main?.id ?? null,
      delegations: ownViews, delegated_to_me: incomingViews.filter((d) => d.active || d.status === 'scheduled' || d.status === 'waiting_for_out_of_office'), basis,
    }
  } catch (error) {
    if (!isMissingDelegationSchema(error)) throw error instanceof ServiceError ? error : dbError(error as any)
    return {
      user: ref(who, subject), enabled: false, active: false, starts_at: null, ends_at: null, message: null, set_by: null, updated_at: null,
      delegate: null, delegate_delegation_id: null, delegations: [], delegated_to_me: [], basis, migration_pending: true,
    }
  }
}

async function tellSubject(ctx: ServiceContext, db: AnySupabaseClient, subject: string, basis: ManageBasis, what: string): Promise<void> {
  if (basis === 'self') return
  const actor = (await people(db, [ctx.actorId])).get(ctx.actorId ?? '')
  await notifyPeople(db, ctx.tenantId, [{ user_id: subject, title: `${nameOf(actor)} changed your out of office / delegations`, body: `${nameOf(actor)} (${basis === 'manager' ? 'your manager' : 'an administrator'}) ${what}.` }])
}

async function tellDelegate(ctx: ServiceContext, db: AnySupabaseClient, d: Pick<DelegationRow, 'delegator_id' | 'delegate_id' | 'applies' | 'starts_at' | 'ends_at' | 'conditions'>): Promise<void> {
  const who = await people(db, [d.delegator_id])
  const from = nameOf(who.get(d.delegator_id))
  const when = d.applies === 'out_of_office'
    ? 'while they are out of office'
    : d.ends_at ? `until ${new Date(d.ends_at).toUTCString().slice(5, 16)}` : 'from now on (permanent)'
  await notifyPeople(db, ctx.tenantId, [{
    user_id: d.delegate_id,
    title: `${from} has delegated ${d.conditions.length ? 'some of their' : 'their'} tasks to you`,
    body: `${from}'s ${d.conditions.length ? 'matching ' : ''}tasks come to you ${when}. You can see this under Out of office.`,
  }])
}

async function syncInline(db: AnySupabaseClient, tenantId: string, userId: string): Promise<{ moved: number; returned: number; kept: number; more: boolean } | null> {
  try {
    return await syncDelegationsForPerson(db, tenantId, userId, { cap: INLINE_MOVE_CAP })
  } catch (error) {
    console.warn('[delegations] inline sync failed (the job retries):', error instanceof Error ? error.message : error)
    return null
  }
}

export interface SetOutOfOfficeInput {
  user_id?: string | null
  enabled: boolean
  starts_at?: string | null
  ends_at?: string | null
  message?: string | null
  /** The main delegate (every task while out of office); null removes it; absent leaves it. */
  delegate_id?: string | null
  /** With delegate_id: move the person's open tasks too (default true). */
  include_existing?: boolean
  /** With delegate_id: give back untouched tasks when out of office ends (default true). */
  return_on_end?: boolean
}

/** Turn out of office on / off and configure it (yourself by default). */
export async function setOutOfOffice(ctx: ServiceContext, input: SetOutOfOfficeInput): Promise<OutOfOfficeView & { sync: { moved: number; returned: number; kept: number; more: boolean } | null }> {
  const db = await serviceRoleClient(ctx)
  const subject = subjectOf(ctx, input.user_id)
  const basis = await manageBasis(ctx, db, subject)
  const parsed = outOfOfficeInputSchema.safeParse({ enabled: input.enabled, starts_at: input.starts_at ?? null, ends_at: input.ends_at ?? null, message: input.message ?? null })
  if (!parsed.success) throw ServiceError.validation(firstIssue(parsed.error))
  const value = parsed.data
  if (value.enabled && value.ends_at && Date.parse(value.ends_at) <= Date.now()) throw ServiceError.validation('The end is in the past')
  const message = value.message?.trim() ? value.message.trim() : null
  try {
    const { data: before } = await (db as any).from('out_of_office').select('enabled, starts_at, ends_at, message').eq('tenant_id', ctx.tenantId).eq('user_id', subject).maybeSingle()
    const { error } = await (db as any).from('out_of_office').upsert({
      tenant_id: ctx.tenantId, user_id: subject, enabled: value.enabled,
      starts_at: value.starts_at ?? null, ends_at: value.ends_at ?? null, message, set_by: ctx.actorId ?? null,
    }, { onConflict: 'tenant_id,user_id' })
    if (error) throw error

    // The main delegate: an out-of-office delegation for every task.
    let delegateChanged = false
    if (input.delegate_id !== undefined) {
      const rows = await loadRows(db, ctx.tenantId, (q) => q.eq('delegator_id', subject).eq('applies', 'out_of_office'))
      const main = rows.find((d) => !d.conditions.length) ?? null
      if (input.delegate_id === null) {
        if (main) {
          await endDelegationNow(db, main)
          const { error: delError } = await (db as any).from('task_delegations').delete().eq('id', main.id).eq('tenant_id', ctx.tenantId)
          if (delError) throw delError
          delegateChanged = true
        }
      } else {
        await requireEligibleDelegate(db, ctx.tenantId, subject, input.delegate_id)
        if (main && main.delegate_id === input.delegate_id) {
          const patch: Record<string, unknown> = {}
          if (input.include_existing !== undefined) patch.include_existing = input.include_existing
          if (input.return_on_end !== undefined) patch.return_on_end = input.return_on_end
          // Saved again with an eligible delegate: a switched-off main delegate comes back on.
          if (!main.enabled) Object.assign(patch, { enabled: true, disabled_reason: null, disabled_at: null })
          if (Object.keys(patch).length) await (db as any).from('task_delegations').update({ ...patch, updated_by: ctx.actorId ?? null }).eq('id', main.id)
        } else {
          if (main) {
            await endDelegationNow(db, main)
            await (db as any).from('task_delegations').delete().eq('id', main.id).eq('tenant_id', ctx.tenantId)
          }
          if (!main && rows.length + 1 > MAX_DELEGATIONS_PER_PERSON) throw ServiceError.validation(`At most ${MAX_DELEGATIONS_PER_PERSON} delegations per person`)
          const { error: insError } = await (db as any).from('task_delegations').insert({
            tenant_id: ctx.tenantId, delegator_id: subject, delegate_id: input.delegate_id, applies: 'out_of_office', match: 'all', conditions: [],
            position: 10_000, include_existing: input.include_existing !== false, return_on_end: input.return_on_end !== false,
            source: basis, created_by: ctx.actorId ?? null, updated_by: ctx.actorId ?? null,
          })
          if (insError) throw insError
          delegateChanged = true
          await tellDelegate(ctx, db, { delegator_id: subject, delegate_id: input.delegate_id, applies: 'out_of_office', starts_at: null, ends_at: null, conditions: [] })
        }
      }
    }

    const turnedOn = value.enabled && !before?.enabled
    const turnedOff = !value.enabled && Boolean(before?.enabled)
    await audit(ctx, {
      objectType: 'out_of_office', objectId: subject, action: turnedOn || turnedOff ? 'toggle' : 'update',
      summary: `${turnedOn ? 'Turned on' : turnedOff ? 'Turned off' : 'Changed'} out of office${basis === 'self' ? '' : ` for ${nameOf((await people(db, [subject])).get(subject))}`}`,
      diff: {
        ...(Boolean(before?.enabled) !== value.enabled ? { enabled: { before: Boolean(before?.enabled), after: value.enabled } } : {}),
        ...((before?.starts_at ?? null) !== (value.starts_at ?? null) ? { starts_at: { before: before?.starts_at ?? null, after: value.starts_at ?? null } } : {}),
        ...((before?.ends_at ?? null) !== (value.ends_at ?? null) ? { ends_at: { before: before?.ends_at ?? null, after: value.ends_at ?? null } } : {}),
      },
      metadata: { subject_id: subject, basis, ...(delegateChanged ? { delegate_id: input.delegate_id ?? null } : {}) },
    })
    await tellSubject(ctx, db, subject, basis, turnedOn ? 'turned on your out of office' : turnedOff ? 'turned off your out of office' : 'changed your out of office')
    const sync = await syncInline(db, ctx.tenantId, subject)
    return { ...(await getOutOfOffice(ctx, { user_id: subject })), sync }
  } catch (error) {
    wrap(error)
  }
}

/** Turn out of office off (keeps the dates, message and delegates for next time). */
export async function clearOutOfOffice(ctx: ServiceContext, input: { user_id?: string | null } = {}) {
  const current = await getOutOfOffice(ctx, input)
  if (current.migration_pending) throw pending()
  return setOutOfOffice(ctx, { user_id: current.user.id, enabled: false, starts_at: null, ends_at: null, message: current.message })
}

/* ── Delegations and routing rules ─────────────────────────────────── */

export interface ListDelegationsInput {
  delegator_id?: string | null
  delegate_id?: string | null
  /** true: only those applying now; false: only those not applying now. */
  active?: boolean | null
  limit?: number | null
}

/**
 * Delegations visible to the caller: their own (as delegator or delegate);
 * a manager also sees their reports'; tasks.manage_delegations sees all.
 */
export async function listDelegations(ctx: ServiceContext, input: ListDelegationsInput = {}): Promise<{ delegations: DelegationView[]; total: number }> {
  requireAny(ctx, ['tasks.view_own', 'tasks.view_all'])
  const db = await serviceRoleClient(ctx)
  const limit = Math.min(Math.max(Number(input.limit ?? 200) || 200, 1), 500)
  const admin = hasPerm(ctx, 'tasks.manage_delegations')
  let rows: DelegationRow[]
  try {
    if (input.delegator_id) {
      await manageBasis(ctx, db, input.delegator_id)
      rows = await loadRows(db, ctx.tenantId, (q) => {
        let query = q.eq('delegator_id', input.delegator_id)
        if (input.delegate_id) query = query.eq('delegate_id', input.delegate_id)
        return query.limit(limit)
      })
    } else if (admin) {
      rows = await loadRows(db, ctx.tenantId, (q) => (input.delegate_id ? q.eq('delegate_id', input.delegate_id) : q).order('created_at', { ascending: false }).limit(limit))
    } else {
      if (!ctx.actorId) throw ServiceError.validation('delegator_id is required (this credential is not bound to a person)')
      const index = await loadReportingIndex(db, ctx.tenantId)
      const mine = await loadRows(db, ctx.tenantId, (q) => q.or(`delegator_id.eq.${ctx.actorId},delegate_id.eq.${ctx.actorId}`).limit(limit))
      const reports = (await loadRows(db, ctx.tenantId, (q) => q.order('created_at', { ascending: false }).limit(2000)))
        .filter((d) => d.delegator_id !== ctx.actorId && isInManagerChain(index, ctx.actorId!, d.delegator_id))
      const byId = new Map([...mine, ...reports].map((d) => [d.id, d]))
      rows = [...byId.values()].filter((d) => !input.delegate_id || d.delegate_id === input.delegate_id).slice(0, limit)
    }
  } catch (error) {
    if (isMissingDelegationSchema(error)) return { delegations: [], total: 0 }
    throw error
  }
  let list = await views(db, ctx.tenantId, orderDelegations(rows))
  if (input.active === true) list = list.filter((d) => d.active)
  if (input.active === false) list = list.filter((d) => !d.active)
  return { delegations: list, total: list.length }
}

async function loadOne(ctx: ServiceContext, db: AnySupabaseClient, id: string): Promise<DelegationRow> {
  if (!UUID.test(String(id))) throw ServiceError.notFound('Delegation not found')
  const rows = await loadRows(db, ctx.tenantId, (q) => q.eq('id', id).limit(1))
  if (!rows[0]) throw ServiceError.notFound('Delegation not found')
  return rows[0]
}

/** One delegation (its delegator, delegate, a manager of the delegator, or an admin). */
export async function getDelegation(ctx: ServiceContext, id: string): Promise<DelegationView> {
  const db = await serviceRoleClient(ctx)
  try {
    const row = await loadOne(ctx, db, id)
    if (row.delegate_id !== ctx.actorId) await manageBasis(ctx, db, row.delegator_id)
    return (await views(db, ctx.tenantId, [row]))[0]
  } catch (error) { wrap(error) }
}

export type DelegationCreateInput = Record<string, unknown> & { delegator_id?: string | null }

function describeRule(d: Pick<DelegationRow, 'conditions' | 'applies'>): string {
  return `${d.conditions.length ? 'routing rule' : 'delegation'} (${d.applies === 'out_of_office' ? 'while out of office' : 'dates / permanent'})`
}

/** Create a delegation or routing rule (for yourself by default). */
export async function createDelegation(ctx: ServiceContext, input: DelegationCreateInput): Promise<DelegationView> {
  const db = await serviceRoleClient(ctx)
  const { delegator_id: rawDelegator, ...rest } = input
  const subject = subjectOf(ctx, rawDelegator as string | null | undefined)
  const basis = await manageBasis(ctx, db, subject)
  const parsed = delegationInputSchema.safeParse(rest)
  if (!parsed.success) throw ServiceError.validation(firstIssue(parsed.error))
  const value = parsed.data
  if (value.applies === 'window' && value.ends_at && Date.parse(value.ends_at) <= Date.now()) throw ServiceError.validation('The end is in the past')
  try {
    await requireEligibleDelegate(db, ctx.tenantId, subject, value.delegate_id)
    const existing = await loadRows(db, ctx.tenantId, (q) => q.eq('delegator_id', subject))
    if (existing.length + 1 > MAX_DELEGATIONS_PER_PERSON) throw ServiceError.validation(`At most ${MAX_DELEGATIONS_PER_PERSON} delegations per person`)
    const position = value.position ?? (existing.reduce((m, d) => Math.max(m, d.position ?? 0), 0) + 10)
    const { data, error } = await (db as any).from('task_delegations').insert({
      tenant_id: ctx.tenantId, delegator_id: subject, delegate_id: value.delegate_id, applies: value.applies,
      starts_at: value.applies === 'window' ? value.starts_at ?? null : null, ends_at: value.applies === 'window' ? value.ends_at ?? null : null,
      match: value.match, conditions: value.conditions, position, include_existing: value.include_existing, return_on_end: value.return_on_end,
      note: value.note?.trim() || null, enabled: value.enabled, source: basis, created_by: ctx.actorId ?? null, updated_by: ctx.actorId ?? null,
    }).select(DELEGATION_COLUMNS).single()
    if (error) throw error
    const row = { ...data, conditions: Array.isArray(data.conditions) ? data.conditions : [] } as DelegationRow
    const who = await people(db, [subject, row.delegate_id])
    await audit(ctx, {
      objectType: 'delegation', objectId: row.id, action: 'create',
      summary: `Created a ${describeRule(row)}: ${nameOf(who.get(subject))} → ${nameOf(who.get(row.delegate_id))}`,
      metadata: { delegator_id: subject, delegate_id: row.delegate_id, basis, applies: row.applies, conditions: row.conditions.length },
    })
    await tellDelegate(ctx, db, row)
    await tellSubject(ctx, db, subject, basis, `added a ${describeRule(row)} sending your tasks to ${nameOf(who.get(row.delegate_id))}`)
    await syncInline(db, ctx.tenantId, subject)
    return (await views(db, ctx.tenantId, [(await loadOne(ctx, db, row.id))]))[0]
  } catch (error) { wrap(error) }
}

/** Change a delegation (send only what changes). */
export async function updateDelegation(ctx: ServiceContext, id: string, input: Record<string, unknown>): Promise<DelegationView> {
  const db = await serviceRoleClient(ctx)
  try {
    const current = await loadOne(ctx, db, id)
    const basis = await manageBasis(ctx, db, current.delegator_id)
    const merged = {
      delegate_id: current.delegate_id, applies: current.applies, starts_at: current.starts_at, ends_at: current.ends_at, match: current.match,
      conditions: current.conditions, position: current.position, include_existing: current.include_existing !== false,
      return_on_end: current.return_on_end !== false, note: current.note ?? null, enabled: current.enabled,
      ...Object.fromEntries(Object.entries(input).filter(([k, v]) => v !== undefined && k !== 'delegator_id' && k !== 'id')),
    }
    const parsed = delegationInputSchema.safeParse(merged)
    if (!parsed.success) throw ServiceError.validation(firstIssue(parsed.error))
    const value = parsed.data
    // A new delegate, or switching back on one that was switched off (e.g. the delegate left): they must be eligible.
    if (value.delegate_id !== current.delegate_id || (value.enabled && !current.enabled)) await requireEligibleDelegate(db, ctx.tenantId, current.delegator_id, value.delegate_id)
    const material = value.delegate_id !== current.delegate_id || value.applies !== current.applies || value.match !== current.match
      || JSON.stringify(value.conditions) !== JSON.stringify(current.conditions) || value.enabled !== current.enabled
      || (value.starts_at ?? null) !== (current.starts_at ?? null) || (value.ends_at ?? null) !== (current.ends_at ?? null)
    // A material change while it is applying: give back what it moved (untouched), then it starts again with the new settings.
    if (material && current.activated_at) {
      await endDelegationNow(db, current)
      await (db as any).from('task_delegations').update({ activated_at: null, ended_at: new Date().toISOString() }).eq('id', id)
    }
    const { error } = await (db as any).from('task_delegations').update({
      delegate_id: value.delegate_id, applies: value.applies,
      starts_at: value.applies === 'window' ? value.starts_at ?? null : null, ends_at: value.applies === 'window' ? value.ends_at ?? null : null,
      match: value.match, conditions: value.conditions, position: value.position ?? current.position, include_existing: value.include_existing,
      return_on_end: value.return_on_end, note: value.note?.trim() || null, enabled: value.enabled, updated_by: ctx.actorId ?? null,
      // Switched back on (or pointed at someone else): the automatic switch-off reason no longer applies.
      ...(value.enabled ? { disabled_reason: null, disabled_at: null } : {}),
    }).eq('id', id).eq('tenant_id', ctx.tenantId)
    if (error) throw error
    const diff: Record<string, { before: unknown; after: unknown }> = {}
    for (const key of ['delegate_id', 'applies', 'starts_at', 'ends_at', 'match', 'enabled', 'position'] as const) {
      const before = (current as any)[key] ?? null
      const after = (value as any)[key] ?? (key === 'position' ? current.position : null)
      if (before !== after) diff[key] = { before, after }
    }
    if (JSON.stringify(value.conditions) !== JSON.stringify(current.conditions)) diff.conditions = { before: current.conditions.length, after: value.conditions.length }
    const who = await people(db, [current.delegator_id, value.delegate_id])
    await audit(ctx, {
      objectType: 'delegation', objectId: id, action: 'update',
      summary: `Changed a ${describeRule({ ...current, conditions: value.conditions })} of ${nameOf(who.get(current.delegator_id))}`,
      diff: diff as any, metadata: { delegator_id: current.delegator_id, delegate_id: value.delegate_id, basis },
    })
    if (value.delegate_id !== current.delegate_id) await tellDelegate(ctx, db, { ...current, ...value, conditions: value.conditions } as DelegationRow)
    await tellSubject(ctx, db, current.delegator_id, basis, 'changed one of your delegations')
    await syncInline(db, ctx.tenantId, current.delegator_id)
    return (await views(db, ctx.tenantId, [await loadOne(ctx, db, id)]))[0]
  } catch (error) { wrap(error) }
}

/** Delete a delegation: its untouched moved tasks go back (when return_on_end). */
export async function deleteDelegation(ctx: ServiceContext, id: string): Promise<{ deleted: true; id: string; returned: number; kept: number }> {
  const db = await serviceRoleClient(ctx)
  try {
    const current = await loadOne(ctx, db, id)
    const basis = await manageBasis(ctx, db, current.delegator_id)
    const settled = await endDelegationNow(db, current)
    const { error } = await (db as any).from('task_delegations').delete().eq('id', id).eq('tenant_id', ctx.tenantId)
    if (error) throw error
    const who = await people(db, [current.delegator_id, current.delegate_id])
    await audit(ctx, {
      objectType: 'delegation', objectId: id, action: 'delete',
      summary: `Deleted a ${describeRule(current)}: ${nameOf(who.get(current.delegator_id))} → ${nameOf(who.get(current.delegate_id))}`,
      metadata: { delegator_id: current.delegator_id, delegate_id: current.delegate_id, basis, returned: settled.returned, kept: settled.kept },
    })
    await tellSubject(ctx, db, current.delegator_id, basis, `deleted your delegation to ${nameOf(who.get(current.delegate_id))}`)
    return { deleted: true, id, ...settled }
  } catch (error) { wrap(error) }
}

/** Reorder a person's rules (ids in the order they are tried; rules with conditions still go before "all" rules). */
export async function reorderDelegations(ctx: ServiceContext, input: { user_id?: string | null; ids: string[] }): Promise<{ delegations: DelegationView[] }> {
  const db = await serviceRoleClient(ctx)
  const subject = subjectOf(ctx, input.user_id)
  const basis = await manageBasis(ctx, db, subject)
  const ids = Array.isArray(input.ids) ? input.ids.map(String) : []
  try {
    const rows = await loadRows(db, ctx.tenantId, (q) => q.eq('delegator_id', subject))
    const known = new Set(rows.map((d) => d.id))
    if (ids.some((id) => !known.has(id))) throw ServiceError.validation('ids must be this person\'s delegations')
    for (let i = 0; i < ids.length; i++) await (db as any).from('task_delegations').update({ position: (i + 1) * 10, updated_by: ctx.actorId ?? null }).eq('id', ids[i])
    await audit(ctx, { objectType: 'delegation', objectId: subject, action: 'move', summary: 'Reordered routing rules', metadata: { delegator_id: subject, basis, ids } })
    const view = await getOutOfOffice(ctx, { user_id: subject })
    return { delegations: view.delegations }
  } catch (error) { wrap(error) }
}

/** Away status of some people (assignee pickers: "away until 12 Dec; tasks go to …"). Any member. */
export async function awayStatus(ctx: ServiceContext, userIds: string[]): Promise<Record<string, { until: string | null; message: string | null; delegate: PersonRef | null }>> {
  requireAny(ctx, ['tasks.view_own', 'tasks.view_all'])
  const ids = [...new Set((userIds ?? []).map(String).filter((id) => UUID.test(id)))].slice(0, 200)
  if (!ids.length) return {}
  const db = await serviceRoleClient(ctx)
  try {
    const rows = await awaySet(db, ctx.tenantId, ids)
    const awayIds = ids.filter((id) => isOutOfOffice(rows.get(id)))
    if (!awayIds.length) return {}
    const mains = await loadRows(db, ctx.tenantId, (q) => q.in('delegator_id', awayIds).eq('applies', 'out_of_office').eq('enabled', true))
    const delegateOf = new Map(mains.filter((d) => !d.conditions.length).map((d) => [d.delegator_id, d.delegate_id]))
    const who = await people(db, [...delegateOf.values()])
    return Object.fromEntries(awayIds.map((id) => {
      const r = rows.get(id)!
      const delegate = delegateOf.get(id)
      return [id, { until: r.ends_at ?? null, message: r.message ?? null, delegate: delegate ? ref(who, delegate) : null }]
    }))
  } catch (error) {
    if (isMissingDelegationSchema(error)) return {}
    throw error
  }
}
