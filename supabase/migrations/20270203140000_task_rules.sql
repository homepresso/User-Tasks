-- ============================================================================
-- 20270203140000_task_rules.sql
--
-- Task rules (lib/tasks/task-rules.ts): when a User Task that several people
-- respond to is decided — thresholds, qualified groups ("2 directors or
-- VPs"), AND / OR, vetoes, stages, weights and every edge case.
--
--  * task_rule_voters: who takes part in a rules task and how they count —
--    the rule groups they qualify for (worked out when they were added),
--    their stage, vote weight, whether their response is excluded
--    (separation of duties: the starter / requester), how they joined
--    (assigned, added later, redirected, escalation) and, for a redirected
--    person who took someone's place, whom they stand for. removed_at: they
--    left the task (their response follows the rule's "people who left"
--    setting). Separate from task_assignees on purpose: a later stage's
--    people take part in the rule before they get the task (task_assignees
--    makes a task visible — 20270202110000), so they are added to
--    task_assignees only when their stage opens.
--  * task_rule_state: one row per rules task — the open stage, a recheck
--    request (someone taking part was deactivated / removed, or the rule was
--    already impossible when the task was created), whether the deadline
--    action ran, and the decision (which condition decided it, the counts)
--    for the timeline / audit.
--  * task_rule_tally(task): the rule's tally in ONE statement — people
--    bucketed by (groups, stage, response, active, excluded) with counts and
--    weight sums, plus responses that do not count. A response to a task
--    given to 10,000 people is evaluated from this, never by reading every
--    response. Old tasks (no voters) get the old head count: responses by
--    outcome and max(team members, collaborators still active or who
--    responded, 1).
--  * task_rule_tallies(tasks[]): the same for up to 200 tasks (process view).
--  * task_rules_due(limit): open rules tasks needing attention (a recheck,
--    the due date passed and the deadline action has not run) and closed
--    ones whose state is still open (to be marked closed). For the
--    escalations job (every 5 minutes).
--  * A trigger on user_memberships: deactivating / reactivating / removing a
--    member asks for a recheck of the open rules tasks they take part in
--    (every path: Settings, directory sync, API, instance admin).
--
-- Service role only: tasks' voters and decisions are read by the app on the
-- server after the task visibility check (lib/task-authz.ts); no end-user
-- grants, so task visibility (20270202110000) is unchanged.
--
-- Additive and idempotent. Reversible: drop the trigger, the four
-- functions and the two tables (the six new lifecycle_event_type values
-- stay: PostgreSQL cannot drop enum values; unused they are harmless) (no existing table or row is changed). Before
-- it is applied, old completion rules keep working (responses are read in
-- pages as before) and a step with task_rules creates its task with the
-- rule recorded but no voter snapshot (a run-log warning; the rule then
-- counts every assignee as one ungrouped person).
-- ============================================================================

-- Timeline events (lib/lifecycle-events.ts): the decision and which condition
-- made it, a stage opening, "can no longer be met", the deadline action, a
-- resume that could not be queued, and a response after the decision
-- (recorded, not counted). Enum values only; nothing uses them in this file.
ALTER TYPE public.lifecycle_event_type ADD VALUE IF NOT EXISTS 'task_rule_decided';
ALTER TYPE public.lifecycle_event_type ADD VALUE IF NOT EXISTS 'task_rule_stage';
ALTER TYPE public.lifecycle_event_type ADD VALUE IF NOT EXISTS 'task_rule_impossible';
ALTER TYPE public.lifecycle_event_type ADD VALUE IF NOT EXISTS 'task_rule_deadline';
ALTER TYPE public.lifecycle_event_type ADD VALUE IF NOT EXISTS 'task_rule_resume_failed';
ALTER TYPE public.lifecycle_event_type ADD VALUE IF NOT EXISTS 'task_response_ignored';

CREATE TABLE IF NOT EXISTS public.task_rule_voters (
  task_id    uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL,
  groups     text[] NOT NULL DEFAULT '{}'::text[] CHECK (cardinality(groups) <= 64),
  stage      smallint NOT NULL DEFAULT 0 CHECK (stage BETWEEN 0 AND 50),
  weight     numeric NOT NULL DEFAULT 1 CHECK (weight > 0 AND weight <= 1000000),
  excluded   boolean NOT NULL DEFAULT false,
  source     text NOT NULL DEFAULT 'assigned' CHECK (source IN ('assigned', 'late', 'redirect', 'escalation')),
  stands_for uuid,
  removed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (task_id, user_id)
);

-- The membership trigger finds a person's open rule seats.
CREATE INDEX IF NOT EXISTS idx_task_rule_voters_user ON public.task_rule_voters (user_id, tenant_id) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_task_rule_voters_tenant ON public.task_rule_voters (tenant_id);

ALTER TABLE public.task_rule_voters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.task_rule_voters FROM PUBLIC;
REVOKE ALL ON public.task_rule_voters FROM anon, authenticated;
GRANT ALL ON public.task_rule_voters TO service_role;

COMMENT ON TABLE public.task_rule_voters IS
  'Task rules: who takes part in a rules task — groups, stage, weight, excluded (separation of duties), source, stands_for, removed_at (lib/tasks/task-rules-runtime.ts). Service role only.';

CREATE TABLE IF NOT EXISTS public.task_rule_state (
  task_id             uuid PRIMARY KEY REFERENCES public.tasks(id) ON DELETE CASCADE,
  tenant_id           uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  stage               smallint NOT NULL DEFAULT 0 CHECK (stage BETWEEN 0 AND 50),
  recheck_at          timestamptz,
  deadline_handled_at timestamptz,
  decided_at          timestamptz,
  decision            jsonb CHECK (decision IS NULL OR jsonb_typeof(decision) = 'object'),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_task_rule_state_open ON public.task_rule_state (recheck_at) WHERE decided_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_task_rule_state_tenant ON public.task_rule_state (tenant_id);

ALTER TABLE public.task_rule_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.task_rule_state FROM PUBLIC;
REVOKE ALL ON public.task_rule_state FROM anon, authenticated;
GRANT ALL ON public.task_rule_state TO service_role;

COMMENT ON TABLE public.task_rule_state IS
  'Task rules: per rules task — open stage, recheck request, deadline handled, the decision (which condition decided, counts). Service role only.';

-- One task's tally (see the header).
CREATE OR REPLACE FUNCTION public.task_rule_tally(p_task_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  WITH t AS (
    SELECT id, tenant_id, assigned_team_id FROM public.tasks WHERE id = p_task_id
  ), voters AS (
    SELECT EXISTS (SELECT 1 FROM public.task_rule_voters v WHERE v.task_id = p_task_id) AS yes
  ), buckets AS (
    SELECT v.groups AS g, v.stage AS s, r.outcome AS o,
           (v.removed_at IS NULL AND COALESCE(m.is_active, true) AND u.deleted_at IS NULL) AS a,
           v.excluded AS x, count(*)::bigint AS n, sum(v.weight) AS w
      FROM public.task_rule_voters v
      LEFT JOIN public.task_responses r ON r.task_id = v.task_id AND r.user_id = v.user_id
      LEFT JOIN public.user_memberships m ON m.user_id = v.user_id AND m.tenant_id = v.tenant_id
      LEFT JOIN public.users u ON u.id = v.user_id
     WHERE v.task_id = p_task_id
     GROUP BY 1, 2, 3, 4, 5
  ), outside AS (
    SELECT r.outcome AS o, count(*)::bigint AS n
      FROM public.task_responses r
     WHERE r.task_id = p_task_id
       AND NOT EXISTS (SELECT 1 FROM public.task_rule_voters v WHERE v.task_id = r.task_id AND v.user_id = r.user_id)
     GROUP BY 1
  ), legacy_responses AS (
    SELECT r.outcome AS o, count(*)::bigint AS n FROM public.task_responses r WHERE r.task_id = p_task_id GROUP BY 1
  ), legacy_assignees AS (
    SELECT count(*)::bigint AS total,
           count(*) FILTER (WHERE (m.is_active = false OR u.deleted_at IS NOT NULL) AND r.user_id IS NULL)::bigint AS gone
      FROM public.task_assignees a
      LEFT JOIN public.user_memberships m ON m.user_id = a.user_id AND m.tenant_id = a.tenant_id
      LEFT JOIN public.users u ON u.id = a.user_id
      LEFT JOIN public.task_responses r ON r.task_id = a.task_id AND r.user_id = a.user_id
     WHERE a.task_id = p_task_id
  ), legacy_team AS (
    SELECT count(*)::bigint AS n FROM public.user_teams ut, t WHERE t.assigned_team_id IS NOT NULL AND ut.team_id = t.assigned_team_id
  )
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM t) THEN NULL
    WHEN (SELECT yes FROM voters) THEN jsonb_build_object(
      'legacy', false,
      'buckets', COALESCE((SELECT jsonb_agg(jsonb_build_object('g', b.g, 's', b.s, 'o', b.o, 'a', b.a, 'x', b.x, 'n', b.n, 'w', b.w)) FROM buckets b), '[]'::jsonb),
      'outside', COALESCE((SELECT jsonb_object_agg(o.o, o.n) FROM outside o), '{}'::jsonb))
    ELSE jsonb_build_object(
      'legacy', true,
      'responses', COALESCE((SELECT jsonb_object_agg(l.o, l.n) FROM legacy_responses l), '{}'::jsonb),
      'base', GREATEST((SELECT n FROM legacy_team), (SELECT total - gone FROM legacy_assignees), 1))
  END
$$;

REVOKE ALL ON FUNCTION public.task_rule_tally(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.task_rule_tally(uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.task_rule_tally(uuid) TO service_role;

-- Up to 200 tasks' tallies (the process view's open rules tasks).
CREATE OR REPLACE FUNCTION public.task_rule_tallies(p_task_ids uuid[])
RETURNS TABLE (task_id uuid, tally jsonb)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT id, public.task_rule_tally(id) FROM unnest(p_task_ids[1:200]) AS id
$$;

REVOKE ALL ON FUNCTION public.task_rule_tallies(uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.task_rule_tallies(uuid[]) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.task_rule_tallies(uuid[]) TO service_role;

-- Rules tasks needing attention: 'recheck' (asked for), 'deadline' (due, action not run), 'closed' (task closed, state still open).
CREATE OR REPLACE FUNCTION public.task_rules_due(p_limit integer DEFAULT 100)
RETURNS TABLE (task_id uuid, tenant_id uuid, reason text)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT s.task_id, s.tenant_id,
         CASE WHEN t.id IS NULL OR t.status::text IN ('completed', 'cancelled') OR t.deleted_at IS NOT NULL THEN 'closed'
              WHEN s.recheck_at IS NOT NULL AND s.recheck_at <= now() THEN 'recheck'
              ELSE 'deadline' END
    FROM public.task_rule_state s
    LEFT JOIN public.tasks t ON t.id = s.task_id
   WHERE s.decided_at IS NULL
     AND (t.id IS NULL OR t.status::text IN ('completed', 'cancelled') OR t.deleted_at IS NOT NULL
          OR (s.recheck_at IS NOT NULL AND s.recheck_at <= now())
          OR (s.deadline_handled_at IS NULL AND t.due_date IS NOT NULL AND t.due_date <= now()))
   ORDER BY COALESCE(s.recheck_at, t.due_date) NULLS LAST
   LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)
$$;

REVOKE ALL ON FUNCTION public.task_rules_due(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.task_rules_due(integer) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.task_rules_due(integer) TO service_role;

-- A member deactivated / reactivated / removed: recheck the open rules tasks they take part in.
CREATE OR REPLACE FUNCTION public.task_rules_member_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' OR NEW.is_active IS DISTINCT FROM OLD.is_active THEN
    UPDATE public.task_rule_state s
       SET recheck_at = now(), updated_at = now()
      FROM public.task_rule_voters v
     WHERE v.user_id = OLD.user_id AND v.tenant_id = OLD.tenant_id AND v.removed_at IS NULL
       AND s.task_id = v.task_id AND s.decided_at IS NULL;
  END IF;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION public.task_rules_member_changed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.task_rules_member_changed() FROM anon, authenticated;

DROP TRIGGER IF EXISTS trg_task_rules_member_changed ON public.user_memberships;
CREATE TRIGGER trg_task_rules_member_changed
  AFTER UPDATE OF is_active OR DELETE ON public.user_memberships
  FOR EACH ROW EXECUTE FUNCTION public.task_rules_member_changed();
