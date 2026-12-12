-- ============================================================================
-- 20270209120000_app_favorites.sql
--
-- F2 (user testing 2026-12-02): favourite apps in the side menu. A person
-- stars apps; the side menu lists them (in their order) under Favourites and
-- an app with navigation expands to its pages. lib/services/app-favorites.ts.
--
-- * app_favorites: one row per person per app (an app belongs to one
--   workspace, so favourites are per workspace): position (the person's
--   order), expanded (the app's navigation is shown open in the side menu),
--   created_at. The tenant is always the app's (trigger, like form_favorites).
-- * Access is not stored: lists show a favourite only while the person can
--   open the app (lib/services/apps.ts listApps rules). The row stays, so
--   access coming back restores it, as list_favorite_forms does.
-- * RLS like out_of_office / saved_workspace_themes: a person reads their
--   own rows in the workspaces they see; no client writes —
--   lib/services/app-favorites.ts writes with the service role after its
--   own check (the person can open the app).
--
-- Additive and idempotent: one new table, its index, trigger function,
-- trigger and policy. Nothing existing is altered or dropped. The app works
-- without it (no favourites are listed and starring says the migration is
-- pending).
-- ============================================================================

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.app_favorites (
  tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  app_id     uuid NOT NULL REFERENCES public.apps(id) ON DELETE CASCADE,
  position   integer NOT NULL DEFAULT 0 CHECK (position BETWEEN 0 AND 1000),
  expanded   boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, app_id)
);

COMMENT ON TABLE public.app_favorites IS 'Favourite apps per person (side menu Favourites, F2): order and expanded state. Shown only while the person can open the app. Written only by lib/services/app-favorites.ts with the service role.';

CREATE INDEX IF NOT EXISTS idx_app_favorites_user
  ON public.app_favorites (tenant_id, user_id, position);
CREATE INDEX IF NOT EXISTS idx_app_favorites_app
  ON public.app_favorites (app_id);

CREATE OR REPLACE FUNCTION public.app_favorites_set_tenant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
BEGIN
  SELECT a.tenant_id INTO NEW.tenant_id FROM public.apps a WHERE a.id = NEW.app_id;
  IF NEW.tenant_id IS NULL THEN
    RAISE EXCEPTION 'App not found' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.app_favorites_set_tenant() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_app_favorites_tenant ON public.app_favorites;
CREATE TRIGGER trg_app_favorites_tenant
  BEFORE INSERT OR UPDATE OF app_id, tenant_id ON public.app_favorites
  FOR EACH ROW EXECUTE FUNCTION public.app_favorites_set_tenant();

ALTER TABLE public.app_favorites ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS app_favorites_select ON public.app_favorites;
CREATE POLICY app_favorites_select ON public.app_favorites FOR SELECT TO authenticated
  USING (user_id = (SELECT auth.uid())
    AND tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[]));

REVOKE ALL ON public.app_favorites FROM anon, authenticated;
GRANT SELECT ON public.app_favorites TO authenticated;
GRANT ALL ON public.app_favorites TO service_role;
