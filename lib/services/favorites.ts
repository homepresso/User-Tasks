/**
 * The side menu's Favourites as one list: favourite apps and favourite
 * reports, in the person's order (positions shared across app_favorites and
 * report_favorites). /api/v1/home/favorites*, the MCP home_favorites* tools
 * and the side menu's drag to reorder across both kinds.
 *
 * Each kind keeps its own visibility rules (lib/services/app-favorites.ts:
 * apps the person can open; lib/services/report-favorites.ts: reports the
 * person can see); a favourite the person can't use is left out, its row
 * kept. A person without apps or reports access gets that kind's list empty.
 */

import { hasPerm, ServiceError, type ServiceContext } from './context'
import { serviceRoleClient } from './_shared'
import { listFavoriteApps } from './app-favorites'
import { listFavoriteReports } from './report-favorites'
import { mergeFavorites, mixedReorder, type FavoritesMenu } from '@/lib/favorites/menu'
import { favoritesPending, storedSlots, writeSlotOrder } from './favorite-slots'

export type { FavoriteMenuItem, FavoritesMenu } from '@/lib/favorites/menu'

function actor(ctx: ServiceContext): string {
  if (ctx.authKind === 'anonymous') throw ServiceError.forbidden('Favourites are not available on a public form')
  if (!ctx.actorId) throw ServiceError.forbidden('Favourites are personal: use a credential bound to a user')
  return ctx.actorId
}

const usesApps = (ctx: ServiceContext) => hasPerm(ctx, 'apps.view') || hasPerm(ctx, 'apps.manage')

/** My favourite apps and reports I can still use, in my order. */
export async function listFavorites(ctx: ServiceContext): Promise<FavoritesMenu> {
  actor(ctx)
  const [apps, reports] = await Promise.all([
    usesApps(ctx) ? listFavoriteApps(ctx) : null,
    hasPerm(ctx, 'reports.view') ? listFavoriteReports(ctx) : null,
  ])
  const items = mergeFavorites(apps?.apps ?? [], reports?.reports ?? [])
  const pending = !!apps?.migration_pending || !!reports?.migration_pending
  return { items, total: items.length, ...(pending ? { migration_pending: true } : {}) }
}

/**
 * Reorder my favourites across both kinds: `keys` (`app:<id>` /
 * `report:<id>`, as listed) first in that order, every other favourite after
 * them in its current order; keys that are not favourites are ignored.
 * Returns the list as shown.
 */
export async function reorderFavorites(ctx: ServiceContext, keys: readonly string[]): Promise<FavoritesMenu> {
  const me = actor(ctx)
  if (!Array.isArray(keys) || keys.length > 1000) throw ServiceError.validation('items must be a list of favourites (app:<id> or report:<id>)')
  const db = await serviceRoleClient(ctx)
  const { slots, missing } = await storedSlots(db, ctx, me)
  if (missing.length === 2) throw favoritesPending('app')
  await writeSlotOrder(db, ctx, me, mixedReorder(slots, keys.map(String)))
  return listFavorites(ctx)
}
