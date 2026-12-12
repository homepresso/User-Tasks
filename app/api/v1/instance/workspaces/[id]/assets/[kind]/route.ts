import { apiRoute } from '@/lib/api/route'
import { listInstanceWorkspaceInventoryEndpoint } from '@/lib/api-schemas/instance'
import { readInstanceWorkspaceInventory } from '@/lib/services/instance-admin'

/** Instance admin (cloud admin) API: instance admins only (404 for everyone else); see lib/api-schemas/instance.ts. */
export const GET = apiRoute(listInstanceWorkspaceInventoryEndpoint, async ({ ctx, params, query }) => readInstanceWorkspaceInventory(ctx, params.id, params.kind, query, { via: 'api' }))
