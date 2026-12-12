import { apiRoute } from '@/lib/api/route'
import { appRunStatusEndpoint } from '@/lib/api-schemas/apps'
import { getAppRunStatus } from '@/lib/services/app-run-status'

/** POST /api/v1/apps/runs/status — background app action runs by ticket (long poll; lib/services/app-run-status.ts). */
export const maxDuration = 60
export const POST = apiRoute(appRunStatusEndpoint, async ({ ctx, body }) => getAppRunStatus(ctx, body))
