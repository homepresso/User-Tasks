import { apiRoute } from '@/lib/api/route'
import { clearOutOfOfficeEndpoint, getOutOfOfficeEndpoint, setOutOfOfficeEndpoint } from '@/lib/api-schemas/delegations'
import { clearOutOfOffice, getOutOfOffice, setOutOfOffice } from '@/lib/services/delegations'

/** GET /api/v1/out-of-office — a person's out of office, delegate and routing rules (you by default). */
export const GET = apiRoute(getOutOfOfficeEndpoint, async ({ ctx, query }) => ({ out_of_office: await getOutOfOffice(ctx, { user_id: query.user_id ?? null }) }))

/** PUT /api/v1/out-of-office — turn it on / off and configure it. */
export const PUT = apiRoute(setOutOfOfficeEndpoint, async ({ ctx, body }) => {
  const { sync, ...view } = await setOutOfOffice(ctx, body)
  return { out_of_office: view, sync }
})

/** DELETE /api/v1/out-of-office — turn it off. */
export const DELETE = apiRoute(clearOutOfOfficeEndpoint, async ({ ctx, query }) => {
  const { sync: _sync, ...view } = await clearOutOfOffice(ctx, { user_id: query.user_id ?? null })
  void _sync
  return { out_of_office: view }
})
