-- ============================================================================
-- 20270210100000_workflow_runs_variables_index.sql
--
-- App widgets list a record's history (lib/services/app-widgets.ts
-- withRunVariable): the runs of a workflow whose variable matches the page's
-- record (runs of "New support ticket" whose ticket_id is the ticket shown)
-- and the tasks of those runs. The match is a containment test on
-- workflow_runs.variables (variables @> '{"ticket_id": "..."}'), which this
-- GIN index (jsonb_path_ops: containment only, compact) answers without
-- scanning the tenant's runs.
--
-- Additive and idempotent: one new index.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_workflow_runs_variables_path
  ON public.workflow_runs USING gin (variables jsonb_path_ops);
