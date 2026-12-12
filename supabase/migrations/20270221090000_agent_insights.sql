-- ============================================================================
-- Agent insights (app dashboard widgets, GET /api/v1/agents/insights, MCP
-- agents_insights_get): agent runs and in-product Agent requests of one
-- workspace in [from, to), grouped per UTC day, kind, agent, entry point,
-- capability, provider, model, person, outcome, cost status and currency.
--
-- public.agent_insights_cube(tenant, from, to, user_ids, agent_id, include_assistant)
--   - person of an agent run: initiated_by, else actor_id (the same rule as
--     the AI usage report source and run visibility);
--   - p_user_ids NULL = every run of the workspace (incl. runs with no
--     person); otherwise only those people's runs / requests;
--   - p_agent_id: one agent's runs only (no in-product Agent requests).
--   Service role only: lib/services/agent-insights.ts resolves the viewer's
--   scope (me / reports / teams they lead / workspace) and checks
--   permissions before calling it, like ai_usage_breakdown.
--
-- Indexes: reads use the existing (tenant_id, started_at DESC) index on
-- agent_runs and (tenant_id, created_at DESC) on assistant_usage — no new
-- index, nothing is locked beyond creating the function.
--
-- Additive and idempotent (CREATE OR REPLACE). Until it is applied the app
-- sums the rows itself, bounded to 50,000 rows per table.
-- ============================================================================

SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.agent_insights_cube(
  p_tenant_id uuid,
  p_from timestamptz,
  p_to timestamptz,
  p_user_ids uuid[] DEFAULT NULL,
  p_agent_id uuid DEFAULT NULL,
  p_include_assistant boolean DEFAULT true
)
  RETURNS TABLE (
    day date, kind text, agent_id uuid, entry text, capability text, provider text, model text, user_id uuid,
    outcome text, cost_status text, cost_currency text,
    runs bigint, duration_ms bigint, timed_runs bigint,
    input_tokens bigint, output_tokens bigint, cached_tokens bigint, cache_write_tokens bigint, total_tokens bigint,
    cost_amount numeric
  )
  LANGUAGE sql STABLE SECURITY INVOKER
  SET search_path TO ''
AS $$
  SELECT f.day, f.kind, f.agent_id, f.entry, f.capability, f.provider, f.model, f.user_id, f.outcome, f.cost_status, f.cost_currency,
         count(*)::bigint,
         coalesce(sum(f.duration_ms), 0)::bigint,
         count(f.duration_ms)::bigint,
         sum(f.input_tokens)::bigint, sum(f.output_tokens)::bigint, sum(f.cached_tokens)::bigint,
         sum(f.cache_write_tokens)::bigint, sum(f.total_tokens)::bigint,
         sum(f.cost_amount)
    FROM (
      SELECT (r.started_at AT TIME ZONE 'UTC')::date AS day,
             'agent'::text AS kind,
             r.agent_id,
             CASE
               WHEN r.caller_type = 'workflow_node' OR r.workflow_run_id IS NOT NULL THEN 'workflow'
               WHEN r.caller_type IN ('manual', 'api', 'mcp', 'app_widget', 'queued', 'eval', 'embedded_widget') THEN r.caller_type
               ELSE 'other'
             END AS entry,
             NULL::text AS capability,
             NULLIF(r.price->>'provider', '*') AS provider,
             r.model,
             coalesce(r.initiated_by, r.actor_id) AS user_id,
             CASE
               WHEN r.status = 'completed' THEN 'completed'
               WHEN r.status IN ('failed', 'error', 'timeout') THEN 'failed'
               WHEN r.status = 'cancelled' THEN 'cancelled'
               WHEN r.status = 'awaiting_approval' OR r.paused_at IS NOT NULL THEN 'waiting'
               ELSE 'running'
             END AS outcome,
             CASE WHEN r.cost_status = 'priced' AND r.cost_currency IS NOT NULL THEN 'priced' ELSE 'unknown' END AS cost_status,
             CASE WHEN r.cost_status = 'priced' THEN r.cost_currency END AS cost_currency,
             CASE WHEN r.duration_ms >= 0 THEN r.duration_ms::bigint END AS duration_ms,
             coalesce(r.input_tokens, 0) AS input_tokens,
             coalesce(r.output_tokens, 0) AS output_tokens,
             CASE WHEN jsonb_typeof(r.usage->'cached_tokens') = 'number' THEN (r.usage->>'cached_tokens')::numeric ELSE 0 END AS cached_tokens,
             CASE WHEN jsonb_typeof(r.usage->'cache_write_tokens') = 'number' THEN (r.usage->>'cache_write_tokens')::numeric ELSE 0 END AS cache_write_tokens,
             coalesce(r.total_tokens, coalesce(r.input_tokens, 0) + coalesce(r.output_tokens, 0)) AS total_tokens,
             CASE WHEN r.cost_status = 'priced' THEN r.cost_amount END AS cost_amount
        FROM public.agent_runs r
       WHERE r.tenant_id = p_tenant_id
         AND r.started_at >= p_from AND r.started_at < p_to
         AND (p_agent_id IS NULL OR r.agent_id = p_agent_id)
         AND (p_user_ids IS NULL
              OR r.initiated_by = ANY (p_user_ids)
              OR (r.initiated_by IS NULL AND r.actor_id = ANY (p_user_ids)))
      UNION ALL
      SELECT (u.created_at AT TIME ZONE 'UTC')::date,
             'assistant'::text,
             NULL::uuid,
             coalesce(u.source, 'assistant'),
             u.capability,
             u.provider,
             u.model,
             u.user_id,
             CASE
               WHEN u.status = 'completed' THEN 'completed'
               WHEN u.status = 'failed' THEN 'failed'
               WHEN u.status = 'cancelled' THEN 'cancelled'
               ELSE 'waiting'
             END,
             CASE WHEN u.cost_status = 'priced' AND u.cost_currency IS NOT NULL THEN 'priced' ELSE 'unknown' END,
             CASE WHEN u.cost_status = 'priced' THEN u.cost_currency END,
             NULL::bigint,
             u.prompt_tokens,
             u.completion_tokens,
             coalesce(u.cached_tokens, 0),
             0,
             u.total_tokens,
             CASE WHEN u.cost_status = 'priced' THEN u.cost_amount END
        FROM public.assistant_usage u
       WHERE p_include_assistant
         AND p_agent_id IS NULL
         AND u.tenant_id = p_tenant_id
         AND u.created_at >= p_from AND u.created_at < p_to
         AND (p_user_ids IS NULL OR u.user_id = ANY (p_user_ids))
    ) f
   GROUP BY f.day, f.kind, f.agent_id, f.entry, f.capability, f.provider, f.model, f.user_id, f.outcome, f.cost_status, f.cost_currency
$$;

COMMENT ON FUNCTION public.agent_insights_cube(uuid, timestamptz, timestamptz, uuid[], uuid, boolean) IS
  'Agent insights: agent runs + in-product Agent requests of a workspace in [from, to), grouped per day, agent, entry point, model, person and outcome. Service role only; the app checks the viewer''s scope first.';

REVOKE ALL ON FUNCTION public.agent_insights_cube(uuid, timestamptz, timestamptz, uuid[], uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_insights_cube(uuid, timestamptz, timestamptz, uuid[], uuid, boolean) TO service_role;
