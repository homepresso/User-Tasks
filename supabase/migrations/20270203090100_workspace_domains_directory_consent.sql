-- ============================================================================
-- 20270203090100_workspace_domains_directory_consent.sql
--
-- Directory consent: a workspace's directory (SCIM, directory sync) no longer
-- pulls an account that belongs to ANOTHER workspace into this one by email
-- alone. It does so straight away only when this workspace has verified the
-- email's domain (DNS TXT); otherwise the person gets an invitation they must
-- accept first (lib/directory-sync/consent.ts).
--
-- 1. public.workspace_domains — domains a workspace has claimed and verified
--    (_usertasks-verification.<domain> TXT "usertasks-verification=<token>").
--    A domain is verified by at most one workspace. Written and read by the
--    services with the service role only: no anon / authenticated access.
-- 2. public.invitations.source — what created an invitation (NULL: a person;
--    'scim' / 'directory:<provider>': a workspace directory), for the
--    invitations list and the audit trail.
--
-- Additive (one table, one nullable column). Reversible with
--   DROP TABLE public.workspace_domains; ALTER TABLE public.invitations DROP COLUMN source;
-- (both lose only the domain claims / the source label).
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.workspace_domains (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  domain             text NOT NULL CHECK (domain = lower(domain) AND domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' AND length(domain) <= 253),
  verification_token text NOT NULL,
  verified_at        timestamptz,
  last_checked_at    timestamptz,
  last_error         text,
  created_by         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workspace_domains_tenant_domain UNIQUE (tenant_id, domain)
);

-- One verified owner per domain.
CREATE UNIQUE INDEX IF NOT EXISTS workspace_domains_verified_domain
  ON public.workspace_domains (domain) WHERE verified_at IS NOT NULL;

COMMENT ON TABLE public.workspace_domains IS
  'Email domains a workspace has claimed; verified_at set once the DNS TXT record matched. A verified domain lets the workspace''s directory add existing accounts of that domain without an invitation.';

ALTER TABLE public.workspace_domains ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  REVOKE ALL ON public.workspace_domains FROM PUBLIC;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.workspace_domains FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.workspace_domains FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_domains TO service_role;
  END IF;
END $$;

ALTER TABLE public.invitations ADD COLUMN IF NOT EXISTS source text;
COMMENT ON COLUMN public.invitations.source IS
  'What created the invitation: NULL = a person; ''scim'' or ''directory:<provider>'' = the workspace''s directory (the person belongs to another workspace and must accept).';
