-- ============================================================================
-- 20270202110000_task_read_scope.sql
--
-- Who may SEE a task — enforced in the database, not only in the app.
--
-- Until now tasks_select (and the SELECT policies of the task child tables)
-- only checked the workspace: any signed-in member could read every task of
-- their workspace — and its collaborators, comments / history, effort,
-- dependencies, escalations, reminders and responses — straight through
-- PostgREST with their own JWT, and through every app read that runs on the
-- caller's RLS client (global search, the assistant's task context, the task
-- screen's side panels, Supabase realtime). The app's own task screen already
-- refused a peer's task (lib/task-authz.ts canViewTask).
--
-- THE RULE (the same one lib/task-authz.ts documents as TASK VISIBILITY, and
-- canViewTask applies in the app). A person may see a task of a workspace
-- they are an active member of when ANY of these holds:
--   1. they hold task oversight there: tasks.view_all, tasks.manage_queue or
--      tasks.complete_any (Owner / Admin / Manager by default — a workspace
--      that wants "everyone sees every task" gives its Member role
--      tasks.view_all);
--   2. they are its assignee, or its assigner (created / assigned it);
--   3. they are in the manager chain (user_memberships.manager_user_id, up to
--      10 levels, in that workspace) of its assignee or of a collaborator;
--   4. they are a collaborator (task_assignees);
--   5. they are a member of its assigned team (claimed or not);
--   6. they were invited to view it (task_viewers: by name, team or role; on
--      the task, or on a parent with include_subtasks, up to 5 levels);
--   7. they manage its workflow (object_permissions can_edit on
--      tasks.workflow_id, naming them, a role they hold or a team they are
--      in);
--   8. one of its parent tasks (up to 5 levels) is visible to them by 1–7
--      (subtasks of a task you can see).
-- Unassigned tasks (no assignee, collaborator or team) are therefore seen by
-- oversight holders, workflow managers and their assigner only — the people
-- who may take them (decideTaskAssignment).
--
-- The rule's branches are written ONCE below (pg_temp.task_view_base) and
-- expanded into:
--   * tasks_select (RLS, set-based: each helper runs once per statement as an
--     initplan / hashed subplan — no per-row recursive query);
--   * public.task_view_access(task, user) (single-task check: the task and
--     its ancestors) — used by task_followers / task_reads / task_viewers
--     policies, list_followed_tasks, the app's follow / unread checks;
--   * public.task_visible_ids(user, ids[]) — the same set-based filter for
--     service-role reads made on someone's behalf (global search through a
--     user-bound API key / MCP);
--   * public.search_visible_tasks (dependency picker) — now set-based too.
-- Child tables (task_assignees, effort_records, lifecycle_events task rows,
-- task_dependencies, task_escalations, task_reminders, task_responses) read
-- through the task: a row is visible when its task is (EXISTS on tasks, under
-- the caller's RLS). Own effort records / responses stay visible.
-- get_task_tree (SECURITY DEFINER) now applies the rule to the root task and
-- each subtask for end users.
--
-- Writes are unchanged: tasks, task_assignees, task_dependencies,
-- task_reminders and task_escalations have no end-user write grants
-- (20270130140000); task_responses / effort_records keep their write
-- policies as they were (split out of the old FOR ALL policies so SELECT
-- can be narrower).
--
-- Indexes: user_memberships (tenant_id, manager_user_id) for the manager
-- chain walk (down from the caller). Everything else uses existing indexes.
--
-- Live: catalog-only (policy / function replacement, one small index on
-- user_memberships). Each table's policies change under a short ACCESS
-- EXCLUSIVE lock; lock_timeout makes it fail fast behind a long query —
-- re-run it if it times out. No table rewrite, no data change. Idempotent.
-- Reversible: re-create the earlier policies (tenant-only USING, see
-- 20261027000000_rls_initplan.sql) and task_view_access / search_visible_tasks
-- / get_task_tree from 20270105000000 / 20261024000004.
-- ============================================================================

SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS idx_membership_tenant_manager
  ON public.user_memberships (tenant_id, manager_user_id)
  WHERE manager_user_id IS NOT NULL;

/* ── Helpers: the caller's sets, computed once per statement ───────────── */
-- Every helper answers a signed-in caller about themselves only (another
-- p_user_id gets the empty set); the service role may ask about anyone.

-- The person's workspaces: the same set as get_user_tenant_ids() for them —
-- active memberships, plus the home / current workspace unless their
-- membership there is inactive (legacy home users have no membership row).
CREATE OR REPLACE FUNCTION public.task_view_member_tenant_ids(p_user_id uuid)
  RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER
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
  $$;

CREATE OR REPLACE FUNCTION public.task_view_oversight_tenant_ids(p_user_id uuid)
  RETURNS uuid[]
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$
    SELECT coalesce(array_agg(DISTINCT ur.tenant_id), '{}'::uuid[])
      FROM public.user_roles ur
      JOIN public.roles r ON r.id = ur.role_id AND r.tenant_id = ur.tenant_id
     WHERE ur.user_id = p_user_id
       AND ur.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
       AND r.permissions && ARRAY['tasks.view_all', 'tasks.manage_queue', 'tasks.complete_any']::text[]
  $$;

-- Direct and indirect reports (up to 10 levels), per workspace.
CREATE OR REPLACE FUNCTION public.task_view_reports(p_user_id uuid)
  RETURNS TABLE (tenant_id uuid, user_id uuid)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  ROWS 50
  AS $$
    WITH RECURSIVE chain(tenant_id, user_id, depth) AS (
      SELECT m.tenant_id, m.user_id, 1
        FROM public.user_memberships m
       WHERE m.manager_user_id = p_user_id AND m.is_active
         AND m.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
      UNION
      SELECT m.tenant_id, m.user_id, c.depth + 1
        FROM chain c
        JOIN public.user_memberships m ON m.tenant_id = c.tenant_id AND m.manager_user_id = c.user_id AND m.is_active
       WHERE c.depth < 10
    )
    SELECT DISTINCT c.tenant_id, c.user_id FROM chain c WHERE c.user_id <> p_user_id
  $$;

-- Teams the person is in (teams of their workspaces).
CREATE OR REPLACE FUNCTION public.task_view_team_ids(p_user_id uuid)
  RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  ROWS 10
  AS $$
    SELECT ut.team_id
      FROM public.user_teams ut
      JOIN public.teams tm ON tm.id = ut.team_id
     WHERE ut.user_id = p_user_id
       AND tm.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
  $$;

-- Workflows the person manages: an Edit grant naming them, a role they hold or a team they are in (lib/workflow-grants.ts).
CREATE OR REPLACE FUNCTION public.task_view_managed_workflow_ids(p_user_id uuid)
  RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  ROWS 10
  AS $$
    SELECT DISTINCT op.object_id
      FROM public.object_permissions op
     WHERE op.object_type = 'workflow' AND op.can_edit
       AND op.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
       AND (
         op.user_id = p_user_id
         OR op.role_id IN (SELECT ur.role_id FROM public.user_roles ur WHERE ur.user_id = p_user_id AND ur.tenant_id = op.tenant_id)
         OR op.team_id IN (SELECT ut.team_id FROM public.user_teams ut WHERE ut.user_id = p_user_id)
       )
  $$;

-- Tasks the person or one of their reports collaborates on (task_assignees).
CREATE OR REPLACE FUNCTION public.task_view_collab_task_ids(p_user_id uuid)
  RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  ROWS 100
  AS $$
    SELECT a.task_id FROM public.task_assignees a
     WHERE a.user_id = p_user_id AND a.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
    UNION
    SELECT a.task_id FROM public.task_assignees a
      JOIN public.task_view_reports(p_user_id) r ON r.tenant_id = a.tenant_id AND r.user_id = a.user_id
  $$;

-- Tasks the person is invited to view (task_viewers, by name / team / role);
-- include_subtasks opens the subtasks, up to 5 levels.
CREATE OR REPLACE FUNCTION public.task_view_invited_task_ids(p_user_id uuid)
  RETURNS SETOF uuid
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  ROWS 100
  AS $$
    WITH RECURSIVE invited(id, tenant_id, inc, depth) AS (
      SELECT v.task_id, v.tenant_id, v.include_subtasks, 0
        FROM public.task_viewers v
       WHERE v.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
         AND (
           (v.principal_type = 'user' AND v.principal_id = p_user_id)
           OR (v.principal_type = 'team' AND EXISTS (
                 SELECT 1 FROM public.user_teams ut JOIN public.teams tm ON tm.id = ut.team_id AND tm.tenant_id = v.tenant_id
                  WHERE ut.team_id = v.principal_id AND ut.user_id = p_user_id))
           OR (v.principal_type = 'role' AND EXISTS (
                 SELECT 1 FROM public.user_roles ur
                  WHERE ur.role_id = v.principal_id AND ur.user_id = p_user_id AND ur.tenant_id = v.tenant_id))
         )
      UNION
      SELECT c.id, c.tenant_id, i.inc, i.depth + 1
        FROM invited i
        JOIN public.tasks c ON c.parent_task_id = i.id AND c.tenant_id = i.tenant_id AND c.deleted_at IS NULL
       WHERE i.inc AND i.depth < 5
    )
    SELECT i.id FROM invited i
  $$;

/* ── The rule, once: branches 1–7 for task alias %1$s and person %2$s ──── */
-- p_invites = false leaves out branch 6: a parent task opens its subtasks
-- (branch 8) for the people working on it, not for someone invited to the
-- parent only (an invite reaches subtasks through include_subtasks).

CREATE OR REPLACE FUNCTION pg_temp.task_view_base(p_alias text, p_user text, p_invites boolean DEFAULT true) RETURNS text
  LANGUAGE sql IMMUTABLE AS $f$
    SELECT format($p$(
      %1$s.tenant_id = ANY ((SELECT public.task_view_oversight_tenant_ids(%2$s))::uuid[])
      OR %1$s.assignee_id = %2$s
      OR %1$s.assigner_id = %2$s
      OR (%1$s.assignee_id IS NOT NULL AND (%1$s.tenant_id, %1$s.assignee_id) IN (SELECT r.tenant_id, r.user_id FROM public.task_view_reports(%2$s) r))
      OR %1$s.id IN (SELECT s.s FROM public.task_view_collab_task_ids(%2$s) s(s))%3$s
      OR (%1$s.assigned_team_id IS NOT NULL AND %1$s.assigned_team_id IN (SELECT tm.tm FROM public.task_view_team_ids(%2$s) tm(tm)))
      OR (%1$s.workflow_id IS NOT NULL AND %1$s.workflow_id IN (SELECT w.w FROM public.task_view_managed_workflow_ids(%2$s) w(w)))
    )$p$, p_alias, p_user,
      CASE WHEN p_invites THEN format($i$
      OR %1$s.id IN (SELECT iv.iv FROM public.task_view_invited_task_ids(%2$s) iv(iv))$i$, p_alias, p_user) ELSE '' END)
  $f$;

DO $$
DECLARE
  v_parent_ids text;
BEGIN
  -- Branch 8, set-based: tasks visible by 1–7 that have subtasks, and their
  -- descendants that have subtasks (up to 5 levels below a visible task).
  -- Only evaluated when a row has a parent and failed every other branch.
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION public.task_view_parent_task_ids(p_user_id uuid)
      RETURNS SETOF uuid
      LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path TO ''
      ROWS 100
      AS $body$
        WITH RECURSIVE
        vis(id, tenant_id, depth) AS (
          SELECT p.id, p.tenant_id, 1
            FROM public.tasks p
           WHERE p.deleted_at IS NULL
             AND p.id IN (SELECT c.parent_task_id FROM public.tasks c
                           WHERE c.parent_task_id IS NOT NULL AND c.deleted_at IS NULL
                             AND c.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[]))
             AND %s
          UNION
          SELECT c.id, c.tenant_id, v.depth + 1
            FROM vis v
            JOIN public.tasks c ON c.parent_task_id = v.id AND c.tenant_id = v.tenant_id AND c.deleted_at IS NULL
           WHERE v.depth < 5
             AND EXISTS (SELECT 1 FROM public.tasks g WHERE g.parent_task_id = c.id AND g.deleted_at IS NULL)
        )
        SELECT v.id FROM vis v
      $body$
  $fn$, pg_temp.task_view_base('p', 'p_user_id', false));

  -- tasks_select: the workspace gate, then the rule (1–8).
  EXECUTE 'DROP POLICY IF EXISTS tasks_select ON public.tasks';
  EXECUTE format(
    'CREATE POLICY tasks_select ON public.tasks FOR SELECT TO authenticated USING ('
    'tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[]) AND (%s '
    'OR (tasks.parent_task_id IS NOT NULL AND tasks.parent_task_id IN (SELECT pt.pt FROM public.task_view_parent_task_ids((SELECT auth.uid())) pt(pt)))))',
    pg_temp.task_view_base('tasks', '(SELECT auth.uid())'));

  -- Single task (and its ancestors, for branch 8).
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION public.task_view_access(p_task_id uuid, p_user_id uuid)
      RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path TO ''
      AS $body$
        WITH RECURSIVE up(id, parent, tenant_id, depth) AS (
          SELECT t.id, t.parent_task_id, t.tenant_id, 0
            FROM public.tasks t
           WHERE t.id = p_task_id AND t.deleted_at IS NULL
             AND p_user_id IS NOT NULL
             AND (auth.uid() IS NULL OR auth.uid() = p_user_id)
             AND t.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
          UNION ALL
          SELECT t.id, t.parent_task_id, t.tenant_id, up.depth + 1
            FROM up JOIN public.tasks t ON t.id = up.parent AND t.tenant_id = up.tenant_id AND t.deleted_at IS NULL
           WHERE up.depth < 5
        )
        SELECT EXISTS (
          SELECT 1 FROM up JOIN public.tasks a ON a.id = up.id
           WHERE %s
              OR (up.depth = 0 AND a.id IN (SELECT iv.iv FROM public.task_view_invited_task_ids(p_user_id) iv(iv))))
      $body$
  $fn$, pg_temp.task_view_base('a', 'p_user_id', false));

  -- Service-role filter: which of these tasks may the person see?
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION public.task_visible_ids(p_user_id uuid, p_task_ids uuid[])
      RETURNS SETOF uuid
      LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path TO ''
      AS $body$
        SELECT t.id
          FROM public.tasks t
         WHERE t.id = ANY (p_task_ids) AND t.deleted_at IS NULL
           AND p_user_id IS NOT NULL
           AND (auth.uid() IS NULL OR auth.uid() = p_user_id)
           AND t.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
           AND (%s OR (t.parent_task_id IS NOT NULL AND t.parent_task_id IN (SELECT pt.pt FROM public.task_view_parent_task_ids(p_user_id) pt(pt))))
      $body$
  $fn$, pg_temp.task_view_base('t', 'p_user_id'));

  -- Dependency picker: same filter, set-based (was task_view_access per candidate row).
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION public.search_visible_tasks(
      p_user_id uuid,
      p_tenant_id uuid DEFAULT NULL,
      p_search text DEFAULT NULL,
      p_exclude uuid DEFAULT NULL,
      p_limit integer DEFAULT 8
    )
      RETURNS TABLE (id uuid, title text, status text)
      LANGUAGE plpgsql STABLE SECURITY DEFINER
      SET search_path TO ''
      AS $body$
      DECLARE
        v_caller uuid := auth.uid();
        v_pattern text;
      BEGIN
        IF p_user_id IS NULL OR (v_caller IS NOT NULL AND v_caller <> p_user_id) THEN RETURN; END IF;
        v_pattern := CASE WHEN coalesce(btrim(p_search), '') = '' THEN NULL
          ELSE '%%' || replace(replace(replace(btrim(p_search), '\', '\\'), '%%', '\%%'), '_', '\_') || '%%' END;
        RETURN QUERY
          SELECT t.id, t.title::text, t.status::text
            FROM public.tasks t
           WHERE t.deleted_at IS NULL
             AND t.tenant_id = ANY ((SELECT public.task_view_member_tenant_ids(p_user_id))::uuid[])
             AND t.status::text NOT IN ('completed', 'cancelled')
             AND (p_tenant_id IS NULL OR t.tenant_id = p_tenant_id)
             AND (p_exclude IS NULL OR t.id <> p_exclude)
             AND (v_pattern IS NULL OR t.title ILIKE v_pattern)
             AND (%s OR (t.parent_task_id IS NOT NULL AND t.parent_task_id IN (SELECT pt.pt FROM public.task_view_parent_task_ids(p_user_id) pt(pt))))
           ORDER BY t.created_at DESC
           LIMIT least(greatest(coalesce(p_limit, 8), 1), 50);
      END;
      $body$
  $fn$, pg_temp.task_view_base('t', 'p_user_id'));
END $$;

COMMENT ON FUNCTION public.task_view_oversight_tenant_ids(uuid) IS 'Task visibility (20270202110000): workspaces where the person holds tasks.view_all, tasks.manage_queue or tasks.complete_any (active members). Signed-in callers: themselves only.';
COMMENT ON FUNCTION public.task_view_reports(uuid) IS 'Task visibility (20270202110000): the person''s direct and indirect reports (user_memberships.manager_user_id, 10 levels), per workspace. Signed-in callers: themselves only.';
COMMENT ON FUNCTION public.task_view_team_ids(uuid) IS 'Task visibility (20270202110000): teams the person is in. Signed-in callers: themselves only.';
COMMENT ON FUNCTION public.task_view_managed_workflow_ids(uuid) IS 'Task visibility (20270202110000): workflows the person manages (object_permissions can_edit by name, role or team). Signed-in callers: themselves only.';
COMMENT ON FUNCTION public.task_view_member_tenant_ids(uuid) IS 'Task visibility (20270202110000): the person''s workspaces (get_user_tenant_ids for them: active memberships, home / current unless inactive). Signed-in callers: themselves only.';
COMMENT ON FUNCTION public.task_view_collab_task_ids(uuid) IS 'Task visibility (20270202110000): tasks where the person or one of their reports is a collaborator. Signed-in callers: themselves only.';
COMMENT ON FUNCTION public.task_view_invited_task_ids(uuid) IS 'Task visibility (20270202110000): tasks the person is invited to view (by name, team or role; subtasks with include_subtasks). Signed-in callers: themselves only.';
COMMENT ON FUNCTION public.task_view_parent_task_ids(uuid) IS 'Task visibility (20270202110000): tasks with subtasks the person can see — their subtasks are visible too (5 levels). Signed-in callers: themselves only.';
COMMENT ON FUNCTION public.task_view_access(uuid, uuid) IS
  'May p_user_id see task p_task_id? The task visibility rule (20270202110000; lib/task-authz.ts TASK VISIBILITY): oversight (tasks.view_all / manage_queue / complete_any), assignee, assigner, manager chain of an assignee or collaborator, collaborator, assigned team member, invited viewer, workflow manager, or any of these on a parent (5 levels). Active members only; end users can only ask about themselves.';
COMMENT ON FUNCTION public.task_visible_ids(uuid, uuid[]) IS
  'The ids among p_task_ids that p_user_id may see (the task visibility rule, set-based) — for service-role reads made on someone''s behalf. End users can only ask about themselves.';
COMMENT ON FUNCTION public.search_visible_tasks(uuid, uuid, text, uuid, integer) IS
  'Dependency picker: open tasks p_user_id can see (the task visibility rule) whose title contains p_search, newest first. End users can only ask about themselves.';

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.task_view_oversight_tenant_ids(uuid)', 'public.task_view_reports(uuid)', 'public.task_view_team_ids(uuid)',
    'public.task_view_managed_workflow_ids(uuid)', 'public.task_view_member_tenant_ids(uuid)', 'public.task_view_collab_task_ids(uuid)', 'public.task_view_invited_task_ids(uuid)', 'public.task_view_parent_task_ids(uuid)',
    'public.task_view_access(uuid, uuid)', 'public.task_visible_ids(uuid, uuid[])',
    'public.search_visible_tasks(uuid, uuid, text, uuid, integer)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', f);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated', f);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
    END IF;
  END LOOP;
END $$;

/* ── Child tables: visible when their task is ──────────────────────────── */
-- EXISTS on public.tasks runs under the caller's RLS (tasks_select above).

DROP POLICY IF EXISTS ta_select ON public.task_assignees;
CREATE POLICY ta_select ON public.task_assignees FOR SELECT TO authenticated
  USING (tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[])
         AND EXISTS (SELECT 1 FROM public.tasks t WHERE t.id = task_assignees.task_id));

DROP POLICY IF EXISTS effort_select ON public.effort_records;
CREATE POLICY effort_select ON public.effort_records FOR SELECT TO authenticated
  USING (tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[])
         AND (user_id = (SELECT auth.uid()) OR EXISTS (SELECT 1 FROM public.tasks t WHERE t.id = effort_records.task_id)));

DROP POLICY IF EXISTS lifecycle_select ON public.lifecycle_events;
CREATE POLICY lifecycle_select ON public.lifecycle_events FOR SELECT TO authenticated
  USING (tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[])
         AND (task_id IS NULL OR EXISTS (SELECT 1 FROM public.tasks t WHERE t.id = lifecycle_events.task_id)));

-- task_dependencies: was tenant_isolation FOR ALL (current workspace). The
-- writes keep that rule (and stay ungranted to end users, 20270130140000);
-- SELECT needs the dependent task to be visible.
DROP POLICY IF EXISTS tenant_isolation ON public.task_dependencies;
DROP POLICY IF EXISTS task_dependencies_select ON public.task_dependencies;
CREATE POLICY task_dependencies_select ON public.task_dependencies FOR SELECT TO authenticated
  USING (tenant_id = (SELECT public.get_current_tenant_id())
         AND EXISTS (SELECT 1 FROM public.tasks t WHERE t.id = task_dependencies.task_id));
DROP POLICY IF EXISTS task_dependencies_insert ON public.task_dependencies;
CREATE POLICY task_dependencies_insert ON public.task_dependencies FOR INSERT
  WITH CHECK (tenant_id = (SELECT public.get_current_tenant_id()));
DROP POLICY IF EXISTS task_dependencies_update ON public.task_dependencies;
CREATE POLICY task_dependencies_update ON public.task_dependencies FOR UPDATE
  USING (tenant_id = (SELECT public.get_current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT public.get_current_tenant_id()));
DROP POLICY IF EXISTS task_dependencies_delete ON public.task_dependencies;
CREATE POLICY task_dependencies_delete ON public.task_dependencies FOR DELETE
  USING (tenant_id = (SELECT public.get_current_tenant_id()));

-- task_escalations / task_reminders / task_responses: were one FOR ALL policy
-- (member workspaces). Writes keep it, per command; SELECT reads through the
-- task (and a person's own responses).
DO $$
DECLARE
  t text;
  gate text := 'tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[])';
BEGIN
  FOREACH t IN ARRAY ARRAY['task_escalations', 'task_reminders', 'task_responses'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'Tenant isolation for ' || t, t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_insert', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_update', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_delete', t);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (%s AND (%s EXISTS (SELECT 1 FROM public.tasks tk WHERE tk.id = %I.task_id)))',
      t || '_select', t, gate, CASE WHEN t = 'task_responses' THEN 'user_id = (SELECT auth.uid()) OR' ELSE '' END, t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR INSERT WITH CHECK (%s)', t || '_insert', t, gate);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR UPDATE USING (%s) WITH CHECK (%s)', t || '_update', t, gate, gate);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR DELETE USING (%s)', t || '_delete', t, gate);
  END LOOP;
END $$;

/* ── get_task_tree: the rule for end users ─────────────────────────────── */
-- Was: any member of the workspace got any task and its whole subtree.

CREATE OR REPLACE FUNCTION public.get_task_tree(p_task_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
  WITH RECURSIVE task_tree AS (
    SELECT t.*, 0 as depth
    FROM tasks t
    WHERE t.id = p_task_id AND t.deleted_at IS NULL
      AND (public.is_trusted_db_caller() OR public.task_view_access(t.id, auth.uid()))
    UNION ALL
    SELECT t.*, tt.depth + 1
    FROM tasks t
    JOIN task_tree tt ON t.parent_task_id = tt.id
    WHERE t.deleted_at IS NULL
      AND (public.is_trusted_db_caller() OR public.task_view_access(t.id, auth.uid()))
  )
  SELECT jsonb_build_object(
    'task', (SELECT row_to_json(t)::jsonb FROM task_tree t WHERE depth = 0),
    'subtasks', (
      SELECT COALESCE(jsonb_agg(row_to_json(t)::jsonb ORDER BY t.sequence, t.created_at), '[]'::jsonb)
      FROM task_tree t WHERE depth > 0
    ),
    'total_count', (SELECT COUNT(*) FROM task_tree),
    'completed_count', (SELECT COUNT(*) FROM task_tree WHERE status = 'completed')
  );
$$;

NOTIFY pgrst, 'reload schema';

RESET lock_timeout;
