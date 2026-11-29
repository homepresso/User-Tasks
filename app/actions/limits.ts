'use server'

import { getSessionDbWithUser } from '@/lib/providers/db/session'
import { getServiceDb } from '@/lib/providers/db'
import { viewerCanSeeInfrastructure } from '@/lib/admin/infrastructure'
import { rateLimit } from '@/lib/rate-limit'
import { isServiceError } from '@/lib/services/context'
import {
  listLimitHistory, listLimitOverrides, listLimitViews, resetInstanceLimit, resetWorkspaceLimit, setInstanceLimit, setWorkspaceLimit,
  type LimitAdmin, type LimitChangeResult, type LimitHistoryEntry, type LimitOverrideRow, type LimitView,
} from '@/lib/limits/admin'

/*
 * Settings → Limits. Instance admins only (the same check as the page and
 * Settings → Infrastructure: a verified email on INSTANCE_ADMIN_EMAILS /
 * instance.admin_emails); no workspace role grants it. Every action
 * re-checks, is rate-limited like the other instance admin actions, and is
 * audited by lib/limits/admin.
 */

type Result<T> = ({ ok: true } & T) | { ok: false; error: string }

const DENIED = { ok: false as const, error: 'Only instance administrators can change limits.' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function limitAdmin(kind: 'read' | 'action'): Promise<LimitAdmin | null> {
  const { user } = await getSessionDbWithUser()
  if (!user?.id || !user.email) return null
  if (!(await viewerCanSeeInfrastructure({ id: user.id, email: user.email }))) return null
  const limit = kind === 'action' ? { max: 30, windowMs: 60_000 } : { max: 300, windowMs: 60_000 }
  const hit = await rateLimit(`instance-admin:${kind}:${user.id}`, limit)
  if (!hit.ok) throw new Error(`Too many requests: try again in ${Math.max(1, Math.ceil(hit.retryAfterMs / 1000))} s`)
  return { userId: user.id, email: user.email.toLowerCase(), via: 'ui' }
}

function failure(error: unknown, what: string): { ok: false; error: string } {
  if (isServiceError(error)) return { ok: false, error: error.message }
  if (error instanceof Error && /^Too many requests/.test(error.message)) return { ok: false, error: error.message }
  console.error(`[limits] ${what}`, error)
  return { ok: false, error: `Could not ${what}.` }
}

/** The limits as they apply to the instance, or to one workspace, with its overrides and the change trail. */
export async function loadLimits(workspaceId?: string | null): Promise<Result<{ limits: LimitView[]; overrides: LimitOverrideRow[]; history: LimitHistoryEntry[] }>> {
  try {
    if (!(await limitAdmin('read'))) return DENIED
    const tenantId = workspaceId && UUID_RE.test(workspaceId) ? workspaceId : null
    const [limits, overrides, history] = await Promise.all([
      listLimitViews({ tenantId }), listLimitOverrides({ tenantId }), listLimitHistory({ tenantId, limit: 50 }),
    ])
    return { ok: true, limits, overrides, history }
  } catch (error) {
    return failure(error, 'load the limits')
  }
}

/** Workspaces matching a name or address (for the override picker). */
export async function findLimitWorkspaces(q: string): Promise<Result<{ workspaces: Array<{ id: string; name: string; slug: string | null }> }>> {
  try {
    if (!(await limitAdmin('read'))) return DENIED
    const text = String(q ?? '').trim().slice(0, 100)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped service-role rows
    let query = (getServiceDb() as any).from('tenants').select('id, name, slug').is('deleted_at', null)
    if (UUID_RE.test(text)) query = query.eq('id', text)
    else if (text) {
      const like = `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
      query = query.or(`name.ilike.${like},slug.ilike.${like}`)
    }
    const { data, error } = await query.order('name').limit(20)
    if (error) throw new Error(error.message)
    return { ok: true, workspaces: ((data ?? []) as Array<{ id: string; name: string; slug: string | null }>) }
  } catch (error) {
    return failure(error, 'search the workspaces')
  }
}

export async function saveLimit(input: { key: string; value: string | number; reason?: string; workspaceId?: string | null }): Promise<Result<{ result: LimitChangeResult }>> {
  try {
    const admin = await limitAdmin('action')
    if (!admin) return DENIED
    const result = input.workspaceId
      ? await setWorkspaceLimit(admin, input.workspaceId, input.key, input.value, input.reason)
      : await setInstanceLimit(admin, input.key, input.value, input.reason)
    return { ok: true, result }
  } catch (error) {
    return failure(error, 'save the limit')
  }
}

export async function resetLimit(input: { key: string; reason?: string; workspaceId?: string | null }): Promise<Result<{ result: LimitChangeResult }>> {
  try {
    const admin = await limitAdmin('action')
    if (!admin) return DENIED
    const result = input.workspaceId
      ? await resetWorkspaceLimit(admin, input.workspaceId, input.key, input.reason)
      : await resetInstanceLimit(admin, input.key, input.reason)
    return { ok: true, result }
  } catch (error) {
    return failure(error, 'reset the limit')
  }
}
