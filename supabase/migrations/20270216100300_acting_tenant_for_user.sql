-- Pen test 2026-12-09 round 2 (acting-tenant sweep).
--
-- acting_tenant_id_for(user): the workspace a user acts in, by user id — the
-- same answer get_current_tenant_id() gives for auth.uid(): COALESCE(current,
-- home), but NULL when that membership is inactive, the workspace is
-- suspended (deleted_at), or the user row is deleted. Service-role code
-- (API/MCP jobs, OAuth consent, audit attribution) calls it through
-- lib/acting-tenant.ts instead of reading users.current_tenant_id itself.
--
-- A signed-in caller may only ask about themselves (auth.uid() = p_user_id);
-- anon cannot call it. Additive: no data changes.

CREATE OR REPLACE FUNCTION public.acting_tenant_id_for(p_user_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO ''
AS $$
  SELECT c.id
    FROM (SELECT COALESCE(u.current_tenant_id, u.tenant_id)::uuid AS id, u.id AS user_id
            FROM public.users u
           WHERE u.id = p_user_id
             AND u.deleted_at IS NULL
             AND (auth.uid() IS NULL OR auth.uid() = p_user_id)) c
   WHERE c.id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.user_memberships m
                      WHERE m.user_id = c.user_id AND m.tenant_id = c.id AND NOT m.is_active)
     AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = c.id AND t.deleted_at IS NOT NULL)
$$;

REVOKE ALL ON FUNCTION public.acting_tenant_id_for(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.acting_tenant_id_for(uuid) TO authenticated, service_role;
