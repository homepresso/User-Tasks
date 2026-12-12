import { apiRoute } from '@/lib/api/route'
import { listFavoriteReportsEndpoint } from '@/lib/api-schemas/home'
import { listFavoriteReports } from '@/lib/services/report-favorites'

/** GET /api/v1/home/favorite-reports — my favourite reports, in my order. */
export const GET = apiRoute(listFavoriteReportsEndpoint, async ({ ctx }) => listFavoriteReports(ctx))
