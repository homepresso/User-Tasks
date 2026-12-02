-- Object grants, enforced in the database too (defence in depth).
--
-- Owner decision 2026-11-29: grants on data tables, agents, integrations,
-- reports and API keys restrict the object (security trimming). The app layer
-- enforces it on every surface (lib/services/object-access.ts) and works
-- WITHOUT this migration; this adds the same rule for signed-in (cookie)
-- clients, so a read that slipped past the app still can't see a restricted
-- object.
--
-- Additive and upgrade-safe: one helper function and RESTRICTIVE SELECT
-- policies (ANDed with the existing permissive policies; nothing is dropped or
-- changed). The service role bypasses RLS as before (engine, API keys, jobs —
-- the app layer checks those).
--
-- Rule (matches the app layer): an object with grants is visible only to
-- people named by a grant with any capability (directly, a role they hold in
-- that workspace, a team of that workspace) and to people holding
-- team.change_roles in that workspace (owners / admins). Objects without
-- grants are untouched. Works in the unified view: each grant is judged in its
-- own workspace.
--
-- Performance: the helper runs once per statement (initplan:
-- `id <> ALL ((SELECT public.rls_denied_object_ids('…'))::uuid[])`) over the
-- caller's own grants (idx_obj_perm_object); with no grants it returns '{}'
-- and the predicate is trivially true.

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
    grants AS (
      SELECT op.tenant_id, op.object_id, op.user_id, op.role_id, op.team_id,
             (op.can_view OR op.can_edit OR op.can_delete OR op.can_execute) AS gives
        FROM public.object_permissions op
       WHERE op.object_type = p_object_type
         AND op.tenant_id IN (SELECT tenant_id FROM mine)
         AND op.tenant_id NOT IN (SELECT tenant_id FROM bypass)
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
  $$;
REVOKE ALL ON FUNCTION public.rls_denied_object_ids(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rls_denied_object_ids(text) TO authenticated, service_role;
COMMENT ON FUNCTION public.rls_denied_object_ids(text) IS
  'Object grants (20270206120000): ids of p_object_type objects with grants the caller may not see (not named by a grant, no team.change_roles in that workspace). Use as id <> ALL ((SELECT public.rls_denied_object_ids(''data_table''))::uuid[]).';

DO $$
DECLARE
  spec text[];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ARRAY['custom_tables', 'id', 'data_table'],
    ARRAY['custom_table_rows', 'table_id', 'data_table'],
    ARRAY['agents', 'id', 'agent'],
    ARRAY['integrations', 'id', 'integration'],
    ARRAY['integration_references', 'integration_id', 'integration'],
    ARRAY['reports', 'id', 'report'],
    ARRAY['api_keys', 'id', 'api_key']
  ] LOOP
    IF to_regclass('public.' || spec[1]) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', spec[1] || '_object_grants', spec[1]);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated '
      'USING (%I IS NULL OR %I <> ALL ((SELECT public.rls_denied_object_ids(%L))::uuid[]))',
      spec[1] || '_object_grants', spec[1], spec[2], spec[2], spec[3]);
  END LOOP;
END $$;
