-- ============================================================================
-- 20270212100000_report_favorites.sql
--
-- Favourite reports in the side menu: a person stars saved reports and the
-- side menu lists them under Favourites together with their favourite apps,
-- in one order they choose. lib/services/report-favorites.ts and
-- lib/services/favorites.ts (the combined, ordered list).
--
-- * report_favorites: one row per person per saved report (a report belongs
--   to one workspace, so favourites are per workspace): position (the
--   person's order), created_at. The tenant is always the report's (trigger,
--   like app_favorites).
-- * One order across apps and reports: position shares one number space
--   with app_favorites.position (per person per workspace), so the side menu
--   merges the two tables by position. Reordering writes both.
-- * A separate table rather than a "kind" column on app_favorites: each
--   favourite keeps a real foreign key to what it points at (deleting a
--   report or an app removes its favourites by cascade), app_favorites'
--   primary key and trigger stay as they are, and nothing existing changes.
-- * Access is not stored: lists show a favourite only while the person can
--   see the report (their own or a shared one, reports.view, object grants
--   and the report's sources — the Reports list's rules). The row stays, so
--   access coming back restores it. A report name is never returned for a
--   report the person can't see.
-- * RLS like app_favorites: a person reads their own rows in the workspaces
--   they see; no client writes — lib/services/report-favorites.ts writes
--   with the service role after its own check (the person can see the
--   report).
--
-- Additive and idempotent: one new table, two indexes, a trigger function,
-- a trigger and one policy. Nothing existing is altered or dropped. The app
-- works without it (no favourite reports are listed and starring a report
-- says the migration is pending; favourite apps are unaffected).
-- ============================================================================

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.report_favorites (
  tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  report_id  uuid NOT NULL REFERENCES public.reports(id) ON DELETE CASCADE,
  position   integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, report_id)
);

COMMENT ON TABLE public.report_favorites IS 'Favourite reports per person (side menu Favourites, ordered together with app_favorites by position). Shown only while the person can see the report. Written only by lib/services/report-favorites.ts / favorites.ts with the service role.';

CREATE INDEX IF NOT EXISTS idx_report_favorites_user
  ON public.report_favorites (tenant_id, user_id, position);
CREATE INDEX IF NOT EXISTS idx_report_favorites_report
  ON public.report_favorites (report_id);

CREATE OR REPLACE FUNCTION public.report_favorites_set_tenant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  SELECT r.tenant_id INTO NEW.tenant_id FROM public.reports r WHERE r.id = NEW.report_id;
  IF NEW.tenant_id IS NULL THEN
    RAISE EXCEPTION 'Report not found' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.report_favorites_set_tenant() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_report_favorites_tenant ON public.report_favorites;
CREATE TRIGGER trg_report_favorites_tenant
  BEFORE INSERT OR UPDATE OF report_id, tenant_id ON public.report_favorites
  FOR EACH ROW EXECUTE FUNCTION public.report_favorites_set_tenant();

ALTER TABLE public.report_favorites ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS report_favorites_select ON public.report_favorites;
CREATE POLICY report_favorites_select ON public.report_favorites FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid())
    AND tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[]));

REVOKE ALL ON public.report_favorites FROM anon, authenticated;
GRANT SELECT ON public.report_favorites TO authenticated;
GRANT ALL ON public.report_favorites TO service_role;
