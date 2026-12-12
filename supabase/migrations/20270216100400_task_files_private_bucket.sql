-- Pen test 2026-12-09 round 2 (F-1 follow-up): confidential workspace files
-- leave the public task-files bucket.
--
-- New data-table files (data-tables/<table>/…), agent knowledge
-- (agent-knowledge/<tenant>/…) and workflow files (workflow-files/<tenant>/…)
-- are written to this PRIVATE bucket under the same keys and served only by
-- the app's /files route (members of the owning workspace, or an app-signed
-- URL) — lib/storage/buckets.ts. No storage.objects policies: only the
-- service role reads or writes, as for form-files.
--
-- Existing objects stay in task-files until scripts/copy-confidential-task-files.ts
-- copies them (run separately); links to them already resolve to the
-- authorised route. Additive: nothing is moved or deleted here.

DO $storage$
BEGIN
  IF to_regclass('storage.objects') IS NULL OR to_regclass('storage.buckets') IS NULL THEN
    RAISE NOTICE 'storage schema not found; skipping the task-files-private bucket';
    RETURN;
  END IF;
  INSERT INTO storage.buckets (id, name, public)
  VALUES ('task-files-private', 'task-files-private', false)
  ON CONFLICT (id) DO UPDATE SET public = false;
END $storage$;
