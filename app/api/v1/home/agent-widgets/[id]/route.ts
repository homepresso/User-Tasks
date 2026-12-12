import { apiRoute } from '@/lib/api/route'
import { removeHomeAgentWidgetEndpoint, updateHomeAgentWidgetEndpoint } from '@/lib/api-schemas/home'
import { removeAgentWidget, updateAgentWidget } from '@/lib/services/home-agent-widgets'

const keyOf = (id: string) => id.replace(/^agent:/, '')

/** PATCH /api/v1/home/agent-widgets/{id} — rename, resize or change its settings. */
export const PATCH = apiRoute(updateHomeAgentWidgetEndpoint, async ({ ctx, params, body }) => updateAgentWidget(ctx, keyOf(params.id), body))

/** DELETE /api/v1/home/agent-widgets/{id} — remove it from my Home. */
export const DELETE = apiRoute(removeHomeAgentWidgetEndpoint, async ({ ctx, params }) => removeAgentWidget(ctx, keyOf(params.id)))
