import { apiRoute } from '@/lib/api/route'
import { deleteDelegationEndpoint, getDelegationEndpoint, updateDelegationEndpoint } from '@/lib/api-schemas/delegations'
import { deleteDelegation, getDelegation, updateDelegation } from '@/lib/services/delegations'

/** GET /api/v1/delegations/{id} */
export const GET = apiRoute(getDelegationEndpoint, async ({ ctx, params }) => ({ delegation: await getDelegation(ctx, params.id) }))

/** PATCH /api/v1/delegations/{id} — send only what changes. */
export const PATCH = apiRoute(updateDelegationEndpoint, async ({ ctx, params, body }) => ({ delegation: await updateDelegation(ctx, params.id, body) }))

/** DELETE /api/v1/delegations/{id} */
export const DELETE = apiRoute(deleteDelegationEndpoint, async ({ ctx, params }) => deleteDelegation(ctx, params.id))
