-- search_custom_table_rows(q, lim): cap the row count and stop anonymous calls.
--
-- The function runs as the caller (SECURITY INVOKER), so row-level security
-- already limits what it returns, and anon sees no rows. But `lim` had no
-- upper bound (a signed-in caller could ask for millions of rows from an
-- ILIKE scan of every row's JSON), and anon could still invoke it. The app
-- asks for at most 200 (lib/services/search.ts); the database now enforces
-- 1..200, and only authenticated and service_role may execute it.
-- Same signature and result: additive, upgrade-safe, no data change.

CREATE OR REPLACE FUNCTION public.search_custom_table_rows(q text, lim integer DEFAULT 6)
RETURNS TABLE(id uuid, table_id uuid, data jsonb, table_name text)
LANGUAGE sql STABLE
SET search_path TO 'public'
AS $$
  SELECT
    r.id,
    r.table_id,
    r.data,
    t.name AS table_name
  FROM custom_table_rows r
  JOIN custom_tables t ON t.id = r.table_id
  WHERE r.data::text ILIKE '%' || q || '%'
  ORDER BY r.updated_at DESC NULLS LAST, r.created_at DESC
  LIMIT LEAST(GREATEST(COALESCE(lim, 6), 1), 200);
$$;

DO $$
BEGIN
  REVOKE ALL ON FUNCTION public.search_custom_table_rows(text, integer) FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.search_custom_table_rows(text, integer) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION public.search_custom_table_rows(text, integer) TO authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION public.search_custom_table_rows(text, integer) TO service_role;
  END IF;
END $$;
