import { apiRoute } from '@/lib/api/route'
import { awayStatusEndpoint } from '@/lib/api-schemas/delegations'
import { awayStatus } from '@/lib/services/delegations'

/** GET /api/v1/out-of-office/away — which of some people are out of office now. */
export const GET = apiRoute(awayStatusEndpoint, async ({ ctx, query }) => ({ away: await awayStatus(ctx, String(query.user_ids ?? '').split(',').map((s) => s.trim()).filter(Boolean)) }))
