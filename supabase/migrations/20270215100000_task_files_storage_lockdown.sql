-- Security (pen test 2026-12-09, F-1, Critical): the task-files bucket had
-- storage.objects policies that only checked bucket_id, so the public anon key
-- could LIST every workspace's files and any signed-in user could upload into
-- or delete from any workspace's folder. Every app read and write of this
-- bucket goes through the service role (lib/services/uploads.ts via the
-- storage provider), so the policies are not needed. Public object URLs keep
-- working because the bucket stays public (direct object GET needs no policy);
-- only listing, uploading and deleting through the API are closed.
DROP POLICY IF EXISTS task_files_select ON storage.objects;
DROP POLICY IF EXISTS task_files_upload ON storage.objects;
DROP POLICY IF EXISTS task_files_delete ON storage.objects;
