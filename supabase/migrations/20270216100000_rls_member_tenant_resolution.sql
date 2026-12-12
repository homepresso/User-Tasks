-- Security (pen test 2026-12-09, F-2 High, F-8 Low): tenant resolution in RLS.
--
-- 1. Eight SELECT policies (agents, agent_versions, agent_eval_cases,
--    agent_eval_runs, agent_runs, agent_queue, agent_cost_settings,
--    tenant_connectors) resolved the caller's workspace from
--    users.tenant_id / users.current_tenant_id with no check of the
--    membership's is_active or the workspace's deleted_at: deactivated members
--    and members of a suspended workspace kept reading agent prompts, runs and
--    connector settings. They now use rls_member_tenant_ids() (active
--    memberships of live workspaces, the same set as workflows / tasks), and
--    keep their per-row predicates.
-- 2. is_active_tenant_member (behind user_has_tenant_permission and many
--    policies), can_open_form and can_view_run_progress counted the home
--    workspace (users.tenant_id) even when that membership was deactivated or
--    the workspace suspended. All three now use one predicate,
--    user_is_active_member(user, tenant), which matches get_user_tenant_ids().
--    task_view_member_tenant_ids now also leaves out suspended workspaces.
-- 3. get_user_permissions() only answers for a workspace in
--    get_user_tenant_ids() (a suspended workspace or inactive membership gives
--    no permissions).
-- 4. tenant_connectors.credentials is no longer readable by end users (column
--    grant). The app reads it with the service role after an RLS-checked
--    lookup (lib/connectors/secrets.ts). merge_tenant_connector_credentials is
--    service role only.
--
-- Guarded by __tests__/rls-tenant-resolution-guard-db.test.ts.

-- ── One membership predicate ────────────────────────────────────────────────
-- Same rule as get_user_tenant_ids(), for any user: an active membership, or
-- the home / current workspace unless that membership exists and is inactive;
-- never a deleted (suspended) workspace.
CREATE OR REPLACE FUNCTION public.user_is_active_member(p_user_id uuid, p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT p_user_id IS NOT NULL AND p_tenant_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant_id AND t.deleted_at IS NOT NULL)
     AND (
       EXISTS (SELECT 1 FROM public.user_memberships m
                WHERE m.user_id = p_user_id AND m.tenant_id = p_tenant_id AND m.is_active)
       OR (
         EXISTS (SELECT 1 FROM public.users u
                  WHERE u.id = p_user_id AND u.deleted_at IS NULL
                    AND (u.tenant_id = p_tenant_id OR u.current_tenant_id = p_tenant_id))
         AND NOT EXISTS (SELECT 1 FROM public.user_memberships m
                          WHERE m.user_id = p_user_id AND m.tenant_id = p_tenant_id AND NOT m.is_active)
       )
     )
$$;
REVOKE ALL ON FUNCTION public.user_is_active_member(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.user_is_active_member(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.is_active_tenant_member(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT auth.uid() IS NOT NULL AND public.user_is_active_member(auth.uid(), p_tenant_id)
$$;

CREATE OR REPLACE FUNCTION public.can_open_form(p_form_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT p_form_id IS NOT NULL AND p_user_id IS NOT NULL
     AND (auth.uid() IS NULL OR auth.uid() = p_user_id)
     AND EXISTS (
       SELECT 1
         FROM public.forms f
        WHERE f.id = p_form_id
          AND public.user_is_active_member(p_user_id, f.tenant_id)
          AND EXISTS (
            SELECT 1
              FROM public.user_roles ur
              JOIN public.roles ro ON ro.id = ur.role_id AND ro.tenant_id = ur.tenant_id
             WHERE ur.user_id = p_user_id AND ur.tenant_id = f.tenant_id
               AND 'forms.submit' = ANY (ro.permissions)
          )
     )
$$;

CREATE OR REPLACE FUNCTION public.can_view_run_progress(p_run_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT p_run_id IS NOT NULL AND p_user_id IS NOT NULL
     AND (auth.uid() IS NULL OR auth.uid() = p_user_id)
     AND EXISTS (
       SELECT 1
         FROM public.workflow_runs r
        WHERE r.id = p_run_id
          AND public.user_is_active_member(p_user_id, r.tenant_id)
          AND (
            r.started_by = p_user_id
            OR EXISTS (
              SELECT 1 FROM public.form_submissions s
               WHERE s.id = r.form_submission_id AND s.tenant_id = r.tenant_id AND s.submitted_by = p_user_id
            )
            OR EXISTS (
              SELECT 1 FROM public.tasks t
               WHERE t.workflow_run_id = r.id AND t.tenant_id = r.tenant_id AND t.deleted_at IS NULL
                 AND (t.assignee_id = p_user_id
                      OR EXISTS (SELECT 1 FROM public.task_assignees ta WHERE ta.task_id = t.id AND ta.user_id = p_user_id))
            )
            OR EXISTS (
              SELECT 1
                FROM public.user_roles ur
                JOIN public.roles ro ON ro.id = ur.role_id AND ro.tenant_id = ur.tenant_id
               WHERE ur.user_id = p_user_id AND ur.tenant_id = r.tenant_id
                 AND 'workflows.view_runs' = ANY (ro.permissions)
            )
            -- Invited to view one of its tasks (20270105000000).
            OR EXISTS (
              SELECT 1 FROM public.tasks t
               WHERE t.workflow_run_id = r.id AND t.tenant_id = r.tenant_id AND t.deleted_at IS NULL
                 AND EXISTS (SELECT 1 FROM public.task_viewers v WHERE v.task_id = t.id)
                 AND public.task_viewer_grant(t.id, p_user_id) IS NOT NULL
            )
          )
     )
$$;

-- task_view_member_tenant_ids (behind the task read policies) honoured
-- inactive memberships but not suspended workspaces: same rule now.
CREATE OR REPLACE FUNCTION public.task_view_member_tenant_ids(p_user_id uuid)
RETURNS uuid[]
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
    SELECT coalesce(array_agg(DISTINCT x.tenant_id), '{}'::uuid[])
      FROM (
        SELECT m.tenant_id FROM public.user_memberships m WHERE m.user_id = p_user_id AND m.is_active
        UNION
        SELECT u.tenant_id FROM public.users u
         WHERE u.id = p_user_id AND u.tenant_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM public.user_memberships m WHERE m.user_id = u.id AND m.tenant_id = u.tenant_id AND NOT m.is_active)
        UNION
        SELECT u.current_tenant_id FROM public.users u
         WHERE u.id = p_user_id AND u.current_tenant_id IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM public.user_memberships m WHERE m.user_id = u.id AND m.tenant_id = u.current_tenant_id AND NOT m.is_active)
      ) x
     WHERE p_user_id IS NOT NULL AND (auth.uid() IS NULL OR auth.uid() = p_user_id)
       AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = x.tenant_id AND t.deleted_at IS NOT NULL)
$$;

-- ── F-8: permissions only in a workspace the caller may act in ──────────────
CREATE OR REPLACE FUNCTION public.get_user_permissions(p_tenant_id uuid DEFAULT NULL::uuid)
RETURNS text[]
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'extensions', 'pg_temp'
AS $$
declare
  v_tenant_id uuid;
  v_perms text[];
begin
  v_tenant_id := coalesce(p_tenant_id, public.get_current_tenant_id());
  if v_tenant_id is null
     or not exists (select 1 from public.get_user_tenant_ids() t where t = v_tenant_id) then
    return '{}'::text[];
  end if;

  select array_agg(distinct perm)
  into v_perms
  from public.user_roles ur
  join public.roles r on r.id = ur.role_id and r.tenant_id = ur.tenant_id
  cross join lateral unnest(r.permissions) as perm
  where ur.user_id = auth.uid()
    and ur.tenant_id = v_tenant_id;

  return coalesce(v_perms, '{}'::text[]);
end;
$$;

-- ── F-2: the eight legacy SELECT policies ───────────────────────────────────
DROP POLICY IF EXISTS "Users can view tenant agents" ON public.agents;
CREATE POLICY "Users can view tenant agents" ON public.agents FOR SELECT
  USING (tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[]));

DROP POLICY IF EXISTS agent_versions_select ON public.agent_versions;
CREATE POLICY agent_versions_select ON public.agent_versions FOR SELECT
  USING (tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[]));

DROP POLICY IF EXISTS agent_eval_cases_select ON public.agent_eval_cases;
CREATE POLICY agent_eval_cases_select ON public.agent_eval_cases FOR SELECT
  USING (tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[]));

DROP POLICY IF EXISTS agent_cost_settings_select ON public.agent_cost_settings;
CREATE POLICY agent_cost_settings_select ON public.agent_cost_settings FOR SELECT
  USING (tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[]));

DROP POLICY IF EXISTS tenant_connectors_select ON public.tenant_connectors;
CREATE POLICY tenant_connectors_select ON public.tenant_connectors FOR SELECT
  USING (tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[]));

DROP POLICY IF EXISTS agent_runs_select ON public.agent_runs;
CREATE POLICY agent_runs_select ON public.agent_runs FOR SELECT TO authenticated
  USING (
    tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[])
    AND (actor_id = (SELECT auth.uid()) OR initiated_by = (SELECT auth.uid())
         OR (SELECT public.user_has_tenant_permission(agent_runs.tenant_id::text, 'agents.view')))
  );

DROP POLICY IF EXISTS agent_eval_runs_select ON public.agent_eval_runs;
CREATE POLICY agent_eval_runs_select ON public.agent_eval_runs FOR SELECT TO authenticated
  USING (
    tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[])
    AND (created_by = (SELECT auth.uid())
         OR (SELECT public.user_has_tenant_permission(agent_eval_runs.tenant_id::text, 'agents.view')))
  );

DROP POLICY IF EXISTS agent_queue_select ON public.agent_queue;
CREATE POLICY agent_queue_select ON public.agent_queue FOR SELECT TO authenticated
  USING (
    tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[])
    AND (created_by = (SELECT auth.uid())
         OR (SELECT public.user_has_tenant_permission(agent_queue.tenant_id::text, 'agents.view')))
  );

-- ── F-2: connector credentials are not readable by end users ────────────────
REVOKE SELECT ON public.tenant_connectors FROM anon, authenticated;
GRANT SELECT (id, tenant_id, connector_key, display_name, integration_id, config, is_enabled,
              last_tested_at, last_test_status, last_test_message, created_by, created_at, updated_at)
  ON public.tenant_connectors TO authenticated;

-- Reads credentials (needs the column): service role only.
REVOKE ALL ON FUNCTION public.merge_tenant_connector_credentials(uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.merge_tenant_connector_credentials(uuid, jsonb) TO service_role;
