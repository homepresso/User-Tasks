/**
 * The Agent on the UserTasks trial (server only; lib/agents/trial.ts).
 *
 * The built-in Agent (the in-product assistant) runs on the platform's trial
 * model when the workspace has no usable provider of its own in
 * Settings → Agent (assistant_settings is per workspace, and so is the
 * credit: agent_trial_credits is keyed by tenant). A brand-new cloud
 * workspace with nothing set up gets a working Agent, on for everyone
 * (the Default profile's switches); once an admin saves settings, their
 * on / off switch and access list apply, and saving a provider replaces the
 * trial (the credit left stays).
 *
 * Every model call is metered (createTrialMeter: atomic reserve / settle,
 * the per-workspace call limits, the exhausted message) and capped at the
 * trial's max tokens per call; the model is always the trial model. The key
 * is only in the connection headers of the turn (trialConnection), never in
 * a view, a usage row or a log. User-built agents never use the trial.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ModelCallMeter } from '@/lib/agent-executor'
import { TRIAL_BASE_URL, TRIAL_PROVIDER, trialEndpoint, trialPrice, trialSettings, workspaceTrialEligible } from '@/lib/agents/trial'
import { createTrialMeter } from '@/lib/agents/trial-meter'
import type { AvailabilitySettings } from './config'
import { normalizeRow, rowLooksUsable, type AssistantConnection, type AssistantSettingsRow } from './settings'

type Env = Record<string, string | undefined>

export { TRIAL_PROVIDER }

/** The Agent of this workspace runs on the trial: no usable provider of its own, the instance offers the trial, the workspace may use it. */
export async function assistantUsesTrial(db: SupabaseClient, tenantId: string, row: AssistantSettingsRow | null, env: Env = process.env): Promise<boolean> {
  if (rowLooksUsable(row)) return false
  if (!trialSettings(env).enabled) return false
  return workspaceTrialEligible(db, tenantId).catch(() => false)
}

/**
 * The settings row the trial runs with: the workspace's own (its switch,
 * access list, profiles, limits), or — nothing saved yet — the defaults with
 * the Agent ON, so a new workspace's Agent just works.
 */
export function trialRow(tenantId: string, row: AssistantSettingsRow | null): AssistantSettingsRow {
  return row ?? normalizeRow({ tenant_id: tenantId, provider: 'anthropic', key_source: 'key', model: '', capabilities: { version: 2, enabled: true } })!
}

/** What the availability rule sees: the workspace's own settings, or (on the trial) usable with the trial row's switches. */
export async function effectiveAssistantSettings(db: SupabaseClient, tenantId: string, row: AssistantSettingsRow | null, env: Env = process.env): Promise<{ row: AssistantSettingsRow | null; availability: AvailabilitySettings | null; trial: boolean }> {
  if (await assistantUsesTrial(db, tenantId, row, env)) {
    const effective = trialRow(tenantId, row)
    return { row: effective, availability: { provider: 'anthropic', usable: true, agent: effective.agent }, trial: true }
  }
  return { row, availability: row ? { provider: row.provider, usable: rowLooksUsable(row), agent: row.agent } : null, trial: false }
}

/** On the trial, a profile with its own connection (key / integration) keeps it; the Default profile and "default connection" profiles use the trial. */
export function profileUsesTrial(profile: { connection: string } | null | undefined): boolean {
  return !profile || profile.connection === 'default'
}

/** The trial's connection for one turn: the trial model, its per-call output cap, the key in the headers only. */
export function trialConnection(env: Env = process.env): AssistantConnection & { trial: true } {
  const settings = trialSettings(env)
  const { url, headers } = trialEndpoint(env)
  return { provider: 'anthropic', model: settings.model, url, headers, baseUrl: TRIAL_BASE_URL, maxOutputTokens: settings.maxTokensPerCall, trial: true }
}

/** The provider / model / URL of the trial without its headers (attachment options, previews). */
export function trialConnectionInfo(env: Env = process.env): { provider: 'anthropic'; model: string; url: string } {
  return { provider: 'anthropic', model: trialSettings(env).model, url: `${TRIAL_BASE_URL}/v1/chat/completions` }
}

/** The meter for the Agent's trial calls (null: the trial is not available, so no call may run). */
export function assistantTrialMeter(db: SupabaseClient, tenantId: string, env: Env = process.env): ModelCallMeter | null {
  const settings = trialSettings(env)
  const price = trialPrice(settings.model, env)
  if (!settings.enabled || !price) return null
  return createTrialMeter({ db, tenantId, agentId: null, settings, price })
}
