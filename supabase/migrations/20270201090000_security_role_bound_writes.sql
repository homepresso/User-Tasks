-- Final security review (2026-11-27): writes an end user can make straight
-- through the REST API with their own session must not exceed what the app
-- lets the same person do. Four places where the row-level policy (or a
-- SECURITY DEFINER function) only checked the workspace:
--
-- 1. invitations. INSERT / UPDATE needed team.invite only, and the row
--    carries the role the invitation grants. A Manager (team.invite, no
--    team.change_roles) could insert an invitation with role 'owner' for an
--    address of their own, or raise a pending one to 'owner', and accept it:
--    Manager -> Owner. The app refuses this (sendInvitation requires
--    team.change_roles for Admin / Owner); the policy now does too.
--
-- 2. deletion_queue. INSERT needed any one of nine permissions, whatever the
--    target type, and the service-role worker then hard-deleted the target.
--    Someone who may only delete their own reports could queue the deletion
--    of any workflow or data table of the workspace. INSERT now needs the
--    permission of the target type (the same one the app checks before it
--    queues the job), and created_by must be the caller. The UPDATE / DELETE
--    policies are dropped and the privileges revoked (with TRUNCATE): nothing
--    in the app edits a queued job with a user session, and an UPDATE could
--    retarget a pending job past the INSERT check. (The worker
--    now also filters every delete by the job's workspace: lib/deletion-queue.ts.)
--
-- 3. create_task_with_subtasks (SECURITY DEFINER, executable by signed-in
--    users) created tasks for anyone in the workspace without the
--    tasks.create permission the app requires: a Viewer could call it.
--
-- 4. add_task_dependency (SECURITY DEFINER) added "blocked by" links between
--    any two tasks of the workspace without the tasks.assign permission the
--    app requires.
--
-- Service-role callers and direct database sessions (workers, the engine,
-- migrations) are unchanged everywhere. No table or data changes. Idempotent.
-- Rollback: recreate the previous policies / function bodies
-- (20261226100000_governance_audit.sql, 20261015000000_baseline.sql,
-- 20270130121500_security_membership_and_definer_fixes.sql).

SET lock_timeout = '5s';

-- ── 1. invitations ──────────────────────────────────────────────────────────

DROP POLICY IF EXISTS invitations_insert ON public.invitations;
CREATE POLICY invitations_insert ON public.invitations FOR INSERT
  WITH CHECK (
    tenant_id = ANY ((SELECT public.rls_perm_tenant_ids(ARRAY['team.invite']))::uuid[])
    AND (
      role::text NOT IN ('owner', 'admin')
      OR tenant_id = ANY ((SELECT public.rls_perm_tenant_ids(ARRAY['team.change_roles']))::uuid[])
    )
  );

DROP POLICY IF EXISTS invitations_update ON public.invitations;
CREATE POLICY invitations_update ON public.invitations FOR UPDATE
  USING (tenant_id = ANY ((SELECT public.rls_perm_tenant_ids(ARRAY['team.invite']))::uuid[]))
  WITH CHECK (
    tenant_id = ANY ((SELECT public.rls_perm_tenant_ids(ARRAY['team.invite']))::uuid[])
    AND (
      role::text NOT IN ('owner', 'admin')
      OR tenant_id = ANY ((SELECT public.rls_perm_tenant_ids(ARRAY['team.change_roles']))::uuid[])
    )
  );

-- ── 2. deletion_queue ───────────────────────────────────────────────────────

DROP POLICY IF EXISTS deletion_queue_insert ON public.deletion_queue;
CREATE POLICY deletion_queue_insert ON public.deletion_queue FOR INSERT
  WITH CHECK (
    (created_by IS NULL OR created_by = (SELECT auth.uid()))
    AND tenant_id = ANY (public.rls_perm_tenant_ids(
      CASE target_type
        WHEN 'workflow'          THEN ARRAY['workflows.delete']
        WHEN 'decision_table'    THEN ARRAY['workflows.delete']
        WHEN 'report'            THEN ARRAY['reports.delete']
        WHEN 'data_table'        THEN ARRAY['data.delete']
        WHEN 'data_row'          THEN ARRAY['data.manage_rows']
        WHEN 'integration'       THEN ARRAY['integrations.delete']
        WHEN 'agent'             THEN ARRAY['agents.delete']
        WHEN 'workflow_activity' THEN ARRAY['extensibility.delete']
        WHEN 'retention_policy'  THEN ARRAY['team.change_roles']
        WHEN 'form'              THEN ARRAY['forms.delete']
        -- Types the worker does not process: as before.
        ELSE ARRAY['workflows.delete', 'forms.delete', 'data.delete', 'agents.delete', 'integrations.delete',
                   'extensibility.delete', 'reports.delete', 'settings.edit', 'team.change_roles']
      END
    ))
  );

DROP POLICY IF EXISTS deletion_queue_update ON public.deletion_queue;
DROP POLICY IF EXISTS deletion_queue_delete ON public.deletion_queue;
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.deletion_queue FROM %I', r);
    END IF;
  END LOOP;
END $$;

-- ── 3. create_task_with_subtasks ────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.create_task_with_subtasks(p_title text, p_description text DEFAULT NULL::text, p_priority task_priority DEFAULT 'medium'::task_priority, p_due_date timestamp with time zone DEFAULT NULL::timestamp with time zone, p_assignee_id uuid DEFAULT NULL::uuid, p_estimated_effort integer DEFAULT NULL::integer, p_subtasks jsonb DEFAULT '[]'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions', 'pg_temp'
AS $function$
DECLARE
  v_tenant_id uuid;
  v_task_id uuid;
  v_subtask jsonb;
  v_subtask_assignee uuid;
  v_result jsonb;
BEGIN
  v_tenant_id := get_current_tenant_id();

  -- A signed-in caller needs tasks.create in the workspace (the app checks it
  -- before calling; the function is callable directly through the REST API).
  IF NOT public.is_trusted_db_caller()
     AND NOT public.user_has_tenant_permission(v_tenant_id::text, 'tasks.create') THEN
    RAISE EXCEPTION 'Forbidden: missing permission tasks.create' USING ERRCODE = '42501';
  END IF;

  IF p_assignee_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM users u WHERE u.id = p_assignee_id AND u.tenant_id = v_tenant_id
    UNION ALL
    SELECT 1 FROM user_memberships m WHERE m.user_id = p_assignee_id AND m.tenant_id = v_tenant_id AND m.is_active
  ) THEN
    RAISE EXCEPTION 'assignee_not_in_tenant' USING ERRCODE = '42501';
  END IF;

  FOR v_subtask IN SELECT * FROM jsonb_array_elements(p_subtasks)
  LOOP
    v_subtask_assignee := (v_subtask->>'assignee_id')::uuid;
    IF v_subtask_assignee IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM users u WHERE u.id = v_subtask_assignee AND u.tenant_id = v_tenant_id
      UNION ALL
      SELECT 1 FROM user_memberships m WHERE m.user_id = v_subtask_assignee AND m.tenant_id = v_tenant_id AND m.is_active
    ) THEN
      RAISE EXCEPTION 'assignee_not_in_tenant' USING ERRCODE = '42501';
    END IF;
  END LOOP;

  INSERT INTO tasks (
    tenant_id, title, description, priority, due_date,
    assignee_id, assigner_id, estimated_effort_assigner
  ) VALUES (
    v_tenant_id, p_title, p_description, p_priority, p_due_date,
    COALESCE(p_assignee_id, auth.uid()), auth.uid(), p_estimated_effort
  ) RETURNING id INTO v_task_id;

  FOR v_subtask IN SELECT * FROM jsonb_array_elements(p_subtasks)
  LOOP
    INSERT INTO tasks (
      tenant_id, parent_task_id, title, description,
      assignee_id, assigner_id, estimated_effort_assigner,
      sequence, priority
    ) VALUES (
      v_tenant_id, v_task_id,
      v_subtask->>'title',
      v_subtask->>'description',
      COALESCE((v_subtask->>'assignee_id')::uuid, p_assignee_id, auth.uid()),
      auth.uid(),
      (v_subtask->>'estimated_effort')::integer,
      COALESCE((v_subtask->>'sequence')::integer, 0),
      p_priority
    );
  END LOOP;

  INSERT INTO lifecycle_events (tenant_id, task_id, event_type, actor_id)
  VALUES (v_tenant_id, v_task_id, 'created', auth.uid());

  SELECT get_task_tree(v_task_id) INTO v_result;
  RETURN v_result;
END;
$function$;

-- ── 4. add_task_dependency ──────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.add_task_dependency(p_task uuid, p_depends_on uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tenant uuid;
  v_cycle boolean;
  v_id uuid;
BEGIN
  IF p_task = p_depends_on THEN
    RAISE EXCEPTION 'dependency_cycle';
  END IF;

  SELECT tenant_id INTO v_tenant FROM public.tasks WHERE id = p_task;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'task_not_found';
  END IF;
  -- IS DISTINCT FROM: a caller without a workspace (anon, no users row) gets
  -- NULL here and must be refused, not waved through.
  IF NOT public.is_trusted_db_caller() AND v_tenant IS DISTINCT FROM public.get_current_tenant_id() THEN
    RAISE EXCEPTION 'task_not_found';
  END IF;
  -- A signed-in caller needs tasks.assign there (the app checks it before calling).
  IF NOT public.is_trusted_db_caller()
     AND NOT public.user_has_tenant_permission(v_tenant::text, 'tasks.assign') THEN
    RAISE EXCEPTION 'Forbidden: missing permission tasks.assign' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.tasks WHERE id = p_depends_on AND tenant_id = v_tenant
  ) THEN
    RAISE EXCEPTION 'task_not_found';
  END IF;

  -- Serialize concurrent edge inserts per tenant so two simultaneous adds
  -- can't each pass the cycle check and jointly create a loop.
  PERFORM pg_advisory_xact_lock(hashtext('task_deps:' || v_tenant::text));

  WITH RECURSIVE walk(task_id, depth) AS (
    SELECT p_depends_on, 0
    UNION ALL
    SELECT d.depends_on_task_id, w.depth + 1
    FROM public.task_dependencies d
    JOIN walk w ON d.task_id = w.task_id
    WHERE w.depth < 100
  )
  SELECT EXISTS (SELECT 1 FROM walk WHERE task_id = p_task) INTO v_cycle;

  IF v_cycle THEN
    RAISE EXCEPTION 'dependency_cycle';
  END IF;

  INSERT INTO public.task_dependencies (tenant_id, task_id, depends_on_task_id, created_by)
  VALUES (v_tenant, p_task, p_depends_on, auth.uid())
  ON CONFLICT (task_id, depends_on_task_id) DO UPDATE SET task_id = EXCLUDED.task_id
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$function$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgrst') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    NOTIFY pgrst, 'reload schema';
  END IF;
END $$;
