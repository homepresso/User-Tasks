-- Security (pen test 2026-12-09, F-9 Low): end users could INSERT their own
-- rows into the audit and log tables (object_audit_log, permission_audit_log,
-- lifecycle_events — the actor was forced to them, the content was not — and
-- workflow_logs, integration_call_logs, where UPDATE / DELETE were granted
-- too). The app writes these with the service role (lib/providers/db
-- privilegedWriteDb swaps a session client for it in lib/audit-log.ts,
-- lib/lifecycle-events.ts and the direct writers) or from SECURITY DEFINER
-- functions (fn_log_lifecycle_event, create_task_with_subtasks,
-- escalate_task). SELECT is unchanged.
--
-- Guarded by __tests__/rls-tenant-resolution-guard-db.test.ts.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON
  public.object_audit_log,
  public.permission_audit_log,
  public.lifecycle_events,
  public.workflow_logs,
  public.integration_call_logs
FROM anon, authenticated;

-- The INSERT / DELETE policies are no longer reachable by end users; drop
-- them so the catalog shows the intent (the service role bypasses RLS).
DROP POLICY IF EXISTS object_audit_log_insert ON public.object_audit_log;
DROP POLICY IF EXISTS audit_log_insert ON public.permission_audit_log;
DROP POLICY IF EXISTS lifecycle_insert ON public.lifecycle_events;
DROP POLICY IF EXISTS wl_insert ON public.workflow_logs;
DROP POLICY IF EXISTS wl_delete ON public.workflow_logs;
DROP POLICY IF EXISTS integration_call_logs_insert ON public.integration_call_logs;
