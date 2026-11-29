/**
 * The workspace's UserTasks trial credit (lib/agents/trial.ts) for
 * Agents → Costs & budgets and GET /agents/usage (`trial`). The trial powers
 * the built-in Agent (lib/assistants/trial.ts) only. Needs agents.view.
 * Never carries the key — only whether the trial is on, the credit, spend per
 * day and whether the Agent runs on it now.
 */
import { trialDailySpend, trialStatus, type TrialStatus } from '@/lib/agents/trial'
import { loadAssistantSettings } from '@/lib/assistants/settings'
import { assistantUsesTrial } from '@/lib/assistants/trial'
import { requirePerm, type ServiceContext } from './context'
import { serviceRoleClient } from './_shared'

export interface AgentTrialView extends TrialStatus {
  /** The built-in Agent runs on the trial right now (no provider of the workspace's own in Settings → Agent). */
  in_use: boolean
  /** USD per day (UTC) over the last `days` days. */
  daily: Array<{ day: string; cost_usd: number; calls: number; tokens: number }>
}

export async function agentTrialView(ctx: ServiceContext, days = 30): Promise<AgentTrialView> {
  requirePerm(ctx, 'agents.view')
  const db = await serviceRoleClient(ctx)
  const [status, onTrial, daily] = await Promise.all([
    trialStatus(db as never, ctx.tenantId),
    loadAssistantSettings(db as never, ctx.tenantId).then((row) => assistantUsesTrial(db as never, ctx.tenantId, row)).catch(() => false),
    trialDailySpend(db as never, ctx.tenantId, days).catch(() => []),
  ])
  return { ...status, in_use: status.enabled && status.eligible && onTrial, daily }
}
