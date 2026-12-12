import { apiRoute } from '@/lib/api/route'
import { reorderFavoritesEndpoint } from '@/lib/api-schemas/home'
import { reorderFavorites } from '@/lib/services/favorites'

/** PUT /api/v1/home/favorites/order — reorder my Favourites across apps and reports. */
export const PUT = apiRoute(reorderFavoritesEndpoint, async ({ ctx, body }) => reorderFavorites(ctx, body.items))
