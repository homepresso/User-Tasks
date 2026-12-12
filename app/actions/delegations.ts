'use server'

import type { ActionResult } from '@/lib/action-result'
import { runAction } from '@/lib/actions/run-action'
import { fromSession, hasPerm } from '@/lib/services/context'
import * as delegations from '@/lib/services/delegations'
import type { PersonRef } from '@/lib/services/delegations'

/*
 * Out of office, delegations and routing rules (the out-of-office page, the
 * user menu, Home and the task list). Thin wrappers over
 * lib/services/delegations (who may change what, audit and notifications).
 */

type View = delegations.OutOfOfficeView

export async function getOutOfOfficeAction(userId?: string | null): Promise<ActionResult<View>> {
  return runAction('getOutOfOffice', 'Could not load out of office.', async () =>
    delegations.getOutOfOffice(await fromSession(), { user_id: userId ?? null }))
}

export async function setOutOfOfficeAction(input: delegations.SetOutOfOfficeInput): Promise<ActionResult<View & { sync: { moved: number; returned: number; kept: number; more: boolean } | null }>> {
  return runAction('setOutOfOffice', 'Could not save out of office.', async () =>
    delegations.setOutOfOffice(await fromSession(), input))
}

export async function turnOffOutOfOfficeAction(userId?: string | null): Promise<ActionResult<View>> {
  return runAction('clearOutOfOffice', 'Could not turn out of office off.', async () => {
    const { sync: _sync, ...view } = await delegations.clearOutOfOffice(await fromSession(), { user_id: userId ?? null })
    void _sync
    return view
  })
}

export async function createDelegationAction(input: Record<string, unknown>): Promise<ActionResult<delegations.DelegationView>> {
  return runAction('createDelegation', 'Could not save the delegation.', async () =>
    delegations.createDelegation(await fromSession(), input))
}

export async function updateDelegationAction(id: string, input: Record<string, unknown>): Promise<ActionResult<delegations.DelegationView>> {
  return runAction('updateDelegation', 'Could not save the delegation.', async () =>
    delegations.updateDelegation(await fromSession(), id, input))
}

export async function deleteDelegationAction(id: string): Promise<ActionResult<{ deleted: true; id: string; returned: number; kept: number }>> {
  return runAction('deleteDelegation', 'Could not delete the delegation.', async () =>
    delegations.deleteDelegation(await fromSession(), id))
}

export async function reorderDelegationsAction(input: { user_id?: string | null; ids: string[] }): Promise<ActionResult<{ delegations: delegations.DelegationView[] }>> {
  return runAction('reorderDelegations', 'Could not reorder the rules.', async () =>
    delegations.reorderDelegations(await fromSession(), input))
}

/** Whose out of office the signed-in person may manage besides their own: their reports, or anyone (admins). */
export async function delegationScopeAction(): Promise<ActionResult<{ admin: boolean; reports: PersonRef[] }>> {
  return runAction('delegationScope', 'Could not load the people you manage.', async () => {
    const ctx = await fromSession()
    const admin = hasPerm(ctx, 'tasks.manage_delegations')
    if (!ctx.actorId) return { admin, reports: [] }
    const { serviceRoleClient } = await import('@/lib/services/_shared')
    const { loadReportingIndex, listReports } = await import('@/lib/reporting-lines')
    const db = await serviceRoleClient(ctx)
    const index = await loadReportingIndex(db, ctx.tenantId)
    const ids = listReports(index, ctx.actorId, { indirect: true }).map((r) => r.user_id).slice(0, 500)
    if (!ids.length) return { admin, reports: [] }
    const { data } = await (db as any).from('users').select('id, display_name, email').in('id', ids)
    const reports = ((data ?? []) as any[]).map((u) => ({ id: String(u.id), display_name: u.display_name ?? null, email: u.email ?? null }))
      .sort((a, b) => String(a.display_name || a.email).localeCompare(String(b.display_name || b.email)))
    return { admin, reports }
  })
}

/** Which of some people are out of office now (assignee pickers). */
export async function awayStatusAction(userIds: string[]): Promise<ActionResult<Awaited<ReturnType<typeof delegations.awayStatus>>>> {
  return runAction('awayStatus', 'Could not check out of office.', async () =>
    delegations.awayStatus(await fromSession(), userIds))
}
