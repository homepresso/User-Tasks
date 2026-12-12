import { apiRoute } from '@/lib/api/route'
import { favoriteAppEndpoint, unfavoriteAppEndpoint, updateFavoriteAppEndpoint } from '@/lib/api-schemas/home'
import { setAppFavorite, setFavoriteAppExpanded } from '@/lib/services/app-favorites'

/** PUT /api/v1/home/favorite-apps/{id} — add an app to my favourites. */
export const PUT = apiRoute(favoriteAppEndpoint, async ({ ctx, params }) => setAppFavorite(ctx, params.id, true))

/** PATCH /api/v1/home/favorite-apps/{id} — show its navigation open / closed in the side menu. */
export const PATCH = apiRoute(updateFavoriteAppEndpoint, async ({ ctx, params, body }) => setFavoriteAppExpanded(ctx, params.id, body.expanded))

/** DELETE /api/v1/home/favorite-apps/{id} — remove an app from my favourites. */
export const DELETE = apiRoute(unfavoriteAppEndpoint, async ({ ctx, params }) => setAppFavorite(ctx, params.id, false))
