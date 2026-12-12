import { apiRoute } from '@/lib/api/route'
import { favoriteReportEndpoint, unfavoriteReportEndpoint } from '@/lib/api-schemas/home'
import { setReportFavorite } from '@/lib/services/report-favorites'

/** PUT /api/v1/home/favorite-reports/{id} — add a report to my favourites. */
export const PUT = apiRoute(favoriteReportEndpoint, async ({ ctx, params }) => setReportFavorite(ctx, params.id, true))

/** DELETE /api/v1/home/favorite-reports/{id} — remove a report from my favourites. */
export const DELETE = apiRoute(unfavoriteReportEndpoint, async ({ ctx, params }) => setReportFavorite(ctx, params.id, false))
