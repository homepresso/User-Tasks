/**
 * One preparation of an agent run for every caller (server only): the test
 * console (/api/agents/execute), REST execute, the agent queue, the Run
 * Agent workflow step and evaluations. It replaces four hand-copied config
 * builders that had drifted (prompt text, table names, `|| 0.7` turning a
 * temperature of 0 into 0.7, no tenant check on the integration).
 *
 *  - loadAgentForRun(): the agent of the tenant, active, with ITS tenant's
 *    integration (a foreign integration_id is refused), decrypted.
 *  - buildAgentRun(): system prompt, tools (agent tools + derived builtins,
 *    deduplicated), provider endpoint / auth / params, limits, approval
 *    list, output variables and the in-process tool runtime.
 *  - checkDailyBudget(): the agent's and the workspace's token / cost budgets.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { BUILTIN_TOOL_DEFS, type AgentTool } from '@/lib/agent-tool-defs'
import type { AgentConfig, ExecuteAgentOptions } from '@/lib/agent-executor'
import { buildAgentAccessPrompt, getAgentBuiltinToolNames, normalizeAgentOutputConfig, type NormalizedAgentOutputConfig } from '@/lib/agent-knowledge'
import { decryptSensitiveFields } from '@/lib/secret-fields'
import { getConnectorDefinition } from '@/lib/connectors/registry'
import { referenceRisk, type ReferenceRisk } from '@/lib/connectors/reference-risk'
import { DEFAULT_MODEL, providerAllowsNoKey, resolveAgentEndpoint, type AgentProviderKind } from './provider'
import { permissionsResolver, type AgentToolRuntime } from './tools/runtime'
import { limitValue } from '@/lib/limits/state'
import { TRIAL_INTEGRATION_ID, TRIAL_PROVIDER, trialEndpoint, trialPrice, trialSettings, workspaceDefaultProvider, workspaceTrialEligible } from './trial'
import { createTrialMeter } from './trial-meter'

export class AgentRunError extends Error {
  constructor(message: string, readonly status = 400, readonly code: 'not_found' | 'inactive' | 'no_integration' | 'no_key' | 'budget' | 'invalid' = 'invalid') {
    super(message)
    this.name = 'AgentRunError'
  }
}

export interface LoadedAgent {
  agent: Record<string, any>
  /** The agent's provider (decrypted). A trial run has a key-less stand-in here (TRIAL_INTEGRATION_ID). */
  integration: { id: string; type: string; config: Record<string, any> }
  /** The run uses the platform's trial model (lib/agents/trial.ts): metered, key from the server env only. */
  trial?: boolean
  /** The provider was not chosen on the agent: the workspace's own (first) AI provider. */
  workspaceDefault?: boolean
}

/**
 * An agent with no provider chosen: the workspace's own AI provider (the
 * first one added), else the agent trial when the instance offers it and the
 * workspace may use it, else none.
 */
async function defaultProvider(db: SupabaseClient, tenantId: string): Promise<Pick<LoadedAgent, 'integration' | 'trial' | 'workspaceDefault'> | null> {
  const own = await workspaceDefaultProvider(db, tenantId)
  if (own) return { integration: { id: own.id, type: own.type, config: own.config }, workspaceDefault: true }
  if (!trialSettings().enabled || !(await workspaceTrialEligible(db, tenantId).catch(() => false))) return null
  // A key-less stand-in: the base URL makes file handling treat it as Claude; the key is added in buildTrialRun only.
  return { integration: { id: TRIAL_INTEGRATION_ID, type: TRIAL_PROVIDER, config: { base_url: 'https://api.anthropic.com' } }, trial: true }
}

/**
 * Platform caps (whatever an agent row says). Iterations and output tokens
 * are instance limits (agents.max_iterations_cap / agents.max_tokens_cap,
 * defaults 50 and 128,000; per workspace); the duration cap is fixed (the
 * agent queue's stale-run recovery is derived from it).
 */
export const AGENT_CAPS = {
  get maxIterations() { return limitValue('agents.max_iterations_cap') },
  get maxTokens() { return limitValue('agents.max_tokens_cap') },
  maxDurationMs: 15 * 60_000,
}

/** The tenant's agent and its (same-tenant) integration, decrypted. */
export async function loadAgentForRun(db: SupabaseClient, tenantId: string, agentId: string, options: { allowInactive?: boolean; version?: number | null } = {}): Promise<LoadedAgent> {
  const { data: live } = await (db as any).from('agents').select('*').eq('id', agentId).eq('tenant_id', tenantId).maybeSingle()
  if (!live) throw new AgentRunError('Agent not found', 404, 'not_found')
  if (live.is_active === false && !options.allowInactive) throw new AgentRunError('Agent is inactive', 400, 'inactive')
  const agent = options.version ? await pinnedAgent(db, tenantId, live, options.version) : live
  if (!agent.integration_id) {
    const fallback = await defaultProvider(db, tenantId)
    if (fallback) return { agent, ...fallback }
    throw new AgentRunError('Agent has no AI provider configured. Add one via Integrations and select it on the agent.', 400, 'no_integration')
  }
  const { data: integration } = await (db as any).from('integrations').select('id, type, config, tenant_id, is_active')
    .eq('id', agent.integration_id).eq('tenant_id', tenantId).maybeSingle()
  if (!integration?.config) throw new AgentRunError('The agent\'s AI provider integration was not found in this workspace', 400, 'no_integration')
  if (integration.is_active === false) throw new AgentRunError('The agent\'s AI provider integration is inactive', 400, 'no_integration')
  const config = decryptSensitiveFields(integration.config) as Record<string, any>
  const resolved = { id: integration.id, type: String(integration.type ?? ''), config }
  if (!resolveAgentEndpoint(resolved).apiKey && !providerAllowsNoKey(resolved)) {
    throw new AgentRunError('No API key found in the agent\'s AI provider integration', 400, 'no_key')
  }
  return { agent, integration: resolved }
}

/**
 * The agent as saved in version `version` (a published workflow's pin): the
 * version's snapshot over the live row (id, tenant, creator, active flag stay
 * live — deactivating an agent stops pinned runs too). Snapshots never change,
 * so restoring / rolling back the agent does not change what a pin runs.
 */
export async function pinnedAgent(db: SupabaseClient, tenantId: string, live: Record<string, any>, version: number): Promise<Record<string, any>> {
  const pin = Math.floor(Number(version))
  if (!Number.isFinite(pin) || pin < 1) return live
  if (Number(live.version) === pin) return live
  const { data: row } = await (db as any).from('agent_versions').select('snapshot').eq('tenant_id', tenantId).eq('agent_id', live.id).eq('version', pin).maybeSingle()
  if (!row?.snapshot || typeof row.snapshot !== 'object') {
    throw new AgentRunError(`Version ${pin} of agent "${live.name}" (pinned by the published workflow) was not found — publish the workflow again to pin the current version`, 400, 'not_found')
  }
  return { ...live, ...row.snapshot, id: live.id, tenant_id: live.tenant_id, created_by: live.created_by, is_active: live.is_active, version: pin }
}

function finite(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** Clamp an integer setting: absent / invalid → fallback. */
export function intSetting(value: unknown, fallback: number, min: number, max: number): number {
  const n = finite(value)
  if (n === null) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

/** `value` limited by a connection's max_output_tokens (when it sets a positive one). */
export function capToConnection(value: number, connectionMax: unknown): number {
  const cap = intSetting(connectionMax, 0, 0, AGENT_CAPS.maxTokens)
  return cap > 0 ? Math.min(value, cap) : value
}

/** The agent's instructions (no safety preamble / output block: the executor adds those). */
export function buildSystemPrompt(agent: Record<string, any>, outputConfig: NormalizedAgentOutputConfig, tableNames: string[] = []): string {
  const parts: string[] = []
  if (agent.role) parts.push(`You are ${agent.role}.`)
  if (agent.task) parts.push(`Your task: ${agent.task}`)
  if (agent.boundaries) parts.push(`Boundaries and rules:\n${agent.boundaries}`)
  const access = buildAgentAccessPrompt(outputConfig, tableNames).trim()
  if (access) parts.push(access)
  if (agent.system_prompt) parts.push(String(agent.system_prompt))
  return parts.join('\n\n') || 'You are a helpful assistant.'
}

export interface PreparedAgentRun {
  config: AgentConfig
  outputConfig: NormalizedAgentOutputConfig
  provider: AgentProviderKind
  /** Options for executeAgent (merge with the caller's onEvent / signal / attachments). */
  options: Pick<ExecuteAgentOptions, 'toolRuntime' | 'outputVariables' | 'strictOutputs' | 'maxRunTokens' | 'maxToolCalls' | 'approvalTools' | 'maxDurationMs' | 'meter'>
  /** Provider recorded on the run (TRIAL_PROVIDER for a trial run; else the endpoint's kind). */
  recordProvider: string
  runtime: AgentToolRuntime
}

export async function buildAgentRun(params: {
  db: SupabaseClient
  tenantId: string
  loaded: LoadedAgent
  actingUserId: string | null
  /** Run Agent "share context": adds read/write shared facts tools. */
  includeSharedContext?: boolean
  /** Overrides from the caller (Run Agent node, REST body) — clamped to the platform caps. */
  overrides?: { maxIterations?: unknown; maxDurationMs?: unknown }
  traceId?: string | null
  signal?: AbortSignal
}): Promise<PreparedAgentRun> {
  const { db, tenantId, loaded, actingUserId } = params
  const a = loaded.agent
  const outputConfig = normalizeAgentOutputConfig(a.output_config)

  let tableNames: string[] = []
  if (outputConfig.data_access.mode === 'selected' && outputConfig.data_access.table_ids.length > 0) {
    const { data: tables } = await (db as any).from('custom_tables').select('id, name').eq('tenant_id', tenantId).in('id', outputConfig.data_access.table_ids)
    tableNames = (tables ?? []).filter((t: any) => t?.name).map((t: any) => {
      const grant = outputConfig.data_access.grants.find((g) => g.table_id === t.id)
      const ops = grant ? (['read', 'insert', 'update', 'delete'] as const).filter((op) => grant[op]) : []
      return `${String(t.name)} (${ops.join(', ')})`
    })
  }

  const builtinNames = getAgentBuiltinToolNames(outputConfig, { includeSharedContext: Boolean(params.includeSharedContext) })
  const stored: AgentTool[] = await withReferenceRisks(db, tenantId,
    (Array.isArray(a.tools) ? a.tools : []).filter((t: any) => t && typeof t === 'object' && typeof t.name === 'string'))
  const tools: AgentTool[] = [
    ...stored,
    ...BUILTIN_TOOL_DEFS.filter((bt) => builtinNames.includes(bt.name) && !stored.some((t) => t.name === bt.name)),
  ]

  const temperature = finite(a.temperature)
  if (loaded.trial) return buildTrialRun({ ...params, outputConfig, tools, systemPrompt: buildSystemPrompt(a, outputConfig, tableNames), temperature })
  const endpoint = resolveAgentEndpoint(loaded.integration)
  const config: AgentConfig = {
    baseUrl: String(loaded.integration.config.base_url ?? ''),
    apiKey: endpoint.apiKey,
    // The agent's model → the connection's own model (Baseten stores one) → the provider default.
    model: String(a.model ?? '').trim() || String(loaded.integration.config.default_model ?? '').trim() || DEFAULT_MODEL[endpoint.kind] || 'gpt-4.1',
    systemPrompt: buildSystemPrompt(a, outputConfig, tableNames),
    temperature: temperature === null ? null : Math.max(0, Math.min(2, temperature)),
    // A model server's own output limit (the connection's "Max output tokens") caps the agent's.
    maxTokens: capToConnection(intSetting(a.max_tokens, 4096, 1, limitValue('agents.max_tokens_cap', { tenantId })), loaded.integration.config.max_output_tokens),
    maxIterations: intSetting(params.overrides?.maxIterations ?? a.max_iterations, 10, 1, limitValue('agents.max_iterations_cap', { tenantId })),
    tools,
    provider: endpoint.kind,
    endpoint: { url: endpoint.url, headers: endpoint.headers },
  }

  const runtime = toolRuntime(params, outputConfig)

  return {
    config, outputConfig, provider: endpoint.kind, recordProvider: endpoint.kind, runtime,
    options: {
      toolRuntime: runtime,
      outputVariables: outputConfig.variables,
      strictOutputs: outputConfig.strict_outputs,
      maxRunTokens: outputConfig.limits.max_run_tokens,
      maxToolCalls: outputConfig.limits.max_tool_calls,
      approvalTools: outputConfig.approval.tools,
      maxDurationMs: intSetting(params.overrides?.maxDurationMs, 300_000, 1_000, AGENT_CAPS.maxDurationMs),
    },
  }
}

function toolRuntime(params: { db: SupabaseClient; tenantId: string; loaded: LoadedAgent; actingUserId: string | null; traceId?: string | null; signal?: AbortSignal }, outputConfig: NormalizedAgentOutputConfig): AgentToolRuntime {
  const serviceDb = () => params.db
  return {
    tenantId: params.tenantId, agentId: String(params.loaded.agent.id), actingUserId: params.actingUserId, outputConfig, db: serviceDb,
    permissions: permissionsResolver(serviceDb, params.tenantId, params.actingUserId),
    traceId: params.traceId ?? null,
    allowedHosts: outputConfig.egress.allowed_hosts,
    generatedFiles: [],
    signal: params.signal,
  }
}

/**
 * A run on the agent trial: the trial model (whatever model the agent
 * names: it applies once the workspace has its own provider), the per-call
 * max-tokens cap, the key in the endpoint headers only, and the meter.
 */
function buildTrialRun(params: Parameters<typeof buildAgentRun>[0] & { outputConfig: NormalizedAgentOutputConfig; tools: AgentTool[]; systemPrompt: string; temperature: number | null }): PreparedAgentRun {
  const settings = trialSettings()
  const price = trialPrice(settings.model)
  if (!settings.enabled || !price) throw new AgentRunError('The agent trial is not available on this server. Add your own model provider in Integrations and select it on the agent.', 400, 'no_integration')
  const { db, tenantId, loaded, outputConfig } = params
  const a = loaded.agent
  const endpoint = trialEndpoint()
  const config: AgentConfig = {
    baseUrl: '',
    apiKey: '',
    model: settings.model,
    systemPrompt: params.systemPrompt,
    temperature: params.temperature === null ? null : Math.max(0, Math.min(2, params.temperature)),
    maxTokens: Math.min(intSetting(a.max_tokens, 4096, 1, AGENT_CAPS.maxTokens), settings.maxTokensPerCall),
    maxIterations: intSetting(params.overrides?.maxIterations ?? a.max_iterations, 10, 1, AGENT_CAPS.maxIterations),
    tools: params.tools,
    provider: 'anthropic',
    endpoint,
  }
  const runtime = toolRuntime(params, outputConfig)
  return {
    config, outputConfig, provider: 'anthropic', recordProvider: TRIAL_PROVIDER, runtime,
    options: {
      toolRuntime: runtime,
      outputVariables: outputConfig.variables,
      strictOutputs: outputConfig.strict_outputs,
      maxRunTokens: outputConfig.limits.max_run_tokens,
      maxToolCalls: outputConfig.limits.max_tool_calls,
      approvalTools: outputConfig.approval.tools,
      maxDurationMs: intSetting(params.overrides?.maxDurationMs, 300_000, 1_000, AGENT_CAPS.maxDurationMs),
      meter: createTrialMeter({ db, tenantId, agentId: String(a.id ?? '') || null, settings, price }),
    },
  }
}

/**
 * Reference tools get their reference's current risk (never the stored
 * tool's own claim): a destructive one always waits for approval
 * (toolNeedsApproval). A reference that cannot be read keeps no risk.
 */
export async function withReferenceRisks(db: SupabaseClient, tenantId: string, tools: AgentTool[]): Promise<AgentTool[]> {
  const ids = Array.from(new Set(tools.filter((t) => t.type === 'reference' && t.referenceId).map((t) => String(t.referenceId))))
  const risks = new Map<string, ReferenceRisk>()
  if (ids.length) {
    const { data } = await (db as any).from('integration_references')
      .select('id, request_config, integration:integrations(type)').eq('tenant_id', tenantId).in('id', ids)
    for (const row of (data ?? []) as any[]) {
      const type = row?.integration?.type
      const risk = referenceRisk(row, type ? getConnectorDefinition(String(type)) : null)
      if (risk) risks.set(String(row.id), risk)
    }
  }
  return tools.map((tool) => {
    if (tool.type !== 'reference') return tool
    const { risk: _claimed, ...rest } = tool
    const risk = tool.referenceId ? risks.get(String(tool.referenceId)) : undefined
    return risk ? { ...rest, risk } : rest
  })
}

/**
 * Refuse a run when the agent's or the workspace's token / cost budget (day:
 * rolling 24 hours, month: calendar month UTC) is spent (lib/agents/costs.ts).
 */
export async function checkDailyBudget(db: SupabaseClient, tenantId: string, agentId: string, outputConfig: NormalizedAgentOutputConfig): Promise<void> {
  const { checkBudgets, BudgetExceededError } = await import('./costs')
  try {
    await checkBudgets(db, tenantId, agentId, outputConfig)
  } catch (error) {
    if (error instanceof BudgetExceededError) throw new AgentRunError(error.message, 429, 'budget')
    throw error
  }
}
