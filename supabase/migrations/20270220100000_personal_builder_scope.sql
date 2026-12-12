-- ============================================================================
-- 20270220100000_personal_builder_scope.sql
--
-- Personal builder (role asset scope): a role can limit the people who hold
-- it to their OWN assets and the assets explicitly SHARED with them.
--
-- 1. roles.asset_scope ('all' | 'own_and_shared', default 'all') and
--    roles.can_share (default false). Every existing role is 'all': nothing
--    changes for anyone until an admin creates a Personal builder role.
-- 2. Helpers (SECURITY DEFINER, read the caller's own roles and grants):
--     rls_scoped_tenant_ids()          member workspaces where the caller is
--                                      scoped (holds an own_and_shared role
--                                      and not team.change_roles there)
--     rls_scope_owned_ids(type)        ids of `type` the caller created, in
--                                      those workspaces
--     rls_scope_allowed_ids(type[, capability])
--                                      owned + granted to the caller (a grant
--                                      naming them, a role they hold or a
--                                      team of the workspace they are in)
--                                      with the capability: any (see the
--                                      object), read (View/Edit/Delete — not
--                                      Submit/Run only), edit, delete, execute
--     rls_scope_involved_run_ids()     runs the scoped caller started,
--                                      submitted or holds a task in
--     can_see_object(type, id)         the whole read rule for one object
--                                      (membership, scope, object grants)
--    Types: workflow, form, agent, data_table, report, integration.
-- 3. RESTRICTIVE policies `<table>_personal_scope` (ANDed with the existing
--    permissive policies): SELECT (any grant) / UPDATE (owner or an Edit
--    grant) / DELETE (owner or a Delete grant) on workflows, forms, agents,
--    custom_tables, reports, integrations; SELECT on their children
--    (workflow_versions, form_versions, agent_versions, custom_table_rows,
--    integration_references), INSERT / UPDATE / DELETE on custom_table_rows
--    and integration_references (owner or Edit); form_submissions (own
--    always, else a View grant on the form — Submit alone does not read
--    other people's submissions); run data (workflow_runs, workflow_queue,
--    workflow_logs: the workflow is visible or the caller is involved in the
--    run; agent_runs, agent_eval_cases, agent_eval_runs: the agent is
--    visible, or the caller ran / started it). A row outside a scoped
--    workspace, or with a NULL tenant, passes untouched. (form_files,
--    form_design_drafts and esign_* have no client policies at all: the
--    server reads them with the service role.)
-- 4. rls_denied_object_ids (object grants, 20270206120000): a scoped
--    person's OWN object stays visible to them after they share it (a grant
--    restricts the object to its grantees; the creator is not one of them).
--    object_permissions.scope_share marks grants a creator made by sharing:
--    they add visibility for scoped people but never restrict the object for
--    anyone (restriction stays an owner / admin decision).
-- 5. fill_created_by(): BEFORE INSERT on the six asset tables fills a NULL
--    created_by from auth.uid() (signed-in inserts; the service role has no
--    auth.uid() and keeps what it writes). keep_created_by(): BEFORE UPDATE
--    keeps created_by unless the writer is the service role (no auth.uid())
--    or holds team.change_roles in the row's workspace — nobody can make
--    themselves the creator of someone else's asset.
--
-- Performance: helpers run once per statement (initplans). For a person who
-- is not scoped anywhere rls_scoped_tenant_ids() is '{}' and every predicate
-- is `tenant_id <> ALL ('{}')` = true; rls_scope_allowed_ids returns at once.
--
-- Live-database risk: low. Three columns with constant defaults (metadata only,
-- no table rewrite), functions replaced or added, policies added (short
-- per-table locks; lock_timeout 5s — re-run on timeout), triggers added. No
-- data changes. Behaviour changes only for people given an own_and_shared
-- role. Re-runnable.
-- ============================================================================

SET lock_timeout = '5s';

-- ── 1. Role columns ──────────────────────────────────────────────────────────

ALTER TABLE public.roles ADD COLUMN IF NOT EXISTS asset_scope text NOT NULL DEFAULT 'all';
ALTER TABLE public.roles ADD COLUMN IF NOT EXISTS can_share boolean NOT NULL DEFAULT false;
ALTER TABLE public.object_permissions ADD COLUMN IF NOT EXISTS scope_share boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN public.object_permissions.scope_share IS
  'Personal builder (20270220100000): a grant the object''s creator made by sharing. It lets the grantee see / use the object but never restricts it (rls_denied_object_ids and lib/services/object-access ignore it for restriction).';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'roles_asset_scope_check' AND conrelid = 'public.roles'::regclass) THEN
    ALTER TABLE public.roles ADD CONSTRAINT roles_asset_scope_check CHECK (asset_scope IN ('all', 'own_and_shared'));
  END IF;
END $$;

COMMENT ON COLUMN public.roles.asset_scope IS
  'Personal builder (20270220100000): all = the role''s permissions reach every asset; own_and_shared = only assets the person created or that are granted to them (workflows, forms, agents, data tables, reports, integrations). Owners / admins (team.change_roles) are never scoped.';
COMMENT ON COLUMN public.roles.can_share IS
  'Personal builder: people with this role may share the assets they own (View / Edit / Run grants to people and teams).';

-- ── 2. Helpers ───────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.asset_scope_table(p_type text)
  RETURNS text
  LANGUAGE sql IMMUTABLE
  SET search_path TO ''
  AS $$
    SELECT CASE p_type
      WHEN 'workflow' THEN 'workflows'
      WHEN 'form' THEN 'forms'
      WHEN 'agent' THEN 'agents'
      WHEN 'data_table' THEN 'custom_tables'
      WHEN 'report' THEN 'reports'
      WHEN 'integration' THEN 'integrations'
    END
  $$;
GRANT EXECUTE ON FUNCTION public.asset_scope_table(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rls_scoped_tenant_ids()
  RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$
    SELECT coalesce(array_agg(DISTINCT ur.tenant_id), '{}'::uuid[])
      FROM public.user_roles ur
      JOIN public.roles r ON r.id = ur.role_id AND r.tenant_id = ur.tenant_id
     WHERE ur.user_id = auth.uid()
       AND r.asset_scope = 'own_and_shared'
       AND ur.tenant_id IN (SELECT public.get_user_tenant_ids())
       AND NOT EXISTS (
         SELECT 1 FROM public.user_roles ur2
           JOIN public.roles r2 ON r2.id = ur2.role_id AND r2.tenant_id = ur2.tenant_id
          WHERE ur2.user_id = auth.uid() AND ur2.tenant_id = ur.tenant_id
            AND r2.permissions @> ARRAY['team.change_roles']::text[])
  $$;
REVOKE ALL ON FUNCTION public.rls_scoped_tenant_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rls_scoped_tenant_ids() TO authenticated, service_role;
COMMENT ON FUNCTION public.rls_scoped_tenant_ids() IS
  'Personal builder (20270220100000): member workspaces where the caller holds an own_and_shared role and not team.change_roles. Use as tenant_id <> ALL ((SELECT public.rls_scoped_tenant_ids())::uuid[]).';

CREATE OR REPLACE FUNCTION public.rls_scope_owned_ids(p_type text)
  RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$
DECLARE
  v_tenants uuid[] := public.rls_scoped_tenant_ids();
  v_table text := public.asset_scope_table(p_type);
  v_ids uuid[];
BEGIN
  IF v_table IS NULL OR auth.uid() IS NULL OR coalesce(array_length(v_tenants, 1), 0) = 0 THEN
    RETURN '{}'::uuid[];
  END IF;
  EXECUTE format('SELECT coalesce(array_agg(id), ''{}''::uuid[]) FROM public.%I WHERE tenant_id = ANY ($1) AND created_by = $2', v_table)
    INTO v_ids USING v_tenants, auth.uid();
  RETURN v_ids;
END
$$;
REVOKE ALL ON FUNCTION public.rls_scope_owned_ids(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rls_scope_owned_ids(text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.rls_scope_allowed_ids(p_type text, p_capability text)
  RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$
DECLARE
  v_tenants uuid[] := public.rls_scoped_tenant_ids();
  v_owned uuid[];
  v_granted uuid[];
BEGIN
  IF public.asset_scope_table(p_type) IS NULL OR auth.uid() IS NULL OR coalesce(array_length(v_tenants, 1), 0) = 0
     OR p_capability NOT IN ('any', 'read', 'edit', 'delete', 'execute') THEN
    RETURN '{}'::uuid[];
  END IF;
  v_owned := public.rls_scope_owned_ids(p_type);
  SELECT coalesce(array_agg(DISTINCT op.object_id), '{}'::uuid[]) INTO v_granted
    FROM public.object_permissions op
   WHERE op.object_type = p_type
     AND op.tenant_id = ANY (v_tenants)
     AND CASE p_capability
           WHEN 'any' THEN (op.can_view OR op.can_edit OR op.can_delete OR op.can_execute)
           WHEN 'read' THEN (op.can_view OR op.can_edit OR op.can_delete)
           WHEN 'edit' THEN op.can_edit
           WHEN 'delete' THEN op.can_delete
           WHEN 'execute' THEN op.can_execute
         END
     AND (
          op.user_id = auth.uid()
       OR op.role_id IN (SELECT ur.role_id FROM public.user_roles ur WHERE ur.user_id = auth.uid() AND ur.tenant_id = op.tenant_id)
       OR op.team_id IN (SELECT ut.team_id FROM public.user_teams ut JOIN public.teams tm ON tm.id = ut.team_id
                          WHERE ut.user_id = auth.uid() AND tm.tenant_id = op.tenant_id)
     );
  RETURN v_owned || v_granted;
END
$$;
REVOKE ALL ON FUNCTION public.rls_scope_allowed_ids(text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rls_scope_allowed_ids(text, text) TO authenticated, service_role;
COMMENT ON FUNCTION public.rls_scope_allowed_ids(text, text) IS
  'Personal builder (20270220100000): ids of p_type the caller may use with p_capability (any | read | edit | delete | execute) in the workspaces where they are scoped: created by them, or granted that capability (to them, a role they hold or a team of that workspace). ''{}'' when they are scoped nowhere.';

-- Any capability: what the caller may see.
CREATE OR REPLACE FUNCTION public.rls_scope_allowed_ids(p_type text)
  RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$ SELECT public.rls_scope_allowed_ids(p_type, 'any') $$;
REVOKE ALL ON FUNCTION public.rls_scope_allowed_ids(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rls_scope_allowed_ids(text) TO authenticated, service_role;
COMMENT ON FUNCTION public.rls_scope_allowed_ids(text) IS
  'Personal builder (20270220100000): rls_scope_allowed_ids(p_type, ''any'') — the ids of p_type the caller may see where they are scoped.';

-- Runs the scoped caller is involved in: started, submitted the form that
-- started it, assigned or collaborating on one of its tasks.
CREATE OR REPLACE FUNCTION public.rls_scope_involved_run_ids()
  RETURNS uuid[]
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$
DECLARE
  v_tenants uuid[] := public.rls_scoped_tenant_ids();
  v_ids uuid[];
BEGIN
  IF auth.uid() IS NULL OR coalesce(array_length(v_tenants, 1), 0) = 0 THEN
    RETURN '{}'::uuid[];
  END IF;
  SELECT coalesce(array_agg(DISTINCT x.id), '{}'::uuid[]) INTO v_ids FROM (
    SELECT r.id FROM public.workflow_runs r WHERE r.tenant_id = ANY (v_tenants) AND r.started_by = auth.uid()
    UNION
    SELECT t.workflow_run_id FROM public.tasks t
     WHERE t.tenant_id = ANY (v_tenants) AND t.workflow_run_id IS NOT NULL
       AND (t.assignee_id = auth.uid()
            OR t.id IN (SELECT ta.task_id FROM public.task_assignees ta WHERE ta.user_id = auth.uid() AND ta.tenant_id = ANY (v_tenants)))
    UNION
    SELECT r.id FROM public.workflow_runs r JOIN public.form_submissions fs ON fs.id = r.form_submission_id
     WHERE r.tenant_id = ANY (v_tenants) AND fs.submitted_by = auth.uid()
  ) x WHERE x.id IS NOT NULL;
  RETURN v_ids;
END
$$;
REVOKE ALL ON FUNCTION public.rls_scope_involved_run_ids() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rls_scope_involved_run_ids() TO authenticated, service_role;
COMMENT ON FUNCTION public.rls_scope_involved_run_ids() IS
  'Personal builder (20270220100000): workflow runs the caller started, submitted the start form of, or holds / collaborates on a task of, in the workspaces where they are scoped. ''{}'' when they are scoped nowhere.';

-- Object grants: a scoped person's own objects are never denied to them.
CREATE OR REPLACE FUNCTION public.rls_denied_object_ids(p_object_type text)
  RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$
    WITH mine AS (
      SELECT t AS tenant_id FROM unnest((SELECT public.rls_member_tenant_ids())::uuid[]) AS t
    ),
    bypass AS (
      SELECT t AS tenant_id FROM unnest((SELECT public.rls_perm_tenant_ids(ARRAY['team.change_roles']))::uuid[]) AS t
    ),
    owned AS (
      SELECT unnest(public.rls_scope_owned_ids(p_object_type)) AS object_id
    ),
    grants AS (
      SELECT op.tenant_id, op.object_id, op.user_id, op.role_id, op.team_id,
             (op.can_view OR op.can_edit OR op.can_delete OR op.can_execute) AS gives
        FROM public.object_permissions op
       WHERE op.object_type = p_object_type
         AND op.tenant_id IN (SELECT tenant_id FROM mine)
         AND op.tenant_id NOT IN (SELECT tenant_id FROM bypass)
         AND NOT op.scope_share
    ),
    allowed AS (
      SELECT DISTINCT g.tenant_id, g.object_id
        FROM grants g
       WHERE g.gives AND (
             g.user_id = auth.uid()
          OR g.role_id IN (SELECT ur.role_id FROM public.user_roles ur WHERE ur.user_id = auth.uid() AND ur.tenant_id = g.tenant_id)
          OR g.team_id IN (SELECT ut.team_id FROM public.user_teams ut JOIN public.teams tm ON tm.id = ut.team_id
                            WHERE ut.user_id = auth.uid() AND tm.tenant_id = g.tenant_id)
       )
    )
    SELECT coalesce(array_agg(DISTINCT g.object_id), '{}'::uuid[])
      FROM grants g
     WHERE NOT EXISTS (SELECT 1 FROM allowed a WHERE a.tenant_id = g.tenant_id AND a.object_id = g.object_id)
       AND g.object_id NOT IN (SELECT object_id FROM owned)
  $$;
REVOKE ALL ON FUNCTION public.rls_denied_object_ids(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rls_denied_object_ids(text) TO authenticated, service_role;

-- One object, the whole read rule (for SQL callers and the tests).
CREATE OR REPLACE FUNCTION public.can_see_object(p_type text, p_id uuid)
  RETURNS boolean
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$
DECLARE
  v_table text := public.asset_scope_table(p_type);
  v_tenant uuid;
  v_owner uuid;
  v_found boolean := false;
BEGIN
  IF v_table IS NULL OR p_id IS NULL OR auth.uid() IS NULL THEN RETURN false; END IF;
  EXECUTE format('SELECT true, tenant_id, created_by FROM public.%I WHERE id = $1', v_table)
    INTO v_found, v_tenant, v_owner USING p_id;
  IF NOT coalesce(v_found, false) OR v_tenant IS NULL OR NOT (v_tenant = ANY (public.rls_member_tenant_ids())) THEN
    RETURN false;
  END IF;
  IF v_tenant = ANY (public.rls_scoped_tenant_ids()) AND NOT (p_id = ANY (public.rls_scope_allowed_ids(p_type))) THEN
    RETURN false;
  END IF;
  IF p_type IN ('data_table', 'agent', 'integration', 'report') AND p_id = ANY (public.rls_denied_object_ids(p_type)) THEN
    RETURN false;
  END IF;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.can_see_object(text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_see_object(text, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.can_see_object(text, uuid) IS
  'Personal builder (20270220100000): may the caller see this workflow / form / agent / data_table / report / integration (member of its workspace, inside their asset scope, not trimmed by object grants)? Role permissions are the caller''s own check.';

-- ── 3. Policies ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  spec text[];
  cmd text;
  pred text;
BEGIN
  -- Heads: table, id column, type.
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ARRAY['workflows', 'id', 'workflow'],
    ARRAY['forms', 'id', 'form'],
    ARRAY['agents', 'id', 'agent'],
    ARRAY['custom_tables', 'id', 'data_table'],
    ARRAY['reports', 'id', 'report'],
    ARRAY['integrations', 'id', 'integration']
  ] LOOP
    IF to_regclass('public.' || spec[1]) IS NULL THEN CONTINUE; END IF;
    -- SELECT: any grant; UPDATE: an Edit grant; DELETE: a Delete grant (the creator always).
    FOREACH cmd IN ARRAY ARRAY['select', 'update', 'delete'] LOOP
      pred := format(
        'tenant_id IS NULL OR tenant_id <> ALL ((SELECT public.rls_scoped_tenant_ids())::uuid[]) '
        'OR created_by = (SELECT auth.uid()) OR %I = ANY ((SELECT public.rls_scope_allowed_ids(%L, %L))::uuid[])',
        spec[2], spec[3], CASE cmd WHEN 'select' THEN 'any' WHEN 'update' THEN 'edit' ELSE 'delete' END);
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', spec[1] || '_personal_scope_' || cmd, spec[1]);
      IF cmd = 'update' THEN
        EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (%s) WITH CHECK (%s)',
          spec[1] || '_personal_scope_' || cmd, spec[1], pred, pred);
      ELSE
        EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR %s TO authenticated USING (%s)',
          spec[1] || '_personal_scope_' || cmd, spec[1], upper(cmd), pred);
      END IF;
    END LOOP;
  END LOOP;

  -- Children: table, parent id column, type (SELECT only: the server writes them).
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ARRAY['workflow_versions', 'workflow_id', 'workflow'],
    ARRAY['form_versions', 'form_id', 'form'],
    ARRAY['agent_versions', 'agent_id', 'agent'],
    ARRAY['custom_table_rows', 'table_id', 'data_table'],
    ARRAY['integration_references', 'integration_id', 'integration']
  ] LOOP
    IF to_regclass('public.' || spec[1]) IS NULL THEN CONTINUE; END IF;
    pred := format(
      'tenant_id IS NULL OR tenant_id <> ALL ((SELECT public.rls_scoped_tenant_ids())::uuid[]) '
      'OR %I = ANY ((SELECT public.rls_scope_allowed_ids(%L))::uuid[])',
      spec[2], spec[3]);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', spec[1] || '_personal_scope_select', spec[1]);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING (%s)',
      spec[1] || '_personal_scope_select', spec[1], pred);
  END LOOP;

  -- Rows and API references: writing needs the parent's owner or an Edit grant.
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ARRAY['custom_table_rows', 'table_id', 'data_table'],
    ARRAY['integration_references', 'integration_id', 'integration']
  ] LOOP
    IF to_regclass('public.' || spec[1]) IS NULL THEN CONTINUE; END IF;
    pred := format(
      'tenant_id IS NULL OR tenant_id <> ALL ((SELECT public.rls_scoped_tenant_ids())::uuid[]) '
      'OR %I = ANY ((SELECT public.rls_scope_allowed_ids(%L, ''edit''))::uuid[])',
      spec[2], spec[3]);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', spec[1] || '_personal_scope_insert', spec[1]);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (%s)',
      spec[1] || '_personal_scope_insert', spec[1], pred);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', spec[1] || '_personal_scope_update', spec[1]);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (%s) WITH CHECK (%s)',
      spec[1] || '_personal_scope_update', spec[1], pred, pred);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', spec[1] || '_personal_scope_delete', spec[1]);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (%s)',
      spec[1] || '_personal_scope_delete', spec[1], pred);
  END LOOP;
END $$;

-- Form submissions: forms.edit reads every submission in the workspace; a
-- scoped person reads their own plus those of the forms they own or hold a
-- View grant on (a Submit-only grant does not read other people's).
DO $$
BEGIN
  IF to_regclass('public.form_submissions') IS NULL THEN RETURN; END IF;
  DROP POLICY IF EXISTS form_submissions_personal_scope_select ON public.form_submissions;
  CREATE POLICY form_submissions_personal_scope_select ON public.form_submissions
    AS RESTRICTIVE FOR SELECT TO authenticated
    USING (
      tenant_id IS NULL
      OR tenant_id <> ALL ((SELECT public.rls_scoped_tenant_ids())::uuid[])
      OR submitted_by = (SELECT auth.uid())
      OR form_id = ANY ((SELECT public.rls_scope_allowed_ids('form', 'read'))::uuid[])
    );
END $$;

-- Run data: the workflow / agent is visible to the scoped person, or they are
-- involved (started it, submitted its form, hold or collaborate on a task).
DO $$
DECLARE
  spec text[];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ARRAY['workflow_runs',
      'workflow_id = ANY ((SELECT public.rls_scope_allowed_ids(''workflow''))::uuid[]) OR started_by = (SELECT auth.uid()) '
      'OR id = ANY ((SELECT public.rls_scope_involved_run_ids())::uuid[])'],
    ARRAY['workflow_queue',
      'workflow_id = ANY ((SELECT public.rls_scope_allowed_ids(''workflow''))::uuid[]) '
      'OR run_id = ANY ((SELECT public.rls_scope_involved_run_ids())::uuid[]) '
      'OR (trigger_data -> ''_started_by'' ->> ''user_id'') = (SELECT auth.uid())::text'],
    ARRAY['workflow_logs',
      'workflow_id = ANY ((SELECT public.rls_scope_allowed_ids(''workflow''))::uuid[]) '
      'OR run_id = ANY ((SELECT public.rls_scope_involved_run_ids())::uuid[])'],
    ARRAY['agent_runs',
      'agent_id = ANY ((SELECT public.rls_scope_allowed_ids(''agent''))::uuid[]) '
      'OR actor_id = (SELECT auth.uid()) OR initiated_by = (SELECT auth.uid()) '
      'OR workflow_run_id = ANY ((SELECT public.rls_scope_involved_run_ids())::uuid[])'],
    ARRAY['agent_eval_cases',
      'agent_id = ANY ((SELECT public.rls_scope_allowed_ids(''agent''))::uuid[])'],
    ARRAY['agent_eval_runs',
      'agent_id = ANY ((SELECT public.rls_scope_allowed_ids(''agent''))::uuid[]) OR created_by = (SELECT auth.uid())']
  ] LOOP
    IF to_regclass('public.' || spec[1]) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', spec[1] || '_personal_scope_select', spec[1]);
    EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING ('
      'tenant_id IS NULL OR tenant_id <> ALL ((SELECT public.rls_scoped_tenant_ids())::uuid[]) OR %s)',
      spec[1] || '_personal_scope_select', spec[1], spec[2]);
  END LOOP;
END $$;

-- ── 5. Creator on signed-in inserts ─────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.fill_created_by()
  RETURNS trigger
  LANGUAGE plpgsql
  SET search_path TO ''
  AS $$
BEGIN
  IF NEW.created_by IS NULL THEN
    NEW.created_by := auth.uid();
  END IF;
  RETURN NEW;
END
$$;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workflows', 'forms', 'agents', 'custom_tables', 'reports', 'integrations'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_fill_created_by', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION public.fill_created_by()', t || '_fill_created_by', t);
  END LOOP;
END $$;

-- The creator can't be changed by a signed-in person (the service role and
-- owners / admins can: ownership transfer, imports). Otherwise anyone with an
-- Edit grant could make themselves the "creator" and take the object over.
CREATE OR REPLACE FUNCTION public.keep_created_by()
  RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO ''
  AS $$
BEGIN
  IF NEW.created_by IS DISTINCT FROM OLD.created_by
     AND auth.uid() IS NOT NULL
     AND NOT (OLD.tenant_id = ANY (public.rls_perm_tenant_ids(ARRAY['team.change_roles']))) THEN
    NEW.created_by := OLD.created_by;
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.keep_created_by() FROM PUBLIC, anon;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['workflows', 'forms', 'agents', 'custom_tables', 'reports', 'integrations'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', t || '_keep_created_by', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OF created_by ON public.%I FOR EACH ROW EXECUTE FUNCTION public.keep_created_by()', t || '_keep_created_by', t);
  END LOOP;
END $$;

RESET lock_timeout;
