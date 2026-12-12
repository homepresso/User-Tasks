import { apiRoute } from '@/lib/api/route'
import { getAgentInsightsEndpoint } from '@/lib/api-schemas/agents'
import { INSIGHT_BREAKDOWNS, type InsightBreakdown } from '@/lib/agents/insights'
import { agentInsights, INSIGHT_SECTIONS, type InsightSection } from '@/lib/services/agent-insights'
import { ServiceError } from '@/lib/services/context'

/** A comma-separated list of known values (400 for an unknown one). */
function listOf<T extends string>(raw: string | undefined, allowed: readonly T[], name: string): T[] | null {
  if (!raw) return null
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean)
  const bad = list.find((s) => !(allowed as readonly string[]).includes(s))
  if (bad) throw ServiceError.validation(`Unknown ${name} ${bad}: use ${allowed.join(', ')}`)
  return list as T[]
}

/** GET /api/v1/agents/insights — agent usage for the caller's scope (lib/services/agent-insights.ts decides what they may see). */
export const GET = apiRoute(getAgentInsightsEndpoint, async ({ ctx, query }) => agentInsights(ctx, {
  ...query,
  sections: listOf<InsightSection>(query.sections, INSIGHT_SECTIONS, 'section'),
  breakdowns: listOf<InsightBreakdown>(query.breakdowns, INSIGHT_BREAKDOWNS, 'breakdown'),
}))
