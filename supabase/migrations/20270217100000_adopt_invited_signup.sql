-- Invited sign-ups land only in the invited workspace (pen test, 2026-12-09).
--
-- 20270214100000 taught handle_new_user to read
-- app_metadata.provision_tenant_id, but GoTrue's admin createUser inserts
-- auth.users first and writes app_metadata afterwards, so the INSERT trigger
-- never sees it and the account still got a personal workspace.
--
-- Additive: one new function, service role only. The server calls it right
-- after createUser for a proven invited sign-up. It reads the target
-- workspace from auth.users.raw_app_meta_data (only the service role can
-- write app_metadata; user_metadata, which a browser sign-up sets, is never
-- read). When the account's home is the personal workspace that was just
-- created for it and is still empty, the account is moved into the invited
-- workspace (home + current workspace + an active membership, as
-- provision_auth_user_in does) and the empty personal workspace is
-- soft-deleted (tenants.deleted_at, reversible; nothing is dropped).
-- The invited role is granted from the invitation (the one with
-- p_invite_token when given) and the invitation is marked used, so the
-- account is a full member before its first page load. The same applies when
-- handle_new_user did see app_metadata (account created straight into the
-- workspace, no role yet). Anything else (personal workspace in use, an
-- older account, no live invitation) is left alone and false is returned.

CREATE OR REPLACE FUNCTION public.adopt_invited_signup(p_user_id uuid, p_invite_token text DEFAULT NULL) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_target uuid;
  v_home uuid;
  v_email text;
  v_invite_id uuid;
  v_role text;
  v_role_id uuid;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('provision_auth_user:' || p_user_id::text, 0));

  BEGIN
    SELECT NULLIF(au.raw_app_meta_data->>'provision_tenant_id', '')::uuid, lower(au.email)
      INTO v_target, v_email
      FROM auth.users au WHERE au.id = p_user_id;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN false;
  END;
  IF v_target IS NULL OR v_email IS NULL THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants WHERE id = v_target AND deleted_at IS NULL) THEN
    RETURN false;
  END IF;

  -- The live invitation being used (the app proved its token).
  SELECT i.id, i.role::text INTO v_invite_id, v_role
    FROM public.invitations i
   WHERE i.tenant_id = v_target AND lower(i.email) = v_email
     AND i.accepted_at IS NULL AND (i.expires_at IS NULL OR i.expires_at > now())
   ORDER BY (p_invite_token IS NOT NULL AND i.token = p_invite_token) DESC, i.created_at DESC
   LIMIT 1;
  IF v_invite_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT u.tenant_id INTO v_home FROM public.users u WHERE u.id = p_user_id;
  IF v_home IS NULL THEN
    RETURN false;
  END IF;

  IF v_home <> v_target THEN
    -- Only the account's own, just-created, still-empty personal workspace.
    IF NOT EXISTS (
      SELECT 1 FROM public.tenants t
       WHERE t.id = v_home
         AND t.deleted_at IS NULL
         AND t.slug = 'personal-' || substr(p_user_id::text, 1, 8)
         AND t.created_at > now() - interval '1 hour'
         AND NOT EXISTS (SELECT 1 FROM public.user_memberships m WHERE m.tenant_id = t.id AND m.user_id <> p_user_id)
         AND NOT EXISTS (SELECT 1 FROM public.user_roles r WHERE r.tenant_id = t.id AND r.user_id <> p_user_id)
         AND NOT EXISTS (SELECT 1 FROM public.users u WHERE (u.tenant_id = t.id OR u.current_tenant_id = t.id) AND u.id <> p_user_id)
         AND NOT EXISTS (SELECT 1 FROM public.invitations i WHERE i.tenant_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM public.forms f WHERE f.tenant_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM public.workflows w WHERE w.tenant_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM public.tasks k WHERE k.tenant_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM public.form_submissions s WHERE s.tenant_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM public.custom_tables c WHERE c.tenant_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM public.reports p WHERE p.tenant_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM public.api_keys a WHERE a.tenant_id = t.id)
    ) THEN
      RETURN false;
    END IF;

    UPDATE public.users
       SET tenant_id = v_target, current_tenant_id = v_target, role = 'member'
     WHERE id = p_user_id;
    -- The personal membership is switched off (kept, as is the soft-deleted workspace, for a restore).
    UPDATE public.user_memberships SET is_active = false, is_home = false
     WHERE user_id = p_user_id AND tenant_id = v_home;
    UPDATE public.tenants SET deleted_at = now() WHERE id = v_home AND deleted_at IS NULL;
  ELSIF EXISTS (SELECT 1 FROM public.user_roles r WHERE r.tenant_id = v_target AND r.user_id = p_user_id) THEN
    -- Already set up in the invited workspace.
    RETURN false;
  END IF;

  -- The invited role, from the invitation; the invitation is used now.
  SELECT r.id INTO v_role_id FROM public.roles r
   WHERE r.tenant_id = v_target AND r.slug = v_role AND r.is_system = true
   LIMIT 1;
  IF v_role_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.user_roles r WHERE r.tenant_id = v_target AND r.user_id = p_user_id) THEN
    INSERT INTO public.user_roles (tenant_id, user_id, role_id) VALUES (v_target, p_user_id, v_role_id);
  END IF;
  UPDATE public.invitations SET accepted_at = now()
   WHERE tenant_id = v_target AND lower(email) = v_email AND accepted_at IS NULL;

  INSERT INTO public.user_memberships (user_id, tenant_id, role, is_home, is_active)
  VALUES (p_user_id, v_target,
          (CASE WHEN v_role IN ('owner', 'admin', 'manager', 'member', 'viewer') THEN v_role ELSE 'member' END)::public.user_role,
          true, true)
  ON CONFLICT (user_id, tenant_id) DO UPDATE SET is_home = true, is_active = true, role = EXCLUDED.role;
  UPDATE public.users SET current_tenant_id = v_target WHERE id = p_user_id;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.adopt_invited_signup(uuid, text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.adopt_invited_signup(uuid, text) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.adopt_invited_signup(uuid, text) TO service_role';
  END IF;
END $$;
