import { apiRoute } from '@/lib/api/route'
import { listFavoriteAppsEndpoint } from '@/lib/api-schemas/home'
import { listFavoriteApps } from '@/lib/services/app-favorites'

/** GET /api/v1/home/favorite-apps — my favourite apps, in my order. */
export const GET = apiRoute(listFavoriteAppsEndpoint, async ({ ctx }) => listFavoriteApps(ctx))
