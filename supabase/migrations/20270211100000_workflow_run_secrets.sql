-- ============================================================================
-- 20270211100000_workflow_run_secrets.sql
--
-- One-time secrets of workflow runs (lib/workflow-secrets.ts,
-- lib/services/workflow-run-secrets.ts). A workflow can mark a variable or a
-- Call API / Reference output sensitive (a created API key, a webhook signing
-- secret): the run keeps the value in memory only, and everything stored or
-- shown about the run (node results, trace, variables, logs, timeline, event
-- stream, log export, exports) holds a marker instead. This table keeps the
-- one encrypted copy, for:
--
-- * the person who started the run (recipient_user_id): an app button's
--   reveal shows it ONCE — revealRunSecret() marks the row consumed and
--   wipes the ciphertext; anyone else, a second read or a read after
--   expires_at (about ten minutes) is refused;
-- * the run itself when it waits and resumes before then.
--
-- * ciphertext: encrypted by the application (lib/secret-crypto.ts: AES-256-
--   GCM with ENCRYPTION_KEY or the KMS data keys) — the database never sees
--   the value; the CHECK refuses anything that isn't ciphertext. NULL once
--   consumed.
-- * The tenant is always the run's (trigger), so a row can't be filed under
--   another workspace.
-- * Access: RLS on with NO policies, and no grants to anon / authenticated —
--   only the service role (the engine, and the reveal service after its own
--   recipient / expiry / once checks) reads or writes it.
-- * purge_workflow_run_secrets(): deletes consumed and expired rows (daily
--   cleanup job, lib/jobs/cleanup-logs.ts); service role only.
--
-- Additive and idempotent: one new table, its indexes, two functions, a
-- trigger, RLS. Nothing existing is altered or dropped. The app works
-- without it (sensitive values are still kept out of run history; they just
-- can't be revealed afterwards, and the run log says so).
-- ============================================================================

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.workflow_run_secrets (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  run_id            uuid NOT NULL REFERENCES public.workflow_runs(id) ON DELETE CASCADE,
  name              text NOT NULL CHECK (name ~ '^[A-Za-z_][A-Za-z0-9_]{0,63}$'),
  ciphertext        text CHECK (ciphertext IS NULL OR ciphertext ~ '^enc:v[0-9]+:'),
  recipient_user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  consumed_at       timestamptz,
  CONSTRAINT workflow_run_secrets_run_name UNIQUE (run_id, name),
  CONSTRAINT workflow_run_secrets_consumed_wiped CHECK (consumed_at IS NULL OR ciphertext IS NULL)
);

COMMENT ON TABLE public.workflow_run_secrets IS 'One-time secrets of workflow runs: the encrypted copy of a sensitive variable for the person who started the run (revealed once, about 10 minutes) and for the run when it resumes. Service role only (lib/services/workflow-run-secrets.ts).';
COMMENT ON COLUMN public.workflow_run_secrets.ciphertext IS 'Application-encrypted value (lib/secret-crypto.ts, enc:v1 / enc:v2); NULL once consumed.';

CREATE INDEX IF NOT EXISTS idx_workflow_run_secrets_tenant_run
  ON public.workflow_run_secrets (tenant_id, run_id);
CREATE INDEX IF NOT EXISTS idx_workflow_run_secrets_expires
  ON public.workflow_run_secrets (expires_at);
CREATE INDEX IF NOT EXISTS idx_workflow_run_secrets_recipient
  ON public.workflow_run_secrets (recipient_user_id);

-- The tenant is the run's.
CREATE OR REPLACE FUNCTION public.workflow_run_secrets_set_tenant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  run_tenant uuid;
BEGIN
  SELECT r.tenant_id INTO run_tenant FROM public.workflow_runs r WHERE r.id = NEW.run_id;
  IF run_tenant IS NULL THEN
    RAISE EXCEPTION 'Workflow run not found' USING ERRCODE = '23503';
  END IF;
  NEW.tenant_id := run_tenant;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.workflow_run_secrets_set_tenant() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_workflow_run_secrets_tenant ON public.workflow_run_secrets;
CREATE TRIGGER trg_workflow_run_secrets_tenant
  BEFORE INSERT OR UPDATE OF run_id, tenant_id ON public.workflow_run_secrets
  FOR EACH ROW EXECUTE FUNCTION public.workflow_run_secrets_set_tenant();

-- Housekeeping: consumed and expired rows (the reveal and the resume refuse them already).
CREATE OR REPLACE FUNCTION public.purge_workflow_run_secrets()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $$
DECLARE
  removed integer;
BEGIN
  DELETE FROM public.workflow_run_secrets
   WHERE consumed_at IS NOT NULL OR expires_at < now();
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
REVOKE ALL ON FUNCTION public.purge_workflow_run_secrets() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_workflow_run_secrets() TO service_role;

ALTER TABLE public.workflow_run_secrets ENABLE ROW LEVEL SECURITY;
-- No policies: signed-in users and anon get nothing, even with a grant.
REVOKE ALL ON public.workflow_run_secrets FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.workflow_run_secrets TO service_role;
