-- ============================================================================
-- 20270217120000_team_self_add_and_app_version_tenant.sql
--
-- Pen test F-10 / F-12 (policy and function replacements only; no data change).
--
-- 1. user_teams_insert: a person can't add THEMSELVES to a team unless they
--    may change roles (team.change_roles). A team carries object grants, task
--    routing and app access, so a team.invite holder (Manager) adding
--    themselves to any team was giving themselves access. Adding others is
--    unchanged. Mirrors lib/services/teams.ts mayAddToTeam. Service-role
--    writers (SCIM, directory sync) are unaffected (they bypass RLS).
-- 2. app_published_version(p_app_id): SECURITY DEFINER, it answered for any
--    app id; it now answers only for apps in the caller's visible workspaces
--    (NULL otherwise), like the app_versions policy that uses it.
--
-- Reversible by re-running the previous definitions
-- (20261226100000_governance_audit.sql, 20270123090000_app_drafts.sql).
-- ============================================================================

DROP POLICY IF EXISTS user_teams_insert ON public.user_teams;
CREATE POLICY user_teams_insert ON public.user_teams FOR INSERT
  WITH CHECK (
    team_id IN (SELECT t.id FROM public.teams t WHERE t.tenant_id = ANY ((SELECT public.rls_perm_tenant_ids(ARRAY['team.invite', 'team.remove', 'team.change_roles', 'org.manage']))::uuid[]))
    AND (
      user_id IS DISTINCT FROM (SELECT auth.uid())
      OR team_id IN (SELECT t.id FROM public.teams t WHERE t.tenant_id = ANY ((SELECT public.rls_perm_tenant_ids(ARRAY['team.change_roles']))::uuid[]))
    )
  );

CREATE OR REPLACE FUNCTION public.app_published_version(p_app_id uuid) RETURNS integer
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path TO ''
  AS $$
    SELECT a.published_version FROM public.apps a
    WHERE a.id = p_app_id
      AND a.tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[])
  $$;
REVOKE ALL ON FUNCTION public.app_published_version(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.app_published_version(uuid) TO authenticated, service_role;
COMMENT ON FUNCTION public.app_published_version(uuid) IS 'App drafts: the published version of an app in one of the caller''s visible workspaces (NULL = never published, or not visible). For the app_versions SELECT policy.';
