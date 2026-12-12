import { apiRoute } from '@/lib/api/route'
import { getHomeReportWidgetDataEndpoint } from '@/lib/api-schemas/home'
import { getReportWidgetData, toGridId } from '@/lib/services/home-report-widgets'

/** GET /api/v1/home/report-widgets/{id}/data — run the widget live with my access. */
export const GET = apiRoute(getHomeReportWidgetDataEndpoint, async ({ ctx, params, query }) => getReportWidgetData(ctx, toGridId(params.id), { timezone: query.timezone }))
