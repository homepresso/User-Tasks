-- Data tables: the system ID column numbers rows from a per-table counter.
--
-- Every insert site (API/MCP, grid, views, workflow Insert step, OData, import)
-- read the newest row and added one, so inserts at the same moment got the
-- SAME number: 12 concurrent workflow inserts into an empty table all got 1
-- (2026-11-28 uncovered-areas review, __tests__/data-row-numbers-db.test.ts).
--
-- reserve_data_row_numbers(table, n[, recount]) hands out n consecutive numbers in one
-- statement (the counter row is locked for the update). The counter starts at
-- the table's largest existing ID the first time it is used. A number typed in
-- by hand that is larger than the counter moves the counter past it (trigger),
-- as the old "newest row + 1" rule did. recount (after an import that
-- replaced every row) restarts after the largest ID left in the table.
--
-- Additive only: a new table, two functions and a trigger. Reversible by
-- dropping them; the app falls back to "largest ID + 1" when the function is
-- missing.

CREATE TABLE IF NOT EXISTS public.custom_table_row_counters (
  table_id uuid PRIMARY KEY REFERENCES public.custom_tables(id) ON DELETE CASCADE,
  last_number bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.custom_table_row_counters ENABLE ROW LEVEL SECURITY;
-- No policies: only the SECURITY DEFINER functions below read or write it.
REVOKE ALL ON public.custom_table_row_counters FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.custom_table_row_counters FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.custom_table_row_counters FROM authenticated';
  END IF;
END $$;

-- The whole-number value of a row's system ID cell (number or digit string), else NULL.
CREATE OR REPLACE FUNCTION public.data_row_number(p_data jsonb) RETURNS bigint
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path TO ''
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_data -> 'id') = 'number'
         AND (p_data ->> 'id')::numeric BETWEEN 0 AND 999999999999999999
      THEN floor((p_data ->> 'id')::numeric)::bigint
    WHEN jsonb_typeof(p_data -> 'id') = 'string' AND btrim(p_data ->> 'id') ~ '^[0-9]{1,18}$'
      THEN btrim(p_data ->> 'id')::bigint
    ELSE NULL
  END
$$;

CREATE OR REPLACE FUNCTION public.reserve_data_row_numbers(p_table_id uuid, p_count integer DEFAULT 1, p_recount boolean DEFAULT false)
  RETURNS bigint
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO ''
AS $$
DECLARE
  v_tenant uuid;
  v_first bigint;
BEGIN
  IF p_count IS NULL OR p_count < 1 OR p_count > 100000 THEN
    RAISE EXCEPTION 'p_count must be between 1 and 100000' USING ERRCODE = '22023';
  END IF;
  SELECT t.tenant_id INTO v_tenant FROM public.custom_tables t WHERE t.id = p_table_id;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'table not found' USING ERRCODE = 'P0002';
  END IF;
  -- Same gate as inserting a row (custom_rows_insert): a member of the table's workspace.
  IF NOT public.is_trusted_db_caller()
     AND v_tenant NOT IN (SELECT public.get_user_tenant_ids()) THEN
    RAISE EXCEPTION 'table not found' USING ERRCODE = 'P0002';
  END IF;

  -- First use: start after the largest ID already in the table. A second
  -- caller doing the same waits on the primary key, then does nothing.
  IF NOT EXISTS (SELECT 1 FROM public.custom_table_row_counters c WHERE c.table_id = p_table_id) THEN
    INSERT INTO public.custom_table_row_counters (table_id, last_number)
    SELECT p_table_id, coalesce(max(public.data_row_number(r.data)), 0)
      FROM public.custom_table_rows r
     WHERE r.table_id = p_table_id
    ON CONFLICT (table_id) DO NOTHING;
  END IF;

  IF p_recount THEN
    -- After "replace all rows": numbering restarts after what is left.
    PERFORM 1 FROM public.custom_table_row_counters c WHERE c.table_id = p_table_id FOR UPDATE;
    UPDATE public.custom_table_row_counters c
       SET last_number = coalesce((SELECT max(public.data_row_number(r.data)) FROM public.custom_table_rows r
                                    WHERE r.table_id = p_table_id), 0) + p_count,
           updated_at = now()
     WHERE c.table_id = p_table_id
    RETURNING c.last_number - p_count + 1 INTO v_first;
    RETURN v_first;
  END IF;

  UPDATE public.custom_table_row_counters c
     SET last_number = c.last_number + p_count, updated_at = now()
   WHERE c.table_id = p_table_id
  RETURNING c.last_number - p_count + 1 INTO v_first;
  RETURN v_first;
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_data_row_numbers(uuid, integer, boolean) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.reserve_data_row_numbers(uuid, integer, boolean) FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.reserve_data_row_numbers(uuid, integer, boolean) TO authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.reserve_data_row_numbers(uuid, integer, boolean) TO service_role';
  END IF;
END $$;

-- A number typed in by hand moves an existing counter past it. Once per
-- statement (transition table), and only when a number is larger than the
-- counter: a bulk insert of reserved numbers writes nothing here.
CREATE OR REPLACE FUNCTION public.custom_table_rows_bump_row_number() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO ''
AS $$
BEGIN
  UPDATE public.custom_table_row_counters c
     SET last_number = m.top, updated_at = now()
    FROM (SELECT n.table_id, max(public.data_row_number(n.data)) AS top
            FROM new_rows n
           WHERE n.data ? 'id'
           GROUP BY n.table_id) m
   WHERE c.table_id = m.table_id AND m.top IS NOT NULL AND c.last_number < m.top;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.custom_table_rows_bump_row_number() FROM PUBLIC;

DROP TRIGGER IF EXISTS custom_table_rows_bump_row_number_ins ON public.custom_table_rows;
CREATE TRIGGER custom_table_rows_bump_row_number_ins
  AFTER INSERT ON public.custom_table_rows
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.custom_table_rows_bump_row_number();

DROP TRIGGER IF EXISTS custom_table_rows_bump_row_number_upd ON public.custom_table_rows;
CREATE TRIGGER custom_table_rows_bump_row_number_upd
  AFTER UPDATE ON public.custom_table_rows
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.custom_table_rows_bump_row_number();
