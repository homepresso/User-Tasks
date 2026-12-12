import { apiRoute } from '@/lib/api/route'
import { reorderWorkspaceReportWidgetsEndpoint } from '@/lib/api-schemas/home'
import { reorderWorkspaceReportWidgets } from '@/lib/services/home-report-widgets'

/** PUT /api/v1/home/workspace-widgets/order — re-order the library. */
export const PUT = apiRoute(reorderWorkspaceReportWidgetsEndpoint, async ({ ctx, body }) => reorderWorkspaceReportWidgets(ctx, body.keys))
