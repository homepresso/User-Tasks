import { apiRoute } from '@/lib/api/route'
import { listWorkspaceReportWidgetsEndpoint, shareWorkspaceReportWidgetEndpoint } from '@/lib/api-schemas/home'
import { listWorkspaceReportWidgets, shareReportWidgetToWorkspace } from '@/lib/services/home-report-widgets'

/** GET /api/v1/home/workspace-widgets — the workspace widget library (settings.edit). */
export const GET = apiRoute(listWorkspaceReportWidgetsEndpoint, async ({ ctx }) => listWorkspaceReportWidgets(ctx))

/** POST /api/v1/home/workspace-widgets — share a report widget to workspace dashboards. */
export const POST = apiRoute(shareWorkspaceReportWidgetEndpoint, async ({ ctx, body }) => shareReportWidgetToWorkspace(ctx, body))
