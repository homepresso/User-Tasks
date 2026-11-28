import { apiRoute } from '@/lib/api/route'
import { addWorkspaceDomainEndpoint, listWorkspaceDomainsEndpoint } from '@/lib/api-schemas/workspace-domains'
import { addWorkspaceDomain, listWorkspaceDomains } from '@/lib/services/workspace-domains'

/** GET /api/v1/workspace/domains */
export const GET = apiRoute(listWorkspaceDomainsEndpoint, async ({ ctx }) => ({ domains: await listWorkspaceDomains(ctx) }))

/** POST /api/v1/workspace/domains — { domain } (settings.edit; audited). */
export const POST = apiRoute(addWorkspaceDomainEndpoint, async ({ ctx, body }) => ({ domain: await addWorkspaceDomain(ctx, body) }))
