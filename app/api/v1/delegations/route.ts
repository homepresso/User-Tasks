import { apiRoute } from '@/lib/api/route'
import { createDelegationEndpoint, listDelegationsEndpoint } from '@/lib/api-schemas/delegations'
import { createDelegation, listDelegations } from '@/lib/services/delegations'

/** GET /api/v1/delegations — delegations and routing rules visible to the caller. */
export const GET = apiRoute(listDelegationsEndpoint, async ({ ctx, query }) => listDelegations(ctx, {
  delegator_id: query.delegator_id ?? null, delegate_id: query.delegate_id ?? null,
  active: query.active === 'true' ? true : query.active === 'false' ? false : null, limit: query.limit ?? null,
}))

/** POST /api/v1/delegations — create a delegation or routing rule. */
export const POST = apiRoute(createDelegationEndpoint, async ({ ctx, body }) => ({ delegation: await createDelegation(ctx, body) }))
