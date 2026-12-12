-- API keys: a SHA-256 lookup instead of a bcrypt compare per request
-- (pen test SC-F1, lib/api-auth.ts + lib/api-key-secret.ts).
--
-- validateApiKey used to find candidate keys by an 8-character prefix and
-- bcrypt-compare each one: ~13 requests a second with a known prefix and a
-- wrong secret stalled a server instance, and the timing told an attacker
-- which prefixes exist. Keys are 256-bit random values, so — like OAuth tokens
-- and inbound webhook secrets — a SHA-256 at rest with a unique index is
-- enough: the presented key is hashed and looked up directly, no bcrypt.
--
--  - New keys get key_sha256 at creation (and a 12-character display prefix).
--  - Existing keys keep key_hash (bcrypt) and are upgraded on their next
--    successful bcrypt match (lazy migration, like workflow_webhooks).
--  - key_hash stays NOT NULL and is still written, so a rollback can verify.
--
-- Additive and idempotent; plain PostgreSQL. Apply before or after the code:
-- until it is applied the code reads and writes without the column.

ALTER TABLE public.api_keys
  ADD COLUMN IF NOT EXISTS key_sha256 text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'api_keys_key_sha256_format'
      AND conrelid = 'public.api_keys'::regclass
  ) THEN
    ALTER TABLE public.api_keys
      ADD CONSTRAINT api_keys_key_sha256_format
      CHECK (key_sha256 IS NULL OR key_sha256 ~ '^[0-9a-f]{64}$');
  END IF;
END
$$;

-- Direct lookup (unique: two keys can't share a 256-bit secret).
CREATE UNIQUE INDEX IF NOT EXISTS api_keys_key_sha256_key
  ON public.api_keys (key_sha256) WHERE key_sha256 IS NOT NULL;

-- Legacy (not yet upgraded) keys are still found by prefix, and rejected
-- secrets are attributed to a workspace by prefix for its security events.
CREATE INDEX IF NOT EXISTS api_keys_key_prefix_idx
  ON public.api_keys (key_prefix);

COMMENT ON COLUMN public.api_keys.key_sha256 IS
  'Hex SHA-256 of the full API key (direct lookup, no bcrypt). NULL = legacy key, verified by key_hash (bcrypt) and upgraded on first successful use.';

-- ── Token bucket in the shared cache store (pen test SC-F2) ───────────────
-- Per-API-key and per-workspace request limits (lib/api-request-limit.ts).
-- One call takes `p_cost` tokens from every bucket named, or from none: each
-- bucket holds up to its capacity and refills continuously at its rate. Rows
-- are locked in key order (no deadlocks between concurrent callers) and
-- expire once a bucket would be full again, so the cache-sweep job removes
-- idle buckets. State: value = tokens left, counter = last refill (epoch ms).

CREATE OR REPLACE FUNCTION public.app_cache_take(
  p_keys text[],
  p_capacities double precision[],
  p_refill_per_sec double precision[],
  p_cost double precision DEFAULT 1
)
  RETURNS TABLE (ok boolean, limited_index integer, retry_after_ms bigint, remaining double precision[])
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path TO 'app_cache', 'pg_catalog'
AS $$
DECLARE
  n integer := coalesce(array_length(p_keys, 1), 0);
  now_ts timestamptz := clock_timestamp();
  now_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  tokens double precision[] := ARRAY[]::double precision[];
  cap double precision;
  rate double precision;
  t double precision;
  row_value text;
  row_counter bigint;
  row_expires timestamptz;
  worst_wait bigint := 0;
  worst_index integer := NULL;
  i integer;
BEGIN
  IF n = 0 OR array_length(p_capacities, 1) IS DISTINCT FROM n OR array_length(p_refill_per_sec, 1) IS DISTINCT FROM n THEN
    RAISE EXCEPTION 'app_cache_take: keys, capacities and rates must have the same non-zero length';
  END IF;

  -- Create missing rows, then lock every row in key order.
  INSERT INTO app_cache.entries (key, value, counter, expires_at)
  SELECT k, NULL, 0, now_ts FROM unnest(p_keys) AS k
  ON CONFLICT (key) DO NOTHING;
  PERFORM 1 FROM app_cache.entries e WHERE e.key = ANY (p_keys) ORDER BY e.key FOR UPDATE;

  FOR i IN 1..n LOOP
    cap := greatest(p_capacities[i], 1);
    rate := greatest(p_refill_per_sec[i], 0.000001);
    SELECT e.value, e.counter, e.expires_at INTO row_value, row_counter, row_expires
      FROM app_cache.entries e WHERE e.key = p_keys[i];
    IF row_value IS NULL OR row_value !~ '^[0-9.eE+-]+$' OR row_expires IS NULL OR row_expires <= now_ts THEN
      t := cap; -- new or expired bucket: full
    ELSE
      t := least(cap, row_value::double precision + greatest(0, now_ms - row_counter) / 1000.0 * rate);
    END IF;
    tokens := tokens || t;
    IF t < p_cost THEN
      IF ceil((p_cost - t) / rate * 1000)::bigint > worst_wait THEN
        worst_wait := ceil((p_cost - t) / rate * 1000)::bigint;
        worst_index := i - 1;
      END IF;
    END IF;
  END LOOP;

  FOR i IN 1..n LOOP
    cap := greatest(p_capacities[i], 1);
    rate := greatest(p_refill_per_sec[i], 0.000001);
    IF worst_index IS NULL THEN tokens[i] := tokens[i] - p_cost; END IF;
    UPDATE app_cache.entries e
       SET value = tokens[i]::text,
           counter = now_ms,
           expires_at = now_ts + ((cap - tokens[i]) / rate * 1000 + 60000) * interval '1 millisecond'
     WHERE e.key = p_keys[i];
  END LOOP;

  RETURN QUERY SELECT worst_index IS NULL, worst_index, worst_wait, tokens;
END;
$$;

DO $$
BEGIN
  EXECUTE 'REVOKE ALL ON FUNCTION public.app_cache_take(text[], double precision[], double precision[], double precision) FROM PUBLIC';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.app_cache_take(text[], double precision[], double precision[], double precision) FROM anon, authenticated';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.app_cache_take(text[], double precision[], double precision[], double precision) TO service_role';
  END IF;
END
$$;
