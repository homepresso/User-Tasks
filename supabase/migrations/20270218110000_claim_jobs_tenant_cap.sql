-- Workflow queue: a cap on each workspace's jobs in progress (pen test SC-F5).
--
-- claim_jobs shares each batch fairly between workspaces (20270201120000),
-- but only at claim time: one workspace's long jobs (a 20,000-step loop) could
-- still hold every processing slot, so another workspace's new jobs waited
-- until they finished (scale review: B waited 9.2 s on average, 48.5 s at
-- most, behind 60 long jobs of C).
--
-- claim_jobs now takes the cap: a workspace with `p_tenant_cap` jobs already
-- `processing` (claimed and not finished, on any worker) gets no more until
-- one finishes; the batch goes to the other workspaces. `p_tenant_caps`
-- (jsonb tenant id → cap) overrides it per workspace. NULL / 0 = no cap: the
-- function then claims exactly as before. The app passes the instance limit
-- workflows.max_jobs_per_workspace and its workspace overrides.
--
-- Everything else is unchanged from 20270201120000 (fair heads, recovery
-- first, SKIP LOCKED, retry rules, leases, return shape, SECURITY DEFINER,
-- service_role only). The cap is counted when the claim starts, so two
-- workers claiming at the same instant can together exceed it by one batch
-- share; it never blocks a workspace that is under it.
--
-- The 3-argument function is replaced by the 5-argument one (the two new
-- arguments default to NULL), so a release that calls it with three arguments
-- keeps working. Additive otherwise; plain PostgreSQL.

DROP FUNCTION IF EXISTS public.claim_jobs(text, integer, integer);

-- A workspace's cap: its override in p_tenant_caps, else p_tenant_cap; no
-- positive cap = unlimited.
CREATE OR REPLACE FUNCTION public.claim_jobs_cap_for(p_tenant_id uuid, p_tenant_cap integer, p_tenant_caps jsonb)
  RETURNS integer
  LANGUAGE sql IMMUTABLE
  SET search_path TO 'public', 'pg_catalog'
AS $$
  SELECT CASE
    WHEN coalesce(o.cap, p_tenant_cap, 0) > 0 THEN coalesce(o.cap, p_tenant_cap)
    ELSE 2147483647
  END
  FROM (SELECT CASE WHEN p_tenant_caps IS NOT NULL AND jsonb_typeof(p_tenant_caps -> p_tenant_id::text) = 'number'
                    THEN (p_tenant_caps ->> p_tenant_id::text)::numeric::integer END AS cap) o;
$$;


CREATE OR REPLACE FUNCTION public.claim_jobs(
  p_worker_id text,
  p_limit integer DEFAULT 10,
  p_lease_seconds integer DEFAULT NULL,
  p_tenant_cap integer DEFAULT NULL,
  p_tenant_caps jsonb DEFAULT NULL
)
  RETURNS SETOF public.workflow_queue
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 100));
  v_capped boolean := coalesce(p_tenant_cap, 0) > 0
    OR (p_tenant_caps IS NOT NULL AND jsonb_typeof(p_tenant_caps) = 'object' AND p_tenant_caps <> '{}'::jsonb);
  v_heads uuid[];
  v_fair uuid[];
  v_rest uuid[];
BEGIN
  PERFORM public.recover_expired_jobs(50);

  -- The head job of each workspace that has a due job (and room under its
  -- cap), at most half the batch (rounded up). Read without locks.
  WITH RECURSIVE tenant AS (
    (SELECT q.tenant_id FROM workflow_queue q
      WHERE q.status IN ('pending', 'failed')
      ORDER BY q.tenant_id LIMIT 1)
    UNION ALL
    SELECT (SELECT q.tenant_id FROM workflow_queue q
             WHERE q.status IN ('pending', 'failed') AND q.tenant_id > tenant.tenant_id
             ORDER BY q.tenant_id LIMIT 1)
    FROM tenant
    WHERE tenant.tenant_id IS NOT NULL
  ),
  busy AS (
    SELECT q.tenant_id, count(*)::integer AS n FROM workflow_queue q
    WHERE v_capped AND q.status = 'processing'
    GROUP BY q.tenant_id
  )
  SELECT array_agg(head.id) INTO v_heads
  FROM (
    SELECT h.id
    FROM tenant
    LEFT JOIN busy ON busy.tenant_id = tenant.tenant_id
    CROSS JOIN LATERAL (
      SELECT q.id, q.priority FROM workflow_queue q
      WHERE q.tenant_id = tenant.tenant_id
        AND q.status IN ('pending', 'failed')
        AND q.scheduled_for <= now()
        AND (
          q.status = 'pending'
          OR (q.status = 'failed' AND q.attempts < q.max_attempts AND q.next_retry_at <= now())
        )
      ORDER BY q.priority DESC, q.scheduled_for ASC
      LIMIT 1
    ) h
    WHERE tenant.tenant_id IS NOT NULL
      AND (NOT v_capped OR coalesce(busy.n, 0) < public.claim_jobs_cap_for(tenant.tenant_id, p_tenant_cap, p_tenant_caps))
    ORDER BY h.priority DESC, random()
    LIMIT (v_limit + 1) / 2
  ) head;

  -- Lock them (the full due predicate is re-checked on the locked row); a
  -- head another worker holds is skipped.
  SELECT array_agg(locked.id) INTO v_fair
  FROM (
    SELECT q.id FROM workflow_queue q
    WHERE q.id = ANY (coalesce(v_heads, ARRAY[]::uuid[]))
      AND (
        (q.status = 'pending' AND q.scheduled_for <= now())
        OR (q.status = 'failed' AND q.attempts < q.max_attempts AND q.next_retry_at <= now())
      )
    FOR UPDATE SKIP LOCKED
  ) locked;
  v_fair := coalesce(v_fair, ARRAY[]::uuid[]);

  IF NOT v_capped THEN
    -- No cap: the rest in the old order, exactly as before.
    SELECT array_agg(r.id) INTO v_rest FROM (
      SELECT q.id FROM workflow_queue q
      WHERE (
        (q.status = 'pending' AND q.scheduled_for <= now())
        OR (q.status = 'failed' AND q.attempts < q.max_attempts AND q.next_retry_at <= now())
      )
        AND q.id <> ALL (v_fair)
      ORDER BY q.priority DESC, q.scheduled_for ASC
      LIMIT v_limit - cardinality(v_fair)
      FOR UPDATE SKIP LOCKED
    ) r;
  ELSE
    -- Capped: candidates in the old order (a bounded scan of the claim
    -- index), at most each workspace's remaining room (cap minus jobs in
    -- progress minus its fair head), then locked with SKIP LOCKED.
    SELECT array_agg(r.id) INTO v_rest FROM (
      SELECT q.id FROM workflow_queue q
      WHERE q.id IN (
        SELECT c.id FROM (
          SELECT s.id, s.tenant_id, s.priority, s.scheduled_for,
                 row_number() OVER (PARTITION BY s.tenant_id ORDER BY s.priority DESC, s.scheduled_for ASC) AS rn
          FROM (
            SELECT q2.id, q2.tenant_id, q2.priority, q2.scheduled_for FROM workflow_queue q2
            WHERE (
              (q2.status = 'pending' AND q2.scheduled_for <= now())
              OR (q2.status = 'failed' AND q2.attempts < q2.max_attempts AND q2.next_retry_at <= now())
            )
              AND q2.id <> ALL (v_fair)
            ORDER BY q2.priority DESC, q2.scheduled_for ASC
            LIMIT v_limit * 20
          ) s
        ) c
        LEFT JOIN (
          SELECT u.tenant_id, count(*)::integer AS n FROM (
            SELECT p.tenant_id FROM workflow_queue p WHERE p.status = 'processing'
            UNION ALL
            SELECT f.tenant_id FROM workflow_queue f WHERE f.id = ANY (v_fair)
          ) u
          GROUP BY u.tenant_id
        ) used ON used.tenant_id = c.tenant_id
        WHERE c.rn + coalesce(used.n, 0) <= public.claim_jobs_cap_for(c.tenant_id, p_tenant_cap, p_tenant_caps)
        ORDER BY c.priority DESC, c.scheduled_for ASC
        LIMIT v_limit - cardinality(v_fair)
      )
        AND (
          (q.status = 'pending' AND q.scheduled_for <= now())
          OR (q.status = 'failed' AND q.attempts < q.max_attempts AND q.next_retry_at <= now())
        )
      FOR UPDATE SKIP LOCKED
    ) r;
  END IF;
  v_rest := coalesce(v_rest, ARRAY[]::uuid[]);

  RETURN QUERY
  UPDATE workflow_queue q SET
    status = 'processing',
    locked_at = now(),
    locked_by = coalesce(p_worker_id, 'default'),
    last_lease_owner = coalesce(p_worker_id, 'default'),
    lease_expires_at = CASE
      WHEN p_lease_seconds IS NULL THEN NULL
      ELSE now() + make_interval(secs => greatest(10, least(p_lease_seconds, 3600)))
    END,
    started_at = COALESCE(q.started_at, now()),
    attempts = q.attempts + 1
  WHERE q.id = ANY (v_fair || v_rest)
  RETURNING q.*;
END;
$$;

-- ── Grants (as before; restated because the function is replaced) ──────────

REVOKE ALL ON FUNCTION public.claim_jobs(text, integer, integer, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_jobs(text, integer, integer, integer, jsonb) TO service_role;
REVOKE ALL ON FUNCTION public.claim_jobs_cap_for(uuid, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_jobs_cap_for(uuid, integer, jsonb) TO service_role;
