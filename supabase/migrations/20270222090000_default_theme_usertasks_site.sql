-- New workspaces start on the UserTasks theme (the website look; preset
-- `usertasks-site`, lib/theme/presets.ts). Was Onyx (20270128110000).
-- Existing workspaces keep the theme they have; only the seed for newly
-- created tenants changes. Same function body as before apart from the preset.
CREATE OR REPLACE FUNCTION public.seed_workspace_theme()
  RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO ''
  AS $$
BEGIN
  INSERT INTO public.workspace_themes (tenant_id, theme)
  VALUES (NEW.id, '{"base_preset":"usertasks-site"}'::jsonb)
  ON CONFLICT (tenant_id) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.seed_workspace_theme() FROM PUBLIC, anon, authenticated;
