-- SLA sweep (process-sla, every 5 minutes) at scale (final review 2026-11-27).
--
-- The sweep reads the active runs that carry an SLA, now in id keyset pages
-- (lib/workflow-sla.ts; unpaged it was cut at the data API's 1,000 rows and
-- the rest never warned or breached). The only index that matched,
-- idx_workflow_runs_sla_due_at, holds every run that ever had an SLA, so each
-- page walked all of them to find the active ones: 48 ms and ~11,400 buffers
-- per page with 300k SLA runs of which 4k are active, growing with run
-- history. This partial index holds only the active ones, in page order:
-- 0.2 ms and ~500 buffers per page, flat in history.
--
-- Small (active SLA runs only). On a large live table build it without
-- blocking writes instead:
--   create index concurrently if not exists idx_workflow_runs_sla_active ...
-- Additive and idempotent. Reversible: drop index idx_workflow_runs_sla_active.

create index if not exists idx_workflow_runs_sla_active
  on public.workflow_runs (id)
  where sla_due_at is not null and status in ('running', 'paused', 'waiting_for_event');
