-- ============================================================================
-- 20270208100000_out_of_office_delegations.sql
--
-- F4 (user testing 2026-12-02): out of office, task delegation and routing
-- rules. lib/tasks/delegation.ts (the pure resolver), lib/tasks/
-- delegation-server.ts (routeAssignees, called at every assignment path),
-- lib/services/delegations.ts (who may change what, audit, notifications)
-- and lib/jobs/delegations.ts (moves open tasks when a delegation starts,
-- returns untouched ones when it ends).
--
-- 1. out_of_office: one row per person per workspace. enabled + an optional
--    window (starts_at NULL = from when it was turned on, ends_at NULL =
--    until it is turned off) and a message shown to others. Being away by
--    itself changes nothing about routing; the person's delegations do.
-- 2. task_delegations: "tasks that would come to the delegator go to the
--    delegate". applies 'out_of_office' (active while the delegator is out
--    of office) or 'window' (starts_at .. ends_at; ends_at NULL =
--    permanent). conditions use the queue-rule grammar
--    (lib/tasks/queue-rules.ts QUEUE_FIELD_SPECS); [] = every task. Rules
--    with conditions are tried first (by position), then the "all" rules:
--    first match wins. mode 'reassign' only for now ('share' is reserved for
--    a later phase). activated_at / ended_at: the job's bookkeeping.
--    disabled_reason / disabled_at: switched off automatically because the
--    delegate was deactivated or removed from the workspace.
-- 3. task_delegation_log: which task moved from whom to whom because of
--    which delegation (status active → returned / kept / closed), and
--    whether the move added the read-only task_viewers invite for the
--    original assignee (removed again when the task returns).
-- 4. RLS: members read their workspace's out_of_office rows (assignee
--    pickers show "away"); a person reads the delegations and log rows they
--    are part of. No client writes: the services write with the service role
--    after their own check (self / manager chain / tasks.manage_delegations).
-- 5. Permission tasks.manage_delegations ("Manage others' delegations and
--    out of office"): seed_tenant_roles gives it to Owner and Admin
--    (re-created from 20270121150000_tag_styles.sql, only adding); existing
--    Owner / Admin system roles get it.
--
-- Additive and idempotent: three new tables, their indexes, triggers and
-- policies, a function re-created with one more permission, and an append to
-- two system roles' permissions. Nothing existing is altered or dropped.
-- The app works without it: routing is a no-op and the out-of-office page
-- says the migration is pending.
-- ============================================================================

SET lock_timeout = '5s';

-- ── 1. out_of_office ────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.out_of_office (
  tenant_id  uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id    uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  enabled    boolean NOT NULL DEFAULT false,
  starts_at  timestamptz,
  ends_at    timestamptz,
  message    text CHECK (message IS NULL OR char_length(message) <= 500),
  set_by     uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, user_id),
  CONSTRAINT out_of_office_window CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at)
);
COMMENT ON TABLE public.out_of_office IS 'Out of office per person per workspace (F4): enabled, optional window, message shown to others. Written only by lib/services/delegations.ts with the service role.';

CREATE INDEX IF NOT EXISTS idx_out_of_office_enabled
  ON public.out_of_office (tenant_id) WHERE enabled;

DROP TRIGGER IF EXISTS trg_out_of_office_updated_at ON public.out_of_office;
CREATE TRIGGER trg_out_of_office_updated_at BEFORE UPDATE ON public.out_of_office
  FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

-- ── 2. task_delegations ─────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.task_delegations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  delegator_id     uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  delegate_id      uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  mode             text NOT NULL DEFAULT 'reassign' CHECK (mode IN ('reassign', 'share')),
  applies          text NOT NULL DEFAULT 'out_of_office' CHECK (applies IN ('out_of_office', 'window')),
  starts_at        timestamptz,
  ends_at          timestamptz,
  match            text NOT NULL DEFAULT 'all' CHECK (match IN ('all', 'any')),
  conditions       jsonb NOT NULL DEFAULT '[]'::jsonb,
  position         integer NOT NULL DEFAULT 0,
  include_existing boolean NOT NULL DEFAULT true,
  return_on_end    boolean NOT NULL DEFAULT true,
  source           text NOT NULL DEFAULT 'self' CHECK (source IN ('self', 'manager', 'admin')),
  note             text CHECK (note IS NULL OR char_length(note) <= 1000),
  enabled          boolean NOT NULL DEFAULT true,
  disabled_reason  text CHECK (disabled_reason IS NULL OR char_length(disabled_reason) <= 500),
  disabled_at      timestamptz,
  activated_at     timestamptz,
  ended_at         timestamptz,
  created_by       uuid REFERENCES public.users(id) ON DELETE SET NULL,
  updated_by       uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT task_delegations_not_self CHECK (delegator_id <> delegate_id),
  CONSTRAINT task_delegations_window CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at),
  CONSTRAINT task_delegations_conditions_array CHECK (jsonb_typeof(conditions) = 'array'),
  CONSTRAINT task_delegations_conditions_size CHECK (pg_column_size(conditions) <= 32768)
);
COMMENT ON TABLE public.task_delegations IS 'Task delegations and routing rules (F4): tasks that would come to delegator_id go to delegate_id while out of office or in a window; conditions use the queue-rule grammar. Written only by lib/services/delegations.ts and lib/jobs/delegations.ts with the service role.';

-- Switched off automatically (the delegate was deactivated / removed): why, and when.
ALTER TABLE public.task_delegations ADD COLUMN IF NOT EXISTS disabled_reason text CHECK (disabled_reason IS NULL OR char_length(disabled_reason) <= 500);
ALTER TABLE public.task_delegations ADD COLUMN IF NOT EXISTS disabled_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_task_delegations_delegator
  ON public.task_delegations (tenant_id, delegator_id, position) WHERE enabled;
CREATE INDEX IF NOT EXISTS idx_task_delegations_delegate
  ON public.task_delegations (tenant_id, delegate_id);
CREATE INDEX IF NOT EXISTS idx_task_delegations_sweep
  ON public.task_delegations (tenant_id, id) WHERE enabled OR activated_at IS NOT NULL;

DROP TRIGGER IF EXISTS trg_task_delegations_updated_at ON public.task_delegations;
CREATE TRIGGER trg_task_delegations_updated_at BEFORE UPDATE ON public.task_delegations
  FOR EACH ROW EXECUTE FUNCTION public.fn_set_updated_at();

-- ── 3. task_delegation_log ──────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.task_delegation_log (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  task_id       uuid NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  delegation_id uuid REFERENCES public.task_delegations(id) ON DELETE SET NULL,
  from_user     uuid NOT NULL,
  to_user       uuid NOT NULL,
  chain         jsonb NOT NULL DEFAULT '[]'::jsonb,
  kind          text NOT NULL DEFAULT 'routed' CHECK (kind IN ('routed', 'moved')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'returned', 'kept', 'closed')),
  viewer_added  boolean NOT NULL DEFAULT false,
  actor_id      uuid REFERENCES public.users(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  settled_at    timestamptz,
  CONSTRAINT task_delegation_log_chain_array CHECK (jsonb_typeof(chain) = 'array')
);
COMMENT ON TABLE public.task_delegation_log IS 'Which task moved from whom to whom because of which delegation (F4); active rows are returned when the delegation ends. Written only with the service role.';

CREATE INDEX IF NOT EXISTS idx_task_delegation_log_task
  ON public.task_delegation_log (task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_task_delegation_log_active_delegation
  ON public.task_delegation_log (delegation_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_task_delegation_log_active_orphans
  ON public.task_delegation_log (tenant_id, created_at) WHERE status = 'active' AND delegation_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_task_delegation_log_people
  ON public.task_delegation_log (tenant_id, from_user, created_at DESC);

-- ── 4. RLS ──────────────────────────────────────────────────────────────────

ALTER TABLE public.out_of_office ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_delegations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.task_delegation_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS out_of_office_select ON public.out_of_office;
CREATE POLICY out_of_office_select ON public.out_of_office FOR SELECT TO authenticated
  USING (tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[]));

DROP POLICY IF EXISTS task_delegations_select ON public.task_delegations;
CREATE POLICY task_delegations_select ON public.task_delegations FOR SELECT TO authenticated
  USING (tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[])
    AND (delegator_id = (SELECT auth.uid()) OR delegate_id = (SELECT auth.uid())));

DROP POLICY IF EXISTS task_delegation_log_select ON public.task_delegation_log;
CREATE POLICY task_delegation_log_select ON public.task_delegation_log FOR SELECT TO authenticated
  USING (tenant_id = ANY ((SELECT public.rls_visible_tenant_ids())::uuid[])
    AND (from_user = (SELECT auth.uid()) OR to_user = (SELECT auth.uid())));

REVOKE ALL ON public.out_of_office FROM anon, authenticated;
REVOKE ALL ON public.task_delegations FROM anon, authenticated;
REVOKE ALL ON public.task_delegation_log FROM anon, authenticated;
GRANT SELECT ON public.out_of_office TO authenticated;
GRANT SELECT ON public.task_delegations TO authenticated;
GRANT SELECT ON public.task_delegation_log TO authenticated;
GRANT ALL ON public.out_of_office TO service_role;
GRANT ALL ON public.task_delegations TO service_role;
GRANT ALL ON public.task_delegation_log TO service_role;

-- ── 5. Permission tasks.manage_delegations ──────────────────────────────────

CREATE OR REPLACE FUNCTION public.seed_tenant_roles(p_tenant_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare
  v_all text[] := array[
    'tasks.create', 'tasks.view_own', 'tasks.view_all', 'tasks.assign',
    'tasks.complete', 'tasks.redirect', 'tasks.escalate', 'tasks.delete',
    'tasks.manage_queue', 'workflows.view', 'workflows.create',
    'workflows.edit', 'workflows.activate', 'workflows.delete',
    'workflows.view_runs', 'workflows.view_queue', 'workflows.manage_runs', 'forms.view', 'forms.edit',
    'forms.delete', 'forms.submit', 'forms.wizard', 'agents.view', 'agents.create', 'agents.edit',
    'agents.test', 'agents.delete', 'integrations.view',
    'integrations.create', 'integrations.edit', 'integrations.test',
    'integrations.delete', 'integrations.manage_references',
    'extensibility.view', 'extensibility.create', 'extensibility.edit',
    'extensibility.delete', 'data.view', 'data.create', 'data.edit_schema',
    'data.manage_rows', 'data.delete', 'reports.view', 'reports.create',
    'reports.edit_own', 'reports.share', 'reports.delete',
    'apps.view', 'apps.manage', 'tags.manage',
    'team.view_members', 'team.invite', 'team.remove', 'team.change_roles',
    'org.view', 'org.manage', 'projects.view', 'projects.manage',
    'settings.view', 'settings.edit', 'settings.manage_api_keys',
    'settings.manage_webhooks', 'sync.view', 'sync.manage', 'sync.deploy',
    'observability.view', 'packages.view', 'packages.manage', 'packages.install',
    'assistants.manage'
  ];
  -- Completing anyone's workflow task on their behalf, and managing anyone's
  -- delegations and out of office: Owner and Admin.
  v_owner text[] := v_all || array['tasks.complete_any', 'tasks.manage_delegations'];
  -- ALL minus settings.manage_*, settings.edit, team.change_roles, team.remove,
  -- org.manage, observability.view, assistants.manage
  v_manager text[] := array[
    'tasks.create', 'tasks.view_own', 'tasks.view_all', 'tasks.assign',
    'tasks.complete', 'tasks.redirect', 'tasks.escalate', 'tasks.delete',
    'tasks.manage_queue', 'workflows.view', 'workflows.create',
    'workflows.edit', 'workflows.activate', 'workflows.delete',
    'workflows.view_runs', 'workflows.view_queue', 'workflows.manage_runs', 'forms.view', 'forms.edit',
    'forms.delete', 'forms.submit', 'forms.wizard', 'agents.view', 'agents.create', 'agents.edit',
    'agents.test', 'agents.delete', 'integrations.view',
    'integrations.create', 'integrations.edit', 'integrations.test',
    'integrations.delete', 'integrations.manage_references',
    'extensibility.view', 'extensibility.create', 'extensibility.edit',
    'extensibility.delete', 'data.view', 'data.create', 'data.edit_schema',
    'data.manage_rows', 'data.delete', 'reports.view', 'reports.create',
    'reports.edit_own', 'reports.share', 'reports.delete',
    'apps.view', 'apps.manage', 'tags.manage',
    'team.view_members', 'team.invite', 'org.view', 'projects.view',
    'projects.manage', 'settings.view', 'sync.view',
    'sync.manage', 'sync.deploy', 'packages.view', 'packages.manage',
    'packages.install'
  ];
  -- Read-only consumer: own tasks, forms they are given, data, reports, apps shared with them, people.
  v_viewer text[] := array[
    'tasks.view_own', 'tasks.complete', 'forms.submit', 'data.view',
    'reports.view', 'apps.view', 'team.view_members', 'org.view', 'projects.view'
  ];
  v_member text[] := v_viewer || array[
    'tasks.create', 'tasks.assign', 'data.manage_rows', 'reports.create',
    'reports.edit_own', 'workflows.view_queue', 'forms.wizard'
  ];
begin
  insert into roles (tenant_id, name, slug, description, permissions, is_system, base_role) values
    (p_tenant_id, 'Owner',   'owner',   'Full access to everything, including billing and API keys', v_owner,   true, 'owner'),
    (p_tenant_id, 'Admin',   'admin',   'Full administrative access',                                v_owner,   true, 'admin'),
    (p_tenant_id, 'Manager', 'manager', 'Builds and manages work; no org administration',            v_manager, true, 'manager'),
    (p_tenant_id, 'Member',  'member',  'Works tasks, data, and reports',                            v_member,  true, 'member'),
    (p_tenant_id, 'Viewer',  'viewer',  'Read-only access',                                          v_viewer,  true, 'viewer');
end;
$$;

UPDATE public.roles
   SET permissions = permissions || ARRAY['tasks.manage_delegations']
 WHERE is_system AND slug IN ('owner', 'admin')
   AND NOT ('tasks.manage_delegations' = ANY (permissions));
