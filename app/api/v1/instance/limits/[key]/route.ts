import { apiRoute } from '@/lib/api/route'
import { getInstanceLimitEndpoint, resetInstanceLimitEndpoint, setInstanceLimitEndpoint } from '@/lib/api-schemas/instance'
import { changeInstanceLimit, getInstanceLimit, resetInstanceLimitFor } from '@/lib/services/instance-admin/limits'

/** One instance limit: instance admins only (404 for everyone else); see lib/api-schemas/instance.ts. */
export const GET = apiRoute(getInstanceLimitEndpoint, async ({ ctx, params, query }) => getInstanceLimit(ctx, params.key, query))
export const PUT = apiRoute(setInstanceLimitEndpoint, async ({ ctx, params, body }) => changeInstanceLimit(ctx, params.key, body))
export const DELETE = apiRoute(resetInstanceLimitEndpoint, async ({ ctx, params, query }) => resetInstanceLimitFor(ctx, params.key, query))
