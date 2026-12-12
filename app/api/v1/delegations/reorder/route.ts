import { apiRoute } from '@/lib/api/route'
import { reorderDelegationsEndpoint } from '@/lib/api-schemas/delegations'
import { reorderDelegations } from '@/lib/services/delegations'

/** POST /api/v1/delegations/reorder — the order a person's rules are tried in. */
export const POST = apiRoute(reorderDelegationsEndpoint, async ({ ctx, body }) => reorderDelegations(ctx, body))
