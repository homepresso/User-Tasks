-- Workflow queue: fairness between workspaces in claim_jobs, and a cheap
-- cron_tick_probe (final review 2026-11-27). Both functions were last defined
-- in 20270124090000_queue_leases.sql; everything not described here is
-- unchanged from there (leases, recovery first, SKIP LOCKED, retry rules,
-- return shape, SECURITY DEFINER, search_path, service_role only).
--
-- 1. claim_jobs. Jobs were claimed in `priority DESC, scheduled_for` order
--    over the whole instance, so one workspace with a large due backlog
--    (100,000 jobs from an import or a loop) made every other workspace's new
--    job wait behind all of them. Now up to half of a batch (rounded up) is
--    filled with the head job of each workspace that has a due job (its
--    first in the same `priority DESC, scheduled_for` order, so priority
--    still wins inside a workspace), and the rest in the old order.
--    * With more workspaces waiting than fair places, the higher priority
--      heads go first and equal priorities take turns at random (oldest
--      first would let a few backlogged workspaces keep the places).
--    * One workspace with due jobs: its head is the instance's head, so the
--      batch is the same jobs as before.
--    * The head jobs are read without locks, then locked with
--      FOR UPDATE SKIP LOCKED under the full due predicate (re-checked on the
--      locked row), so a head another worker is claiming is skipped, never
--      waited for and never claimed twice; its place goes to the old order.
--    * The workspaces are found with a loose index scan over the new partial
--      index idx_queue_tenant_claim (tenant_id, priority DESC, scheduled_for)
--      of runnable jobs: two index descents per workspace with queued jobs.
--      A job whose scheduled_for is in the future is not a head (for a
--      `failed` job that is only possible by hand; the old-order part still
--      claims it as before).
--
-- 2. cron_tick_probe (every minute). Its workflow_queue test was an EXISTS
--    over the due predicate; with nothing due and many jobs waiting for a
--    later time the planner read the whole table (37 ms / 7,900 buffers at
--    320k rows, every minute). It now looks at the head of the pending index
--    and of the retry index and compares with now(): same result, 2 index
--    probes. The rest of the function is copied unchanged.
--
-- The index holds runnable jobs only (pending / failed), so it is small, but
-- CREATE INDEX reads the whole table once and blocks writes to
-- workflow_queue while it does. On a large live queue build it first without
-- blocking (outside a transaction; the statement below is then a no-op):
--   create index concurrently if not exists idx_queue_tenant_claim
--     on public.workflow_queue (tenant_id, priority desc, scheduled_for)
--     where status in ('pending', 'failed');
-- Additive and idempotent. Apply before or after the code (no code depends
-- on it). Reversible: re-run the two function definitions of
-- 20270124090000_queue_leases.sql and drop index idx_queue_tenant_claim.

CREATE INDEX IF NOT EXISTS idx_queue_tenant_claim
  ON public.workflow_queue USING btree (tenant_id, priority DESC, scheduled_for)
  WHERE status IN ('pending', 'failed');

-- ── claim_jobs (+ a fair share per workspace) ───────────────────────────────

CREATE OR REPLACE FUNCTION public.claim_jobs(p_worker_id text, p_limit integer DEFAULT 10, p_lease_seconds integer DEFAULT NULL)
  RETURNS SETOF public.workflow_queue
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 100));
  v_heads uuid[];
  v_fair uuid[];
BEGIN
  PERFORM public.recover_expired_jobs(50);

  -- The head job of each workspace that has a due job, at most half the
  -- batch (rounded up). Read without locks.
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
  )
  SELECT array_agg(head.id) INTO v_heads
  FROM (
    SELECT h.id
    FROM tenant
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

  RETURN QUERY
  WITH rest AS (
    SELECT q.id FROM workflow_queue q
    WHERE (
      (q.status = 'pending' AND q.scheduled_for <= now())
      OR (q.status = 'failed' AND q.attempts < q.max_attempts AND q.next_retry_at <= now())
    )
      AND q.id <> ALL (v_fair)
    ORDER BY q.priority DESC, q.scheduled_for ASC
    LIMIT v_limit - cardinality(v_fair)
    FOR UPDATE SKIP LOCKED
  ),
  picked AS (
    SELECT rest.id FROM rest
    UNION
    SELECT unnest(v_fair)
  )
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
  FROM picked
  WHERE q.id = picked.id
  RETURNING q.*;
END;
$$;

-- ── cron_tick_probe (workflow_queue: index heads instead of EXISTS) ─────────

CREATE OR REPLACE FUNCTION public.cron_tick_probe()
  RETURNS jsonb
  LANGUAGE plpgsql STABLE
  SET search_path TO 'public', 'pg_catalog'
AS $$
DECLARE
  r jsonb := '{}'::jsonb;
  v boolean;
BEGIN
  BEGIN
    v := EXISTS (SELECT 1 FROM workflows WHERE trigger_type = 'schedule' AND is_active);
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('schedules', v);

  -- Is a job due, or stuck? The head of each runnable index instead of an
  -- EXISTS over the due predicate (same answer): the earliest pending job
  -- (idx_queue_pending), the earliest retry (idx_queue_retry), and stuck jobs
  -- (processing with an expired lease; the claim recovers them).
  BEGIN
    v := coalesce((SELECT q.scheduled_for FROM workflow_queue q
                    WHERE q.status = 'pending'
                    ORDER BY q.scheduled_for LIMIT 1) <= now(), false)
      OR coalesce((SELECT q.next_retry_at FROM workflow_queue q
                    WHERE q.status = 'failed' AND q.attempts < q.max_attempts AND q.next_retry_at IS NOT NULL
                    ORDER BY q.next_retry_at LIMIT 1) <= now(), false)
      OR EXISTS (SELECT 1 FROM workflow_queue q
                  WHERE q.status = 'processing' AND public.queue_job_lease_expired(q.lease_expires_at, q.locked_at));
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('workflow_queue', v);

  -- 'processing' too: the agent worker resets jobs abandoned mid-run.
  BEGIN
    v := EXISTS (SELECT 1 FROM agent_queue
                  WHERE (status = 'pending' AND scheduled_for <= now()) OR status = 'processing');
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('agent_queue', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM tenant_connectors WHERE connector_key = 'github_sync' AND is_enabled)
      OR EXISTS (SELECT 1 FROM github_sync_runs WHERE status IN ('pending', 'running'));
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('github_sync', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM github_deployments WHERE status IN ('pending', 'running'));
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('github_deployments', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM log_destinations WHERE enabled);
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('log_destinations', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM workflow_runs
                  WHERE status IN ('running', 'paused', 'waiting_for_event') AND sla_due_at IS NOT NULL);
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('sla', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM task_reminders WHERE NOT is_sent);
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('reminders', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM task_escalations WHERE NOT is_escalated);
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('escalations', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM deletion_queue WHERE status = 'pending');
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('deletions', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM tenant_connectors
                  WHERE connector_key IN ('entra_directory', 'okta_directory', 'ldap_directory', 'google_directory') AND is_enabled)
      OR EXISTS (SELECT 1 FROM directory_sync_runs WHERE status IN ('pending', 'running'));
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('directory_sync', v);

  BEGIN
    v := EXISTS (SELECT 1 FROM tenant_connectors WHERE is_enabled AND (config->>'expires_at') IS NOT NULL);
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('oauth_connectors', v);

  -- 'processing' too: the media worker resets jobs abandoned mid-run.
  BEGIN
    v := EXISTS (SELECT 1 FROM media_jobs
                  WHERE (status = 'pending' AND run_after <= now()) OR status = 'processing');
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('media_jobs', v);

  -- 'processing' too: a poll worker that died leaves rows to reclaim.
  BEGIN
    v := EXISTS (SELECT 1 FROM esign_waits
                  WHERE (status = 'waiting' AND next_poll_at <= now()) OR status = 'processing');
  EXCEPTION WHEN undefined_table OR undefined_column THEN v := true; END;
  r := r || jsonb_build_object('esign_waits', v);

  RETURN r;
END;
$$;

-- ── Grants (unchanged; restated because the functions are replaced) ─────────

REVOKE ALL ON FUNCTION public.claim_jobs(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_jobs(text, integer, integer) TO service_role;
