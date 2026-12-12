-- ============================================================================
-- Agent parameters in evaluation test cases.
--
-- Agents can declare typed parameters (output_config.parameters — stored in
-- the agent's existing config JSON, versioned with agent_versions, so the
-- agent tables need no change). An evaluation test case can now pass
-- parameter values to the run it makes: agent_eval_cases.parameters, a JSON
-- object of { name: value } checked against the agent's declarations when
-- the case runs (lib/agents/parameters.ts).
--
-- Additive and idempotent: a nullable column with no default rewrite; old
-- cases keep NULL (no parameters) and run exactly as before. The app writes
-- cases without the column until this is applied (lib/services/agents.ts).
-- ============================================================================

ALTER TABLE public.agent_eval_cases
  ADD COLUMN IF NOT EXISTS parameters jsonb;

COMMENT ON COLUMN public.agent_eval_cases.parameters IS
  'Agent parameter values this test case passes ({ name: value }), checked against the agent''s declared parameters when the case runs; NULL = none.';
