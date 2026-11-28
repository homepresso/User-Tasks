import { apiRoute } from '@/lib/api/route'
import { removeWorkspaceDomainEndpoint } from '@/lib/api-schemas/workspace-domains'
import { removeWorkspaceDomain } from '@/lib/services/workspace-domains'

/** DELETE /api/v1/workspace/domains/{id} (settings.edit; audited). */
export const DELETE = apiRoute(removeWorkspaceDomainEndpoint, async ({ ctx, params }) => removeWorkspaceDomain(ctx, params.id))
