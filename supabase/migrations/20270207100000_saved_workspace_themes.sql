-- ============================================================================
-- 20270207100000_saved_workspace_themes.sql
--
-- B2 (user testing 2026-12-02): "Save as new theme" for the workspace theme.
-- A workspace keeps a library of saved workspace themes next to its one
-- applied theme (workspace_themes). Applying a saved theme copies it into
-- the theme designer's draft; the person then saves it for the workspace
-- through the normal path (settings.edit, schema + contrast checks, version
-- check, audit). Nothing here changes the applied theme.
--
-- * saved_workspace_themes: id, tenant_id, name, description, theme jsonb (a
--   full WorkspaceTheme, lib/theme/schema.ts), created_by, timestamps.
-- * RLS like form_themes: members read their current workspace's rows; no
--   client writes — lib/services/workspace-theme.ts writes with the service
--   role after its permission check (settings.edit).
--
-- Additive and idempotent: one new table, its index, trigger and policy.
-- Nothing existing is altered or dropped. The app works without it (the
-- saved-theme list is empty and "Save as new theme" says the migration is
-- pending).
-- ============================================================================

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.saved_workspace_themes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description  text CHECK (description IS NULL OR char_length(description) <= 2000),
  theme        jsonb NOT NULL,
  created_by   uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT saved_workspace_themes_theme_is_object CHECK (jsonb_typeof(theme) = 'object'),
  CONSTRAINT saved_workspace_themes_theme_size CHECK (pg_column_size(theme) <= 65536)
);

CREATE INDEX IF NOT EXISTS idx_saved_workspace_themes_tenant_updated
  ON public.saved_workspace_themes (tenant_id, updated_at DESC);

COMMENT ON TABLE public.saved_workspace_themes IS 'Saved workspace themes (a library next to the applied workspace_themes row). Written only by lib/services/workspace-theme.ts (settings.edit) with the service role.';

DROP TRIGGER IF EXISTS trg_saved_workspace_themes_updated_at ON public.saved_workspace_themes;
CREATE TRIGGER trg_saved_workspace_themes_updated_at BEFORE UPDATE ON public.saved_workspace_themes
  FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

ALTER TABLE public.saved_workspace_themes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS saved_workspace_themes_select ON public.saved_workspace_themes;
CREATE POLICY saved_workspace_themes_select ON public.saved_workspace_themes
  FOR SELECT USING (tenant_id = (SELECT public.get_current_tenant_id()));

REVOKE ALL ON TABLE public.saved_workspace_themes FROM anon, authenticated;
GRANT SELECT ON TABLE public.saved_workspace_themes TO authenticated;
GRANT ALL ON TABLE public.saved_workspace_themes TO service_role;
