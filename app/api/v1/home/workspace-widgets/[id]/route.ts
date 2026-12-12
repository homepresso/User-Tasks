import { apiRoute } from '@/lib/api/route'
import { removeWorkspaceReportWidgetEndpoint, updateWorkspaceReportWidgetEndpoint } from '@/lib/api-schemas/home'
import { removeWorkspaceReportWidget, updateWorkspaceReportWidget } from '@/lib/services/home-report-widgets'

const keyOf = (id: string) => id.replace(/^ws:/, '')

/** PATCH /api/v1/home/workspace-widgets/{id} — rename, resize, default-on / lock. */
export const PATCH = apiRoute(updateWorkspaceReportWidgetEndpoint, async ({ ctx, params, body }) => updateWorkspaceReportWidget(ctx, keyOf(params.id), body))

/** DELETE /api/v1/home/workspace-widgets/{id} — remove it from workspace dashboards. */
export const DELETE = apiRoute(removeWorkspaceReportWidgetEndpoint, async ({ ctx, params }) => removeWorkspaceReportWidget(ctx, keyOf(params.id)))
