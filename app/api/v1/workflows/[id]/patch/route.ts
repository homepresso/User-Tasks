import { apiRoute } from '@/lib/api/route'
import { patchWorkflowEndpoint } from '@/lib/api-schemas/workflows'
import { patchWorkflowDraft } from '@/lib/services/workflow-patch'

/** POST /api/v1/workflows/:id/patch — edit steps and connections of the draft by id (validated; nothing saved on failure). */
export const POST = apiRoute(patchWorkflowEndpoint, async ({ ctx, params, body }) => patchWorkflowDraft(ctx, params.id, body))
