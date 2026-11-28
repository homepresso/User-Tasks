-- ============================================================================
-- 20270203090000_search_rows_in_tenant.sql
--
-- Row-content search for service-role callers, bound to one workspace.
--
-- public.search_custom_table_rows(q, lim) has no workspace predicate: it
-- relies on the caller's RLS. The app's own global search calls it on the
-- signed-in person's RLS client, where that holds. The MCP tool
-- data_rows_search (no table_id) called it on the SERVICE-ROLE client, which
-- bypasses RLS: any MCP credential with data.view (a Viewer's OAuth token
-- included) searched the data table rows of EVERY workspace on the instance.
--
-- search_custom_table_rows_in_tenant(p_tenant_id, q, lim) is the same search
-- with the workspace in the WHERE clause, for service-role callers that have
-- already authenticated the credential and resolved its workspace. EXECUTE
-- for service_role only (the workspace is a parameter, so end users must not
-- call it; their RLS would still apply — SECURITY INVOKER — but there is no
-- reason to expose it).
--
-- Additive: one new function, no data change. Reversible with
--   DROP FUNCTION public.search_custom_table_rows_in_tenant(uuid, text, integer);
-- The app falls back to a bounded workspace-filtered scan while this
-- migration is not applied (lib/mcp/tools/data.ts).
-- ============================================================================

CREATE OR REPLACE FUNCTION public.search_custom_table_rows_in_tenant(p_tenant_id uuid, q text, lim integer DEFAULT 20)
RETURNS TABLE(id uuid, table_id uuid, data jsonb, table_name text)
LANGUAGE sql STABLE
SET search_path TO 'public'
AS $$
  SELECT r.id, r.table_id, r.data, t.name AS table_name
  FROM custom_table_rows r
  JOIN custom_tables t ON t.id = r.table_id AND t.tenant_id = p_tenant_id
  WHERE p_tenant_id IS NOT NULL
    AND r.tenant_id = p_tenant_id
    AND r.data::text ILIKE '%' || q || '%'
  ORDER BY r.updated_at DESC NULLS LAST, r.created_at DESC
  LIMIT LEAST(GREATEST(COALESCE(lim, 20), 1), 200);
$$;

COMMENT ON FUNCTION public.search_custom_table_rows_in_tenant(uuid, text, integer) IS
  'Data table rows of workspace p_tenant_id whose content contains q (service-role callers that resolved the workspace from an authenticated credential).';

DO $$
BEGIN
  REVOKE ALL ON FUNCTION public.search_custom_table_rows_in_tenant(uuid, text, integer) FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.search_custom_table_rows_in_tenant(uuid, text, integer) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.search_custom_table_rows_in_tenant(uuid, text, integer) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.search_custom_table_rows_in_tenant(uuid, text, integer) TO service_role;
  END IF;
END $$;
