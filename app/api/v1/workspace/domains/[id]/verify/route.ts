import { apiRoute } from '@/lib/api/route'
import { verifyWorkspaceDomainEndpoint } from '@/lib/api-schemas/workspace-domains'
import { verifyWorkspaceDomain } from '@/lib/services/workspace-domains'

/** POST /api/v1/workspace/domains/{id}/verify (settings.edit; audited when verified). */
export const POST = apiRoute(verifyWorkspaceDomainEndpoint, async ({ ctx, params }) => ({ domain: await verifyWorkspaceDomain(ctx, params.id) }))
