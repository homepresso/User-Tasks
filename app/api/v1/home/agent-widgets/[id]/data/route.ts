import { apiRoute } from '@/lib/api/route'
import { getHomeAgentWidgetDataEndpoint } from '@/lib/api-schemas/home'
import { toAgentGridId } from '@/lib/home/agent-widgets'
import { getAgentWidgetData } from '@/lib/services/home-agent-widgets'

/** GET /api/v1/home/agent-widgets/{id}/data — read the widget now with my own scope. */
export const GET = apiRoute(getHomeAgentWidgetDataEndpoint, async ({ ctx, params }) => getAgentWidgetData(ctx, toAgentGridId(params.id)))
