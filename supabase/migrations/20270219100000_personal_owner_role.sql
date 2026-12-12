-- ============================================================================
-- 20270219100000_personal_owner_role.sql
--
-- Personal-workspace owners had no role. provision_auth_user (the auth
-- trigger's path for a new account) created the personal workspace and an
-- 'owner' membership but never a user_roles row, while every permission
-- check (get_user_permissions, rls_perm_tenant_ids, the services) reads
-- user_roles only. Such an owner held no permissions in their own workspace,
-- and since 20270216100200 RLS also hid their data-table rows. (The app's
-- own workspace creation, lib/tenant-provisioning.ts, already gives the
-- creator the Owner role.)
--
-- 1. provision_auth_user: unchanged except that it now gives the new owner
--    the workspace's Owner system role (seeded by the tenants AFTER INSERT
--    trigger trg_seed_tenant_roles before this runs). Idempotent.
-- 2. Backfill: every active membership in a live workspace that has no
--    user_roles row there gets the system role named by its membership role
--    (user_memberships.role, enum user_role), if that workspace has one.
--
-- Not changed: provision_auth_user_in (SSO / directory accounts created in a
-- workspace) leaves the role to its caller (identity provider role mapping,
-- directory source, adopt_invited_signup for invitations), which assigns it.
--
-- Additive: one function replaced, rows inserted, nothing removed.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.provision_auth_user(
  p_user_id uuid,
  p_email text,
  p_display_name text DEFAULT NULL,
  p_provider text DEFAULT 'email'
) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_tenant_id uuid;
  v_display_name text;
BEGIN
  -- One provisioning per user even when the trigger and the app race.
  PERFORM pg_advisory_xact_lock(hashtextextended('provision_auth_user:' || p_user_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.users WHERE id = p_user_id) THEN
    RETURN false;
  END IF;

  v_display_name := COALESCE(NULLIF(btrim(p_display_name), ''), split_part(p_email, '@', 1));

  INSERT INTO public.tenants (name, slug, plan, auth_provider)
  VALUES (
    v_display_name || '''s Workspace',
    'personal-' || substr(p_user_id::text, 1, 8),
    'personal_free',
    CASE p_provider
      WHEN 'google' THEN 'google'::public.auth_provider
      WHEN 'azure_ad' THEN 'azure_ad'::public.auth_provider
      WHEN 'saml' THEN 'saml'::public.auth_provider
      ELSE 'email'::public.auth_provider
    END
  ) RETURNING id INTO v_tenant_id;

  INSERT INTO public.users (id, tenant_id, email, display_name, role, current_tenant_id)
  VALUES (p_user_id, v_tenant_id, p_email, v_display_name, 'owner', v_tenant_id);

  INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home)
  VALUES (p_user_id, v_tenant_id, 'owner', true);

  -- The Owner system role (RBAC), as lib/tenant-provisioning.ts gives the
  -- creator of a workspace: permissions come from user_roles only. The
  -- tenants AFTER INSERT trigger (trg_seed_tenant_roles) has seeded the
  -- system roles by now.
  INSERT INTO public.user_roles (tenant_id, user_id, role_id)
  SELECT v_tenant_id, p_user_id, r.id
    FROM public.roles r
   WHERE r.tenant_id = v_tenant_id AND r.slug = 'owner' AND r.is_system
  ON CONFLICT (tenant_id, user_id, role_id) DO NOTHING;

  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.provision_auth_user(uuid, text, text, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.provision_auth_user(uuid, text, text, text) FROM anon, authenticated';
    EXECUTE 'REVOKE ALL ON FUNCTION public.handle_auth_user_deleted() FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.provision_auth_user(uuid, text, text, text) TO service_role';
  END IF;
END $$;

INSERT INTO public.user_roles (tenant_id, user_id, role_id)
SELECT m.tenant_id, m.user_id, r.id
  FROM public.user_memberships m
  JOIN public.tenants t ON t.id = m.tenant_id AND t.deleted_at IS NULL
  JOIN public.users u ON u.id = m.user_id
  JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.is_system AND r.slug = m.role::text
 WHERE m.is_active
   AND NOT EXISTS (SELECT 1 FROM public.user_roles ur WHERE ur.tenant_id = m.tenant_id AND ur.user_id = m.user_id)
ON CONFLICT (tenant_id, user_id, role_id) DO NOTHING;
