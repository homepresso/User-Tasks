-- ============================================================================
-- Agent trial credit (cloud beta workspaces)
--
-- A workspace without its own model provider runs agents on the platform's
-- trial model (Claude Sonnet through the operator's key, server env
-- AGENT_TRIAL_ANTHROPIC_API_KEY — the key is never stored here). Each
-- workspace has a lifetime credit (AGENT_TRIAL_BUDGET_USD, default $10.00).
-- Nothing is granted per workspace: the credit row is created on the first
-- trial call (agent_trial_reserve), so existing workspaces get the trial
-- without anyone touching their data.
--
--   agent_trial_credits       one row per workspace: USD spent so far.
--   agent_trial_reservations  in-flight model calls: the most each may cost.
--                             Settled (removed) when the call returns;
--                             abandoned ones expire (p_stale_seconds).
--   agent_trial_usage         one row per metered call (tokens by type, USD):
--                             the workspace's "spend over time".
--
-- Enforcement is atomic: agent_trial_reserve() locks the workspace's credit
-- row (SELECT … FOR UPDATE), so concurrent calls of one workspace queue on
-- it and the sum of spent + open reservations never passes the budget. A
-- call reserves at most what is left; it may cost a little more than its
-- reservation (bounded by one call's estimate), never a whole run more.
--
-- Additive: three new tables and two functions. Service role only (the app
-- checks permissions; workspace members never read these tables directly).
-- ============================================================================

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.agent_trial_credits (
  tenant_id    uuid PRIMARY KEY REFERENCES public.tenants(id) ON DELETE CASCADE,
  spent_usd    numeric(14, 8) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  calls        bigint NOT NULL DEFAULT 0,
  exhausted_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.agent_trial_reservations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  amount_usd numeric(14, 8) NOT NULL CHECK (amount_usd >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_trial_reservations_tenant_idx ON public.agent_trial_reservations (tenant_id, created_at);

CREATE TABLE IF NOT EXISTS public.agent_trial_usage (
  id                    bigserial PRIMARY KEY,
  tenant_id             uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  agent_id              uuid,
  model                 text NOT NULL,
  input_tokens          bigint NOT NULL DEFAULT 0,
  output_tokens         bigint NOT NULL DEFAULT 0,
  cache_read_tokens     bigint NOT NULL DEFAULT 0,
  cache_write_5m_tokens bigint NOT NULL DEFAULT 0,
  cache_write_1h_tokens bigint NOT NULL DEFAULT 0,
  cost_usd              numeric(14, 8) NOT NULL DEFAULT 0,
  reserved_usd          numeric(14, 8),
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_trial_usage_tenant_created_idx ON public.agent_trial_usage (tenant_id, created_at DESC);

ALTER TABLE public.agent_trial_credits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_trial_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_trial_usage ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_trial_credits, public.agent_trial_reservations, public.agent_trial_usage FROM PUBLIC;
REVOKE ALL ON public.agent_trial_credits, public.agent_trial_reservations, public.agent_trial_usage FROM anon, authenticated;
GRANT ALL ON public.agent_trial_credits, public.agent_trial_reservations, public.agent_trial_usage TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.agent_trial_usage_id_seq TO service_role;

-- Reserve up to p_amount USD (the call's worst case) of the workspace's
-- credit for one model call; at least p_min_amount (the prompt's estimated
-- cost) must be left, so one large prompt can't run far past the budget.
-- {ok: true, reservation_id, reserved_usd, spent_usd, budget_usd, remaining_usd}
-- or {ok: false, reason: 'exhausted' | 'in_use', spent_usd, reserved_usd, budget_usd, remaining_usd}
-- ('in_use': what is left is held by the workspace's other calls in flight,
-- or is less than this prompt needs).
CREATE OR REPLACE FUNCTION public.agent_trial_reserve(p_tenant_id uuid, p_amount numeric, p_min_amount numeric, p_budget numeric, p_stale_seconds integer DEFAULT 900)
  RETURNS jsonb
  LANGUAGE plpgsql SECURITY INVOKER
  SET search_path TO ''
AS $$
DECLARE
  v_spent numeric;
  v_open numeric;
  v_left numeric;
  v_amount numeric;
  v_id uuid;
BEGIN
  IF p_tenant_id IS NULL OR p_amount IS NULL OR p_amount < 0 OR p_budget IS NULL OR p_budget < 0 THEN
    RAISE EXCEPTION 'agent_trial_reserve: invalid arguments';
  END IF;
  INSERT INTO public.agent_trial_credits (tenant_id) VALUES (p_tenant_id) ON CONFLICT (tenant_id) DO NOTHING;
  -- The workspace's lock: concurrent reservations / settlements queue here.
  SELECT c.spent_usd INTO v_spent FROM public.agent_trial_credits c WHERE c.tenant_id = p_tenant_id FOR UPDATE;
  -- Calls that never settled (a crashed worker) stop holding credit.
  DELETE FROM public.agent_trial_reservations r
   WHERE r.tenant_id = p_tenant_id AND r.created_at < now() - make_interval(secs => greatest(coalesce(p_stale_seconds, 900), 60));
  SELECT coalesce(sum(r.amount_usd), 0) INTO v_open FROM public.agent_trial_reservations r WHERE r.tenant_id = p_tenant_id;
  v_left := p_budget - v_spent - v_open;
  IF v_left <= 0 OR v_left < least(greatest(coalesce(p_min_amount, 0), 0), p_amount) THEN
    IF p_budget - v_spent <= 0 THEN
      UPDATE public.agent_trial_credits SET exhausted_at = coalesce(exhausted_at, now()) WHERE tenant_id = p_tenant_id;
    END IF;
    RETURN jsonb_build_object('ok', false, 'reason', CASE WHEN p_budget - v_spent <= 0 THEN 'exhausted' ELSE 'in_use' END,
      'spent_usd', v_spent, 'reserved_usd', v_open, 'budget_usd', p_budget, 'remaining_usd', greatest(p_budget - v_spent, 0));
  END IF;
  v_amount := least(p_amount, v_left);
  INSERT INTO public.agent_trial_reservations (tenant_id, amount_usd) VALUES (p_tenant_id, v_amount) RETURNING id INTO v_id;
  RETURN jsonb_build_object('ok', true, 'reservation_id', v_id, 'reserved_usd', v_amount, 'spent_usd', v_spent,
    'budget_usd', p_budget, 'remaining_usd', greatest(p_budget - v_spent, 0));
END
$$;

-- Settle a reservation: charge the call's actual cost (p_cost USD, computed
-- from the provider's reported usage) and record it. p_usage NULL with
-- p_cost 0 releases the reservation without a charge (the call failed before
-- the provider reported usage). Settling an expired reservation still charges.
CREATE OR REPLACE FUNCTION public.agent_trial_settle(p_reservation_id uuid, p_tenant_id uuid, p_cost numeric, p_agent_id uuid, p_model text, p_usage jsonb)
  RETURNS jsonb
  LANGUAGE plpgsql SECURITY INVOKER
  SET search_path TO ''
AS $$
DECLARE
  v_spent numeric;
  v_reserved numeric;
  v_cost numeric := greatest(coalesce(p_cost, 0), 0);
BEGIN
  IF p_tenant_id IS NULL THEN
    RAISE EXCEPTION 'agent_trial_settle: invalid arguments';
  END IF;
  INSERT INTO public.agent_trial_credits (tenant_id) VALUES (p_tenant_id) ON CONFLICT (tenant_id) DO NOTHING;
  -- Same lock order as agent_trial_reserve (credit row first): no deadlock.
  SELECT c.spent_usd INTO v_spent FROM public.agent_trial_credits c WHERE c.tenant_id = p_tenant_id FOR UPDATE;
  IF p_reservation_id IS NOT NULL THEN
    DELETE FROM public.agent_trial_reservations r WHERE r.id = p_reservation_id AND r.tenant_id = p_tenant_id
      RETURNING r.amount_usd INTO v_reserved;
  END IF;
  IF p_usage IS NOT NULL OR v_cost > 0 THEN
    UPDATE public.agent_trial_credits
       SET spent_usd = spent_usd + v_cost, calls = calls + 1, updated_at = now()
     WHERE tenant_id = p_tenant_id
     RETURNING spent_usd INTO v_spent;
    INSERT INTO public.agent_trial_usage (tenant_id, agent_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, cost_usd, reserved_usd)
    VALUES (p_tenant_id, p_agent_id, coalesce(nullif(p_model, ''), 'unknown'),
      greatest(coalesce((p_usage ->> 'input_tokens')::bigint, 0), 0),
      greatest(coalesce((p_usage ->> 'output_tokens')::bigint, 0), 0),
      greatest(coalesce((p_usage ->> 'cache_read_tokens')::bigint, 0), 0),
      greatest(coalesce((p_usage ->> 'cache_write_5m_tokens')::bigint, 0), 0),
      greatest(coalesce((p_usage ->> 'cache_write_1h_tokens')::bigint, 0), 0),
      v_cost, v_reserved);
  END IF;
  RETURN jsonb_build_object('spent_usd', v_spent, 'reserved_usd', coalesce(v_reserved, 0), 'charged_usd', v_cost);
END
$$;

REVOKE ALL ON FUNCTION public.agent_trial_reserve(uuid, numeric, numeric, numeric, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.agent_trial_reserve(uuid, numeric, numeric, numeric, integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_trial_reserve(uuid, numeric, numeric, numeric, integer) TO service_role;
REVOKE ALL ON FUNCTION public.agent_trial_settle(uuid, uuid, numeric, uuid, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.agent_trial_settle(uuid, uuid, numeric, uuid, text, jsonb) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.agent_trial_settle(uuid, uuid, numeric, uuid, text, jsonb) TO service_role;
