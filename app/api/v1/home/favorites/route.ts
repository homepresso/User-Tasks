import { apiRoute } from '@/lib/api/route'
import { listFavoritesEndpoint } from '@/lib/api-schemas/home'
import { listFavorites } from '@/lib/services/favorites'

/** GET /api/v1/home/favorites — my side menu Favourites (apps and reports), in my order. */
export const GET = apiRoute(listFavoritesEndpoint, async ({ ctx }) => listFavorites(ctx))
