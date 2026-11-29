import { apiRoute } from '@/lib/api/route'
import { listInstanceLimitHistoryEndpoint } from '@/lib/api-schemas/instance'
import { instanceLimitHistory } from '@/lib/services/instance-admin/limits'

/** Instance limit changes: instance admins only (404 for everyone else); see lib/api-schemas/instance.ts. */
export const GET = apiRoute(listInstanceLimitHistoryEndpoint, async ({ ctx, query }) => instanceLimitHistory(ctx, query))
