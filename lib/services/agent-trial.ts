/**
 * The workspace's agent trial credit (lib/agents/trial.ts) for the agent
 * designer, Agents → Costs & budgets and GET /agents/usage (`trial`).
 * Needs agents.view. Never carries the key — only whether the trial is on,
 * the credit, spend per day and which provider agents without one use.
 */
import { trialDailySpend, trialStatus, workspaceDefaultProvider, type TrialStatus } from '@/lib/agents/trial'
import { requirePerm, type ServiceContext } from './context'
import { serviceRoleClient } from './_shared'

export interface AgentTrialView extends TrialStatus {
  /** The workspace's own AI provider that agents with none chosen use (then the trial is not used). */
  default_provider: { id: string; name: string | null; type: string } | null
  /** Agents with no provider chosen run on the trial right now. */
  in_use: boolean
  /** USD per day (UTC) over the last `days` days. */
  daily: Array<{ day: string; cost_usd: number; calls: number; tokens: number }>
}

export async function agentTrialView(ctx: ServiceContext, days = 30): Promise<AgentTrialView> {
  requirePerm(ctx, 'agents.view')
  const db = await serviceRoleClient(ctx)
  const [status, own, daily] = await Promise.all([
    trialStatus(db as never, ctx.tenantId),
    workspaceDefaultProvider(db as never, ctx.tenantId).catch(() => null),
    trialDailySpend(db as never, ctx.tenantId, days).catch(() => []),
  ])
  return {
    ...status,
    default_provider: own ? { id: own.id, name: own.name, type: own.type } : null,
    in_use: status.enabled && status.eligible && !own,
    daily,
  }
}
