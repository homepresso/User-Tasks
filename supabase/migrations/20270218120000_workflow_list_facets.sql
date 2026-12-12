-- Workflows list facets as one aggregate (pen test SC-F9).
--
-- automations.listFacets read trigger_type and tags of every workflow to the
-- app server to build the Workflows list's filter options, and the data API
-- cut that read at 1,000 rows. workflow_list_facets() returns the distinct
-- tags, distinct trigger types and the total in one row. SECURITY INVOKER:
-- the caller's RLS decides which workflows count, exactly as the old select.
-- Additive; the app falls back to the old read until it is applied.

CREATE OR REPLACE FUNCTION public.workflow_list_facets()
  RETURNS TABLE (tags text[], triggers text[], total bigint)
  LANGUAGE sql STABLE SECURITY INVOKER
  SET search_path TO 'public', 'pg_catalog'
AS $$
  SELECT
    coalesce((SELECT array_agg(DISTINCT t COLLATE "C" ORDER BY t COLLATE "C")
                FROM public.workflows w CROSS JOIN LATERAL unnest(w.tags) AS t
               WHERE t IS NOT NULL), ARRAY[]::text[]),
    coalesce((SELECT array_agg(DISTINCT w.trigger_type COLLATE "C" ORDER BY w.trigger_type COLLATE "C")
                FROM public.workflows w
               WHERE w.trigger_type IS NOT NULL AND w.trigger_type <> ''), ARRAY[]::text[]),
    (SELECT count(*) FROM public.workflows);
$$;

REVOKE ALL ON FUNCTION public.workflow_list_facets() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.workflow_list_facets() FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.workflow_list_facets() TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.workflow_list_facets() TO service_role';
  END IF;
END
$$;
