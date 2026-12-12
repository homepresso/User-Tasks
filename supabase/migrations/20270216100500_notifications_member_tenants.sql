-- Pen test 2026-12-09 round 2: a person's notifications are readable (and
-- markable as read) only for workspaces they are still an active member of.
--
-- notifications_select / notifications_update only checked user_id, so after
-- a membership was deactivated or a workspace suspended, the person kept
-- reading that workspace's notifications (task titles, messages) — the delete
-- policy already had the tenant predicate. Every notification carries a
-- tenant_id (NOT NULL). The predicate is the membership set
-- (rls_member_tenant_ids() = get_user_tenant_ids(): every active, non-suspended
-- workspace), not the current workspace, so the bell still shows every
-- workspace's notifications together. Policy-replacing only: no data changes.

DROP POLICY IF EXISTS notifications_select ON public.notifications;
CREATE POLICY notifications_select ON public.notifications FOR SELECT
  USING (
    user_id = (SELECT auth.uid())
    AND tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[])
  );

DROP POLICY IF EXISTS notifications_update ON public.notifications;
CREATE POLICY notifications_update ON public.notifications FOR UPDATE
  USING (
    user_id = (SELECT auth.uid())
    AND tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[])
  )
  WITH CHECK (
    user_id = (SELECT auth.uid())
    AND tenant_id = ANY ((SELECT public.rls_member_tenant_ids())::uuid[])
  );
