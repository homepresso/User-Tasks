/**
 * The UserTasks trial's meter (server only; lib/agents/trial.ts; used by the Agent: lib/assistants/engine.ts): reserve the
 * call's worst-case cost before every model call — atomically, in the
 * database (agent_trial_reserve locks the workspace's credit row) — and
 * settle the actual cost from the provider's reported usage after it.
 * Plus the per-workspace call rate limits.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { MeterRefusedError, type ModelCallMeter } from '@/lib/agent-executor'
import { rateLimit } from '@/lib/rate-limit'
import type { ModelPrice } from './pricing'
import { TRIAL_IN_USE_MESSAGE, estimateCallCost, trialCallCost, trialExhaustedMessage, trialUsageSplit, type TrialSettings } from './trial'

/* eslint-disable @typescript-eslint/no-explicit-any -- rpc results */

interface Reservation { id: string | null; reserved: number }

/** Seconds after which an unsettled reservation stops holding credit (a run lasts 15 minutes at most). */
const STALE_SECONDS = 20 * 60

export function createTrialMeter(params: {
  db: SupabaseClient
  tenantId: string
  agentId: string | null
  settings: TrialSettings
  price: ModelPrice
  /** Test seam. */
  limiter?: typeof rateLimit
}): ModelCallMeter {
  const { db, tenantId, agentId, settings, price } = params
  const limiter = params.limiter ?? rateLimit
  return {
    async reserve(body) {
      const minute = await limiter(`agent-trial:minute:${tenantId}`, { max: settings.callsPerMinute, windowMs: 60_000 })
      if (!minute.ok) throw new MeterRefusedError(`The UserTasks trial allows ${settings.callsPerMinute} model calls a minute per workspace — try again in ${Math.max(1, Math.ceil(minute.retryAfterMs / 1000))} s, or add your own model provider in Settings → Agent.`, 'rate_limited')
      const day = await limiter(`agent-trial:day:${tenantId}`, { max: settings.callsPerDay, windowMs: 86_400_000 })
      if (!day.ok) throw new MeterRefusedError(`The UserTasks trial allows ${settings.callsPerDay} model calls a day per workspace — try again tomorrow, or add your own model provider in Settings → Agent.`, 'rate_limited')
      const est = estimateCallCost(body, price)
      const { data, error } = await (db as any).rpc('agent_trial_reserve', {
        p_tenant_id: tenantId, p_amount: est.max, p_min_amount: est.min, p_budget: settings.budgetUsd, p_stale_seconds: STALE_SECONDS,
      })
      if (error) throw new Error(`agent_trial_reserve: ${error.message ?? 'failed'}`)
      if (!data?.ok) {
        if (data?.reason === 'exhausted') throw new MeterRefusedError(trialExhaustedMessage(settings.budgetUsd), 'budget')
        throw new MeterRefusedError(TRIAL_IN_USE_MESSAGE, 'budget')
      }
      return { id: String(data.reservation_id), reserved: Number(data.reserved_usd) || 0 } satisfies Reservation
    },
    async settle(reservation, outcome) {
      const r = (reservation ?? { id: null, reserved: 0 }) as Reservation
      // A call that succeeded without reporting usage is charged its reservation (never free).
      const cost = !outcome.ok ? 0 : outcome.usage ? trialCallCost(outcome.usage, price) : r.reserved
      const usage = !outcome.ok ? null : outcome.usage ? trialUsageSplit(outcome.usage) : {}
      const { error } = await (db as any).rpc('agent_trial_settle', {
        p_reservation_id: r.id, p_tenant_id: tenantId, p_cost: cost, p_agent_id: agentId, p_model: settings.model, p_usage: usage,
      })
      if (error) throw new Error(`agent_trial_settle: ${error.message ?? 'failed'}`)
    },
  }
}
