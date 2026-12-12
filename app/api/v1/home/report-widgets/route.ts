import { apiRoute } from '@/lib/api/route'
import { addHomeReportWidgetEndpoint, listHomeReportWidgetsEndpoint } from '@/lib/api-schemas/home'
import { addPersonalReportWidget, listMyReportWidgets } from '@/lib/services/home-report-widgets'

/** GET /api/v1/home/report-widgets — my report widgets and the workspace widgets I can add. */
export const GET = apiRoute(listHomeReportWidgetsEndpoint, async ({ ctx }) => listMyReportWidgets(ctx))

/** POST /api/v1/home/report-widgets — add a report widget to my Home. */
export const POST = apiRoute(addHomeReportWidgetEndpoint, async ({ ctx, body }) => addPersonalReportWidget(ctx, body))
