-- Follow-up to the final security review (2026-11-27): three tables accepted
-- direct REST writes from signed-in users under weaker conditions than the
-- app's own services enforce. The REST API must do no more than the app.
--
-- 1. api_keys. INSERT / UPDATE / DELETE needed settings.manage_api_keys only.
--    The service (lib/services/api-keys.ts) also caps a new key at its
--    creator's permissions, binds a user key to the caller unless the caller
--    holds at least the bound person's access, and only hands a full admin a
--    legacy full-access key (permissions NULL). Through REST a key manager
--    could insert a NULL-permission key (full admin), a key acting as the
--    Owner, or raise an existing key to NULL. The app now writes keys with
--    the service role after those checks, so end users get no write policy
--    and no write privilege: reads are unchanged (key managers see the
--    workspace's keys, everyone their own).
--
-- 2. tenant_connectors. Writable with any of integrations.create / edit /
--    delete, settings.edit, sync.manage, whatever the row. The directory
--    connectors (the LDAP bind-login server, Entra, Okta, Google, SCIM) are
--    configured only by lib/services/directory-sync (settings.edit) and the
--    GitHub sync connector (target repository and token) only by the GitHub
--    sync actions (sync.manage); both write with the service role. Through
--    REST an integrations builder could point LDAP bind login or the GitHub
--    sync target at a server of their own. Those connector keys now take no
--    end-user INSERT / UPDATE / DELETE (USING and WITH CHECK, so an ordinary
--    connector cannot be renamed into one either). Ordinary connectors keep
--    their rule; reads are unchanged.
--
-- 3. directory_links (directory identity -> local user / team). Writable with
--    settings.edit, but written only by the directory sync, SCIM and LDAP
--    login, all with the service role; a forged link maps a directory
--    identity onto another person's account. End-user write policies dropped
--    and privileges revoked; reads unchanged.
--
-- TRUNCATE (which RLS does not cover) is revoked from end users on all three.
-- Service-role callers and direct database sessions (workers, the engine,
-- migrations) are unchanged. No table or data changes; catalog-only
-- statements under a short lock timeout. Idempotent.
-- Rollback: recreate the previous policies and grants
-- (20261226100000_governance_audit.sql: api_keys_insert/_update/_delete,
-- pg_temp.gate_writes for tenant_connectors and directory_links) and
-- GRANT INSERT, UPDATE, DELETE, TRUNCATE ON the tables TO anon, authenticated.

SET lock_timeout = '5s';

-- ── 1. api_keys ─────────────────────────────────────────────────────────────

DROP POLICY IF EXISTS api_keys_insert ON public.api_keys;
DROP POLICY IF EXISTS api_keys_update ON public.api_keys;
DROP POLICY IF EXISTS api_keys_delete ON public.api_keys;

-- ── 2. tenant_connectors ────────────────────────────────────────────────────

-- Connector keys only their own services write (service role):
-- lib/github-sync/connection.ts GITHUB_CONNECTOR_KEY and
-- lib/directory-sync/connection.ts DIRECTORY_CONNECTOR_KEYS (kept in step by
-- __tests__/security-rest-write-parity-db.test.ts).
DROP POLICY IF EXISTS tenant_connectors_insert ON public.tenant_connectors;
CREATE POLICY tenant_connectors_insert ON public.tenant_connectors FOR INSERT
  WITH CHECK (
    connector_key NOT IN ('github_sync', 'entra_directory', 'okta_directory', 'ldap_directory', 'google_directory', 'scim_directory')
    AND tenant_id = ANY ((SELECT public.rls_perm_tenant_ids('{integrations.create,integrations.edit,integrations.delete,settings.edit,sync.manage}'::text[]))::uuid[])
  );

DROP POLICY IF EXISTS tenant_connectors_update ON public.tenant_connectors;
CREATE POLICY tenant_connectors_update ON public.tenant_connectors FOR UPDATE
  USING (
    connector_key NOT IN ('github_sync', 'entra_directory', 'okta_directory', 'ldap_directory', 'google_directory', 'scim_directory')
    AND tenant_id = ANY ((SELECT public.rls_perm_tenant_ids('{integrations.create,integrations.edit,integrations.delete,settings.edit,sync.manage}'::text[]))::uuid[])
  )
  WITH CHECK (
    connector_key NOT IN ('github_sync', 'entra_directory', 'okta_directory', 'ldap_directory', 'google_directory', 'scim_directory')
    AND tenant_id = ANY ((SELECT public.rls_perm_tenant_ids('{integrations.create,integrations.edit,integrations.delete,settings.edit,sync.manage}'::text[]))::uuid[])
  );

DROP POLICY IF EXISTS tenant_connectors_delete ON public.tenant_connectors;
CREATE POLICY tenant_connectors_delete ON public.tenant_connectors FOR DELETE
  USING (
    connector_key NOT IN ('github_sync', 'entra_directory', 'okta_directory', 'ldap_directory', 'google_directory', 'scim_directory')
    AND tenant_id = ANY ((SELECT public.rls_perm_tenant_ids('{integrations.create,integrations.edit,integrations.delete,settings.edit,sync.manage}'::text[]))::uuid[])
  );

-- ── 3. directory_links ──────────────────────────────────────────────────────

DROP POLICY IF EXISTS directory_links_insert ON public.directory_links;
DROP POLICY IF EXISTS directory_links_update ON public.directory_links;
DROP POLICY IF EXISTS directory_links_delete ON public.directory_links;

-- ── Privileges ──────────────────────────────────────────────────────────────

DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.api_keys FROM %I', r);
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.directory_links FROM %I', r);
      EXECUTE format('REVOKE TRUNCATE ON public.tenant_connectors FROM %I', r);
    END IF;
  END LOOP;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgrst') OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    NOTIFY pgrst, 'reload schema';
  END IF;
END $$;
