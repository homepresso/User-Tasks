/**
 * Favourite apps (F2): the side menu's Favourites, the stars on the Apps
 * page / Apps menu / app header, /api/v1/home/favorite-apps*, the MCP
 * home_favorite_apps* tools and the CLI (through REST).
 *
 * Per person per workspace (table app_favorites, migration
 * 20270209120000): an app belongs to one workspace, and every read and write
 * here is filtered by the caller's workspace. A favourite is shown only
 * while the person can open the app — the list is the person's rows
 * intersected with listApps (every access rule: audience, editors,
 * apps.manage, never-published apps hidden from the audience). Rows of apps
 * they lost access to stay stored (hidden), so access coming back restores
 * them. Adding needs access to the app (404 otherwise).
 *
 * Personal: needs a credential bound to a user. Service-role client with
 * explicit tenant + user filters (RLS: own rows only, no client writes).
 */

import { ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { dbError, serviceRoleClient } from './_shared'
import { getAppNavigation, listAppsByIds, loadApp } from './apps'
import {
  MAX_FAVORITE_APPS, reorderedIds, sortFavoriteRows, visibleFavorites,
  type FavoriteAppsList, type FavoriteRow,
} from '@/lib/apps/favorites'
import type { NavSearchEntry } from '@/lib/apps/nav-search'
import { replaceKindOrder, sortSlots } from '@/lib/favorites/menu'
import { claimNextPosition, storedKindSlots, writeSlotOrder } from './favorite-slots'

/* eslint-disable @typescript-eslint/no-explicit-any -- app_favorites is not in database.types */

export const APP_FAVORITES_MIGRATION = '20270209120000_app_favorites.sql'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,79}$/i

export type { FavoriteApp, FavoriteAppsList } from '@/lib/apps/favorites'


export function isMissingFavoritesTable(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null
  const code = String(e?.code ?? '')
  const message = String(e?.message ?? '')
  return code === '42P01' || code === 'PGRST205' || (/app_favorites/.test(message) && /(does not exist|not find|schema cache)/i.test(message))
}

function pending(): ServiceError {
  return new ServiceError('internal', `Favourite apps need migration ${APP_FAVORITES_MIGRATION} (apply it first)`, { status: 503 })
}

function actor(ctx: ServiceContext): string {
  if (ctx.authKind === 'anonymous') throw ServiceError.forbidden('Apps are not available on a public form')
  if (!ctx.actorId) throw ServiceError.forbidden('Favourites are personal: use a credential bound to a user')
  return ctx.actorId
}

const table = (db: AnySupabaseClient) => (db as any).from('app_favorites')

async function storedRows(db: AnySupabaseClient, ctx: ServiceContext, me: string): Promise<FavoriteRow[] | null> {
  const { data, error } = await table(db).select('app_id, position, expanded, created_at').eq('tenant_id', ctx.tenantId).eq('user_id', me).limit(500)
  if (error) {
    if (isMissingFavoritesTable(error)) return null
    throw dbError(error)
  }
  return sortFavoriteRows(((data ?? []) as any[]).map((r) => ({ app_id: String(r.app_id), position: Number(r.position) || 0, expanded: !!r.expanded, created_at: r.created_at ?? null })))
}

/** My favourite apps that I can still open, in my order. */
export async function listFavoriteApps(ctx: ServiceContext): Promise<FavoriteAppsList> {
  const me = actor(ctx)
  const db = await serviceRoleClient(ctx)
  const rows = await storedRows(db, ctx, me)
  if (rows === null) return { apps: [], total: 0, max: MAX_FAVORITE_APPS, migration_pending: true }
  if (!rows.length) return { apps: [], total: 0, max: MAX_FAVORITE_APPS }
  const apps = visibleFavorites(rows, await listAppsByIds(ctx, rows.map((r) => r.app_id)))
  return { apps, total: apps.length, max: MAX_FAVORITE_APPS }
}

/** An app id from an id or slug of this workspace (no access check: removing works after access is lost). */
async function resolveAppId(db: AnySupabaseClient, ctx: ServiceContext, idOrSlug: string): Promise<string | null> {
  const key = String(idOrSlug ?? '').trim()
  if (UUID_RE.test(key)) return key.toLowerCase()
  if (!SLUG_RE.test(key)) return null
  const { data, error } = await (db as any).from('apps').select('id').eq('tenant_id', ctx.tenantId).eq('slug', key.toLowerCase()).maybeSingle()
  if (error) throw dbError(error)
  return data ? String(data.id) : null
}

/**
 * Star (true) or unstar (false) an app (id or slug). Idempotent. Starring
 * needs access to the app (404 otherwise) and room under the cap; a new
 * favourite goes last.
 */
export async function setAppFavorite(ctx: ServiceContext, idOrSlug: string, favorite: boolean): Promise<{ app_id: string; favorite: boolean }> {
  const me = actor(ctx)
  const db = await serviceRoleClient(ctx)
  if (!favorite) {
    const appId = await resolveAppId(db, ctx, idOrSlug)
    if (!appId) throw ServiceError.notFound('App not found')
    const { error } = await table(db).delete().eq('tenant_id', ctx.tenantId).eq('user_id', me).eq('app_id', appId)
    if (error) throw isMissingFavoritesTable(error) ? pending() : dbError(error)
    return { app_id: appId, favorite: false }
  }
  // The access check (404 for an app they can't open, any other workspace's included).
  const loaded = await loadApp(ctx, idOrSlug)
  const appId = String(loaded.row.id)
  const rows = await storedRows(db, ctx, me)
  if (rows === null) throw pending()
  if (rows.some((r) => r.app_id === appId)) return { app_id: appId, favorite: true }
  // The cap counts the favourites the person is shown (hidden ones don't take a place).
  const shown = visibleFavorites(rows, await listAppsByIds(ctx, rows.map((r) => r.app_id)))
  if (shown.length >= MAX_FAVORITE_APPS) throw ServiceError.validation(`You can have at most ${MAX_FAVORITE_APPS} favourite apps. Remove one first.`)
  // One order with favourite reports: a new favourite goes after the last of either kind.
  const reports = (await storedKindSlots(db, ctx, me, 'report')) ?? []
  const slots = [...rows.map((r) => ({ kind: 'app' as const, id: r.app_id, position: r.position, created_at: r.created_at ?? null })), ...reports]
  const position = await claimNextPosition(db, ctx, me, slots, sortSlots(slots))
  const { error } = await table(db).upsert({ tenant_id: ctx.tenantId, user_id: me, app_id: appId, position, expanded: false }, { onConflict: 'user_id,app_id', ignoreDuplicates: true })
  if (error) throw isMissingFavoritesTable(error) ? pending() : dbError(error)
  return { app_id: appId, favorite: true }
}

/**
 * Reorder my favourite apps: `ids` (app ids, as listed) first in that order,
 * every other favourite app after them in its current order. Favourite
 * reports keep their places in the side menu's combined order. Ids that are not
 * favourites are ignored. Returns the list as shown.
 */
export async function reorderFavoriteApps(ctx: ServiceContext, ids: readonly string[]): Promise<FavoriteAppsList> {
  const me = actor(ctx)
  if (!Array.isArray(ids) || ids.length > 500) throw ServiceError.validation('ids must be a list of app ids')
  const db = await serviceRoleClient(ctx)
  const rows = await storedRows(db, ctx, me)
  if (rows === null) throw pending()
  const order = reorderedIds(rows, ids.map((id) => String(id).toLowerCase()))
  // Apps take the places apps hold in the combined order (favourite reports keep theirs).
  const reports = (await storedKindSlots(db, ctx, me, 'report')) ?? []
  const slots = [...rows.map((r) => ({ kind: 'app' as const, id: r.app_id, position: r.position, created_at: r.created_at ?? null })), ...reports]
  await writeSlotOrder(db, ctx, me, replaceKindOrder(slots, 'app', order))
  return listFavoriteApps(ctx)
}

/** Show an app's navigation open (true) or closed in the side menu. 404 when it isn't a favourite. */
export async function setFavoriteAppExpanded(ctx: ServiceContext, idOrSlug: string, expanded: boolean): Promise<{ app_id: string; expanded: boolean }> {
  const me = actor(ctx)
  const db = await serviceRoleClient(ctx)
  const appId = await resolveAppId(db, ctx, idOrSlug)
  if (!appId) throw ServiceError.notFound('Favourite not found')
  const { data, error } = await table(db).update({ expanded: !!expanded }).eq('tenant_id', ctx.tenantId).eq('user_id', me).eq('app_id', appId).select('app_id')
  if (error) throw isMissingFavoritesTable(error) ? pending() : dbError(error)
  if (!(data ?? []).length) throw ServiceError.notFound('Favourite not found')
  return { app_id: appId, expanded: !!expanded }
}

/** An app's navigation for the side menu (lazy, when a favourite is expanded): the entries the caller may open. */
export async function getFavoriteAppNavigation(ctx: ServiceContext, idOrSlug: string): Promise<{ app_id: string; slug: string; entries: NavSearchEntry[] }> {
  actor(ctx)
  const { app, entries } = await getAppNavigation(ctx, idOrSlug)
  return { app_id: app.id, slug: app.slug, entries }
}
