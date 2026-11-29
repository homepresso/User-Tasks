-- Instance limits (lib/limits): operational limits an instance admin can
-- change without a redeploy (Settings → Limits, `usertasks-admin limits`,
-- /api/v1/instance/limits).
--
--  1. instance_settings accepts `limits.<category>.<name>` keys: the
--     instance-wide value of one limit (a JSON number). Validated by the app
--     against the registry (lib/limits/registry.ts: known key, within its
--     safe range); the CHECK only constrains the key's shape.
--  2. tenant_limit_overrides: an instance admin's override of one limit for
--     one workspace (only limits the registry marks per-workspace). Service
--     role only, like instance_settings: no workspace member, owner
--     included, can read or change it — workspace admins cannot raise their
--     own limits.
--
-- Every change is recorded in instance_admin_audit (action limits.*,
-- migration 20270129090000). Additive and idempotent: with no rows every
-- limit keeps its environment value or default, exactly as before.

ALTER TABLE public.instance_settings DROP CONSTRAINT IF EXISTS instance_settings_key_check;
ALTER TABLE public.instance_settings ADD CONSTRAINT instance_settings_key_check CHECK (
  key ~ '^(providers\.(db|auth|storage|realtime|scheduler|email|secrets|cache|kms)|(db|auth|storage|realtime|scheduler|email|secrets|cache|kms|instance|housekeeping)\.[a-z][a-z0-9_]{0,62}|limits\.[a-z][a-z0-9_]{0,30}\.[a-z][a-z0-9_]{0,62})$'
);

CREATE TABLE IF NOT EXISTS public.tenant_limit_overrides (
  tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  key        text NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{0,30}\.[a-z][a-z0-9_]{0,62}$'),
  value      numeric NOT NULL CHECK (value >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- The instance admin (no FK: the auth provider is configurable).
  updated_by uuid,
  PRIMARY KEY (tenant_id, key)
);

ALTER TABLE public.tenant_limit_overrides ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.tenant_limit_overrides FROM PUBLIC;
REVOKE ALL ON public.tenant_limit_overrides FROM anon, authenticated;
GRANT ALL ON public.tenant_limit_overrides TO service_role;

COMMENT ON TABLE public.tenant_limit_overrides IS
  'Per-workspace overrides of instance limits (lib/limits), set by instance admins only. Service role only.';
