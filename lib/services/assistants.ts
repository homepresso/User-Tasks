/**
 * The Agent (Settings → Agent, the Agent panel's availability,
 * /api/assistants/chat).
 *
 *  - getAssistantSettings / updateAssistantSettings / removeAssistantKey /
 *    testAssistantConnection: assistants.manage. The key is write-only: it is
 *    encrypted before it is stored, never returned (only "•••• last4"), never
 *    audited or logged. Changes and tests are audited (object type
 *    `workspace`, metadata.kind = 'ai_assistants').
 *  - getAssistantAvailability: any signed-in member, for themselves —
 *    booleans only (lib/assistants/config.ts resolveAvailability has the
 *    rule), their profile's panel name and starters (never its instructions,
 *    model or who), plus an opaque history key (sha-256 of user + workspace)
 *    the browser keys the stored conversation by. Nothing shows unless a key
 *    is configured AND the Agent is on AND the person is allowed.
 *  - Agent profiles (lib/assistants/profiles.ts) are part of the settings:
 *    assistants.manage reads and edits them; a profile's own key is
 *    encrypted into model_rule_keys under the profile id (write-only).
 *
 * Settings rows are read and written with the service-role client and an
 * explicit tenant filter (the key column is not granted to `authenticated`).
 */
import { resolveThinkingLevel, type ThinkingGroup, type ThinkingLevel } from '@/lib/agents/reasoning'
import { createHash } from 'node:crypto'
import { assertSafeEgressUrl } from '@/lib/egress-guard'
import { encryptSecret } from '@/lib/secret-crypto'
import { agentProviderKind, isAiProviderIntegration, type AgentProviderKind } from '@/lib/agents/provider'
import { modelEgressMessageFor } from '@/lib/agents/model-egress'
import { discoverModels } from '@/lib/agents/model-discovery'
import { lastFour, mergeAgentSettings, normalizeAgentSettings, normalizeLimits, resolveAvailability, storedAgentSettings, userAllowed, type AvailabilityUser } from '@/lib/assistants/config'
import {
  AssistantConfigError, loadAssistantSettings, loadIntegration, loadRuleKeys, presentSettings, resolveConnection, rowForRule, testConnection,
  type AssistantSettingsRow,
} from '@/lib/assistants/settings'
import { usageSnapshot } from '@/lib/assistants/limits'
import { assistantUsesTrial, effectiveAssistantSettings, profileUsesTrial, trialConnectionInfo, trialRow } from '@/lib/assistants/trial'
import { trialSettings, trialStatus } from '@/lib/agents/trial'
import { normalizeModelRules } from '@/lib/assistants/model-rules'
import {
  MAX_PROFILE_INSTRUCTIONS, MAX_PROFILES, PROFILE_AREAS, matchProfile, normalizeProfiles, profileLimits, profilesFromModelRules, profileTools,
  type ProfileArea,
} from '@/lib/assistants/profiles'
import {
  AGENT_TOOL_GROUPS, NO_ASSISTANTS, PROVIDER_PRESETS, formAssistantSetting, isAssistantProvider,
  type AgentToolGroup, type AssistantAvailability, type AssistantLimits, type AssistantSettingsInput, type AssistantSettingsView, type AssistantTrialView, type ProfileInput,
} from '@/lib/assistants/types'
import { requirePerm, ServiceError, type AnySupabaseClient, type ServiceContext } from './context'
import { audit, dbError, SECRET_PLACEHOLDER, serviceRoleClient } from './_shared'

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped table rows */

export const ASSISTANTS_SETTINGS_PATH = '/settings/assistants'

export interface AssistantIntegrationOption { id: string; name: string; type: string }

/** Media connections of the workspace that can transcribe (names only) for Settings → Agent → Dictation. */
async function transcriptionIntegrations(db: AnySupabaseClient, tenantId: string): Promise<AssistantIntegrationOption[]> {
  const { mediaProviderForType } = await import('@/lib/media/catalog')
  const { data } = await (db as any).from('integrations').select('id, name, type, is_active').eq('tenant_id', tenantId).order('name')
  return ((data ?? []) as any[])
    .filter((i) => i.is_active !== false && mediaProviderForType(i.type)?.capabilities.includes('transcribe'))
    .map((i) => ({ id: String(i.id), name: String(i.name ?? i.type), type: String(i.type ?? '') }))
}

/** AI provider integrations of the workspace (names only) for "use an existing connection". */
async function aiIntegrations(db: AnySupabaseClient, tenantId: string): Promise<AssistantIntegrationOption[]> {
  const { data } = await (db as any).from('integrations').select('id, name, type, config, is_active').eq('tenant_id', tenantId).order('name')
  return ((data ?? []) as any[])
    .filter((i) => i.is_active !== false && isAiProviderIntegration({ type: i.type, config: i.config }))
    .map((i) => ({ id: String(i.id), name: String(i.name ?? i.type), type: String(i.type ?? '') }))
}

/** The UserTasks trial's credit for this workspace (null: this server doesn't offer it). Never the key. */
export async function assistantTrialView(db: AnySupabaseClient, tenantId: string, inUse: boolean): Promise<AssistantTrialView | null> {
  if (!trialSettings().enabled) return null
  const t = await trialStatus(db as never, tenantId)
  return {
    in_use: inUse && t.eligible, eligible: t.eligible, label: t.label, model: t.model, budget_usd: t.budget_usd, spent_usd: t.spent_usd,
    remaining_usd: t.remaining_usd, used: t.used, warning: t.warning, exhausted: t.exhausted, message: t.message,
  }
}

/** The settings view plus the trial's credit (whether the Agent now runs on it). */
async function presentWithTrial(db: AnySupabaseClient, tenantId: string, row: AssistantSettingsRow | null): Promise<AssistantSettingsView> {
  const view = presentSettings(row)
  const onTrial = await assistantUsesTrial(db as never, tenantId, row).catch(() => false)
  const trial = await assistantTrialView(db, tenantId, onTrial).catch(() => null)
  return trial ? { ...view, trial } : view
}

export async function getAssistantSettings(ctx: ServiceContext): Promise<AssistantSettingsView & { integrations: AssistantIntegrationOption[]; transcription_integrations: AssistantIntegrationOption[]; agent_transcribes: boolean }> {
  requirePerm(ctx, 'assistants.manage')
  const db = await serviceRoleClient(ctx)
  const row = await loadAssistantSettings(db, ctx.tenantId)
  // On the UserTasks trial with nothing saved yet, the Agent is on (what a request does): the page shows the switch on.
  const onTrial = await assistantUsesTrial(db as never, ctx.tenantId, row).catch(() => false)
  const stored = presentSettings(row)
  const view = onTrial && !row ? { ...stored, agent: trialRow(ctx.tenantId, null).agent } : stored
  const trial = await assistantTrialView(db, ctx.tenantId, onTrial).catch(() => null)
  const { agentIntegrationType, transcriptionConfigured } = await import('@/lib/assistants/transcribe')
  const [usage, integrations, unpriced, transcription, ownType] = await Promise.all([
    usageSnapshot(db, ctx.tenantId, null, view.limits.cost_currency).catch(() => undefined),
    aiIntegrations(db, ctx.tenantId).catch(() => []),
    unpricedModels(db, ctx.tenantId, view).catch(() => []),
    transcriptionIntegrations(db, ctx.tenantId).catch(() => []),
    row ? agentIntegrationType(db, row).catch(() => null) : Promise.resolve(null),
  ])
  // Whether the Agent's own connection transcribes (the Dictation card's "Agent's connection" choice).
  const agentTranscribes = row ? transcriptionConfigured({ ...row, agent: { ...row.agent, dictation: { ...row.agent.dictation, integration_id: null } } }, ownType) : false
  return { ...view, ...(usage ? { usage } : {}), ...(unpriced.length ? { unpriced_models: unpriced } : {}), ...(trial ? { trial } : {}), integrations, transcription_integrations: transcription, agent_transcribes: agentTranscribes }
}

/**
 * The configured models (the default and the model rules with their own
 * provider) that have no price: the monthly cost cap can't count their use.
 * Models reached through an Integrations connection are not checked here.
 */
async function unpricedModels(db: AnySupabaseClient, tenantId: string, view: AssistantSettingsView): Promise<string[]> {
  if (!view.configured) return []
  const { resolvePrice } = await import('@/lib/agents/pricing')
  const { priceLayers } = await import('@/lib/agents/costs')
  const { providerDefaults } = await import('@/lib/assistants/config')
  const layers = await priceLayers(db, tenantId)
  const candidates: Array<[string, string]> = []
  if (view.key_source === 'key') candidates.push([view.provider, view.model || providerDefaults(view.provider).model])
  for (const rule of view.agent.profiles) {
    if (rule.connection === 'key' && rule.provider && rule.model) candidates.push([rule.provider, rule.model])
    else if (rule.connection === 'default' && view.key_source === 'key' && rule.model) candidates.push([view.provider, rule.model])
  }
  const out = new Set<string>()
  for (const [provider, model] of candidates) if (model && !resolvePrice(layers, provider, model)) out.add(model)
  return [...out]
}

/** A base URL the admin typed: absolute http(s), no credentials / query, a host the egress guard allows. */
export async function validateBaseUrl(raw: unknown): Promise<string | null> {
  const value = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!value) return null
  if (value.length > 500) throw ServiceError.validation('base_url is too long')
  let url: URL
  try { url = new URL(value) } catch { throw ServiceError.validation('base_url must be an absolute URL, e.g. https://api.openai.com') }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw ServiceError.validation('base_url must use https:// (or http:// for a local server)')
  if (url.username || url.password || url.search || url.hash) throw ServiceError.validation('base_url cannot contain credentials, a query or a fragment')
  try {
    await assertSafeEgressUrl(value)
  } catch (error) {
    // Say what to change: EGRESS_PRIVATE_ALLOW on self-hosted, a public HTTPS address on the cloud edition.
    const plain = modelEgressMessageFor(error, value)
    throw ServiceError.validation(plain ? `base_url is not allowed: ${plain}` : `base_url is not allowed: ${(error as Error).message}`)
  }
  return value
}

function newKey(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string') throw ServiceError.validation('api_key must be a string')
  const key = raw.trim()
  if (!key || key === SECRET_PLACEHOLDER) return null
  if (key.length > 1000 || /\s/.test(key)) throw ServiceError.validation('api_key is not a valid key')
  return key
}

export async function updateAssistantSettings(ctx: ServiceContext, input: AssistantSettingsInput): Promise<AssistantSettingsView> {
  requirePerm(ctx, 'assistants.manage')
  const db = await serviceRoleClient(ctx)
  const current = await loadAssistantSettings(db, ctx.tenantId)
  const patch: Record<string, any> = {}
  const changed: string[] = []

  if (input.provider !== undefined) {
    if (!isAssistantProvider(input.provider)) throw ServiceError.validation('Unknown provider')
    patch.provider = input.provider
  }
  const provider = patch.provider ?? current?.provider ?? 'openai'
  if (input.key_source !== undefined) {
    if (input.key_source !== 'key' && input.key_source !== 'integration') throw ServiceError.validation('key_source must be key or integration')
    patch.key_source = input.key_source
  }
  const keySource = patch.key_source ?? current?.key_source ?? 'key'
  if (input.integration_id !== undefined) {
    if (input.integration_id) {
      const options = await aiIntegrations(db, ctx.tenantId)
      if (!options.some((o) => o.id === input.integration_id)) throw ServiceError.validation('Pick an AI provider connection of this workspace (Integrations)')
    }
    patch.integration_id = input.integration_id || null
  }
  if (keySource === 'integration' && !(patch.integration_id ?? current?.integration_id)) throw ServiceError.validation('Pick the Integrations connection to use')
  if (input.base_url !== undefined) patch.base_url = await validateBaseUrl(input.base_url)
  if (keySource === 'key' && PROVIDER_PRESETS[provider as keyof typeof PROVIDER_PRESETS].baseUrl === 'required' && !(patch.base_url !== undefined ? patch.base_url : current?.base_url)) {
    throw ServiceError.validation(`${PROVIDER_PRESETS[provider as keyof typeof PROVIDER_PRESETS].label} needs a base URL`)
  }
  if (input.model !== undefined) {
    const model = String(input.model ?? '').trim()
    if (model.length > 200 || /[\s"'<>]/.test(model)) throw ServiceError.validation('model is not a valid model id')
    patch.model = model
  }
  const key = newKey(input.api_key)
  if (key) {
    patch.api_key = encryptSecret(key)
    patch.key_last4 = lastFour(key)
    changed.push('key')
  } else if (patch.provider && current?.provider && patch.provider !== current.provider && current.api_key && keySource === 'key') {
    // A key belongs to its provider: switching provider without a new key drops the old one.
    patch.api_key = null
    patch.key_last4 = null
    changed.push('key removed')
  }
  let ruleKeys: Record<string, string> | null = null
  if (input.agent !== undefined) {
    const { model_rules: legacyRules, ...agentInput } = input.agent
    const agentPatch: Record<string, unknown> = { ...agentInput }
    // Version 2 callers send model_rules: mapped to model-only profiles (same ids and keys).
    const profilesInput: ProfileInput[] | undefined = input.agent.profiles !== undefined ? input.agent.profiles
      : legacyRules !== undefined ? (Array.isArray(legacyRules) ? legacyRules.map((rule, i) => ({ ...profilesFromModelRules(normalizeModelRules([{ ...rule, id: rule?.id || `rule_${Date.now().toString(36)}_${i}` }]))[0], api_key: rule?.api_key })) : legacyRules as never)
      : undefined
    if (input.agent.dictation?.integration_id) {
      const options = await transcriptionIntegrations(db, ctx.tenantId)
      if (!options.some((o) => o.id === input.agent!.dictation!.integration_id)) throw ServiceError.validation('Pick a media connection of this workspace that can transcribe (Integrations)')
    }
    if (profilesInput !== undefined) {
      const prepared = await prepareProfiles(db, ctx.tenantId, current, profilesInput)
      agentPatch.profiles = prepared.profiles
      ruleKeys = prepared.keys
      if (prepared.keysChanged) changed.push('profile keys')
    }
    patch.capabilities = storedAgentSettings(mergeAgentSettings(current?.agent ?? normalizeAgentSettings({}), agentPatch))
  }
  if (input.limits !== undefined) patch.limits = normalizeLimits({ ...(current?.limits ?? {}), ...input.limits })
  for (const k of Object.keys(patch)) if (!['api_key', 'key_last4'].includes(k)) changed.push(k === 'capabilities' ? 'agent' : k)
  if (!Object.keys(patch).length) return presentWithTrial(db, ctx.tenantId, current)
  // A connection change voids the last test result.
  if (['provider', 'key_source', 'integration_id', 'base_url', 'model', 'api_key'].some((k) => k in patch)) {
    patch.last_test_status = null
    patch.last_test_message = null
    patch.last_tested_at = null
  }

  const row = { tenant_id: ctx.tenantId, ...patch, updated_by: ctx.actorId }
  const { error } = await (db as any).from('assistant_settings').upsert(row, { onConflict: 'tenant_id' })
  if (error) throw dbError(error)
  if (ruleKeys) {
    const { error: keyError } = await (db as any).from('assistant_settings').update({ model_rule_keys: ruleKeys }).eq('tenant_id', ctx.tenantId)
    if (keyError) throw ServiceError.validation(/model_rule_keys/.test(String(keyError.message)) ? 'Saving keys for Agent profiles needs database migration 20261231000001 — use the default connection or an Integrations connection for now' : keyError.message)
  }
  const saved = await loadAssistantSettings(db, ctx.tenantId)
  void audit(ctx, {
    objectType: 'workspace', objectId: ctx.tenantId, action: 'update',
    summary: `Agent settings changed (${[...new Set(changed)].join(', ')})`,
    metadata: { kind: 'ai_assistants', changed: [...new Set(changed)], provider: saved?.provider ?? null, agent: agentSummary(saved) },
  })
  return presentWithTrial(db, ctx.tenantId, saved)
}

/**
 * Profiles from the settings page, checked and with their keys: a new key is
 * encrypted into model_rule_keys under the profile id (only its last 4 kept on
 * the profile); an empty / placeholder key keeps the saved one; removed
 * profiles lose theirs.
 */
async function prepareProfiles(db: AnySupabaseClient, tenantId: string, current: AssistantSettingsRow | null, input: ProfileInput[]) {
  if (!Array.isArray(input)) throw ServiceError.validation('profiles must be a list')
  if (input.length > MAX_PROFILES) throw ServiceError.validation(`At most ${MAX_PROFILES} profiles`)
  const before = new Map((current?.agent.profiles ?? []).map((r) => [r.id, r]))
  const savedKeys = await loadRuleKeys(db as any, tenantId)
  const keys: Record<string, string> = {}
  let keysChanged = false
  const integrations = input.some((r) => r?.connection === 'integration') ? await aiIntegrations(db, tenantId) : []
  input.forEach((raw, i) => {
    if (typeof raw?.instructions === 'string' && raw.instructions.trim().length > MAX_PROFILE_INSTRUCTIONS) throw ServiceError.validation(`Profile ${i + 1}: instructions can be at most ${MAX_PROFILE_INSTRUCTIONS.toLocaleString('en')} characters`)
  })
  const rules = normalizeProfiles(input.map((r, i) => ({ ...r, id: r?.id || `profile_${Date.now().toString(36)}_${i}` })))
  for (const [i, rule] of rules.entries()) {
    const raw = input[i] ?? {}
    const where = `Profile ${i + 1} (${rule.name})`
    if (!rule.users.length && !rule.teams.length && !rule.roles.length) throw ServiceError.validation(`${where}: choose who it is for`)
    if (rule.model && (rule.model.length > 200 || /[\s"'<>]/.test(rule.model))) throw ServiceError.validation(`${where}: the model is not a valid model id`)
    if (rule.connection === 'integration' && !integrations.some((o) => o.id === rule.integration_id)) throw ServiceError.validation(`${where}: pick an AI provider connection of this workspace (Integrations)`)
    if (rule.connection === 'key') {
      if (!rule.provider) throw ServiceError.validation(`${where}: choose the provider`)
      if (raw.base_url !== undefined) rule.base_url = await validateBaseUrl(raw.base_url)
      if (PROVIDER_PRESETS[rule.provider].baseUrl === 'required' && !rule.base_url) throw ServiceError.validation(`${where}: ${PROVIDER_PRESETS[rule.provider].label} needs a base URL`)
      const prev = before.get(rule.id)
      const key = newKey(raw.api_key)
      if (key) { keys[rule.id] = encryptSecret(key); rule.key_last4 = lastFour(key); keysChanged = true }
      else if (savedKeys[rule.id] && prev?.connection === 'key' && prev.provider === rule.provider) { keys[rule.id] = savedKeys[rule.id]; rule.key_last4 = prev.key_last4 }
      else { rule.key_last4 = null; if (savedKeys[rule.id]) keysChanged = true }
      if (!keys[rule.id] && PROVIDER_PRESETS[rule.provider].keyRequired) throw ServiceError.validation(`${where}: enter the API key`)
    }
    // A connection change voids the rule's last test.
    const prev = before.get(rule.id)
    if (!prev || prev.connection !== rule.connection || prev.provider !== rule.provider || prev.model !== rule.model || prev.base_url !== rule.base_url || prev.integration_id !== rule.integration_id || keys[rule.id] !== savedKeys[rule.id]) {
      rule.last_test_status = null
      rule.last_test_message = null
    }
  }
  if (Object.keys(savedKeys).some((id) => !keys[id])) keysChanged = true
  return { profiles: rules, keys: keysChanged ? keys : null, keysChanged }
}

/** Test one profile's connection (assistants.manage). */
export async function testModelRuleConnection(ctx: ServiceContext, ruleId: string, fetchImpl?: typeof fetch): Promise<{ ok: boolean; message: string }> {
  requirePerm(ctx, 'assistants.manage')
  const db = await serviceRoleClient(ctx)
  const row = await loadAssistantSettings(db, ctx.tenantId)
  const rule = row?.agent.profiles.find((r) => r.id === ruleId)
  if (!row || !rule) throw ServiceError.notFound('Save the profile first')
  let outcome: { ok: boolean; message: string }
  try {
    const ruleRow = rowForRule(row, rule, rule.connection === 'key' ? await loadRuleKeys(db as any, ctx.tenantId) : {})
    if (ruleRow.key_source === 'key' && ruleRow.base_url) await validateBaseUrl(ruleRow.base_url)
    outcome = await testConnection(await resolveConnection(db, ruleRow), fetchImpl)
  } catch (error) {
    if (error instanceof AssistantConfigError || error instanceof ServiceError) outcome = { ok: false, message: error.message }
    else throw error
  }
  const profiles = row.agent.profiles.map((r) => (r.id === ruleId ? { ...r, last_test_status: outcome.ok ? 'ok' as const : 'failed' as const, last_test_message: outcome.message.slice(0, 500) } : r))
  await (db as any).from('assistant_settings').update({ capabilities: storedAgentSettings({ ...row.agent, profiles }) }).eq('tenant_id', ctx.tenantId)
  void audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'test', summary: `Agent profile connection test ${outcome.ok ? 'passed' : 'failed'}`, metadata: { kind: 'ai_assistants', profile: ruleId, ok: outcome.ok } })
  return outcome
}
export const testProfileConnection = testModelRuleConnection

export interface PersonPreview {
  user_id: string
  /** Can they use the Agent at all (the access list and the switch)? */
  allowed: boolean
  /** Their profile (first match, wherever it applies); null = the Default profile. */
  profile: { id: string; name: string; index: number; areas: ProfileArea[] } | null
  /** Back-compat (version 2 preview): the profile as a "rule". */
  rule: { id: string; label: string | null; index: number } | null
  source: 'profile' | 'default'
  provider: string
  model: string
  thinking_level: ThinkingLevel
  thinking_by_group: Partial<Record<ThinkingGroup, ThinkingLevel>>
  /** Help groups they get: the profile's (or the default's) switches AND their permissions. */
  help: Record<AgentToolGroup, boolean>
  /** Building help can change things (a build permission); otherwise it is read-only. */
  can_build: boolean
  limits: Pick<AssistantLimits, 'messages_per_user_per_day' | 'max_request_tokens' | 'monthly_cost_cap' | 'cost_currency'> & { profile_monthly_cost_cap: number | null }
  /** Where an area-restricted profile applies, which profile they get per area (only when it differs between areas). */
  by_area: Array<{ area: ProfileArea; profile: { id: string; name: string } | null }> | null
  has_instructions: boolean
  starters: string[]
}

/** "Who gets what": the profile, model, thinking level, help groups and limits one member gets (assistants.manage). */
export async function previewPersonModel(ctx: ServiceContext, userId: string): Promise<PersonPreview> {
  requirePerm(ctx, 'assistants.manage')
  const db = await serviceRoleClient(ctx)
  const { data: member } = await (db as any).from('user_memberships').select('user_id').eq('tenant_id', ctx.tenantId).eq('user_id', userId).maybeSingle()
  if (!member) throw ServiceError.notFound('Not a member of this workspace')
  const row = await loadAssistantSettings(db, ctx.tenantId)
  const view = presentSettings(row)
  const { memberPermissions } = await import('./members')
  const permissions = await memberPermissions({ ...ctx, supabase: db, db } as ServiceContext, userId).catch(() => new Set<string>())
  const user = await availabilityUser(db, ctx.tenantId, userId, permissions)
  const person = { userId, roleIds: user.roleIds, teamIds: user.teamIds }
  const profiles = view.agent.profiles
  const profile = matchProfile(profiles, person)
  const defaults = PROVIDER_PRESETS[view.provider]
  // The level the person gets: the profile's → (per help group) → the default card's.
  const groups = view.agent.thinking_levels ?? {}
  const thinking = (group?: ThinkingGroup) => resolveThinkingLevel({ rule: profile?.thinking_level, group: group ? groups[group] : null, base: view.agent.thinking_level })
  const byGroup = Object.fromEntries((['designer', 'form', 'task'] as const).filter((g) => groups[g]).map((g) => [g, thinking(g)])) as Partial<Record<ThinkingGroup, ThinkingLevel>>
  // Help groups exactly as a request decides them (the profile's switches, then permissions).
  const availability = resolveAvailability({ provider: view.provider, usable: true, agent: view.agent }, user, {})
  const switches = profileTools(view.agent.tools, profile)
  const help = Object.fromEntries(AGENT_TOOL_GROUPS.map((g) => [g, availability.agent && (g === 'designer' ? switches.designer : g === 'form' ? availability.form : availability[g])])) as Record<AgentToolGroup, boolean>
  const limits = profileLimits(view.limits, profile)
  const perArea = PROFILE_AREAS.map((area) => { const p = matchProfile(profiles, person, area); return { area, profile: p ? { id: p.id, name: p.name } : null } })
  const varies = new Set(perArea.map((a) => a.profile?.id ?? '')).size > 1
  const provider = !profile ? view.provider : profile.connection === 'key' ? profile.provider ?? view.provider : profile.connection === 'integration' ? 'integration' : view.provider
  const model = profile ? profile.model || view.model || defaults.defaultModel : view.model || defaults.defaultModel
  return {
    user_id: userId,
    allowed: view.agent.enabled && userAllowed(view.agent, user),
    profile: profile ? { id: profile.id, name: profile.name, index: profiles.indexOf(profile), areas: profile.areas } : null,
    rule: profile ? { id: profile.id, label: profile.name, index: profiles.indexOf(profile) } : null,
    source: profile ? 'profile' : 'default',
    provider,
    model,
    thinking_level: thinking(),
    thinking_by_group: byGroup,
    help,
    can_build: availability.designer,
    limits: { messages_per_user_per_day: limits.messages_per_user_per_day, max_request_tokens: limits.max_request_tokens, monthly_cost_cap: limits.monthly_cost_cap, cost_currency: limits.cost_currency, profile_monthly_cost_cap: profile?.limits.monthly_cost_cap ?? null },
    by_area: varies ? perArea : null,
    has_instructions: Boolean(profile?.instructions),
    starters: profile?.starters ?? [],
  }
}

function agentSummary(row: AssistantSettingsRow | null) {
  if (!row) return null
  return { enabled: row.agent.enabled, restricted: row.agent.roles.length + row.agent.teams.length > 0, tools: row.agent.tools, profiles: row.agent.profiles.map((p) => p.name) }
}

export async function removeAssistantKey(ctx: ServiceContext): Promise<AssistantSettingsView> {
  requirePerm(ctx, 'assistants.manage')
  const db = await serviceRoleClient(ctx)
  const { error } = await (db as any).from('assistant_settings').update({ api_key: null, key_last4: null, last_test_status: null, last_test_message: null, last_tested_at: null, updated_by: ctx.actorId }).eq('tenant_id', ctx.tenantId)
  if (error) throw dbError(error)
  void audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'update', summary: 'Agent key removed', metadata: { kind: 'ai_assistants', changed: ['key removed'] } })
  return presentWithTrial(db, ctx.tenantId, await loadAssistantSettings(db, ctx.tenantId))
}

/**
 * The models a self-hosted model server lists, for Settings → Agent's model
 * suggestions: the given Integrations connection (an Ollama / OpenAI-compatible
 * one of this workspace), else the saved own-key connection when its provider
 * is Ollama or OpenAI-compatible. Other providers: [] (the preset's list
 * applies). GET {base}/models through modelFetch (egress policy).
 */
export async function discoverAssistantModels(ctx: ServiceContext, integrationId?: string | null): Promise<{ ok: boolean; models: string[]; message: string }> {
  requirePerm(ctx, 'assistants.manage')
  const db = await serviceRoleClient(ctx)
  const none = { ok: true, models: [] as string[], message: '' }
  if (integrationId) {
    const integration = await loadIntegration(db, ctx.tenantId, integrationId)
    if (!integration) return { ok: false, models: [], message: 'Connection not found' }
    const kind = agentProviderKind(integration.type, integration.config.base_url)
    if (kind !== 'ollama' && kind !== 'other') return none
    const found = await discoverModels(integration)
    return { ok: found.ok, models: found.models, message: found.message }
  }
  const row = await loadAssistantSettings(db, ctx.tenantId)
  if (!row || row.key_source !== 'key' || (row.provider !== 'ollama' && row.provider !== 'other')) return none
  try {
    const conn = await resolveConnection(db, row)
    const found = await discoverModels({ kind: conn.provider, url: conn.url, headers: conn.headers })
    return { ok: found.ok, models: found.models, message: found.message }
  } catch (error) {
    if (error instanceof AssistantConfigError) return { ok: false, models: [], message: error.message }
    throw error
  }
}

export async function testAssistantConnection(ctx: ServiceContext, fetchImpl?: typeof fetch): Promise<{ ok: boolean; message: string }> {
  requirePerm(ctx, 'assistants.manage')
  const db = await serviceRoleClient(ctx)
  const row = await loadAssistantSettings(db, ctx.tenantId)
  if (!row) throw ServiceError.validation('Save the provider and key first')
  let outcome: { ok: boolean; message: string }
  try {
    const conn = await resolveConnection(db, row)
    if (row.key_source === 'key' && row.base_url) await validateBaseUrl(row.base_url)
    outcome = await testConnection(conn, fetchImpl)
  } catch (error) {
    if (error instanceof AssistantConfigError || error instanceof ServiceError) outcome = { ok: false, message: error.message }
    else throw error
  }
  await (db as any).from('assistant_settings').update({ last_test_status: outcome.ok ? 'ok' : 'failed', last_test_message: outcome.message.slice(0, 1000), last_tested_at: new Date().toISOString() }).eq('tenant_id', ctx.tenantId)
  void audit(ctx, { objectType: 'workspace', objectId: ctx.tenantId, action: 'test', summary: `Agent connection test ${outcome.ok ? 'passed' : 'failed'}`, metadata: { kind: 'ai_assistants', ok: outcome.ok } })
  return outcome
}

/* ── Availability ──────────────────────────────────────────────────── */

/** The person's role ids and team ids in the workspace (service client, explicit filters). */
export async function availabilityUser(db: AnySupabaseClient, tenantId: string, userId: string, permissions: ReadonlySet<string>): Promise<AvailabilityUser> {
  const [roles, memberships] = await Promise.all([
    (db as any).from('user_roles').select('role_id').eq('tenant_id', tenantId).eq('user_id', userId),
    (db as any).from('user_teams').select('team_id').eq('user_id', userId),
  ])
  const teamIds = ((memberships?.data ?? []) as any[]).map((r) => String(r.team_id))
  let tenantTeams: string[] = []
  if (teamIds.length) {
    const { data } = await (db as any).from('teams').select('id').eq('tenant_id', tenantId).in('id', teamIds)
    tenantTeams = ((data ?? []) as any[]).map((t) => String(t.id))
  }
  return { userId, permissions, roleIds: ((roles?.data ?? []) as any[]).map((r) => String(r.role_id)), teamIds: tenantTeams }
}

/** The form's own assistant setting (layout.assistant) — of a reusable form or a task's form. */
async function formSettingFor(db: AnySupabaseClient, tenantId: string, target: { formId?: string | null; taskId?: string | null }) {
  if (target.formId) {
    const { data } = await (db as any).from('forms').select('layout').eq('id', target.formId).eq('tenant_id', tenantId).maybeSingle()
    return { known: Boolean(data), setting: formAssistantSetting(data?.layout) }
  }
  if (target.taskId) {
    const { data } = await (db as any).from('tasks').select('metadata').eq('id', target.taskId).eq('tenant_id', tenantId).maybeSingle()
    return { known: Boolean(data), setting: formAssistantSetting(data?.metadata?.form_layout) }
  }
  return { known: false, setting: null }
}

/**
 * The browser's key for the person's stored conversation: sha-256 of user +
 * workspace (opaque, so neither id lands in browser storage, and a workspace
 * switch or another person on the same browser gets a different conversation).
 */
export function agentHistoryKey(userId: string, tenantId: string): string {
  return createHash('sha256').update(`usertasks-agent:v1:${userId}:${tenantId}`).digest('hex').slice(0, 32)
}

/**
 * What the signed-in person may use here (lib/assistants/types
 * AssistantAvailability). `formId` / `taskId` narrow form help to a form (its
 * own setting) or a task (its form's setting). Never throws for "not
 * configured": all false.
 */
export async function getAssistantAvailability(ctx: ServiceContext, target: { formId?: string | null; taskId?: string | null; area?: ProfileArea | null; dictation?: boolean } = {}): Promise<AssistantAvailability> {
  if (!ctx.actorId || !ctx.permissions) return { ...NO_ASSISTANTS }
  const db = await serviceRoleClient(ctx)
  // The workspace's own settings, or (no provider of its own, cloud) the UserTasks trial's.
  const effective = await effectiveAssistantSettings(db, ctx.tenantId, await loadAssistantSettings(db, ctx.tenantId).catch(() => null)).catch(() => null)
  const row = effective?.row ?? null
  const settings = effective?.availability ?? null
  if (!settings?.usable) return { ...NO_ASSISTANTS }
  const [user, form] = await Promise.all([
    availabilityUser(db, ctx.tenantId, ctx.actorId, ctx.permissions),
    formSettingFor(db, ctx.tenantId, target),
  ])
  // The profile follows the screen's area: a task / form target is that area; otherwise the panel says.
  const area = target.taskId ? 'tasks' : target.formId ? 'forms' : target.area ?? null
  const resolved = resolveAvailability(settings, user, { formKnown: form.known, formSetting: form.setting, area })
  // On the UserTasks trial: the credit left (the panel shows the 80% warning / credit-used message).
  const trial = effective?.trial && resolved.agent ? await assistantTrialView(db, ctx.tenantId, true).catch(() => null) : null
  const availability = trial ? { ...resolved, trial } : resolved
  if (!target.dictation || !availability.agent || !row) return availability
  return { ...availability, dictation: await dictationFor(db, row) }
}

/** The panel's dictation settings (null: off). The provider is looked up only when the engine can use it. */
async function dictationFor(db: AnySupabaseClient, row: AssistantSettingsRow) {
  const { clientDictation } = await import('@/lib/assistants/dictation')
  const settings = row.agent.dictation
  if (!settings.enabled) return null
  if (settings.engine === 'browser') return clientDictation(settings, false)
  const { agentIntegrationType, transcriptionConfigured } = await import('@/lib/assistants/transcribe')
  const type = settings.integration_id ? null : await agentIntegrationType(db, row).catch(() => null)
  return clientDictation(settings, transcriptionConfigured(row, type))
}

/* ── Dictation ─────────────────────────────────────────────────────── */

/**
 * Transcribe one dictation recording for the signed-in person
 * (/api/assistants/transcribe): only when the Agent is available to them and
 * dictation can use the provider (engine provider / auto); the workspace's
 * monthly cost cap applies. The audio is held in memory for the call only.
 */
export async function transcribeDictation(ctx: ServiceContext, audio: { bytes: Uint8Array; mime_type: string }, language: string, fetchImpl?: typeof fetch): Promise<{ text: string }> {
  if (!ctx.actorId || !ctx.permissions) throw ServiceError.forbidden('The Agent is not available to you')
  const availability = await getAssistantAvailability(ctx, { dictation: true })
  if (!availability.agent) throw ServiceError.forbidden('The Agent is not available to you')
  if (!availability.dictation) throw ServiceError.forbidden('Dictation is turned off for the Agent')
  if (!availability.dictation.provider) throw ServiceError.forbidden('Dictation does not use a transcription provider in this workspace')
  const db = await serviceRoleClient(ctx)
  const row = await loadAssistantSettings(db, ctx.tenantId)
  if (!row) throw ServiceError.forbidden('The Agent is not available to you')
  const { checkAssistantLimits, AssistantLimitError } = await import('@/lib/assistants/limits')
  try {
    // The workspace's monthly cost cap (dictation isn't a message: the daily message limit doesn't apply).
    await checkAssistantLimits(db, ctx.tenantId, ctx.actorId, { ...row.limits, messages_per_user_per_day: 0 })
  } catch (error) {
    if (error instanceof AssistantLimitError) throw new ServiceError('rate_limited', error.message)
    throw error
  }
  const { resolveTranscriptionSource, transcribeRecording, DictationUnavailableError } = await import('@/lib/assistants/transcribe')
  const { providerLanguage, recordingFileName } = await import('@/lib/assistants/dictation')
  try {
    const source = await resolveTranscriptionSource(db, row)
    const result = await transcribeRecording(source, { name: recordingFileName(audio.mime_type), mime_type: audio.mime_type.split(';')[0], bytes: audio.bytes }, {
      language: providerLanguage(row.agent.dictation.language || language),
      fetchImpl,
    })
    return { text: result.text }
  } catch (error) {
    if (error instanceof DictationUnavailableError) throw new ServiceError('internal', error.message, { status: 503 })
    const { MediaProviderError } = await import('@/lib/media/types')
    if (error instanceof MediaProviderError) throw new ServiceError('internal', `The transcription provider failed: ${error.message}`, { status: 502 })
    throw error
  }
}

/* ── Attachments ───────────────────────────────────────────────────── */

/**
 * How the signed-in person's attachments are converted (null: the Agent is
 * not available to them): whether their model takes images, whether it reads
 * PDFs itself (lib/agents/pdf-input — Claude only over Anthropic's native
 * Messages API), and the instance's OCR for images / scanned pages when it
 * can't see.
 */
export async function attachmentUploadOptions(ctx: ServiceContext): Promise<{ vision: boolean; ocr: ((bytes: Buffer) => Promise<string>) | null; pdf: { maxPages: number } | null } | null> {
  if (!ctx.actorId || !ctx.permissions) return null
  const availability = await getAssistantAvailability(ctx)
  if (!availability.agent) return null
  const db = await serviceRoleClient(ctx)
  const effective = await effectiveAssistantSettings(db, ctx.tenantId, await loadAssistantSettings(db, ctx.tenantId))
  const row = effective.row
  if (!row) return null
  const { modelAcceptsImages } = await import('@/lib/assistants/engine')
  const { resolvePersonModel } = await import('@/lib/assistants/profiles')
  const { pdfInputSupport, supportsPdfInput } = await import('@/lib/agents/pdf-input')
  const user = await availabilityUser(db, ctx.tenantId, ctx.actorId, ctx.permissions)
  const person = { userId: ctx.actorId, roleIds: user.roleIds, teamIds: user.teamIds }
  // The person's actual connection (an Integrations connection names its provider only here); the model choice when it can't be resolved.
  let resolved: { provider: AgentProviderKind | string; model: string; url: string | null }
  if (effective.trial && profileUsesTrial(matchProfile(row.agent.profiles, person))) resolved = trialConnectionInfo()
  else try {
    const { resolvePersonConnection } = await import('@/lib/assistants/settings')
    const { connection } = await resolvePersonConnection(db, row, person)
    resolved = { provider: connection.provider, model: connection.model, url: connection.url }
  } catch {
    const choice = resolvePersonModel(row, person)
    resolved = { provider: choice.provider, model: choice.model, url: null }
  }
  const vision = modelAcceptsImages(resolved.provider as AgentProviderKind, resolved.model)
  // PDFs whole only where the chat will send them whole: Claude needs the native Messages API (its URL decides).
  let pdf: { maxPages: number } | null = null
  const support = pdfInputSupport(resolved.provider, resolved.model)
  if (support) {
    const { useAnthropicNative } = await import('@/lib/agents/anthropic-messages')
    const native = resolved.url ? useAnthropicNative(resolved.provider as AgentProviderKind, resolved.url) : false
    if (supportsPdfInput(resolved.provider, resolved.model, { native })) pdf = { maxPages: support.maxPages }
  }
  let ocr: ((bytes: Buffer) => Promise<string>) | null = null
  if (!vision) {
    const { instanceTesseractAvailable, openOcrProvider } = await import('@/lib/documents/ocr')
    if (await instanceTesseractAvailable().catch(() => false)) {
      ocr = async (bytes) => {
        const provider = await openOcrProvider('eng')
        try { return (await provider.recognize(bytes, { languages: 'eng' })).text } finally { await provider.close?.() }
      }
    }
  }
  return { vision, ocr, pdf }
}
