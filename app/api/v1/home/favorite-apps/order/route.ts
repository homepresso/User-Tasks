import { apiRoute } from '@/lib/api/route'
import { reorderFavoriteAppsEndpoint } from '@/lib/api-schemas/home'
import { reorderFavoriteApps } from '@/lib/services/app-favorites'

/** PUT /api/v1/home/favorite-apps/order — reorder my favourite apps. */
export const PUT = apiRoute(reorderFavoriteAppsEndpoint, async ({ ctx, body }) => reorderFavoriteApps(ctx, body.ids))
