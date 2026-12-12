/**
 * Favourite reports: the stars on the Reports list and the report page, the
 * side menu's Favourites (together with favourite apps, one order:
 * lib/services/favorites.ts), /api/v1/home/favorite-reports*, the MCP
 * home_favorite_report(s) tools and the CLI (through REST).
 *
 * Per person per workspace (table report_favorites, migration
 * 20270212100000). A favourite is shown only while the person can see the
 * report — the Reports list's rules: reports.view, their own report or a
 * shared one, object grants, and sources their role and grants may read.
 * Rows of reports they lost access to stay stored (hidden), so access coming
 * back restores them; a hidden report's name is never returned. Adding needs
 * access to the report (404 otherwise, the same answer as a report that
 * doesn't exist).
 *
 * Personal: needs a credential bound to a user. Service-role client with
 * explicit tenant + user filters (RLS: own rows only, no client writes).
 */

import { getDb, hasPerm, ServiceError, type ServiceContext } from './context'
import { dbError, serviceRoleClient } from './_shared'
import { scopeReportRead } from '@/lib/reports-access'
import { canRunReportConfig } from '@/lib/mcp/tools/reports'
import { filterReportsForContext } from '@/lib/report-object-access'
import {
  MAX_FAVORITE_REPORTS, replaceKindOrder, sortSlots, visibleFavoriteReports,
  type FavoriteReportSummary, type FavoriteReportsList, type FavoriteSlot, type StoredReportRow,
} from '@/lib/favorites/menu'
import { claimNextPosition, favoritesPending, FAVORITE_TABLES, isMissingTable, storedKindSlots, writeSlotOrder } from './favorite-slots'

/* eslint-disable @typescript-eslint/no-explicit-any -- report_favorites is not in database.types; reports.config is jsonb */

export const REPORT_FAVORITES_MIGRATION = FAVORITE_TABLES.report.migration
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TABLE = FAVORITE_TABLES.report.table

export type { FavoriteReport, FavoriteReportsList } from '@/lib/favorites/menu'

function actor(ctx: ServiceContext): string {
  if (ctx.authKind === 'anonymous') throw ServiceError.forbidden('Reports are not available on a public form')
  if (!ctx.actorId) throw ServiceError.forbidden('Favourites are personal: use a credential bound to a user')
  return ctx.actorId
}

const toRows = (slots: readonly FavoriteSlot[]): StoredReportRow[] => slots.map((s) => ({ report_id: s.id, position: s.position, created_at: s.created_at ?? null }))

/**
 * The reports among `ids` the caller can see (the Reports list's rules),
 * as menu summaries. Read as the caller (their client: RLS applies in the
 * app), and filtered again here so a service-role caller gets the same answer.
 */
export async function visibleReportsByIds(ctx: ServiceContext, ids: readonly string[]): Promise<FavoriteReportSummary[]> {
  const valid = [...new Set(ids.filter((id) => UUID_RE.test(id)))]
  if (!valid.length || !hasPerm(ctx, 'reports.view')) return []
  const { data, error } = await scopeReportRead((getDb(ctx) as any).from('reports')
    .select('id, name, config, is_shared, created_by, tenant_id')
    .eq('tenant_id', ctx.tenantId)
    .in('id', valid), ctx.actorId)
  if (error) throw dbError(error)
  const rows = ((data ?? []) as any[]).filter((r) =>
    String(r.tenant_id ?? ctx.tenantId) === ctx.tenantId
    && (!ctx.actorId || r.created_by === ctx.actorId || r.is_shared === true)
    && canRunReportConfig(r.config ?? {}, ctx.permissions))
  const allowed = await filterReportsForContext(ctx, rows)
  return allowed.map((r) => ({
    id: String(r.id),
    name: String(r.name ?? ''),
    visualization: typeof r.config?.visualization === 'string' ? r.config.visualization : null,
  }))
}

/** My favourite reports that I can still see, in my order. */
export async function listFavoriteReports(ctx: ServiceContext): Promise<FavoriteReportsList> {
  const me = actor(ctx)
  const db = await serviceRoleClient(ctx)
  const slots = await storedKindSlots(db, ctx, me, 'report')
  if (slots === null) return { reports: [], total: 0, max: MAX_FAVORITE_REPORTS, migration_pending: true }
  if (!slots.length) return { reports: [], total: 0, max: MAX_FAVORITE_REPORTS }
  const reports = visibleFavoriteReports(toRows(slots), await visibleReportsByIds(ctx, slots.map((s) => s.id)))
  return { reports, total: reports.length, max: MAX_FAVORITE_REPORTS }
}

/**
 * Star (true) or unstar (false) a saved report (its id). Idempotent.
 * Starring needs access to the report (404 otherwise — never a hint that a
 * report exists) and room under the cap; a new favourite goes last in the
 * side menu (after favourite apps and reports). Unstarring works after
 * access is lost.
 */
export async function setReportFavorite(ctx: ServiceContext, reportId: string, favorite: boolean): Promise<{ report_id: string; favorite: boolean }> {
  const me = actor(ctx)
  const id = String(reportId ?? '').trim().toLowerCase()
  if (!UUID_RE.test(id)) throw ServiceError.notFound('Report not found')
  const db = await serviceRoleClient(ctx)
  if (!favorite) {
    const { error } = await (db as any).from(TABLE).delete().eq('tenant_id', ctx.tenantId).eq('user_id', me).eq('report_id', id)
    if (error) throw isMissingTable(error, TABLE) ? favoritesPending('report') : dbError(error)
    return { report_id: id, favorite: false }
  }
  if (!hasPerm(ctx, 'reports.view')) throw ServiceError.notFound('Report not found')
  const [visible] = await visibleReportsByIds(ctx, [id])
  if (!visible) throw ServiceError.notFound('Report not found')
  const reports = await storedKindSlots(db, ctx, me, 'report')
  if (reports === null) throw favoritesPending('report')
  if (reports.some((s) => s.id === id)) return { report_id: id, favorite: true }
  // The cap counts the favourites the person is shown (hidden ones don't take a place).
  const shown = visibleFavoriteReports(toRows(reports), await visibleReportsByIds(ctx, reports.map((s) => s.id)))
  if (shown.length >= MAX_FAVORITE_REPORTS) throw ServiceError.validation(`You can have at most ${MAX_FAVORITE_REPORTS} favourite reports. Remove one first.`)
  const apps = (await storedKindSlots(db, ctx, me, 'app')) ?? []
  const slots = [...apps, ...reports]
  const position = await claimNextPosition(db, ctx, me, slots, sortSlots(slots))
  const { error } = await (db as any).from(TABLE).upsert({ tenant_id: ctx.tenantId, user_id: me, report_id: id, position }, { onConflict: 'user_id,report_id', ignoreDuplicates: true })
  if (error) throw isMissingTable(error, TABLE) ? favoritesPending('report') : dbError(error)
  return { report_id: id, favorite: true }
}

/**
 * Reorder my favourite reports: `ids` first in that order, every other
 * favourite report after them in its current order. Favourite apps keep
 * their places in the side menu's combined order. Returns the list as shown.
 */
export async function reorderFavoriteReports(ctx: ServiceContext, ids: readonly string[]): Promise<FavoriteReportsList> {
  const me = actor(ctx)
  if (!Array.isArray(ids) || ids.length > 500) throw ServiceError.validation('ids must be a list of report ids')
  const db = await serviceRoleClient(ctx)
  const reports = await storedKindSlots(db, ctx, me, 'report')
  if (reports === null) throw favoritesPending('report')
  const requested = ids.map((id) => String(id).toLowerCase())
  const known = new Set(reports.map((s) => s.id))
  const first = [...new Set(requested.filter((id) => known.has(id)))]
  const ordered = [...first, ...sortSlots(reports).map((s) => s.id).filter((id) => !first.includes(id))]
  const apps = (await storedKindSlots(db, ctx, me, 'app')) ?? []
  await writeSlotOrder(db, ctx, me, replaceKindOrder([...apps, ...reports], 'report', ordered))
  return listFavoriteReports(ctx)
}
