import type { z } from 'zod'
import {
  getLimitView, listLimitHistory, listLimitOverrides, listLimitViews, resetInstanceLimit, resetWorkspaceLimit, setInstanceLimit, setWorkspaceLimit,
  type LimitAdmin, type LimitChangeResult, type LimitHistoryEntry, type LimitOverrideRow, type LimitView,
} from '@/lib/limits/admin'
import type { limitChangeBody, limitHistoryQuery, limitResetQuery, limitsListQuery } from '@/lib/limits/schemas'
import { ServiceError, type ServiceContext } from '../context'
import { requireInstanceAdmin, type InstanceAdmin } from './access'

/**
 * Instance limits through the API / CLI (/api/v1/instance/limits): instance
 * admins only, like every instance admin operation (404 for everyone else,
 * workspace owners included; tenant-wide API keys and the in-app Agent are
 * refused). Reads count against the read rate limit, changes against the
 * action limit. lib/limits/admin does the work and the auditing.
 */

function asLimitAdmin(admin: InstanceAdmin): LimitAdmin {
  return { userId: admin.userId, email: admin.email, via: admin.via }
}

export async function listInstanceLimits(ctx: ServiceContext, query: z.infer<typeof limitsListQuery>): Promise<{ limits: LimitView[]; overrides: LimitOverrideRow[] }> {
  await requireInstanceAdmin(ctx, { kind: 'read' })
  const limits = await listLimitViews({ tenantId: query.workspace_id ?? null, category: query.category ?? null, q: query.q ?? null })
  const overrides = await listLimitOverrides({ tenantId: query.workspace_id ?? null })
  return { limits, overrides }
}

export async function getInstanceLimit(ctx: ServiceContext, key: string, query: { workspace_id?: string }): Promise<{ limit: LimitView }> {
  await requireInstanceAdmin(ctx, { kind: 'read' })
  return { limit: await getLimitView(key, { tenantId: query.workspace_id ?? null }) }
}

export async function changeInstanceLimit(ctx: ServiceContext, key: string, body: z.infer<typeof limitChangeBody>): Promise<{ result: LimitChangeResult }> {
  const admin = asLimitAdmin(await requireInstanceAdmin(ctx, { kind: 'action' }))
  const result = body.workspace_id
    ? await setWorkspaceLimit(admin, body.workspace_id, key, body.value, body.reason)
    : await setInstanceLimit(admin, key, body.value, body.reason)
  return { result }
}

export async function resetInstanceLimitFor(ctx: ServiceContext, key: string, query: z.infer<typeof limitResetQuery>): Promise<{ result: LimitChangeResult }> {
  const admin = asLimitAdmin(await requireInstanceAdmin(ctx, { kind: 'action' }))
  const result = query.workspace_id
    ? await resetWorkspaceLimit(admin, query.workspace_id, key, query.reason)
    : await resetInstanceLimit(admin, key, query.reason)
  return { result }
}

export async function instanceLimitHistory(ctx: ServiceContext, query: z.infer<typeof limitHistoryQuery>): Promise<{ history: LimitHistoryEntry[] }> {
  await requireInstanceAdmin(ctx, { kind: 'read' })
  if (query.key !== undefined && !/^[a-z][a-z0-9_.]{0,99}$/.test(query.key)) throw ServiceError.validation('Unknown limit key')
  return { history: await listLimitHistory({ key: query.key ?? null, tenantId: query.workspace_id ?? null, limit: query.limit }) }
}
