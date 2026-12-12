-- Invited sign-ups (Supabase Auth) no longer get a personal workspace.
--
-- Additive: replaces handle_new_user() only. When the server creates the
-- account for someone who opened an invitation link (admin createUser with
-- app_metadata.provision_tenant_id — app_metadata can only be set with the
-- service role, never by a browser sign-up), the account is created
-- directly in that workspace (provision_auth_user_in, 20270114400000).
-- Everyone else keeps their personal workspace (provision_auth_user).

CREATE OR REPLACE FUNCTION public.handle_new_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_tenant uuid;
  v_name text := COALESCE(NEW.raw_user_meta_data->>'full_name', NEW.raw_user_meta_data->>'name');
  v_provider text := CASE WHEN NEW.raw_app_meta_data->>'provider' = 'google' THEN 'google' ELSE 'email' END;
BEGIN
  BEGIN
    v_tenant := NULLIF(NEW.raw_app_meta_data->>'provision_tenant_id', '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    v_tenant := NULL;
  END;
  IF v_tenant IS NOT NULL AND EXISTS (SELECT 1 FROM public.tenants WHERE id = v_tenant AND deleted_at IS NULL) THEN
    PERFORM public.provision_auth_user_in(NEW.id, NEW.email, v_name, v_provider, v_tenant);
  ELSE
    PERFORM public.provision_auth_user(NEW.id, NEW.email, v_name, v_provider);
  END IF;
  RETURN NEW;
END;
$$;
