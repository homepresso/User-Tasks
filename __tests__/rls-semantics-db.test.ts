/**
 * RLS semantics snapshot: for a fixed fixture (two tenants, users in
 * different membership / current-tenant states, anon), records which fixture
 * rows each caller can SELECT, INSERT, UPDATE (in place and moved to the other
 * tenant) and DELETE on every RLS-enabled table in `public`, and compares the
 * result with __snapshots__/rls-semantics.json.
 *
 * The snapshot was recorded before 20261027000000_rls_initplan.sql and must
 * stay identical after it (policy rewrites are performance-only). The only
 * changes that migration made to the file are its two intended fixes:
 * workflow_logs INSERT is no longer open to every caller (anon included), and
 * user_memberships reads no longer fail with 42P17 (self-referencing policy).
 * 20261028000000_perf_api_reports.sql changed one more entry, on purpose:
 * tag_definitions INSERT of a tenant-less (global) row is denied for anon and
 * for callers without a tenant.
 * 20261031000000_tenant_settings_lockdown.sql changed two more, on purpose:
 * tenants UPDATE is no longer open to members (the tenant_update policy is
 * gone — workspace settings are written server-side behind settings.edit, so
 * every caller's update matches 0 rows), and users "move" (a user setting
 * their own tenant_id to another workspace) now fails with 42501 (trigger
 * trg_users_guard_tenant_columns; current_tenant_id gets the same guard).
 * 20270201090000_security_role_bound_writes.sql changed deletion_queue, on
 * purpose: UPDATE / DELETE are no longer granted to end users (every signed-in
 * caller now gets 42501 instead of matching 0 rows); INSERT is checked per
 * target type (the fixture's callers hold no roles: still 42501).
 * 20270202100000_security_rest_write_parity.sql changed api_keys and
 * directory_links, on purpose: INSERT / UPDATE / DELETE are no longer granted
 * to end users (the app writes them with the service role), so every
 * signed-in caller's UPDATE / "move" / DELETE now gets 42501 instead of
 * matching 0 rows (INSERT was already 42501). tenant_connectors rows of the
 * fixture are ordinary connectors: unchanged.
 * 20270203100000_security_task_child_writes.sql changed effort_records, on
 * purpose: INSERT now needs user_id = the caller, tasks.complete and a task
 * the caller can see (as the app's effort service does); the fixture's
 * callers hold no roles, so every INSERT that was ok:1 now gets 42501.
 * task_responses (end-user writes already revoked): unchanged.
 * 20261101000000_workspace_themes.sql added workspace_themes (members read
 * their workspace's row; no end-user writes — INSERT/UPDATE/DELETE are not
 * granted, so every caller gets 42501). Its tenant-insert trigger seeds a row
 * per tenant; the fixture replaces those with its own rows.
 * 20261103200000_notification_and_queue_delete.sql added notifications
 * DELETE: a user can delete their own notifications in member workspaces
 * (each caller's delete results now match their update results).
 * 20261114000000_user_jobs.sql added user_jobs (own jobs, or every job of a
 * workspace where the caller has settings.edit; SELECT only).
 * 20261115000000_forms.sql added forms, form_versions and form_themes
 * (members read their current workspace's rows; no end-user writes —
 * INSERT/UPDATE/DELETE are not granted, so every caller gets 42501).
 *
 * 20261116000000_form_submissions.sql added form_submissions (a caller reads
 * the rows they submitted in their current workspace, or all of them with
 * forms.edit; no end-user writes — every caller gets 42501).
 *
 * 20261120000000_form_files.sql added form_files (form attachments): no
 * client grants at all — every caller gets 42501 for every statement.
 *
 * 20261126000000_media_jobs.sql added media_jobs (background media steps):
 * no client grants at all — every caller gets 42501 for every statement.
 *
 * 20261216000000_custom_reference_writes.sql added custom_reference_writes
 * (idempotency ledger of custom reference writes): no client grants at all.
 *
 * 20261221000000_theme_defaults_refresh.sql added workspace_theme_refresh_backup
 * (previous themes of rows the migration rewrote, for rollback): no client
 * grants at all — every caller gets 42501 for every statement.
 *
 * 20261206000000_esign.sql added esign_envelopes, esign_waits and
 * esign_events (e-signature connectors): no client grants at all — every
 * caller gets 42501 for every statement.
 *
 * 20261117000000_community_gallery.sql added the community gallery tables:
 * community_packages / community_package_versions (everyone, anon included,
 * reads listed rows only), gallery_submissions (a user reads their own) and
 * gallery_abuse_reports (nobody); no end-user writes — every caller gets 42501.
 *
 * 20261122000000_agents_product.sql revoked end-user writes on agents,
 * agent_runs and agent_queue (every caller now gets 42501 for INSERT /
 * UPDATE / DELETE there; SELECT is unchanged) and added agent_versions,
 * agent_eval_cases and agent_eval_runs (members read their workspace's rows;
 * no end-user writes).
 *
 * 20261124000000_agents_decisions.sql restricted agent run records:
 * agent_runs, agent_eval_runs and agent_queue SELECT now need agents.view in
 * the row's workspace, or being the run's actor / initiator (agent_runs) or
 * the row's creator (eval runs, queue jobs). The fixture's callers have no
 * agents.view and own none of those rows, so they no longer see them. It
 * also added agent_cost_settings (members read their workspace's row; no
 * end-user writes — every caller gets 42501).
 *
 * 20261201000000_form_controls.sql added form_controls and
 * form_control_versions (members read their current workspace's rows; no
 * end-user writes — INSERT/UPDATE/DELETE are not granted, so every caller
 * gets 42501).
 *
 * 20261203000000_custom_actions.sql made custom_workflow_activities
 * read-only for end users (members read their workspace's rows; writes go
 * through the service with its permission checks) and added
 * custom_workflow_activity_versions (same) and
 * custom_workflow_activity_secrets (no end-user access at all).
 *
 * 20261205000000_form_table_change_runs.sql added form_table_change_runs
 * (Data table "for each changed row" runs: a caller reads their own runs in
 * their current workspace, or all of them with forms.edit; no end-user
 * writes — every caller gets 42501).
 *
 * 20261217000000_home_dashboard.sql added run_followers and form_favorites
 * (Home): a caller reads and deletes their own rows in their member
 * workspaces; INSERT needs the run to be visible to them
 * (can_view_run_progress) / the form to be one they can open (forms.submit);
 * no UPDATE grant. tenant_id always follows the run / form (trigger), so a
 * "move" keeps the row in its tenant.
 *
 * 20261219000000_anonymous_forms.sql added form_anonymous_access (a form's
 * public link token and anonymous options): no client grants at all — every
 * caller gets 42501 for every statement; the token is never readable through
 * PostgREST. form_submissions and form_files only gained columns.
 *
 * 20261223000000_workspace_subdomains.sql added tenant_subdomain_history
 * (retired workspace addresses) and form_system_name_history (earlier form
 * system names): no client grants at all — every caller gets 42501 for
 * every statement; the server resolves redirects with the service role.
 * tenants.subdomain and forms.system_name are columns read through the
 * existing policies.
 *
 * 20261218000000_nav_counts_form_drafts.sql added form_drafts (Save draft on
 * a form): a caller reads, updates and deletes their own rows in their
 * member workspaces; INSERT / UPDATE need a form they can open (forms.submit).
 * tenant_id follows the form (trigger), so a "move" keeps the row in its tenant.
 *
 * 20261222000000_task_attachments.sql added task_attachments (files on a
 * task): members who can see the task read its ready rows, and uploaders their
 * own (the fixture task has no assignee, so each owner sees only the row they
 * uploaded); INSERT needs work access on the open task (tasks.complete — the
 * fixture's callers have no roles, so every insert is 42501); UPDATE is a soft
 * delete only (deleted_at / deleted_by; the uploader or tasks.delete), every
 * other column and DELETE are not granted. task_attachment_purges (objects to
 * delete from storage): no client grants at all.
 *
 * 20261224000000_org_structure.sql added org_units, org_unit_members,
 * projects, project_members and project_teams: members read their current
 * workspace's rows (all member workspaces in the unified view); INSERT /
 * UPDATE / DELETE need org.manage (org units) or projects.manage (projects)
 * in the row's workspace — the fixture's callers have no roles, so every
 * write is refused (42501) or matches no rows. The member tables' tenant_id
 * follows the parent row (trigger), so a "move" keeps the row in its tenant.
 *
 * 20261226000000_task_followers.sql added task_followers (Task tracker →
 * Following): a caller reads and deletes their own rows in their member
 * workspaces; INSERT needs the task to be visible to them (task_view_access:
 * assignee, collaborator, team member, manager of an assignee, assigner,
 * tasks.view_all / tasks.manage_queue — the fixture task has no assignee or
 * assigner and the callers have no roles, so every insert is 42501); no
 * UPDATE grant. tenant_id always follows the task (trigger), so a "move"
 * keeps the row in its tenant.
 *
 * 20270115300000_task_reads.sql added task_reads (unread tasks): a caller
 * reads, updates and deletes their own rows in their member workspaces;
 * INSERT / UPDATE need the task to be visible to them (task_view_access —
 * the fixture task has no assignee, so inserts are 42501). tenant_id follows
 * the task (trigger).
 *
 * 20270105000000_task_viewers.sql added task_viewers (Invite, read only):
 * a caller reads the invites of tasks they can see in their visible
 * workspaces (task_view_access — the fixture task has no assignee or
 * assigner and the callers have no roles; the user-principal fixture row
 * names OWNER[k], so its owner sees it by being invited); no end-user writes
 * — INSERT / UPDATE / DELETE are not granted, so every caller gets 42501.
 * tenant_id always follows the task (trigger), so a "move" keeps the row in
 * its tenant.
 *
 * 20261230000000_ai_assistants.sql added assistant_settings (one row per
 * workspace; SELECT only with assistants.manage in the current workspace, and
 * the encrypted key column is not granted to authenticated at all, so a
 * `select *` is refused) and assistant_usage (own rows, or assistants.manage);
 * neither has client write grants.
 *
 * 20270110000000_form_design_drafts.sql added form_design_drafts (a form's
 * unpublished designer draft) and form_design_draft_reviewers (who may
 * preview it): RLS on with no client grants at all — the service role reads
 * and writes them after its own checks — so every caller gets 42501 for
 * every statement.
 *
 * 20270112000000_extension_framework.sql added instance_extensions,
 * extension_trigger_dedupe and extension_event_cursors (no client grants at
 * all — every caller gets 42501 for every statement) and tenant_extensions
 * (members read their current workspace's rows — get_current_tenant_id(), so
 * the unified view sees the home workspace — through a column grant that
 * leaves out the encrypted secrets column; anon has no grant; no end-user
 * writes, every caller gets 42501).
 *
 * 20270112000100_licensing.sql added tenant_entitlements (same as
 * tenant_extensions: members read their current workspace's rows; no
 * end-user writes) and licence_events (instance licence audit trail: no
 * client grants at all — every caller gets 42501 for every statement).
 *
 * 20270113100000_directory_sources.sql added directory_sources and
 * directory_entries (extension directory sources and the people they list,
 * pending entries included): no client grants at all — every caller gets
 * 42501 for every statement. teams only gained columns.
 *
 * 20270114000000_workflow_run_facts.sql added workflow_run_facts (the shared
 * blackboard of a run's agents): members read the rows of every workspace
 * they are an active member of (rls_member_tenant_ids — the same rows as
 * workflow_runs); anon has no grant; no end-user writes, every caller gets
 * 42501.
 *
 * 20270114200000_onprem_gateways.sql added gateways, gateway_keys,
 * gateway_jobs, gateway_job_parts, gateway_nonces and gateway_events
 * (on-premises gateways): no client grants at all — every caller gets 42501
 * for every statement.
 *
 * 20270116120000_team_requests.sql added team_requests and
 * team_request_events (requests to the UserTasks team and their triage
 * history; instance level): no client grants at all — every caller gets
 * 42501 for every statement.
 *
 * 20270116100000_workflow_event_waits.sql added workflow_event_waits (event
 * waits of extension workflow steps): members read the rows of every
 * workspace they are an active member of (rls_member_tenant_ids — the same
 * rows as workflow_runs / workflow_run_facts); INSERT / UPDATE / DELETE are
 * revoked, so every caller gets 42501. Unlike workflow_run_facts, SELECT is
 * not revoked from anon (the migration revokes only the writes), so anon's
 * SELECT runs and sees no rows ([]) instead of 42501 — same for ghost.
 *
 * 20270117090000_licence_trials.sql added licence_trials (issued trial
 * licences) and 20270118090000_edition_pull_log.sql added edition_pull_log
 * (edition image pull access log): instance level, no client grants at all —
 * every caller gets 42501 for every statement.
 *
 * 20270125100000_run_checkpoints.sql added workflow_step_effects (side
 * effects already performed, by idempotency key) and workflow_run_event_relay
 * (events of queued designer test runs): service role only, no client
 * grants at all — every caller gets 42501 for every statement.
 *
 * 20270114400000_provision_auth_user_in_workspace.sql added a function only
 * (provision_auth_user_in, executable by the service role only): no table
 * entry changed.
 *
 * Runs only against a LOCAL Supabase stack — set EVENT_STREAM_DB_URL, e.g.
 *   EVENT_STREAM_DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres npx vitest run __tests__/rls-semantics-db.test.ts
 * Record mode: add a SPECS entry for a new table, then run the same command
 * with `-u` (vitest's snapshot update, it rewrites the JSON file), and review
 * `git diff __tests__/__snapshots__/rls-semantics.json` — a new table should
 * only add lines; any change to an existing table is a semantics change that
 * needs a note above. Both a Supabase stack and a standalone PostgreSQL
 * migrated with `usertasks-admin db migrate` must give the same file (the
 * instance-migration release gate runs it on both).
 * 20270120090000_apps.sql added apps, app_pages, app_audience and
 * app_editors (the app builder): SELECT where public.app_access(app) allows
 * it — the caller holds apps.manage, is a named editor, or holds apps.view
 * and the audience names them (by user, team or role) — and, for the
 * audience and editor lists, only with edit access. Each workspace's owner
 * (a / b) is its app's named editor, so they read all four tables of their
 * own workspace and nothing of the other; callers in the unified view or
 * another current workspace read nothing. No end-user writes (SELECT is the
 * only grant): every INSERT / UPDATE / DELETE gets 42501.
 * 20270123090000_app_drafts.sql added app_versions (published app
 * snapshots): SELECT for the app's editors (every version) and its audience
 * (the published version only); no end-user writes — every INSERT / UPDATE /
 * DELETE gets 42501. It also limits apps and app_pages (the working draft)
 * to the app's editors; the fixture's readers of those rows are the owners,
 * who are the apps' named editors, so their existing entries are unchanged.
 * 20270121150000_tag_styles.sql added tag_styles (the workspace tag
 * registry): SELECT for the current workspace or every member workspace in
 * the unified view (rls_visible_tenant_ids); INSERT / UPDATE / DELETE need
 * tags.manage in the current workspace (rls_perm_tenant_ids) — the
 * fixture's callers hold no roles, so every write is refused. No existing
 * table entry changed.
 * 20270123100000_report_rollups.sql added report_rollup_runs / _nodes
 * (SELECT with workflows.view_runs in the row's workspace), _submissions
 * (forms.edit), _tasks (tasks.view_all, or rows assigned to the caller or
 * queued for one of their teams) — the fixture's callers hold no roles and
 * the fixture rows name no one, so every SELECT sees nothing — and
 * report_rollup_state / _dirty (service role only: 42501). No end-user
 * writes (42501). Its triggers on workflow_runs, tasks and form_submissions
 * only write the rollup tables: no existing table entry changed.
 * 20270128090000_data_table_change_audit.sql added custom_table_row_changes
 * (field-change history of data table rows): SELECT for authenticated where
 * the row's workspace is visible (rls_visible_tenant_ids) AND the caller can
 * read the changed row itself (custom_table_rows' own RLS, through the
 * policy's EXISTS) — so it follows custom_table_rows' entry; anon has no
 * grant (42501); only the SECURITY DEFINER trigger writes, so every
 * INSERT / UPDATE / DELETE gets 42501.
 * 20270129090000_instance_admin.sql added instance_admin_audit (the
 * instance administrators' action trail): no client grants at all — every
 * caller gets 42501 for every statement. No existing table entry changed.
 * 20270203140000_task_rules.sql added task_rule_voters and task_rule_state
 * (task rules: who takes part, the open stage, the decision): no client
 * grants — every caller gets 42501 for every statement. No existing table
 * entry changed (its trigger on user_memberships only writes task_rule_state).
 * 20270205110000_instance_limits.sql added tenant_limit_overrides (instance
 * admins' per-workspace limit overrides): no client grants — every caller
 * gets 42501 for every statement. No existing table entry changed.
 * 20270205130000_agent_trial.sql added agent_trial_credits,
 * agent_trial_reservations and agent_trial_usage (the agent trial credit,
 * in-flight reservations and per-call ledger): no client grants — every
 * caller gets 42501 for every statement. No existing table entry changed.
 *
 * 20270130090000_audit_actor_integrity.sql revoked UPDATE, DELETE and
 * TRUNCATE on object_audit_log, permission_audit_log and lifecycle_events
 * from anon and authenticated: their update / move / delete went from ok:0
 * (no policy, 0 rows) to 42501. Inserts are unchanged (a trigger sets
 * actor_id to the caller).
 * 20270130121500_security_membership_and_definer_fixes.sql changed function
 * bodies and EXECUTE grants only (an inactive membership no longer counts
 * for the home / current workspace — no fixture caller is in that state):
 * no table entry changed.
 * 20270130140000_task_tables_service_writes.sql revoked end-user INSERT /
 * UPDATE / DELETE on tasks, task_assignees, task_dependencies, task_reminders
 * and task_escalations (the server writes them with the service role after
 * its checks), and INSERT on notifications (owners keep UPDATE / DELETE of
 * their own rows): every such statement is now 42501 for every caller,
 * where it was ok:1 (members in their workspace) or ok:0 (no visible rows).
 * SELECT entries are unchanged.
 * 20270130150000_app_tags_audience.sql replaced functions only
 * (app_audience_tagged, tag_usage, tag_objects): no table entry changed.
 * 20270202110000_task_read_scope.sql made task reads follow the task
 * visibility rule (lib/task-authz.ts TASK VISIBILITY) instead of the
 * workspace: only SELECT entries changed, and only by losing rows. tasks:
 * the fixture tasks have no assignee, assigner, team or workflow and the
 * callers hold no roles, so the only task anyone still sees is the 'row'
 * task its workspace owner (a / b) is invited to view (task_viewers
 * fixture) — 'dep' goes for them, and both go for every other caller.
 * task_assignees, task_dependencies, lifecycle_events, task_escalations,
 * task_reminders and task_responses read through their task, so the same
 * callers lose those rows (a / b keep theirs: their invited task, or for
 * effort_records their own record, user_id = OWNER). The new SELECT
 * policies are TO authenticated: anon keeps [] (no policy, no rows). Writes
 * are unchanged (the old FOR ALL policies of task_dependencies,
 * task_escalations, task_reminders and task_responses were split per
 * command with the same expressions).
 * 20270207100000_saved_workspace_themes.sql added saved_workspace_themes
 * (the workspace's saved theme library): members read their current
 * workspace's rows like form_themes; no end-user writes — INSERT / UPDATE /
 * DELETE are not granted, so every caller gets 42501. Only new lines.
 * 20270208100000_out_of_office_delegations.sql added out_of_office (members
 * read their workspace's rows), task_delegations and task_delegation_log
 * (only the people involved read them); no end-user writes. Only new lines.
 * 20270209120000_app_favorites.sql added app_favorites (favourite apps per
 * person: a person reads their own rows in the workspaces they see; no
 * end-user writes — INSERT / UPDATE / DELETE are not granted, so every caller
 * gets 42501). Only new lines.
 * 20270212100000_report_favorites.sql added report_favorites (favourite
 * reports per person, same rules as app_favorites: a person reads their own
 * rows in the workspaces they see; no end-user writes — every caller gets
 * 42501). Only new lines.
 * Pen test 2026-12-09 fixes (F-2, F-8, F-9, SURF-AP-2) changed these, on
 * purpose, and added two callers:
 *  - a_deactivated (home and current workspace A, membership inactive) and
 *    a_suspended (user a while workspace A has deleted_at set): new callers,
 *    only new lines; neither sees any workspace's rows (only their own user /
 *    membership / notification / job rows and the public gallery).
 *  - 20270216100000_rls_member_tenant_resolution.sql: agents, agent_versions,
 *    agent_eval_cases, agent_cost_settings and tenant_connectors SELECT use
 *    rls_member_tenant_ids() (every active membership of a live workspace,
 *    like workflows), so ab_cur_a and ab_unified now also see B's rows; anon's
 *    tenant_connectors SELECT is 42501 (no grant; credentials column not
 *    granted to authenticated either).
 *  - 20270216100100_audit_log_writes_service_only.sql: INSERT / UPDATE /
 *    DELETE on object_audit_log, permission_audit_log, lifecycle_events,
 *    workflow_logs and integration_call_logs are 42501 for every caller.
 *  - 20270216100200_data_tables_read_needs_data_view.sql: custom_table_rows
 *    SELECT needs a data permission (the fixture's callers hold none: [];
 *    anon 42501), and custom_table_row_changes follows rows. custom_tables
 *    (table definitions) is unchanged.
 *  - Round 2, 20270216100500_notifications_member_tenants.sql:
 *    notifications SELECT / UPDATE also need the row's workspace to be an
 *    active membership (rls_member_tenant_ids()), so a_suspended no longer
 *    reads or updates A's notification, and moving a notification into a
 *    workspace the caller is not a member of (a / b "move") is 42501.
 * End users are simulated the way PostgREST does it: SET ROLE + request.jwt.claims.
 * Everything runs in one transaction that is rolled back.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from 'pg'

const DB_URL = process.env.EVENT_STREAM_DB_URL

type K = 'A' | 'B'
type Values = Record<string, unknown>

/** Deterministic uuid per fixture key. */
function uid(key: string): string {
  const h = createHash('md5').update(`rls-semantics:${key}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

const TENANT: Record<K | 'C', string> = { A: uid('tenant:A'), B: uid('tenant:B'), C: uid('tenant:C') }
const OTHER: Record<K, K> = { A: 'B', B: 'A' }

/**
 * Users: home tenant (users.tenant_id), current tenant (NULL = the "All
 * organizations" unified view) and memberships (active unless marked).
 */
const USERS = {
  a: { home: 'A', current: 'A', member: { A: true } },
  b: { home: 'B', current: 'B', member: { B: true } },
  ab_cur_a: { home: 'A', current: 'A', member: { A: true, B: true } },
  ab_cur_b: { home: 'A', current: 'B', member: { A: true, B: true } },
  ab_unified: { home: 'A', current: null, member: { A: true, B: true } },
  b_inactive: { home: 'A', current: 'A', member: { A: true, B: false } },
  // Deactivated in their home and current workspace (pen test 2026-12-09 F-2).
  a_deactivated: { home: 'A', current: 'A', member: { A: false } },
} as const satisfies Record<string, { home: K; current: K | null; member: Partial<Record<K, boolean>> }>
type UserKey = keyof typeof USERS
const U = Object.fromEntries(Object.keys(USERS).map((k) => [k, uid(`user:${k}`)])) as Record<UserKey, string>
/** Auth user whose public.users row (and memberships) are gone. */
const GHOST = uid('user:ghost')
/** Auth users without a public.users row, used as INSERT targets for `users`. */
const SPARE: Record<K, string> = { A: uid('user:spare:A'), B: uid('user:spare:B') }
const OWNER: Record<K, string> = { A: U.a, B: U.b }

const CALLERS: Array<{ name: string; role: 'anon' | 'authenticated'; sub?: string; suspend?: K }> = [
  { name: 'anon', role: 'anon' },
  { name: 'ghost', role: 'authenticated', sub: GHOST },
  ...(Object.keys(USERS) as UserKey[]).map((k) => ({ name: k, role: 'authenticated' as const, sub: U[k] })),
  // User a while workspace A is suspended (tenants.deleted_at set): sees nothing of A (pen test 2026-12-09 F-2 / F-8).
  { name: 'a_suspended', role: 'authenticated', sub: U.a, suspend: 'A' },
]

/** Fixture id of `table`'s row `v` in tenant `k`. */
const id = (table: string, k: K, v = 'row') => uid(`${table}:${k}:${v}`)
const future = '2099-01-01T00:00:00Z'

interface Spec {
  table: string
  /** Column values for variant `v` in tenant `k` (`id` is added for uuid-id tables). */
  make: (k: K, v: string) => Values
  /** Fixture variants per tenant (default ['row']). */
  variants?: string[]
  /** Variant used for the INSERT probe (default 'new'). */
  insertVariant?: string
  /** "Move to the other tenant" probe: SET clause for row `k` (default tenant_id). */
  move?: ((k: K) => Values) | null
  /** No-op UPDATE column (default tenant_id). */
  touch?: string
}

const SPECS: Spec[] = [
  { table: 'workspace_themes', variants: ['row'], insertVariant: 'row', make: (k) => ({ tenant_id: TENANT[k], theme: { base_preset: 'basecamp' } }) },
  { table: 'workflow_sources', make: (k, v) => ({ tenant_id: TENANT[k], engine_type: 'native', display_name: `src ${v}` }) },
  { table: 'teams', make: (k, v) => ({ tenant_id: TENANT[k], name: `team ${v}` }) },
  { table: 'tasks', variants: ['row', 'dep'], make: (k, v) => ({ tenant_id: TENANT[k], title: `task ${v}` }) },
  { table: 'workflows', make: (k, v) => ({ tenant_id: TENANT[k], name: `wf ${v}` }) },
  {
    table: 'workflow_versions',
    make: (k, v) => ({ workflow_id: id('workflows', k), tenant_id: TENANT[k], version_number: v === 'row' ? 1 : 2, trigger_type: 'manual' }),
  },
  { table: 'workflow_runs', make: (k) => ({ workflow_id: id('workflows', k), tenant_id: TENANT[k] }) },
  {
    table: 'workflow_logs',
    make: (k, v) => ({ workflow_id: id('workflows', k), run_id: id('workflow_runs', k), tenant_id: TENANT[k], message: `log ${v}` }),
  },
  // One-time run secrets (20270211100000): service role only — no end-user access at all.
  {
    table: 'workflow_run_secrets',
    make: (k, v) => ({ run_id: id('workflow_runs', k), tenant_id: TENANT[k], name: `secret_${v}`, ciphertext: 'enc:v1:rls-fixture', expires_at: new Date(Date.now() + 3_600_000).toISOString() }),
  },
  { table: 'workflow_queue', make: (k) => ({ workflow_id: id('workflows', k), tenant_id: TENANT[k], trigger_type: 'manual' }) },
  {
    table: 'workflow_webhooks',
    make: (k, v) => ({ workflow_id: id('workflows', k), tenant_id: TENANT[k], slug: `rls-${k}-${v}`, api_key_hash: `h-${k}-${v}`, api_key_prefix: 'p' }),
  },
  { table: 'integrations', make: (k, v) => ({ tenant_id: TENANT[k], name: `int ${v}`, type: 'http' }) },
  { table: 'integration_references', make: (k, v) => ({ integration_id: id('integrations', k), tenant_id: TENANT[k], name: `ref ${v}` }) },
  { table: 'integration_call_logs', make: (k) => ({ tenant_id: TENANT[k], integration_id: id('integrations', k) }) },
  { table: 'agents', make: (k, v) => ({ tenant_id: TENANT[k], name: `agent ${v}` }) },
  { table: 'agent_queue', make: (k, v) => ({ tenant_id: TENANT[k], agent_id: id('agents', k), input_message: `msg ${v}` }) },
  { table: 'agent_runs', make: (k) => ({ tenant_id: TENANT[k], agent_id: id('agents', k) }) },
  // Agent versions / evaluations (20261122000000): members SELECT, writes service role only.
  { table: 'agent_versions', make: (k, v) => ({ tenant_id: TENANT[k], agent_id: id('agents', k), version: v === 'row' ? 1 : 2, snapshot: {} }) },
  { table: 'agent_eval_cases', make: (k, v) => ({ tenant_id: TENANT[k], agent_id: id('agents', k), name: `case ${v}`, input_message: 'hi' }) },
  { table: 'agent_eval_runs', make: (k) => ({ tenant_id: TENANT[k], agent_id: id('agents', k) }) },
  { table: 'agent_cost_settings', variants: ['row'], insertVariant: 'row', make: (k) => ({ tenant_id: TENANT[k], budgets: {} }) },
  { table: 'retention_policies', make: (k, v) => ({ tenant_id: TENANT[k], name: `rp ${v}`, policy_mode: 'keep_forever' }) },
  { table: 'custom_tables', make: (k, v) => ({ tenant_id: TENANT[k], name: `table ${v}`, slug: `rls-${v}` }) },
  { table: 'custom_table_rows', make: (k) => ({ tenant_id: TENANT[k], table_id: id('custom_tables', k) }) },
  // Row-number counters (20270203110000): no policies; only the SECURITY DEFINER functions touch them.
  { table: 'custom_table_row_counters', variants: ['row'], insertVariant: 'row', make: (k) => ({ table_id: id('custom_tables', k), last_number: 1 }), move: null, touch: 'last_number' },
  { table: 'custom_workflow_activities', make: (k, v) => ({ tenant_id: TENANT[k], name: `act ${v}`, key: `rls-${v}`, source_code: 'x' }) },
  { table: 'custom_workflow_activity_versions', make: (k, v) => ({ tenant_id: TENANT[k], activity_id: id('custom_workflow_activities', k), version: v === 'row' ? '1.0.0' : '2.0.0', manifest: {}, source_code: 'x', sha256: 'a'.repeat(64), size_bytes: 1 }) },
  { table: 'custom_workflow_activity_secrets', make: (k, v) => ({ tenant_id: TENANT[k], activity_id: id('custom_workflow_activities', k), name: v === 'row' ? 'api_key' : 'other_key', value: 'enc:v1:x' }) },
  { table: 'dead_letter_events', make: (k) => ({ tenant_id: TENANT[k], event_type: 'x', payload: '{}', target_url: 'http://x' }) },
  { table: 'decision_tables', make: (k, v) => ({ tenant_id: TENANT[k], name: `dt ${v}` }) },
  { table: 'deletion_queue', make: (k) => ({ tenant_id: TENANT[k], target_type: 'workflow', target_id: id('workflows', k) }) },
  {
    table: 'directory_links',
    make: (k, v) => ({ tenant_id: TENANT[k], provider: 'entra', object_type: 'user', external_id: `ext-${v}`, local_id: OWNER[k] }),
  },
  { table: 'directory_sync_runs', make: (k) => ({ tenant_id: TENANT[k], provider: 'entra' }) },
  {
    table: 'effort_records',
    make: (k) => ({ tenant_id: TENANT[k], task_id: id('tasks', k), user_id: OWNER[k], record_type: 'actual', minutes: 5 }),
  },
  { table: 'email_templates', make: (k, v) => ({ tenant_id: TENANT[k], name: `tpl ${v}` }) },
  {
    table: 'event_stream',
    make: (k, v) => ({ tenant_id: TENANT[k], type: 'rls.test', category: 'system', message: `ev ${v}`, source_table: 'rls' }),
  },
  { table: 'event_stream_purge_marks', make: (k) => ({ tenant_id: TENANT[k] }), move: null },
  // Instance-wide (no tenant): service role only (20261104000000).
  { table: 'instance_settings', make: (k, v) => ({ key: `email.rls_${k.toLowerCase()}_${v}`, value: '"x"' }), move: null, touch: 'value' },
  // Provider switch log (20261107000000): service role only, like instance_settings.
  { table: 'instance_provider_switches', make: (k, v) => ({ area: 'email', to_provider: `rls_${k}_${v}` }), move: null, touch: 'error' },
  { table: 'github_deployments', make: (k) => ({ tenant_id: TENANT[k], source: '{}' }) },
  {
    table: 'github_sync_asset_map',
    make: (k, v) => ({ tenant_id: TENANT[k], asset_type: 'workflow', source_id: uid(`gsam-src:${k}:${v}`), local_id: uid(`gsam-local:${k}:${v}`) }),
  },
  { table: 'github_sync_queue', make: (k) => ({ tenant_id: TENANT[k], asset_type: 'workflow', asset_id: id('workflows', k), action: 'save' }) },
  { table: 'github_sync_templates', make: (k, v) => ({ tenant_id: TENANT[k], name: `gst ${v}` }) },
  { table: 'github_sync_runs', make: (k) => ({ tenant_id: TENANT[k] }) },
  { table: 'integration_objects', make: (k, v) => ({ tenant_id: TENANT[k], name: `obj ${v}` }) },
  {
    table: 'integration_object_sources',
    make: (k, v) => ({ object_id: id('integration_objects', k), source_type: 'table', table_id: id('custom_tables', k), alias: `al_${v}` }),
    move: (k) => ({ object_id: id('integration_objects', OTHER[k]) }),
    touch: 'object_id',
  },
  { table: 'invitations', make: (k, v) => ({ tenant_id: TENANT[k], email: `${v}@rls.test`, invited_by: OWNER[k] }) },
  { table: 'lifecycle_events', make: (k) => ({ tenant_id: TENANT[k], task_id: id('tasks', k), event_type: 'created' }) },
  { table: 'log_destinations', make: (k, v) => ({ tenant_id: TENANT[k], name: `dest ${v}`, type: 'webhook' }) },
  // Verified email domains (20270203090100): service role only — no anon / authenticated access.
  { table: 'workspace_domains', make: (k, v) => ({ tenant_id: TENANT[k], domain: `rls-${String(k).toLowerCase()}-${v.replace(/[^a-z0-9]/gi, '').toLowerCase()}.test`, verification_token: 'tok' }) },
  // Reusable task forms (20261115000000): members SELECT, writes service role only.
  { table: 'forms', make: (k, v) => ({ tenant_id: TENANT[k], name: `form ${v}` }) },
  { table: 'form_versions', make: (k, v) => ({ tenant_id: TENANT[k], form_id: id('forms', k), version: v === 'row' ? 1 : 2, name: `form ${v}` }) },
  { table: 'form_themes', make: (k, v) => ({ tenant_id: TENANT[k], name: `theme ${v}` }) },
  // Out of office and delegations (20270208100000): members read their workspace's out-of-office rows;
  // delegations and the delegation log only for the people involved; no end-user writes.
  { table: 'out_of_office', move: null, touch: 'enabled', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : (k === 'A' ? U.ab_cur_a : U.ab_cur_b), enabled: true, message: `away ${v}` }) },
  { table: 'task_delegations', make: (k, v) => ({ tenant_id: TENANT[k], delegator_id: OWNER[k], delegate_id: k === 'A' ? U.ab_cur_a : U.ab_cur_b, applies: 'window', note: `delegation ${v}` }) },
  { table: 'task_delegation_log', make: (k) => ({ tenant_id: TENANT[k], task_id: id('tasks', k), delegation_id: id('task_delegations', k), from_user: OWNER[k], to_user: k === 'A' ? U.ab_cur_a : U.ab_cur_b }) },
  { table: 'saved_workspace_themes', make: (k, v) => ({ tenant_id: TENANT[k], name: `saved theme ${v}`, theme: { meta: { name: `saved theme ${v}` } } }) },
  // Custom form controls (20261201000000): members SELECT their workspace's rows, writes service role only.
  { table: 'form_controls', make: (k, v) => ({ tenant_id: TENANT[k], tag: `rls-${v.replace(/[^a-z0-9]/g, '')}-control`, name: `control ${v}`, latest_version: '1.0.0' }) },
  { table: 'form_control_versions', make: (k, v) => ({ tenant_id: TENANT[k], control_id: id('form_controls', k), version: v === 'row' ? '1.0.0' : '2.0.0', manifest: {}, bundle: 'x', sha256: 'a'.repeat(64), size_bytes: 1 }) },
  // Form submissions (20261116000000): own rows, or every row with forms.edit; writes service role only.
  { table: 'form_submissions', variants: ['row', 'other'], make: (k, v) => ({ tenant_id: TENANT[k], form_id: id('forms', k), form_name: `form ${v}`, submitted_by: v === 'other' ? null : OWNER[k] }) },
  // Anonymous forms (20261219000000): the public link token and options — no client access at all.
  { table: 'form_anonymous_access', variants: ['row'], make: (k, v) => ({ form_id: id('forms', k), tenant_id: TENANT[k], token: `rls${k}${v}`.padEnd(43, 'x'), enabled: true }) },
  // Workspace addresses / friendly form links (20261223000000): retired subdomains and form system names — no client access at all.
  { table: 'tenant_subdomain_history', make: (k, v) => ({ subdomain: `rls-old-${k.toLowerCase()}-${v}`, tenant_id: TENANT[k] }) },
  { table: 'form_system_name_history', make: (k, v) => ({ tenant_id: TENANT[k], system_name: `rls-old-${v}`, form_id: id('forms', k) }), move: null, touch: 'retired_at' },
  // Data table rule runs (20261205000000): own runs, or every run with forms.edit; writes service role only.
  { table: 'form_table_change_runs', variants: ['row', 'other'], make: (k, v) => ({ tenant_id: TENANT[k], idempotency_key: `rls-${k}-${v}`, field_key: 'lines', actor_id: v === 'other' ? null : OWNER[k] }) },
  // Form attachments (20261120000000): no client access at all — the server reads and writes them.
  {
    table: 'form_files',
    make: (k, v) => ({
      tenant_id: TENANT[k], storage_key: `${TENANT[k]}/form-rls/${v}/f.txt`, name: 'f.txt', size: 1, mime_type: 'text/plain',
      checksum_sha256: '0'.repeat(64), uploaded_by: OWNER[k], context_kind: 'form', form_id: id('forms', k), field_key: 'files',
    }),
  },
  // Media jobs (20261126000000): no client access at all — the server queues and runs them.
  {
    table: 'media_jobs',
    make: (k, v) => ({ tenant_id: TENANT[k], run_id: id('workflow_runs', k), event_id: `mediawait_rls_${k}_${v}`, node_id: 'n1', node_type: 'media_transcribe' }),
  },
  // E-signature (20261206000000): send ledger, waits and webhook delivery keys — no client access at all.
  { table: 'esign_envelopes', make: (k, v) => ({ tenant_id: TENANT[k], integration_id: id('integrations', k), provider: 'docusign', client_reference: `rls-${k}-${v}`, status: 'sent', envelope_id: `env-${v}` }) },
  { table: 'esign_waits', make: (k, v) => ({ tenant_id: TENANT[k], integration_id: id('integrations', k), provider: 'docusign', envelope_id: `env-${v}`, run_id: id('workflow_runs', k), node_id: 'n1', event_id: `esignwait_rls_${k}_${v}` }) },
  { table: 'esign_events', make: (k, v) => ({ tenant_id: TENANT[k], integration_id: id('integrations', k), provider: 'docusign', dedupe_key: `rls-${k}-${v}`, envelope_id: 'env-1', event_type: 'envelope_completed' }) },
  // Custom reference writes (20261216000000): idempotency ledger — service role only, no client access at all.
  { table: 'custom_reference_writes', make: (k, v) => ({ tenant_id: TENANT[k], reference_id: id('integration_references', k), key_hash: (k + v).padEnd(64, '0').replace(/[^0-9a-f]/g, 'a').slice(0, 64), state: 'succeeded' }) },
  // Theme-defaults refresh rollback data (20261221000000): service role only, no client access at all.
  { table: 'workspace_theme_refresh_backup', make: (k, v) => ({ tenant_id: TENANT[k], migration: `rls-${v}`, theme: { base_preset: 'basecamp' }, version: 1 }) },
  // Community gallery (20261117000000): anyone reads LISTED packages and their versions, a user reads their own
  // submissions, abuse reports are moderators-only; no end-user writes at all.
  {
    table: 'community_packages', variants: ['row', 'unlisted'],
    make: (k, v) => ({ package_uid: uid(`cp-uid:${k}:${v}`), slug: `rls-${k.toLowerCase()}-${v}`, owner_id: OWNER[k], title: `community ${v}`, summary: 's', description: 'd', category: 'workplace', author_name: 'Author', current_version: '1.0.0', status: v === 'unlisted' ? 'unlisted' : 'listed' }),
    move: null, touch: 'title',
  },
  {
    table: 'community_package_versions', variants: ['row', 'unlisted'],
    make: (k, v) => ({ package_id: id('community_packages', k, v === 'unlisted' ? 'unlisted' : 'row'), version: v === 'new' ? '1.0.1' : '1.0.0', file_path: 'p', file_name: 'f.utpkg', size_bytes: 1, sha256: 'x', checksum: 'sha256:x' }),
    move: null, touch: 'notes',
  },
  {
    table: 'gallery_submissions', variants: ['row', 'other'],
    make: (k, v) => ({ submitter_id: v === 'other' ? null : OWNER[k], tenant_id: TENANT[k], package_uid: uid(`gs-uid:${k}:${v}`), slug: `rls-${k.toLowerCase()}-${v}`, version: '1.0.0', title: `submission ${v}`, summary: 's', description: 'd', category: 'workplace', author_name: 'Author', file_path: 'p', file_name: 'f.utpkg', size_bytes: 1, sha256: 'x', checksum: 'sha256:x' }),
    move: null, touch: 'title',
  },
  { table: 'gallery_abuse_reports', make: (k) => ({ package_id: id('community_packages', k), reason: 'spam', reporter_id: OWNER[k] }), move: null, touch: 'details' },
  // SCIM (20261109000000): service role only.
  { table: 'scim_tokens', make: (k, v) => ({ tenant_id: TENANT[k], name: `scim ${v}`, token_hash: createHash('sha256').update(`rls-${k}-${v}`).digest('hex'), token_prefix: 'utscim_x' }) },
  { table: 'scim_resources', variants: ['row', 'member'], make: (k, v) => ({ tenant_id: TENANT[k], resource_type: 'User', user_name: `rls-${k}-${v}@scim.test` }) },
  {
    table: 'scim_group_members',
    make: (k, v) => ({ tenant_id: TENANT[k], group_id: id('scim_resources', k), member_id: id('scim_resources', k, v === 'row' ? 'member' : 'row') }),
  },
  // Packages (service role only: every end-user caller sees and changes nothing).
  { table: 'packages', make: (k, v) => ({ tenant_id: TENANT[k], name: `pkg ${v}`, slug: `pkg-${k.toLowerCase()}-${v}` }) },
  { table: 'package_versions', make: (k, v) => ({ tenant_id: TENANT[k], package_id: id('packages', k), version: `1.0.${v === 'row' ? 0 : 1}`, manifest: {}, checksum: 'sha256:x' }) },
  { table: 'package_installs', make: (k, v) => ({ tenant_id: TENANT[k], package_uid: uid(`pkg-uid:${k}:${v}`), name: `pkg ${v}`, slug: `pkg-${v}`, version: '1.0.0', checksum: 'sha256:x' }) },
  {
    table: 'package_install_assets',
    make: (k, v) => ({ tenant_id: TENANT[k], install_id: id('package_installs', k), asset_type: 'workflow', section: 'workflows', source_id: `src-${v}`, local_id: id('workflows', k) }),
  },
  { table: 'package_events', make: (k, v) => ({ tenant_id: TENANT[k], package_name: `pkg ${v}`, action: 'install', status: 'succeeded', channel: 'ui' }) },
  { table: 'mcp_servers', make: (k, v) => ({ tenant_id: TENANT[k], name: `mcp ${v}`, url: 'http://x' }) },
  { table: 'node_favorites', make: (k, v) => ({ tenant_id: TENANT[k], node_type: `rls_${v}` }) },
  {
    table: 'notifications',
    variants: ['row', 'multi'],
    // 'multi' belongs to a multi-tenant user: ab_cur_b in B, ab_unified in A.
    make: (k, v) => ({ user_id: v === 'multi' ? (k === 'A' ? U.ab_unified : U.ab_cur_b) : OWNER[k], tenant_id: TENANT[k], type: 'info', title: `n ${v}` }),
  },
  {
    // 20261114000000_user_jobs.sql: users read their own jobs, workspace
    // admins (settings.edit) every job of the workspace; no client writes.
    table: 'user_jobs',
    variants: ['row', 'multi'],
    make: (k, v) => ({ user_id: v === 'multi' ? (k === 'A' ? U.ab_unified : U.ab_cur_b) : OWNER[k], tenant_id: TENANT[k], kind: 'config.export', title: `job ${v}` }),
  },
  { table: 'oauth_clients', make: (k, v) => ({ tenant_id: TENANT[k], client_id: `rls-${k}-${v}`, name: 'c', client_type: 'public' }) },
  {
    table: 'oauth_authorization_codes',
    make: (k, v) => ({
      tenant_id: TENANT[k], code_hash: `rls-${k}-${v}`, client_id: `rls-${k}-row`, user_id: OWNER[k],
      redirect_uri: 'http://x', code_challenge: 'x', expires_at: future,
    }),
  },
  { table: 'oauth_connect_states', make: (k, v) => ({ tenant_id: TENANT[k], kind: 'connector_authorize', state_hash: `rls-${k}-${v}`, expires_at: future }) },
  {
    table: 'oauth_tokens',
    make: (k, v) => ({
      tenant_id: TENANT[k], token_type: 'access', token_hash: `rls-${k}-${v}`, token_prefix: 'p', client_id: `rls-${k}-row`,
      grant_type: 'authorization_code', expires_at: future,
    }),
  },
  { table: 'object_audit_log', make: (k) => ({ tenant_id: TENANT[k], object_type: 'workflow', object_id: 'x', action: 'update' }) },
  { table: 'object_permissions', make: (k, v) => ({ tenant_id: TENANT[k], object_type: 'workflow', object_id: uid(`op:${k}:${v}`), user_id: OWNER[k] }) },
  { table: 'permission_audit_log', make: (k) => ({ tenant_id: TENANT[k], actor_id: OWNER[k], action: 'x' }) },
  {
    table: 'reports',
    variants: ['own', 'shared', 'private'],
    insertVariant: 'own-new',
    make: (k, v) => ({ tenant_id: TENANT[k], name: `report ${v}`, created_by: v.startsWith('own') ? OWNER[k] : U.ab_unified, is_shared: v === 'shared' }),
  },
  {
    table: 'retention_execution_events',
    make: (k, v) => ({
      tenant_id: TENANT[k], retention_policy_id: id('retention_policies', k), action_type: 'purge', target_type: 'data_table',
      target_id: uid(`ree:${k}:${v}`), executed_at: future,
    }),
  },
  {
    table: 'retention_review_events',
    make: (k, v) => ({
      tenant_id: TENANT[k], retention_policy_id: id('retention_policies', k), target_type: 'data_table',
      target_id: uid(`rre:${k}:${v}`), review_date: '2099-01-01',
    }),
  },
  { table: 'roles', make: (k, v) => ({ tenant_id: TENANT[k], name: `role ${v}`, slug: `rls-${v}` }) },
  {
    table: 'user_roles',
    make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, role_id: id('roles', k) }),
  },
  { table: 'user_teams', make: (k, v) => ({ user_id: v === 'row' ? OWNER[k] : U.ab_unified, team_id: id('teams', k) }), move: (k) => ({ team_id: id('teams', OTHER[k]) }), touch: 'team_id' },
  { table: 'tag_definitions', make: (k, v) => ({ tenant_id: TENANT[k], name: `tag ${v}` }) },
  // Task attachments (20261222000000): readers of the task (or the uploader) SELECT ready rows; INSERT needs work
  // access on the open task (status uploading only); UPDATE is soft delete only (deleted_at / deleted_by grant).
  {
    table: 'task_attachments',
    make: (k, v) => ({
      id: id('task_attachments', k, v), tenant_id: TENANT[k], task_id: id('tasks', k), name: `att ${v}`,
      storage_key: `${TENANT[k]}/attachment-${id('tasks', k)}/${id('task_attachments', k, v)}/f.txt`, file_name: 'f.txt', size: 1, uploaded_by: OWNER[k],
      ...(v === 'new' ? {} : { status: 'ready' }),
    }),
    touch: 'deleted_at',
  },
  // Stored objects of deleted task attachments, for the cleanup job: no client grants.
  { table: 'task_attachment_purges', make: (k, v) => ({ storage_key: `rls/${k}/${v}` }), move: null, touch: 'queued_at' },
  { table: 'task_assignees', make: (k, v) => ({ tenant_id: TENANT[k], task_id: id('tasks', k, v === 'row' ? 'row' : 'dep'), user_id: OWNER[k] }) },
  {
    table: 'task_dependencies',
    make: (k, v) => ({ tenant_id: TENANT[k], task_id: id('tasks', k, v === 'row' ? 'row' : 'dep'), depends_on_task_id: id('tasks', k, v === 'row' ? 'dep' : 'row') }),
  },
  { table: 'task_escalations', make: (k) => ({ tenant_id: TENANT[k], task_id: id('tasks', k) }) },
  { table: 'task_reminders', make: (k) => ({ tenant_id: TENANT[k], task_id: id('tasks', k), offset_minutes: 5 }) },
  {
    table: 'task_responses',
    make: (k, v) => ({ tenant_id: TENANT[k], task_id: id('tasks', k, v === 'row' ? 'row' : 'dep'), user_id: OWNER[k], outcome: 'approved' }),
  },
  { table: 'tenant_connectors', make: (k, v) => ({ tenant_id: TENANT[k], connector_key: `rls_${v}` }) },
  // Home (20261217000000): a person's own follows / favourites; INSERT only for a run they can see / a form they can open.
  { table: 'run_followers', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, run_id: id('workflow_runs', k) }), touch: 'created_at' },
  // Task tracker → Following (20261226000000): a person's own follows; INSERT only for a task they can see.
  { table: 'task_followers', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, task_id: id('tasks', k) }), touch: 'created_at' },
  // Unread tasks (20270115300000): a person's own read state; INSERT / UPDATE only for a task they can see.
  { table: 'task_reads', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, task_id: id('tasks', k) }), touch: 'seen_at' },
  // Invite, read only (20270105000000): invites of tasks the caller can see; written by the service only.
  { table: 'task_viewers', make: (k, v) => ({ tenant_id: TENANT[k], task_id: id('tasks', k), principal_type: v === 'row' ? 'user' : 'team', principal_id: v === 'row' ? OWNER[k] : id('teams', k) }), touch: 'note' },
  { table: 'form_favorites', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, form_id: id('forms', k) }), touch: 'created_at' },
  // Form drafts (20261218000000): a person's own saved answers; INSERT / UPDATE only for a form they can open.
  { table: 'form_drafts', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, form_id: id('forms', k), values: '{}' }), touch: 'version' },
  // Form designer drafts (20270110000000): no client grants; one draft per form (form_id is the key).
  { table: 'form_design_drafts', insertVariant: 'row', make: (k) => ({ form_id: id('forms', k), tenant_id: TENANT[k], base_version: 1 }), touch: 'updated_at' },
  {
    table: 'form_design_draft_reviewers',
    make: (k, v) => ({ tenant_id: TENANT[k], form_id: id('forms', k), principal_type: 'user', principal_id: v === 'row' ? OWNER[k] : U.ab_unified }),
    touch: 'created_at',
  },
  { table: 'api_keys', make: (k, v) => ({ tenant_id: TENANT[k], name: `key ${v}`, key_prefix: 'p', key_hash: `rls-${k}-${v}` }) },
  // Form wizard projects (20261229000000): a person reads their own rows in member workspaces; no end-user writes.
  { table: 'form_wizard_projects', make: (k, v) => ({ tenant_id: TENANT[k], owner_id: v === 'row' ? OWNER[k] : U.ab_unified, name: `wizard ${v}` }), touch: 'name' },
  // AI assistants (20261230000000): settings readable only with assistants.manage (never the key column — not granted);
  // usage rows: own rows, or assistants.manage. No end-user writes.
  { table: 'assistant_settings', variants: ['row'], insertVariant: 'row', make: (k) => ({ tenant_id: TENANT[k], provider: 'openai', model: 'gpt-4.1' }), touch: 'model' },
  { table: 'assistant_usage', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, capability: 'form' }), touch: 'model' },
  // Org structure (20261224000000): members read; writes need org.manage / projects.manage.
  { table: 'org_units', make: (k, v) => ({ tenant_id: TENANT[k], name: `unit ${v}` }) },
  { table: 'org_unit_members', make: (k, v) => ({ tenant_id: TENANT[k], org_unit_id: id('org_units', k), user_id: v === 'row' ? OWNER[k] : U.ab_unified }), touch: 'role' },
  { table: 'projects', variants: ['row', 'other'], make: (k, v) => ({ tenant_id: TENANT[k], name: `project ${v}`, key: `RLS${k}${v.replace(/[^a-z]/g, '').toUpperCase()}` }) },
  { table: 'project_members', make: (k, v) => ({ tenant_id: TENANT[k], project_id: id('projects', k), user_id: v === 'row' ? OWNER[k] : U.ab_unified }), touch: 'role' },
  { table: 'project_teams', make: (k, v) => ({ tenant_id: TENANT[k], project_id: id('projects', k, v === 'row' ? 'row' : 'other'), team_id: id('teams', k) }), touch: 'added_at' },
  // Extension framework (20270112000000): instance / dedupe / cursor tables are service role only; members read
  // their current workspace's tenant_extensions rows (never the secrets column — not granted), no client writes.
  { table: 'instance_extensions', make: (k, v) => ({ extension_id: `rls-${k.toLowerCase()}-${v}`, installed_version: '1.0.0' }), move: null, touch: 'config_version' },
  { table: 'tenant_extensions', make: (k, v) => ({ tenant_id: TENANT[k], extension_id: `rls-${v}`, enabled: true }) },
  { table: 'extension_trigger_dedupe', make: (k, v) => ({ tenant_id: TENANT[k], trigger_type: 'ext.rls.fired', dedupe_key: `rls-${v}` }) },
  { table: 'extension_event_cursors', make: (k, v) => ({ subscriber: `rls-${k}-${v}` }), move: null, touch: 'last_event_id' },
  // Licensing (20270112000100): members read their current workspace's entitlements; licence_events service role only.
  { table: 'tenant_entitlements', make: (k, v) => ({ tenant_id: TENANT[k], extension_id: `rls-${v}` }) },
  { table: 'licence_events', make: (k, v) => ({ event: 'installed', tenant_id: TENANT[k], summary: `licence ${v}` }) },
  // Extension directory sources (20270113100000): service role only.
  { table: 'directory_sources', make: (k, v) => ({ tenant_id: TENANT[k], source: `ext.rls.${v}` }) },
  { table: 'directory_entries', make: (k, v) => ({ tenant_id: TENANT[k], source: 'ext.rls.src', external_id: `ext-${v}`, local_user_id: OWNER[k] }) },
  // Run blackboard (20270114000000): members of the row's workspace read (rls_member_tenant_ids); service role writes.
  { table: 'workflow_run_facts', make: (k, v) => ({ run_id: id('workflow_runs', k), tenant_id: TENANT[k], key: `fact_${v}`, value: { v } }) },
  // On-premises gateways (20270114200000): service role only.
  { table: 'gateways', make: (k, v) => ({ tenant_id: TENANT[k], name: `gw ${v}` }) },
  { table: 'gateway_keys', make: (k, v) => ({ gateway_id: id('gateways', k), tenant_id: TENANT[k], label: `key ${v}` }) },
  { table: 'gateway_jobs', make: (k, v) => ({ tenant_id: TENANT[k], gateway_id: id('gateways', k), target: 'sp', method: 'GET', path: `/${v}`, request: {}, expires_at: future }) },
  {
    table: 'gateway_job_parts',
    make: (k, v) => ({ job_id: id('gateway_jobs', k), direction: 'request', seq: v === 'row' ? 0 : 1, data: 'x' }),
    move: (k) => ({ job_id: id('gateway_jobs', OTHER[k]) }),
    touch: 'data',
  },
  { table: 'gateway_nonces', make: (k, v) => ({ key_id: id('gateway_keys', k), nonce: `rls-${v}`, expires_at: future }), move: null, touch: 'expires_at' },
  // bigserial id (not identity): explicit deterministic ids.
  { table: 'gateway_events', make: (k, v) => ({ id: parseInt(uid(`gateway_events:${k}:${v}`).slice(0, 7), 16), tenant_id: TENANT[k], gateway_id: id('gateways', k), type: 'rls', message: `ev ${v}` }) },
  // Team requests (20270116120000): instance level, service role only.
  { table: 'team_requests', make: (k, v) => ({ kind: 'contact', title: `request ${k} ${v}` }), move: null, touch: 'note' },
  { table: 'team_request_events', make: (k, v) => ({ request_id: id('team_requests', k), to_status: 'new', note: `event ${v}` }), move: null, touch: 'note' },
  // Extension event waits (20270116100000): members of the row's workspace read (rls_member_tenant_ids); service role writes.
  {
    table: 'workflow_event_waits',
    make: (k, v) => ({
      tenant_id: TENANT[k], run_id: id('workflow_runs', k), workflow_id: id('workflows', k), node_id: 'n1',
      event_id: `evwait_rls_${k}_${v}`, extension_id: 'ext.rls', wait_key: 'rls', match_key: `m_${v}`,
    }),
  },
  // Licence trials (20270117090000): instance level, service role only.
  {
    table: 'licence_trials',
    make: (k, v) => ({
      licence_id: `rls-${k}-${v}`, sku: 'rls', farm_id: uid(`farm:${k}:${v}`), name: `trial ${k} ${v}`, email: `trial-${k}-${v}@rls.test`,
      email_domain: `${k.toLowerCase()}-${v}.rls.test`, company: 'RLS', issued_at: '2026-01-01T00:00:00Z', expires_at: future,
      licence: {}, terms_accepted_at: '2026-01-01T00:00:00Z',
    }),
    move: null, touch: 'name',
  },
  // Edition pull access log (20270118090000): instance level, service role only.
  { table: 'edition_pull_log', make: (k, v) => ({ edition: 'rls', outcome: 'issued', code: `${k}-${v}` }), move: null, touch: 'code' },
  // Run checkpoints (20270125100000): step effects and the test-run event relay, service role only.
  { table: 'workflow_step_effects', make: (k, v) => ({ key: `rls-${k}-${v}`, tenant_id: TENANT[k], kind: 'send_email' }), touch: 'kind' },
  { table: 'workflow_run_event_relay', make: (k, v) => ({ job_id: uid(`relay:${k}:${v}`), seq: 1, event: {} }), move: null, touch: 'seq' },
  // App builder (20270120090000): read through app_access (audience / editors / apps.manage); no end-user writes.
  { table: 'apps', make: (k, v) => ({ tenant_id: TENANT[k], slug: `rls-${v}`, name: `app ${v}`, created_by: OWNER[k] }), touch: 'name' },
  { table: 'app_pages', make: (k, v) => ({ tenant_id: TENANT[k], app_id: id('apps', k), slug: `rls-${v}`, title: `page ${v}` }), touch: 'title' },
  { table: 'app_audience', make: (k, v) => ({ tenant_id: TENANT[k], app_id: id('apps', k), principal_type: 'user', principal_id: v === 'row' ? OWNER[k] : uid(`aud:${k}:${v}`) }), touch: 'principal_id' },
  { table: 'app_editors', make: (k, v) => ({ tenant_id: TENANT[k], app_id: id('apps', k), user_id: OWNER[k] }), variants: ['row'], touch: 'user_id' },
  // App drafts (20270123090000): published snapshots — editors read every version, the audience the published one; no end-user writes.
  { table: 'app_versions', make: (k, v) => ({ tenant_id: TENANT[k], app_id: id('apps', k), version: v === 'row' ? 1 : 2, snapshot: {} }), touch: 'note' },
  // Favourite apps (20270209120000): a person reads their own rows in the workspaces they see; no end-user writes.
  { table: 'app_favorites', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, app_id: id('apps', k) }), touch: 'expanded' },
  // Favourite reports (20270212100000): a person reads their own rows in the workspaces they see; no end-user writes.
  { table: 'report_favorites', make: (k, v) => ({ tenant_id: TENANT[k], user_id: v === 'row' ? OWNER[k] : U.ab_unified, report_id: id('reports', k, 'own') }), touch: 'position' },
  // Tag colours (20270121150000): members read their workspace's styles; writes need tags.manage (the fixture's callers have none).
  { table: 'tag_styles', make: (k, v) => ({ tenant_id: TENANT[k], name: `tag ${v}`, color: 'teal' }) },
  // Report rollups (20270123100000): permission-gated SELECT (the fixture's callers hold none), no client writes.
  { table: 'report_rollup_runs', make: (k, v) => ({ tenant_id: TENANT[k], day: v === 'row' ? '2001-01-01' : '2001-01-02', workflow_id: uid(`rr-wf:${k}`), shard: 0 }), touch: 'runs' },
  { table: 'report_rollup_nodes', make: (k, v) => ({ tenant_id: TENANT[k], workflow_id: uid(`rr-wf:${k}`), day: '2001-01-01', node_id: `node_${v}`, shard: 0 }), touch: 'visits' },
  { table: 'report_rollup_tasks', make: (k, v) => ({ tenant_id: TENANT[k], day: v === 'row' ? '2001-01-01' : '2001-01-02', workflow_id: uid(`rr-wf:${k}`), team_id: uid('rr-none'), assignee_id: uid('rr-none') }), touch: 'cr_total' },
  { table: 'report_rollup_submissions', make: (k, v) => ({ tenant_id: TENANT[k], day: v === 'row' ? '2001-01-01' : '2001-01-02', form_id: uid(`rr-form:${k}`), shard: 0 }), touch: 'submissions' },
  { table: 'report_rollup_state', variants: ['row'], insertVariant: 'row', make: (k) => ({ tenant_id: TENANT[k] }), touch: 'days_rebuilt' },
  { table: 'report_rollup_dirty', make: (k, v) => ({ id: parseInt(uid(`report_rollup_dirty:${k}:${v}`).slice(0, 7), 16), tenant_id: TENANT[k], day_from: '2001-01-01', day_to: v === 'row' ? '2001-01-01' : '2001-01-02' }), touch: 'reason' },
  // Data table field-change audit (20270128090000): SELECT where the workspace is visible AND the row itself is readable; only the trigger writes (no client writes).
  { table: 'custom_table_row_changes', make: (k, v) => ({ id: parseInt(uid(`custom_table_row_changes:${k}:${v}`).slice(0, 7), 16), tenant_id: TENANT[k], table_id: id('custom_tables', k), row_id: id('custom_table_rows', k), field: `f_${v}`, old_value: 1, new_value: 2 }), touch: 'field' },
  // Instance admin audit (20270129090000): instance level, service role only.
  { table: 'instance_admin_audit', make: (k, v) => ({ admin_user_id: OWNER[k], admin_email: `admin-${k}@rls.test`, action: 'rls.probe', target_tenant_id: TENANT[k], reason: `rls ${v}` }), move: null, touch: 'reason' },
  // Task rules (20270203140000): who takes part in a rules task and its state / decision — service role only.
  { table: 'task_rule_voters', make: (k, v) => ({ tenant_id: TENANT[k], task_id: id('tasks', k, v === 'row' ? 'row' : 'dep'), user_id: OWNER[k], groups: ['g1'] }), touch: 'weight' },
  { table: 'task_rule_state', make: (k, v) => ({ tenant_id: TENANT[k], task_id: id('tasks', k, v === 'row' ? 'row' : 'dep') }), touch: 'stage' },
  // Instance limits (20270205110000): per-workspace overrides set by instance admins — service role only.
  { table: 'tenant_limit_overrides', make: (k, v) => ({ tenant_id: TENANT[k], key: `uploads.rls_${v}`, value: 1 }), touch: 'value' },
  // Agent trial (20270205130000): credit, reservations, ledger — service role only.
  { table: 'agent_trial_credits', variants: ['row'], insertVariant: 'row', make: (k) => ({ tenant_id: TENANT[k], spent_usd: 1 }), touch: 'calls' },
  { table: 'agent_trial_reservations', make: (k) => ({ tenant_id: TENANT[k], amount_usd: 0.5 }), touch: 'amount_usd' },
  { table: 'agent_trial_usage', make: (k, v) => ({ id: parseInt(uid(`agent_trial_usage:${k}:${v}`).slice(0, 7), 16), tenant_id: TENANT[k], model: 'claude-sonnet-5-5', cost_usd: 0.01 }), touch: 'model' },
]

/** Tables seeded by the fixture setup itself rather than SPECS. */
// package_signing_keys is instance-wide (no tenant_id) and service-role only.
const SPECIAL = ['tenants', 'users', 'user_memberships', 'package_signing_keys']

interface TableInfo { pk: string[]; idIdentity: boolean; hasTenant: boolean }
interface FixtureRow { label: string; key: Record<string, unknown> }

describe.skipIf(!DB_URL)('RLS semantics snapshot (local DB)', () => {
  const db = new Client({ connectionString: DB_URL })
  const info = new Map<string, TableInfo>()
  const rows = new Map<string, FixtureRow[]>()

  async function insert(table: string, values: Values, label: string) {
    const t = info.get(table)!
    const cols = Object.keys(values)
    const { rows: [key] } = await db.query(
      `INSERT INTO public.${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING ${t.pk.join(', ')}`,
      Object.values(values),
    )
    rows.set(table, [...(rows.get(table) ?? []), { label, key }])
  }

  /** Column values plus the deterministic id for uuid-id tables. */
  function withId(table: string, values: Values, key: string): Values {
    const t = info.get(table)!
    return t.pk.length === 1 && t.pk[0] === 'id' && !t.idIdentity && !('id' in values) ? { id: uid(`${table}:${key}`), ...values } : values
  }

  beforeAll(async () => {
    await db.connect()
    await db.query('BEGIN')
    // Opt-in, for checking a hand-run rollback script: SQL files run inside
    // this rolled-back transaction before the fixture, and the result is
    // compared with another snapshot (see "Rolling back the hotfix" in
    // docs/migrations.md). Unset (always in CI): no effect.
    for (const file of (process.env.RLS_SEMANTICS_PRE_SQL ?? '').split(',').filter(Boolean)) {
      await db.query(readFileSync(file, 'utf8'))
    }
    const { rows: tables } = await db.query<{ table: string; pk: string[]; identity: boolean; has_tenant: boolean }>(`
      SELECT c.relname AS table,
             array(SELECT a.attname::text FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
                    WHERE i.indrelid = c.oid AND i.indisprimary ORDER BY a.attnum) AS pk,
             EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'id' AND a.attidentity <> '') AS identity,
             EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped) AS has_tenant
        FROM pg_class c
       WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relrowsecurity
       ORDER BY 1`)
    for (const t of tables) info.set(t.table, { pk: t.pk, idIdentity: t.identity, hasTenant: t.has_tenant })

    // Tenants (C: nobody is a member).
    for (const k of ['A', 'B', 'C'] as const) {
      await insert('tenants', { id: TENANT[k], name: `RLS ${k}`, slug: `rls-semantics-${k.toLowerCase()}` }, k)
    }
    // Rows the workspace-theme trigger created; SPECS inserts its own.
    await db.query('DELETE FROM public.workspace_themes WHERE tenant_id = ANY($1)', [Object.values(TENANT)])
    // Auth users; the auth trigger gives each a personal tenant, users row and
    // membership, which are replaced by the fixture's own.
    const authIds = [...Object.values(U), GHOST, ...Object.values(SPARE)]
    for (const u of authIds) {
      await db.query(
        `INSERT INTO auth.users (id, email, instance_id, aud, role) VALUES ($1, $2, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated')`,
        [u, `${u}@rls.test`],
      )
    }
    await db.query(`DELETE FROM public.user_memberships WHERE user_id = ANY($1)`, [authIds])
    await db.query(`DELETE FROM public.users WHERE id = ANY($1)`, [[GHOST, ...Object.values(SPARE)]])
    for (const [k, user] of Object.entries(USERS) as Array<[UserKey, (typeof USERS)[UserKey]]>) {
      await db.query(`UPDATE public.users SET tenant_id = $2, current_tenant_id = $3 WHERE id = $1`, [U[k], TENANT[user.home], user.current ? TENANT[user.current] : null])
      rows.set('users', [...(rows.get('users') ?? []), { label: k, key: { id: U[k] } }])
      for (const [t, active] of Object.entries(user.member) as Array<[K, boolean]>) {
        await insert('user_memberships', { id: uid(`m:${k}@${t}`), user_id: U[k], tenant_id: TENANT[t], role: 'member', is_active: active }, `${k}@${t}`)
      }
    }

    for (const spec of SPECS) {
      for (const k of ['A', 'B'] as const) {
        for (const v of spec.variants ?? ['row']) {
          await insert(spec.table, withId(spec.table, spec.make(k, v), `${k}:${v}`), v === 'row' ? k : `${k}:${v}`)
        }
      }
    }
    // A tenant-less (global) tag.
    await insert('tag_definitions', { id: uid('tag_definitions:global'), tenant_id: null, name: 'tag global' }, 'global')
  }, 60_000)

  afterAll(async () => {
    await db.query('ROLLBACK')
    await db.end()
  })

  it('every RLS-enabled public table is covered by the fixture', () => {
    const covered = new Set([...SPECIAL, ...SPECS.map((s) => s.table)])
    expect([...info.keys()].filter((t) => !covered.has(t))).toEqual([])
  })

  it('caller × table access matches the snapshot', async () => {
    const where = (key: Record<string, unknown>, offset = 0) => ({
      sql: Object.keys(key).map((c, i) => `${c} = $${i + 1 + offset}`).join(' AND '),
      params: Object.values(key),
    })

    /**
     * Undo a probe and drop its savepoint. ROLLBACK TO keeps the savepoint, so
     * the next SAVEPOINT nested inside it: every probe added a level, and once
     * a write gave a level an XID all its ancestors got one too and held it to
     * the end of the transaction. With ~150 tables the transactionid locks
     * passed the shared lock table (max_locks_per_transaction × connections)
     * and probes failed with 53200 "out of shared memory" (v0.4.4 CI). The
     * rolled-back state is the same either way.
     */
    async function undoProbe(): Promise<void> {
      await db.query('ROLLBACK TO SAVEPOINT probe')
      await db.query('RELEASE SAVEPOINT probe')
    }

    /** Run one statement in a savepoint; 'ok:<rowCount>' or the SQLSTATE. */
    async function probe(sql: string, params: unknown[]): Promise<string> {
      await db.query('SAVEPOINT probe')
      try {
        const res = await db.query(sql, params)
        return `ok:${res.rowCount}`
      } catch (e) {
        return `err:${(e as { code?: string }).code ?? 'unknown'}`
      } finally {
        await undoProbe()
      }
    }

    // Probes per table: SELECT (visible labels), INSERT of a new row per tenant,
    // and per fixture row a no-op UPDATE, a move to the other tenant and a DELETE.
    const tableProbes = [...info.keys()].sort().map((table) => {
      const t = info.get(table)!
      const spec = SPECS.find((s) => s.table === table)
      const fixture = rows.get(table) ?? []
      const inserts: Array<[string, Values]> = []
      if (spec) {
        for (const k of ['A', 'B'] as const) {
          const v = spec.insertVariant ?? 'new'
          inserts.push([k, withId(table, spec.make(k, v), `${k}:${v}`)])
        }
        if (table === 'tag_definitions') inserts.push(['global', { id: uid('tag_definitions:global-new'), tenant_id: null, name: 'tag global new' }])
      } else if (table === 'tenants') {
        inserts.push(['new', { id: uid('tenant:new'), name: 'RLS new', slug: 'rls-semantics-new' }])
      } else if (table === 'users') {
        for (const k of ['A', 'B'] as const) inserts.push([k, { id: SPARE[k], tenant_id: TENANT[k], email: `spare-${k}@rls.test`, display_name: 'spare' }])
      } else if (table === 'user_memberships') {
        for (const k of ['A', 'B'] as const) inserts.push([k, { id: uid(`m:new@${k}`), user_id: OWNER[OTHER[k]], tenant_id: TENANT[k], role: 'member' }])
      }
      const touch = spec?.touch ?? (t.hasTenant ? 'tenant_id' : table === 'tenants' ? 'name' : t.pk[0])
      const move = (label: string): Values | null => {
        const k = label.split(/[:@]/)[0] as K
        if (spec?.move === null) return null
        if (spec?.move) return spec.move(k)
        if (table === 'user_memberships') return { tenant_id: TENANT[OTHER[label.split('@')[1] as K]] }
        if (table === 'users') return { tenant_id: TENANT[OTHER[USERS[label as UserKey].home]] }
        if (!t.hasTenant || !(k in OTHER)) return null
        return { tenant_id: TENANT[OTHER[k]] }
      }
      return { table, t, fixture, inserts, touch, move }
    })

    const result: Record<string, Record<string, unknown>> = {}
    for (const caller of CALLERS) {
      if (caller.suspend) await db.query('UPDATE public.tenants SET deleted_at = now() WHERE id = $1', [TENANT[caller.suspend]])
      await db.query(`SET LOCAL ROLE ${caller.role}`)
      await db.query(`SELECT set_config('request.jwt.claims', $1, true)`, [
        JSON.stringify(caller.sub ? { sub: caller.sub, role: caller.role, aud: 'authenticated' } : { role: caller.role }),
      ])
      for (const { table, t, fixture, inserts, touch, move } of tableProbes) {
        const entry: Record<string, unknown> = {}
        // SELECT: which fixture rows are visible.
        const keyCols = t.pk
        await db.query('SAVEPOINT probe')
        try {
          const params = fixture.flatMap((f) => keyCols.map((c) => f.key[c]))
          const tuples = fixture.map((_, i) => `(${keyCols.map((__, j) => `$${i * keyCols.length + j + 1}`).join(', ')})`)
          const { rows: visible } = await db.query(
            `SELECT ${keyCols.join(', ')} FROM public.${table} WHERE (${keyCols.join(', ')}) IN (${tuples.join(', ')})`,
            params,
          )
          const seen = new Set(visible.map((r) => keyCols.map((c) => String(r[c])).join('|')))
          entry.select = fixture.filter((f) => seen.has(keyCols.map((c) => String(f.key[c])).join('|'))).map((f) => f.label)
        } catch (e) {
          entry.select = `err:${(e as { code?: string }).code}`
        } finally {
          await undoProbe()
        }
        const insert: Record<string, string> = {}
        for (const [label, values] of inserts) {
          const cols = Object.keys(values)
          insert[label] = await probe(
            `INSERT INTO public.${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
            Object.values(values),
          )
        }
        entry.insert = insert
        const update: Record<string, string> = {}
        const moved: Record<string, string> = {}
        const del: Record<string, string> = {}
        for (const f of fixture) {
          const w = where(f.key)
          update[f.label] = await probe(`UPDATE public.${table} SET ${touch} = ${touch} WHERE ${w.sql}`, w.params)
          const m = move(f.label)
          if (m) {
            const set = Object.keys(m).map((c, i) => `${c} = $${i + 1}`).join(', ')
            const w2 = where(f.key, Object.keys(m).length)
            moved[f.label] = await probe(`UPDATE public.${table} SET ${set} WHERE ${w2.sql}`, [...Object.values(m), ...w2.params])
          }
          del[f.label] = await probe(`DELETE FROM public.${table} WHERE ${w.sql}`, w.params)
        }
        entry.update = update
        if (Object.keys(moved).length) entry.move = moved
        entry.delete = del
        ;(result[table] ??= {})[caller.name] = entry
      }
      await db.query('RESET ROLE')
      if (caller.suspend) await db.query('UPDATE public.tenants SET deleted_at = NULL WHERE id = $1', [TENANT[caller.suspend]])
    }

    await expect(JSON.stringify(result, null, 1) + '\n').toMatchFileSnapshot(process.env.RLS_SEMANTICS_SNAPSHOT || './__snapshots__/rls-semantics.json')
  }, 900_000)
})
