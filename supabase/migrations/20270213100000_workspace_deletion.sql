-- Workspace and person deletion for instance admins (Cloud admin 1.2.0).
--
-- Additive. Nothing is deleted while this migration is applied: the purge
-- functions below run only when an instance admin deletes a workspace or a
-- person (lib/services/instance-admin/deletion.ts), and they are callable by
-- service_role only.
--
-- 1. tenants: deletion schedule columns. A workspace scheduled for deletion
--    is SUSPENDED: tenants.deleted_at is set (the existing soft-delete
--    marker), nobody can enter it, its API keys stop working and its queued
--    jobs wait. After the grace period (purge_after) the purge job deletes
--    everything. Restore clears the marker before then.
-- 2. Membership functions skip suspended workspaces, so row level security
--    denies their rows to everyone (get_user_tenant_ids,
--    get_current_tenant_id, switch_tenant).
-- 3. purge_tenant_step(): deletes a suspended workspace's rows in small
--    batches within a time budget; called repeatedly until it reports done.
--    The last step moves members who belong to other workspaces, and
--    deletes the workspace row.
-- 4. delete_user_account(): deletes a person (auth account, profile,
--    memberships). References that would block it are cleared (nullable)
--    or, when a NOT NULL reference remains, the profile is anonymised as
--    "Deleted user" instead.

-- ── 1. Columns ──────────────────────────────────────────────────────────────

ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS deletion_scheduled_at timestamptz;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS purge_after timestamptz;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS deletion_reason text;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS deletion_requested_by text;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS purge_status text;
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS purge_detail jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tenants_purge_status_check') THEN
    ALTER TABLE public.tenants ADD CONSTRAINT tenants_purge_status_check
      CHECK (purge_status IS NULL OR purge_status IN ('scheduled', 'purging', 'failed'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_tenants_purge_due ON public.tenants (purge_after)
  WHERE deleted_at IS NOT NULL AND purge_after IS NOT NULL;

COMMENT ON COLUMN public.tenants.purge_after IS 'Scheduled deletion: the workspace (suspended since deleted_at) is purged after this time. NULL with deleted_at set: suspended without a purge date.';
COMMENT ON COLUMN public.tenants.purge_status IS 'scheduled (waiting for purge_after), purging (purge in progress, resumable), failed (see purge_detail; a force delete finishes it).';

-- ── 2. Membership functions skip suspended workspaces ──────────────────────

CREATE OR REPLACE FUNCTION public.get_user_tenant_ids()
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
      SELECT s.tenant_id FROM (
        SELECT tenant_id FROM public.user_memberships
          WHERE user_id = auth.uid() AND is_active
        UNION
        SELECT u.tenant_id FROM public.users u
          WHERE u.id = auth.uid() AND u.tenant_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM public.user_memberships m
                             WHERE m.user_id = u.id AND m.tenant_id = u.tenant_id AND NOT m.is_active)
        UNION
        SELECT u.current_tenant_id FROM public.users u
          WHERE u.id = auth.uid() AND u.current_tenant_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM public.user_memberships m
                             WHERE m.user_id = u.id AND m.tenant_id = u.current_tenant_id AND NOT m.is_active)
      ) s
      WHERE NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = s.tenant_id AND t.deleted_at IS NOT NULL)
    $function$;

CREATE OR REPLACE FUNCTION public.get_current_tenant_id()
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
      SELECT c.id
        FROM (SELECT COALESCE(u.current_tenant_id, u.tenant_id)::uuid AS id, u.id AS user_id
                FROM public.users u WHERE u.id = auth.uid()) c
       WHERE NOT EXISTS (SELECT 1 FROM public.user_memberships m
                          WHERE m.user_id = c.user_id AND m.tenant_id = c.id AND NOT m.is_active)
         AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = c.id AND t.deleted_at IS NOT NULL)
    $function$;

CREATE OR REPLACE FUNCTION public.switch_tenant(p_tenant_id uuid) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  -- Verify membership (unless switching to unified); a suspended workspace cannot be entered.
  IF p_tenant_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM user_memberships m
      JOIN tenants t ON t.id = m.tenant_id AND t.deleted_at IS NULL
      WHERE m.user_id = auth.uid()
        AND m.tenant_id = p_tenant_id
        AND m.is_active = true
    ) THEN
      RAISE EXCEPTION 'Not a member of this tenant';
    END IF;
  END IF;

  UPDATE users SET current_tenant_id = p_tenant_id
  WHERE id = auth.uid();
END;
$$;

-- ── 3. purge_tenant_step ───────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.purge_tenant_step(p_tenant_id uuid, p_budget_ms integer DEFAULT 5000, p_batch integer DEFAULT 5000)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_deadline timestamptz := clock_timestamp() + make_interval(secs => greatest(500, least(coalesce(p_budget_ms, 5000), 20000)) / 1000.0);
  v_batch integer := greatest(100, least(coalesce(p_batch, 5000), 50000));
  v_tenant record;
  v_table text;
  v_n bigint;
  v_deleted bigint := 0;
  v_tables jsonb := '{}'::jsonb;
  v_blocked text[] := ARRAY[]::text[];
  v_left boolean := false;
  v_pass integer;
  v_progress boolean;
  v_moved integer := 0;
  v_remaining_users integer;
BEGIN
  SELECT id, deleted_at INTO v_tenant FROM tenants WHERE id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('done', true, 'gone', true);
  END IF;
  IF v_tenant.deleted_at IS NULL THEN
    RAISE EXCEPTION 'workspace_not_suspended' USING HINT = 'Schedule the workspace for deletion first';
  END IF;
  UPDATE tenants SET purge_status = 'purging' WHERE id = p_tenant_id;

  -- Every table with a tenant_id column except the workspace, people and the instance trail.
  -- Several passes: a row another table still references is retried after that table.
  FOR v_pass IN 1..6 LOOP
    v_progress := false;
    v_blocked := ARRAY[]::text[];
    v_left := false;
    FOR v_table IN
      SELECT c.table_name::text
        FROM information_schema.columns c
        JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
       WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND t.table_type = 'BASE TABLE'
         AND c.table_name NOT IN ('tenants', 'users', 'instance_admin_audit')
       ORDER BY c.table_name
    LOOP
      IF clock_timestamp() > v_deadline THEN
        v_left := true;
        EXIT;
      END IF;
      BEGIN
        LOOP
          EXECUTE format('DELETE FROM public.%I WHERE ctid = ANY (ARRAY(SELECT ctid FROM public.%I WHERE tenant_id = $1 LIMIT %s))', v_table, v_table, v_batch)
            USING p_tenant_id;
          GET DIAGNOSTICS v_n = ROW_COUNT;
          IF v_n > 0 THEN
            v_deleted := v_deleted + v_n;
            v_progress := true;
            v_tables := jsonb_set(v_tables, ARRAY[v_table], to_jsonb(coalesce((v_tables->>v_table)::bigint, 0) + v_n));
          END IF;
          EXIT WHEN v_n < v_batch;
          IF clock_timestamp() > v_deadline THEN
            v_left := true;
            EXIT;
          END IF;
        END LOOP;
      EXCEPTION WHEN foreign_key_violation OR restrict_violation THEN
        v_blocked := array_append(v_blocked, v_table);
      END;
      EXIT WHEN v_left;
    END LOOP;
    EXIT WHEN v_left OR cardinality(v_blocked) = 0 OR NOT v_progress;
  END LOOP;

  IF v_left OR cardinality(v_blocked) > 0 THEN
    UPDATE tenants SET purge_detail = coalesce(purge_detail, '{}'::jsonb)
        || jsonb_build_object('last_step_at', now(), 'rows_deleted', coalesce((purge_detail->>'rows_deleted')::bigint, 0) + v_deleted,
                              'blocked', to_jsonb(v_blocked))
      WHERE id = p_tenant_id;
    RETURN jsonb_build_object('done', false, 'deleted', v_deleted, 'tables', v_tables, 'blocked', to_jsonb(v_blocked), 'out_of_time', v_left);
  END IF;

  -- People: members who belong to another (active) workspace move there; nobody's current workspace stays here.
  WITH alt AS (
    SELECT u.id, (SELECT m.tenant_id FROM user_memberships m JOIN tenants t ON t.id = m.tenant_id AND t.deleted_at IS NULL
                   WHERE m.user_id = u.id AND m.tenant_id <> p_tenant_id AND m.is_active
                   ORDER BY m.created_at LIMIT 1) AS tenant_id
      FROM users u WHERE u.tenant_id = p_tenant_id
  )
  UPDATE users u SET tenant_id = alt.tenant_id,
         current_tenant_id = CASE WHEN u.current_tenant_id = p_tenant_id THEN alt.tenant_id ELSE u.current_tenant_id END
    FROM alt WHERE alt.id = u.id AND alt.tenant_id IS NOT NULL;
  GET DIAGNOSTICS v_moved = ROW_COUNT;
  UPDATE users SET current_tenant_id = NULL WHERE current_tenant_id = p_tenant_id;

  -- People whose only workspace this was: the caller deletes them
  -- (delete_user_account) and calls again; the cascade would remove them otherwise.
  SELECT count(*) INTO v_remaining_users FROM users WHERE tenant_id = p_tenant_id;
  IF v_remaining_users > 0 THEN
    RETURN jsonb_build_object('done', false, 'deleted', v_deleted, 'moved', v_moved, 'people_left', v_remaining_users,
      'people', (SELECT coalesce(jsonb_agg(id), '[]'::jsonb) FROM (SELECT id FROM users WHERE tenant_id = p_tenant_id ORDER BY id LIMIT 200) x));
  END IF;

  DELETE FROM tenants WHERE id = p_tenant_id;
  RETURN jsonb_build_object('done', true, 'deleted', v_deleted, 'tables', v_tables, 'moved', v_moved);
END;
$function$;

COMMENT ON FUNCTION public.purge_tenant_step(uuid, integer, integer) IS 'Instance admin purge of a SUSPENDED workspace (tenants.deleted_at set), in batches within a time budget. Call until done = true. service_role only.';

-- ── 4. delete_user_account ─────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.delete_user_account(p_user_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  r record;
  v_cleared integer := 0;
  v_n integer;
  v_mode text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id) THEN
    RETURN jsonb_build_object('mode', 'gone');
  END IF;

  -- Nullable references with no ON DELETE action are cleared (the row shows "Former member").
  FOR r IN
    SELECT n.nspname AS schema_name, cl.relname AS table_name, a.attname AS column_name
      FROM pg_constraint con
      JOIN pg_class cl ON cl.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
      JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
     WHERE con.contype = 'f' AND con.confrelid = 'public.users'::regclass
       AND con.confdeltype IN ('a', 'r') AND cardinality(con.conkey) = 1 AND NOT a.attnotnull
  LOOP
    EXECUTE format('UPDATE %I.%I SET %I = NULL WHERE %I = $1', r.schema_name, r.table_name, r.column_name, r.column_name) USING p_user_id;
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_cleared := v_cleared + v_n;
  END LOOP;

  BEGIN
    IF to_regclass('auth.users') IS NOT NULL THEN
      EXECUTE 'DELETE FROM auth.users WHERE id = $1' USING p_user_id;   -- cascades to public.users (and built-in credentials)
    END IF;
    DELETE FROM users WHERE id = p_user_id;
    v_mode := 'deleted';
  EXCEPTION WHEN foreign_key_violation OR restrict_violation THEN
    -- A required reference remains (something they made in a workspace that stays):
    -- keep the row as "Deleted user" with no personal data and no access.
    DELETE FROM user_memberships WHERE user_id = p_user_id;
    UPDATE users SET email = 'deleted+' || p_user_id::text || '@deleted.invalid', display_name = 'Deleted user',
           avatar_url = NULL, preferences = '{}'::jsonb, manager_id = NULL, current_tenant_id = NULL, deleted_at = now()
     WHERE id = p_user_id;
    IF to_regclass('auth.identities') IS NOT NULL THEN EXECUTE 'DELETE FROM auth.identities WHERE user_id = $1' USING p_user_id; END IF;
    IF to_regclass('auth.sessions') IS NOT NULL THEN EXECUTE 'DELETE FROM auth.sessions WHERE user_id = $1' USING p_user_id; END IF;
    BEGIN
      EXECUTE $q$UPDATE auth.users SET email = 'deleted+' || id::text || '@deleted.invalid', phone = NULL,
                  encrypted_password = '', banned_until = 'infinity', raw_user_meta_data = '{}'::jsonb WHERE id = $1$q$ USING p_user_id;
    EXCEPTION WHEN undefined_table OR undefined_column THEN
      NULL;
    END;
    v_mode := 'anonymised';
  END;
  RETURN jsonb_build_object('mode', v_mode, 'cleared_references', v_cleared);
END;
$function$;

COMMENT ON FUNCTION public.delete_user_account(uuid) IS 'Instance admin deletion of a person: clears nullable references, deletes the account; anonymises it as "Deleted user" when a required reference remains. service_role only.';

REVOKE ALL ON FUNCTION public.purge_tenant_step(uuid, integer, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.delete_user_account(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_tenant_step(uuid, integer, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.delete_user_account(uuid) TO service_role;
