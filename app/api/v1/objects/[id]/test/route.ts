import { apiRoute } from '@/lib/api/route'
import { testObjectEndpoint } from '@/lib/api-schemas/integrations'
import { testObject } from '@/lib/services/objects'

/** POST /api/v1/objects/{id}/test — run the object (or the given sources) with sample inputs. */
export const POST = apiRoute(testObjectEndpoint, async ({ ctx, params, body }) => testObject(ctx, params.id, body))
