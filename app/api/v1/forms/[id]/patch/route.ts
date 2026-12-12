import { apiRoute } from '@/lib/api/route'
import { patchFormEndpoint } from '@/lib/api-schemas/forms'
import { patchForm } from '@/lib/services/form-patch'

/** POST /api/v1/forms/{id}/patch — layout / design edits in small steps (a new version, or the draft with save_to draft). */
export const POST = apiRoute(patchFormEndpoint, async ({ ctx, params, body }) => patchForm(ctx, params.id, body))
