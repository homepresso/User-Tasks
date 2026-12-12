import { apiRoute } from '@/lib/api/route'
import { removeHomeReportWidgetEndpoint, updateHomeReportWidgetEndpoint } from '@/lib/api-schemas/home'
import { removePersonalReportWidget, updatePersonalReportWidget } from '@/lib/services/home-report-widgets'

const keyOf = (id: string) => id.replace(/^report:/, '')

/** PATCH /api/v1/home/report-widgets/{id} — rename / change pinned filters. */
export const PATCH = apiRoute(updateHomeReportWidgetEndpoint, async ({ ctx, params, body }) => updatePersonalReportWidget(ctx, keyOf(params.id), body))

/** DELETE /api/v1/home/report-widgets/{id} — remove it from my Home. */
export const DELETE = apiRoute(removeHomeReportWidgetEndpoint, async ({ ctx, params }) => removePersonalReportWidget(ctx, keyOf(params.id)))
