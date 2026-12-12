import { apiRoute } from '@/lib/api/route'
import { addHomeAgentWidgetEndpoint, listHomeAgentWidgetsEndpoint } from '@/lib/api-schemas/home'
import { addAgentWidget, listMyAgentWidgets } from '@/lib/services/home-agent-widgets'

/** GET /api/v1/home/agent-widgets — my agent insight widgets on Home. */
export const GET = apiRoute(listHomeAgentWidgetsEndpoint, async ({ ctx }) => listMyAgentWidgets(ctx))

/** POST /api/v1/home/agent-widgets — add an agent insight widget to my Home. */
export const POST = apiRoute(addHomeAgentWidgetEndpoint, async ({ ctx, body }) => addAgentWidget(ctx, body))
