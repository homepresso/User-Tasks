-- Uncovered-areas review (2026-11-28): REST writes to the task child tables
-- that signed-in users still hold a write grant on must not exceed what the
-- app lets the same person do.
--
-- 1. effort_records INSERT needed a member workspace only. The app
--    (lib/services/task-effort.ts) records effort only for the caller
--    (user_id = the actor), on a task the caller can reach
--    (requireTaskReach), with tasks.complete. Through REST a member could log
--    time as someone else, or on a task they cannot see. The policy now asks
--    for the same: user_id = auth.uid(), tasks.complete in the workspace, and
--    the task visible to the caller (the EXISTS runs under the caller's own
--    tasks RLS, which is the task visibility rule). No UPDATE / DELETE policy
--    exists (unchanged: those match no rows).
--
-- 2. task_responses: end-user INSERT / UPDATE / DELETE were revoked by
--    20261118000000_manager_tasks.sql (responses go through the completion
--    service with the service role), but 20270202110000_task_read_scope.sql
--    recreated the write policies. They are dropped so a later grant cannot
--    reopen them; TRUNCATE is revoked again for good measure. Reads unchanged.
--
-- Service-role callers and direct database sessions (workers, the engine,
-- migrations) are unchanged. No table or data changes; catalog-only
-- statements under a short lock timeout. Idempotent.
-- Rollback: recreate the previous policies
--   CREATE POLICY effort_insert ON public.effort_records FOR INSERT
--     WITH CHECK (tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[]));
--   and task_responses_insert / _update / _delete as in 20270202110000.

SET lock_timeout = '5s';

-- ── 1. effort_records ───────────────────────────────────────────────────────

DROP POLICY IF EXISTS effort_insert ON public.effort_records;
CREATE POLICY effort_insert ON public.effort_records FOR INSERT
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND tenant_id = ANY ((SELECT public.rls_perm_tenant_ids(ARRAY['tasks.complete']))::uuid[])
    AND EXISTS (SELECT 1 FROM public.tasks tk WHERE tk.id = effort_records.task_id AND tk.tenant_id = effort_records.tenant_id)
  );

-- ── 2. task_responses ───────────────────────────────────────────────────────

DROP POLICY IF EXISTS task_responses_insert ON public.task_responses;
DROP POLICY IF EXISTS task_responses_update ON public.task_responses;
DROP POLICY IF EXISTS task_responses_delete ON public.task_responses;

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.task_responses FROM %I', r);
      EXECUTE format('REVOKE TRUNCATE ON public.effort_records FROM %I', r);
    END IF;
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgrst') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    NOTIFY pgrst, 'reload schema';
  END IF;
END $$;
