-- Security (pen test 2026-12-09, SURF-AP-2 Medium): custom_table_rows SELECT
-- only checked workspace membership, so a member without data.view read every
-- row of every unrestricted data table through PostgREST (and could
-- full-scan them). Reading rows now needs a data permission in the row's
-- workspace: data.view, or one of the data write permissions (whose holders
-- must see the rows they change — UPDATE / DELETE only reach rows the SELECT
-- policy shows). The RESTRICTIVE object-grant policy
-- (custom_table_rows_object_grants) is unchanged, so per-table grants and
-- denies still apply on top. custom_table_row_changes follows (its policy reads
-- through custom_table_rows).
--
-- Table DEFINITIONS (custom_tables: name, columns, settings) stay readable by
-- members, as before: the workflow / form / app / agent designers and the API
-- key and integration pickers list them for people who build with tables but
-- don't read their contents. Owner decision noted in the pen-test report.
-- App widgets, public forms and lookups read rows with the service role after
-- their own checks (unaffected).
DROP POLICY IF EXISTS custom_rows_select ON public.custom_table_rows;
CREATE POLICY custom_rows_select ON public.custom_table_rows FOR SELECT
  USING (tenant_id = ANY ((SELECT public.rls_perm_tenant_ids('{data.view,data.manage_rows,data.edit_schema,data.create,data.delete}'::text[]))::uuid[]));

-- The grid's search helper (SECURITY DEFINER) follows the same rule.
CREATE OR REPLACE FUNCTION public.data_table_search_ids(p_table_id uuid, p_pattern text)
RETURNS SETOF uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $$
  select r.id
  from public.custom_table_rows r
  where r.table_id = p_table_id
    and r.data::text ilike p_pattern
    and (
      coalesce(current_setting('role', true), 'none') not in ('authenticated', 'anon')
      or r.tenant_id = any (public.rls_perm_tenant_ids('{data.view,data.manage_rows,data.edit_schema,data.create,data.delete}'::text[]))
    )
$$;
