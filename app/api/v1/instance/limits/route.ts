import { apiRoute } from '@/lib/api/route'
import { listInstanceLimitsEndpoint } from '@/lib/api-schemas/instance'
import { listInstanceLimits } from '@/lib/services/instance-admin/limits'

/** Instance limits: instance admins only (404 for everyone else); see lib/api-schemas/instance.ts. */
export const GET = apiRoute(listInstanceLimitsEndpoint, async ({ ctx, query }) => listInstanceLimits(ctx, query))
