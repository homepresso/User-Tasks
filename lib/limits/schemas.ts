import { z } from 'zod'
import { LIMIT_CATEGORIES } from './registry'

/** Request shapes of /api/v1/instance/limits (pure: shared by lib/api-schemas and the service). */

const uuid = z.string().uuid()

export const limitsListQuery = z.object({
  workspace_id: uuid.optional().describe('Show values as they apply to this workspace (its overrides)'),
  category: z.enum(LIMIT_CATEGORIES).optional().describe('Only this category'),
  q: z.string().max(200).optional().describe('Search keys, labels, descriptions and environment variable names'),
})

export const limitChangeBody = z.object({
  value: z.union([z.number(), z.string().max(40)]).describe('The new value, in the limit\'s unit'),
  workspace_id: uuid.optional().describe('Override for this workspace only (limits that allow it)'),
  reason: z.string().max(1000).optional().describe('Why (recorded in the instance admin audit trail)'),
})

export const limitResetQuery = z.object({
  workspace_id: uuid.optional().describe('Remove this workspace\'s override instead of the instance value'),
  reason: z.string().max(1000).optional().describe('Why (recorded in the instance admin audit trail)'),
})

export const limitHistoryQuery = z.object({
  key: z.string().max(100).optional().describe('Only this limit'),
  workspace_id: uuid.optional().describe('Only this workspace\'s overrides'),
  limit: z.coerce.number().int().min(1).max(200).optional().describe('Entries (1-200, default 50)'),
})
