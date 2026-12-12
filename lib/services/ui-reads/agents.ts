import { z } from 'zod'
import { getDb } from '../context'
import { check, defineRead, id, NO_ARGS, type UiRead } from './define'
import { COST_SOURCES, PERIOD_PRESETS } from '@/lib/agents/cost-breakdown'
import { discoverModels } from '@/lib/agents/model-discovery'
import { agentProviderKind } from '@/lib/agents/provider'
import { decryptSensitiveFields } from '@/lib/secret-fields'
import { agentTrialView } from '../agent-trial'
import { agentInsights, INSIGHT_SECTIONS } from '../agent-insights'
import { INSIGHT_BREAKDOWNS, INSIGHT_INCLUDE, INSIGHT_LEADERBOARDS, INSIGHT_MEASURES, INSIGHT_SCOPES, INSIGHT_STACKS } from '@/lib/agents/insights'
import { canAccessObject, deniedObjectIds, filterAccessibleObjects } from '../object-access'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows as the browser read them */


/**
 * AI agents: list, designer (agent + its pickers), runs list/stats/detail.
 * Object grants on agents (lib/services/object-access) trim the list, and an
 * agent the reader has no grant on reads as missing (no runs, versions, tests
 * or usage either).
 */

const canSee = (ctx: Parameters<typeof canAccessObject>[0], agentId: string) => canAccessObject(ctx, 'agent', agentId, 'view')

const RUNS_PAGE_SIZE = 25

export const reads = {
  'agents.list': defineRead({
    args: NO_ARGS,
    perm: 'agents.view',
    run: async (ctx) => filterAccessibleObjects(ctx, 'agent', (check(await (getDb(ctx) as any).from('agents')
      .select('*, integration:integrations(id, name, type)')
      .order('updated_at', { ascending: false })) ?? []) as any[]),
  }),

  'agents.get': defineRead({
    args: z.object({ id }),
    perm: 'agents.view',
    run: async (ctx, { id }) => {
      if (!(await canSee(ctx, id))) return null
      const { data } = await (getDb(ctx) as any).from('agents').select('*').eq('id', id).maybeSingle()
      return data
    },
  }),

  'agents.meta': defineRead({
    args: z.object({ id }),
    perm: 'agents.view',
    run: async (ctx, { id }) => {
      if (!(await canSee(ctx, id))) return null
      const { data } = await (getDb(ctx) as any).from('agents').select('id, name, model').eq('id', id).maybeSingle()
      return data as { id: string; name: string; model: string | null } | null
    },
  }),

  /** Pickers the agent designer offers (integrations, references, data tables, workflows, teams). */
  'agents.designerOptions': defineRead({
    args: NO_ARGS,
    perm: 'agents.view',
    run: async (ctx) => {
      const db = getDb(ctx) as any
      const [integrations, references, dataTables, workflows, teams, mcpServers, members] = await Promise.all([
        db.from('integrations').select('id, name, type, config').eq('is_active', true).order('name'),
        // integration_references has no `method` column — it lives in request_config.
        db.from('integration_references').select('id, name, description, request_config, integration:integrations(id, name)').order('name'),
        db.from('custom_tables').select('id, name, description, created_at, updated_at').order('updated_at', { ascending: false }),
        db.from('workflows').select('id, name, description, trigger_type, is_active, created_at, updated_at').order('updated_at', { ascending: false }),
        db.from('teams').select('id, name, description, created_at, updated_at').order('updated_at', { ascending: false }),
        db.from('mcp_servers').select('id, name, url, is_active, tools_cache').order('name'),
        db.from('user_memberships').select('user_id, user:users!user_memberships_user_id_fkey(id, display_name, email)').eq('tenant_id', ctx.tenantId).eq('is_active', true).limit(500),
      ])
      // Security trimming: restricted integrations (and their references) and tables the reader has no grant on.
      const [deniedIntegrations, visibleTables] = await Promise.all([
        deniedObjectIds(ctx, 'integration', 'view'),
        filterAccessibleObjects(ctx, 'data_table', (dataTables.data ?? []) as any[]),
      ])
      const integrationRows = ((integrations.data ?? []) as any[]).filter((i) => !deniedIntegrations.has(String(i.id)))
      const referenceRows = ((references.data ?? []) as any[]).filter((r) => !deniedIntegrations.has(String(r.integration?.id ?? '')))
      const { isAiProviderIntegration, agentProviderKind } = await import('@/lib/agents/provider')
      const { getConnectorDefinition } = await import('@/lib/connectors/registry')
      return {
        // Only what the pickers need: never the (encrypted) credentials.
        integrations: integrationRows.map((i) => {
          const def = getConnectorDefinition(String(i.type ?? ''))
          const modelField = def?.fields?.find((f: any) => f.key === 'default_model') as any
          return {
            id: i.id, name: i.name, type: i.type,
            config: { base_url: i.config?.base_url ?? null },
            is_ai: isAiProviderIntegration(i),
            provider: agentProviderKind(i.type, i.config?.base_url),
            // The connection's own model first (a Baseten dedicated deployment's name), then the preset's suggestions.
            models: Array.from(new Set([
              ...(typeof i.config?.default_model === 'string' && i.config.default_model ? [String(i.config.default_model)] : []),
              // (A dedicated Baseten deployment serves only its own model: no Model API suggestions.)
              ...(Array.isArray(modelField?.options) && !(i.type === 'baseten' && !String(i.config?.base_url ?? '').startsWith('https://inference.baseten.co')) ? modelField.options.map((o: any) => String(o.value)) : []),
            ])),
          }
        }),
        mcpServers: (mcpServers.data ?? []) as any[],
        members: ((members.data ?? []) as any[]).map((m) => ({ id: m.user_id, name: m.user?.display_name || m.user?.email || m.user_id })),
        references: (referenceRows as Array<{ request_config?: { method?: string } | null }>)
          .map((r) => ({ ...r, method: r.request_config?.method ?? 'GET' })) as any[],
        dataTables: visibleTables,
        workflows: (workflows.data ?? []) as any[],
        teams: (teams.data ?? []) as any[],
      }
    },
  }),

  /**
   * The models a self-hosted model server lists (Ollama, an OpenAI-compatible
   * connection), for the agent designer's model suggestions. GET {base}/models
   * through modelFetch (egress policy); other providers get [] (their
   * preset's list is in designerOptions). Never returns the key.
   */
  'agents.providerModels': defineRead({
    args: z.object({ integrationId: id }),
    perm: ['agents.edit', 'agents.create'],
    run: async (ctx, { integrationId }) => {
      let query = (getDb(ctx) as any).from('integrations').select('id, type, config, is_active').eq('id', integrationId)
      if (ctx.tenantId) query = query.eq('tenant_id', ctx.tenantId)
      const { data } = await query.maybeSingle()
      if (data && !(await canAccessObject(ctx, 'integration', String(data.id), 'view'))) return { ok: false, models: [] as string[], message: 'Connection not found' }
      if (!data?.config || data.is_active === false) return { ok: false, models: [] as string[], message: 'Connection not found' }
      const kind = agentProviderKind(data.type, data.config?.base_url)
      if (kind !== 'ollama' && kind !== 'other') return { ok: true, models: [] as string[], message: '' }
      const found = await discoverModels({ type: data.type, config: decryptSensitiveFields(data.config) as Record<string, unknown> })
      return { ok: found.ok, models: found.models, message: found.message }
    },
  }),

  'agents.runs': defineRead({
    args: z.object({ agentId: id, status: z.string().max(50).optional(), page: z.number().int().min(0).max(10_000) }),
    perm: 'agents.view',
    run: async (ctx, { agentId, status, page }) => {
      if (!(await canSee(ctx, agentId))) return { rows: [] as any[], total: 0 }
      let query = (getDb(ctx) as any).from('agent_runs')
        .select('id, status, model, input_message, iterations, total_tokens, cost_amount, cost_currency, cost_status, duration_ms, caller_type, started_at, created_at, error', { count: 'exact' })
        .eq('agent_id', agentId)
        .order('created_at', { ascending: false })
        .range(page * RUNS_PAGE_SIZE, page * RUNS_PAGE_SIZE + RUNS_PAGE_SIZE - 1)
      if (status) query = query.eq('status', status)
      const { data, count } = await query
      return { rows: (data ?? []) as any[], total: (count ?? 0) as number }
    },
  }),

  /** Quick stats over the agent's latest 1000 runs (computed here, not in the browser). */
  'agents.runStats': defineRead({
    args: z.object({ agentId: id }),
    perm: 'agents.view',
    run: async (ctx, { agentId }) => {
      if (!(await canSee(ctx, agentId))) return { total: 0, completed: 0, failed: 0, awaitingApproval: 0, totalTokens: 0, avgDuration: 0 }
      const { data } = await (getDb(ctx) as any).from('agent_runs')
        .select('status, total_tokens, duration_ms')
        .eq('agent_id', agentId)
        .order('started_at', { ascending: false })
        .limit(1000)
      const rows = (data ?? []) as Array<{ status: string; total_tokens: number | null; duration_ms: number | null }>
      return {
        total: rows.length,
        completed: rows.filter((r) => r.status === 'completed').length,
        failed: rows.filter((r) => r.status === 'failed').length,
        awaitingApproval: rows.filter((r) => r.status === 'awaiting_approval').length,
        totalTokens: rows.reduce((s, r) => s + (r.total_tokens ?? 0), 0),
        avgDuration: rows.length > 0 ? Math.round(rows.reduce((s, r) => s + (r.duration_ms ?? 0), 0) / rows.length) : 0,
      }
    },
  }),

  /**
   * One run (no page permission: RLS on agent_runs lets agents.view holders
   * read every run and anyone else only the runs they acted for / started).
   */
  'agents.run': defineRead({
    args: z.object({ agentId: id, runId: id }),
    run: async (ctx, { agentId, runId }) => {
      if (!(await canSee(ctx, agentId))) return { run: null as any, agent: null as any }
      const db = getDb(ctx) as any
      const [{ data: run }, { data: agent }] = await Promise.all([
        db.from('agent_runs').select('*').eq('id', runId).eq('agent_id', agentId).maybeSingle(),
        db.from('agents').select('id, name, model').eq('id', agentId).maybeSingle(),
      ])
      // The resumable state (conversation) stays server-side; the page shows the pending call.
      const paused = (run as any)?.paused_context
      const view = run ? { ...(run as any), paused_context: undefined, pending_approval: paused ? { tool: paused.pending?.tool ?? null, arguments: paused.pending?.arguments ?? null, task_id: paused.approval_task_id ?? null } : null } : null
      return { run: view as any, agent: agent as any }
    },
  }),

  /** Saved versions of an agent (History). */
  'agents.versions': defineRead({
    args: z.object({ agentId: id }),
    perm: 'agents.view',
    run: async (ctx, { agentId }) => {
      if (!(await canSee(ctx, agentId))) return [] as any[]
      const { data } = await (getDb(ctx) as any).from('agent_versions')
        .select('id, version, note, created_by, created_at, snapshot')
        .eq('agent_id', agentId)
        .order('version', { ascending: false })
        .limit(100)
      return (data ?? []) as any[]
    },
  }),

  /** Test cases and recent evaluation runs (Tests tab). */
  'agents.evals': defineRead({
    args: z.object({ agentId: id }),
    perm: 'agents.view',
    run: async (ctx, { agentId }) => {
      if (!(await canSee(ctx, agentId))) return { cases: [] as any[], runs: [] as any[] }
      const db = getDb(ctx) as any
      const [cases, runs] = await Promise.all([
        db.from('agent_eval_cases').select('*').eq('agent_id', agentId).order('created_at'),
        db.from('agent_eval_runs').select('*').eq('agent_id', agentId).order('started_at', { ascending: false }).limit(10),
      ])
      return { cases: (cases.data ?? []) as any[], runs: (runs.data ?? []) as any[] }
    },
  }),

  /** Tokens and cost per day (30 days), the last 24 hours and this month, for budgets and the usage chart. */
  'agents.usage': defineRead({
    args: z.object({ agentId: id }),
    perm: 'agents.view',
    run: async (ctx, { agentId }) => {
      const { summarizeUsage } = await import('@/lib/agents/pricing')
      const { usageWindowStart } = await import('@/lib/agents/usage')
      const { data } = !(await canSee(ctx, agentId)) ? { data: [] } : await (getDb(ctx) as any).from('agent_runs')
        .select('started_at, total_tokens, status, cost_amount, cost_currency, cost_status')
        .eq('agent_id', agentId)
        .gte('started_at', usageWindowStart(30))
        .limit(50_000)
      const summary = summarizeUsage((data ?? []) as any[])
      return { ...summary, tokensLast24h: summary.tokens_last_24h }
    },
  }),

  /** The workspace's UserTasks trial credit (it powers the built-in Agent): remaining, warning, spend per day, whether the Agent runs on it now. */
  'agents.trial': defineRead({
    args: NO_ARGS,
    perm: 'agents.view',
    run: async (ctx) => agentTrialView(ctx),
  }),

  /** Workspace agent usage + cost settings (Agents → Costs & budgets). */
  'agents.costs': defineRead({
    args: NO_ARGS,
    perm: 'agents.view',
    run: async (ctx) => {
      const { workspaceCostView } = await import('@/lib/agents/usage')
      return workspaceCostView(ctx)
    },
  }),

  /** AI cost breakdown for a period (Agents → Costs & budgets): by model, profile, agent, source, person (assistants.manage), day. */
  'agents.costBreakdown': defineRead({
    args: z.object({
      period: z.enum(PERIOD_PRESETS).optional(),
      from: z.string().max(10).optional(),
      to: z.string().max(10).optional(),
      group_by: z.string().max(100).optional(),
      provider: z.string().max(60).optional(),
      model: z.string().max(200).optional(),
      profile: z.string().max(64).optional(),
      agent: z.string().max(64).optional(),
      source: z.enum(COST_SOURCES).optional(),
      user: z.string().max(64).optional(),
    }),
    perm: 'agents.view',
    run: async (ctx, args) => {
      const { workspaceCostBreakdown } = await import('@/lib/services/agents')
      const { hasPerm } = await import('../context')
      const canSeePeople = hasPerm(ctx, 'assistants.manage')
      const breakdown = await workspaceCostBreakdown(ctx, args)
      return { ...breakdown, can_see_people: canSeePeople }
    },
  }),

  /** The workflow run that called an agent (run detail → Related). */
  'agents.parentWorkflowRun': defineRead({
    args: z.object({ runId: id }),
    perm: 'agents.view',
    run: async (ctx, { runId }) => {
      const { data } = await (getDb(ctx) as any).from('workflow_runs')
        .select('id, workflow:workflows(id, name), status')
        .eq('id', runId)
        .maybeSingle()
      return data as any
    },
  }),

  /** Integration calls made during an agent run (by trace id). */
  'agents.runIntegrationCalls': defineRead({
    args: z.object({ traceId: id }),
    perm: 'agents.view',
    run: async (ctx, { traceId }) => {
      const { data } = await (getDb(ctx) as any).from('integration_call_logs')
        .select('id, integration_id, reference_id, method, url, response_status, duration_ms, started_at')
        .eq('trace_id', traceId)
        .order('started_at', { ascending: true })
      return (data ?? []) as any[]
    },
  }),

  /**
   * Agent insights for the reader's scope (no page permission: the service
   * decides — own runs, reports, teams they lead, or the workspace with
   * agents.view / observability.view / assistants.manage).
   */
  'agents.insights': defineRead({
    args: z.object({
      scope: z.enum(INSIGHT_SCOPES).optional(),
      team_id: id.optional(),
      period: z.enum(PERIOD_PRESETS).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      agent_id: id.optional(),
      include: z.enum(INSIGHT_INCLUDE).optional(),
      sections: z.array(z.enum(INSIGHT_SECTIONS)).max(6).optional(),
      interval: z.enum(['day', 'week', 'month']).optional(),
      measure: z.enum(INSIGHT_MEASURES).optional(),
      stack_by: z.enum(INSIGHT_STACKS).optional(),
      breakdowns: z.array(z.enum(INSIGHT_BREAKDOWNS)).max(6).optional(),
      leaderboard_by: z.enum(INSIGHT_LEADERBOARDS).optional(),
      limit: z.number().int().min(1).max(50).optional(),
      recent_limit: z.number().int().min(1).max(50).optional(),
    }),
    run: (ctx, args) => agentInsights(ctx, args),
  }),
} satisfies Record<string, UiRead<any, any>>
