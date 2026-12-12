import { apiRoute } from '@/lib/api/route'
import { layoutWorkflowEndpoint } from '@/lib/api-schemas/workflows'
import { layoutWorkflowDraft } from '@/lib/services/workflow-patch'

/** POST /api/v1/workflows/:id/layout — Tidy / move steps / sections / swimlanes in the draft (positions and groups only). */
export const POST = apiRoute(layoutWorkflowEndpoint, async ({ ctx, params, body }) => layoutWorkflowDraft(ctx, params.id, body))
