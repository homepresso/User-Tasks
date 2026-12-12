import { extensionToolPermission } from '@/lib/extensions/mcp-permissions'
import type { McpContext } from './server'
import { mcpErr } from './server'
import { writeAudit, type AuditObjectType, type AuditAction } from '@/lib/audit-log'
import { expandPermissions, type Permission } from '@/lib/permissions'

/**
 * Per-tool authorization + audit for the MCP surface.
 *
 * Enforced centrally in `McpToolServer.tool()` (lib/mcp/server.ts) so it applies
 * uniformly to all 200+ tools without editing every handler.
 *
 * Model:
 *  - Every MUTATING tool maps to the permission required to call it
 *    (TOOL_PERMISSIONS; these calls are audited).
 *  - Every READ tool maps to the matching *.view permission
 *    (READ_TOOL_PERMISSIONS; not audited). A tool in neither map is denied
 *    when gating is active, so new tools must be classified.
 *  - Enforcement only runs when `ctx.permissions` is a real array (the live route
 *    always sets one). When it is undefined (standalone/test construction), gating
 *    is a no-op so parity/normalization tests are unaffected.
 */

// Mutating tool name → required permission.
export const TOOL_PERMISSIONS: Record<string, Permission> = {
  // agents
  agents_create: 'agents.create',
  agents_update: 'agents.edit',
  agents_cost_settings_update: 'settings.edit',
  agents_delete: 'agents.delete',
  agents_execute: 'agents.test',
  agents_version_restore: 'agents.edit',
  agents_eval_case_save: 'agents.edit',
  agents_eval_case_delete: 'agents.edit',
  agents_eval_run: 'agents.test',
  // api keys
  api_keys_create: 'settings.manage_api_keys',
  api_keys_revoke: 'settings.manage_api_keys',
  api_keys_delete: 'settings.manage_api_keys',
  // data
  data_tables_create: 'data.create',
  data_tables_update_schema: 'data.edit_schema',
  data_tables_delete: 'data.delete',
  data_rows_upsert: 'data.manage_rows',
  data_rows_create: 'data.manage_rows',
  data_rows_update: 'data.manage_rows',
  data_rows_delete: 'data.manage_rows',
  data_rows_bulk_delete: 'data.manage_rows',
  data_rows_import: 'data.manage_rows',
  data_rows_write_cells: 'data.manage_rows',
  data_rows_write_cells_batch: 'data.manage_rows',
  data_views_update: 'data.edit_schema',
  // decision tables (governed by workflow permissions)
  decision_tables_create: 'workflows.create',
  decision_tables_update: 'workflows.edit',
  decision_tables_delete: 'workflows.delete',
  decision_tables_import: 'workflows.create',
  // retention
  retention_policies_create: 'settings.edit',
  retention_policies_update: 'settings.edit',
  retention_policies_delete: 'settings.edit',
  retention_policies_assign: 'settings.edit',
  // object grants (governance)
  object_permissions_set: 'team.change_roles',
  object_permissions_remove: 'team.change_roles',
  forms_legal_hold: 'team.change_roles',
  forms_anonymous_update: 'forms.edit',
  forms_anonymous_regenerate: 'forms.edit',
  anonymous_forms_settings_update: 'settings.edit',
  // extensibility
  workflow_activities_create: 'extensibility.create',
  workflow_activities_update: 'extensibility.edit',
  workflow_activities_delete: 'extensibility.delete',
  workflow_activities_import: 'extensibility.create',
  workflow_activities_upload: 'extensibility.create',
  workflow_activities_secrets_set: 'extensibility.edit',
  workflow_activities_test: 'extensibility.edit',
  form_controls_create: 'extensibility.create',
  form_controls_update: 'extensibility.edit',
  form_controls_delete: 'extensibility.delete',
  form_controls_import: 'extensibility.create',
  // email templates (governed by workflow permissions, as in the UI)
  email_templates_create: 'workflows.create',
  email_templates_update: 'workflows.edit',
  email_templates_delete: 'workflows.edit',
  // reusable task forms and form themes
  forms_create: 'forms.edit',
  forms_update: 'forms.edit',
  forms_patch: 'forms.edit',
  forms_draft_save: 'forms.edit',
  forms_publish: 'forms.edit',
  forms_draft_discard: 'forms.edit',
  forms_draft_reviewers_add: 'forms.edit',
  forms_draft_reviewers_remove: 'forms.edit',
  forms_version_restore: 'forms.edit',
  forms_duplicate: 'forms.edit',
  forms_delete: 'forms.delete',
  forms_submit: 'forms.submit',
  forms_data_event_create_workflow: 'workflows.create',
  // The form wizard (the service checks ownership; its steps run with the wizard's own context).
  forms_wizard_create: 'forms.wizard',
  // dry_run needs forms.view; an import forms.edit (checked in lib/services/infopath-import).
  forms_import_infopath: 'forms.view',
  // Importers: the service checks workflows.create / forms.edit (or the importer's permission) and the licence.
  importers_import: 'workflows.view',
  forms_wizard_update: 'forms.wizard',
  // Attachments uploads (the service checks the context: task, form or workflow start).
  files_upload: 'forms.submit',
  // Task attachments (the service checks the task: work access to add, uploader / tasks.delete to delete).
  tasks_attachments_add: 'tasks.complete',
  tasks_attachments_add_init: 'tasks.complete',
  tasks_attachments_complete: 'tasks.complete',
  tasks_attachments_delete: 'tasks.view_own',
  files_upload_init: 'forms.submit',
  files_upload_complete: 'forms.submit',
  form_themes_create: 'forms.edit',
  form_themes_update: 'forms.edit',
  form_themes_delete: 'forms.delete',
  // governance
  roles_manage: 'team.change_roles',
  // teams follow the team UI (and lib/services/teams): invite to add, remove to delete
  teams_create: 'team.invite',
  teams_update: 'team.invite',
  teams_delete: 'team.remove',
  teams_add_member: 'team.invite',
  users_manager_set: 'team.change_roles',
  teams_remove_member: 'team.remove',
  // organization (the service also accepts team.change_roles for a manager-only
  // change of org_person_update; MCP gates on the org permission)
  org_person_update: 'org.manage',
  org_person_detach: 'org.manage',
  org_unit_create: 'org.manage',
  org_unit_update: 'org.manage',
  org_unit_delete: 'org.manage',
  org_unit_detach: 'org.manage',
  org_unit_member_add: 'org.manage',
  org_unit_member_remove: 'org.manage',
  org_import: 'org.manage', // dry run included: it reads every member's attributes
  // apps: changing an app needs Build apps (apps.manage) — or being named as that app's editor, checked
  // per call on the app the arguments name (OBJECT_GRANT_TOOLS below; the services check it again).
  apps_create: 'apps.manage',
  apps_delete: 'apps.manage',
  apps_update: 'apps.manage',
  apps_media_upload: 'apps.manage',
  apps_page_create: 'apps.manage',
  apps_page_update: 'apps.manage',
  apps_page_delete: 'apps.manage',
  apps_pages_reorder: 'apps.manage',
  apps_access_grant: 'team.change_roles',
  apps_package: 'packages.manage',
  // Using an app (a button's rule actions): its audience; the service checks the app role.
  apps_run_rule_action: 'apps.view',
  apps_run_status: 'apps.view',
  // Apply an app spec: Build apps for a new app, an editor of an existing one (app_id).
  apps_apply_spec: 'apps.manage',
  // Drafts and publishing: Build apps, or an editor of the app.
  apps_publish: 'apps.manage',
  apps_draft_discard: 'apps.manage',
  apps_version_restore: 'apps.manage',
  // projects
  projects_create: 'projects.manage',
  projects_update: 'projects.manage',
  projects_archive: 'projects.manage',
  projects_delete: 'projects.manage',
  projects_member_add: 'projects.manage',
  projects_member_remove: 'projects.manage',
  projects_team_attach: 'projects.manage',
  projects_team_detach: 'projects.manage',
  invitations_send: 'team.invite',
  invitations_revoke: 'team.invite',
  invitations_resend: 'team.invite',
  // integrations
  integrations_create: 'integrations.create',
  integrations_create_bundle: 'integrations.create',
  integrations_import_api_spec: 'integrations.create',
  integrations_update: 'integrations.edit',
  integrations_delete: 'integrations.delete',
  integrations_test: 'integrations.test',
  integrations_execute_reference: 'integrations.test',
  connectors_create: 'integrations.create',
  connectors_update: 'integrations.edit',
  connectors_delete: 'integrations.delete',
  connectors_test: 'integrations.test',
  references_create: 'integrations.manage_references',
  references_update: 'integrations.manage_references',
  references_delete: 'integrations.manage_references',
  references_bulk_delete: 'integrations.manage_references',
  objects_create: 'integrations.edit',
  objects_update: 'integrations.edit',
  objects_delete: 'integrations.delete',
  objects_test: 'integrations.test',
  // reports
  reports_create: 'reports.create',
  reports_update: 'reports.edit_own',
  reports_delete: 'reports.delete',
  reports_import: 'reports.create',
  reports_remediate_config: 'reports.edit_own',
  // tasks
  tasks_create: 'tasks.create',
  tasks_escalate: 'tasks.escalate',
  tasks_redirect: 'tasks.redirect',
  tasks_complete: 'tasks.complete',
  tasks_update: 'tasks.manage_queue', // arbitrary mutation of any task's fields
  tasks_respond: 'tasks.complete', // accept/hold/reject in the caller's queue
  tasks_claim: 'tasks.complete', // take an unassigned team task (team members only)
  // subtasks: anyone who can work on the task (the service checks reach)
  tasks_add_subtask: 'tasks.complete',
  tasks_update_subtask: 'tasks.complete',
  // home: the acting person's own follows, favourites and preferences
  home_follow: 'tasks.view_own',
  // Task tracker → Following: the acting person's own follows (the service checks the task is visible to them)
  tasks_follow: 'tasks.view_own',
  tasks_unfollow: 'tasks.view_own',
  // Unread tasks: the acting person's own read state (the service checks the task is visible to them)
  tasks_mark_read: 'tasks.view_own',
  tasks_mark_unread: 'tasks.view_own',
  tasks_mark_all_read: 'tasks.view_own',
  tasks_viewers_add: 'tasks.view_own',
  tasks_viewers_remove: 'tasks.view_own',
  home_favorite_form: 'forms.submit',
  home_favorite_app: 'apps.view',
  home_favorite_apps_reorder: 'apps.view',
  home_favorite_report: 'reports.view',
  // The combined Favourites order (apps and reports; each kind filtered by its own access)
  home_favorites_reorder: 'tasks.view_own',
  home_preferences: 'tasks.view_own',
  home_layout: 'tasks.view_own',
  // Home report widgets: personal ones need report access (the service checks the report); the library is admins'
  home_report_widget_add: 'reports.view',
  home_report_widget_update: 'reports.view',
  home_report_widget_remove: 'reports.view',
  home_workspace_widget_share: 'settings.edit',
  // Home agent insight widgets: the person's own; the data read enforces the insight scope rules
  home_agent_widget_add: 'tasks.view_own',
  home_agent_widget_update: 'tasks.view_own',
  home_agent_widget_remove: 'tasks.view_own',
  home_workspace_widget_update: 'settings.edit',
  home_workspace_widget_remove: 'settings.edit',
  home_workspace_widgets_reorder: 'settings.edit',
  tasks_complete_workflow: 'tasks.complete',
  // workflows (the catalog has no finer 'run' permission; execution control is
  // gated with 'activate' rather than left ungated)
  workflows_create: 'workflows.create',
  workflows_update: 'workflows.edit',
  workflows_layout: 'workflows.edit',
  workflows_patch: 'workflows.edit',
  workflows_publish: 'workflows.activate',
  workflows_toggle: 'workflows.activate',
  workflows_delete: 'workflows.delete',
  // webhooks
  webhooks_create: 'settings.manage_webhooks',
  webhooks_update: 'settings.manage_webhooks',
  webhooks_delete: 'settings.manage_webhooks',
  webhooks_rotate: 'settings.manage_webhooks',
  workflows_start: 'workflows.activate',
  workflows_run_action: 'workflows.activate',
  workflows_instances_migrate: 'workflows.manage_runs',
  // log export destinations (the service also requires observability.view)
  directory_sync_connect: 'settings.edit',
  directory_sync_update: 'settings.edit',
  directory_sync_disconnect: 'settings.edit',
  directory_sync_test: 'settings.edit',
  directory_sync_start: 'settings.edit',
  directory_source_sync: 'settings.edit',
  scim_tokens_create: 'settings.edit',
  scim_tokens_rotate: 'settings.edit',
  scim_tokens_delete: 'settings.edit',
  log_destinations_create: 'settings.edit',
  log_destinations_update: 'settings.edit',
  log_destinations_delete: 'settings.edit',
  log_destinations_reset_cursor: 'settings.edit',
  log_destinations_test: 'settings.edit',
  // workspace theme (applies to every member)
  workspace_theme_update: 'settings.edit',
  workspace_address_set: 'settings.edit',
  workspace_embedding_set: 'settings.edit',
  gateways_create: 'settings.edit',
  gateways_update: 'settings.edit',
  gateways_revoke: 'settings.edit',
  gateways_add_instance: 'settings.edit',
  gateways_revoke_instance: 'settings.edit',
  task_completion_settings_update: 'settings.edit',
  form_sign_in_page_update: 'settings.edit',
  sign_in_page_update: 'settings.edit',
  workspace_sso_update: 'settings.edit',
  workspace_domains_add: 'settings.edit',
  workspace_domains_verify: 'settings.edit',
  workspace_domains_remove: 'settings.edit',
  workspace_theme_apply_preset: 'settings.edit',
  workspace_theme_font_upload: 'settings.edit',
  // document OCR (the workspace's own Azure key; write-only)
  document_ocr_update: 'settings.edit',
  document_ocr_remove_key: 'settings.edit',
  document_ocr_test: 'settings.edit',
  // query settings (Settings → Query; audited in lib/services/query-settings)
  // the service checks settings.edit (self-hosted) or instance admin (cloud); tasks.view_own is the floor
  query_settings_update: 'tasks.view_own',
  query_rollups_run: 'tasks.view_own',
  // tag colours (the workspace tag registry; audited in lib/services/tags)
  // out of office / delegations: the service checks self / manager chain / tasks.manage_delegations
  out_of_office_set: 'tasks.view_own',
  out_of_office_clear: 'tasks.view_own',
  delegations_create: 'tasks.view_own',
  delegations_update: 'tasks.view_own',
  delegations_delete: 'tasks.view_own',
  delegations_reorder: 'tasks.view_own',
  tags_set_style: 'tags.manage',
  tags_reset_style: 'tags.manage',
  tags_rename: 'tags.manage',
  tags_settings_update: 'tags.manage',
  tags_remove: 'tags.manage',
  // each object's own edit permission is checked by its service (lib/services/object-tags)
  tags_apply: 'tasks.view_own',
  // config as code: every section is gated by its own create/edit permission in
  // lib/services/config (as POST /config/apply, which has no single permission)
  config_apply: 'tasks.view_own',
  // packages (each installed asset also needs its own create/edit permission, checked in lib/services/config)
  packages_create: 'packages.manage',
  packages_update: 'packages.manage',
  packages_delete: 'packages.manage',
  packages_build: 'packages.manage',
  packages_install: 'packages.install',
  packages_upgrade: 'packages.install',
  packages_complete_setup: 'packages.install',
  packages_uninstall: 'packages.install',
  packages_items_add: 'packages.manage',
  packages_items_remove: 'packages.manage',
  packages_install_detach: 'packages.install',
  packages_install_adopt: 'packages.install',
  // extensions (lib/services/extensions; extension-contributed tools: see requiredToolPermission)
  extensions_enable: 'settings.edit',
  extensions_disable: 'settings.edit',
  extensions_settings_update: 'settings.edit',
}

// Read tool name → required view permission (same keys as the matching
// /api/v1 GET endpoints and UI pages).
export const READ_TOOL_PERMISSIONS: Record<string, Permission> = {
  // tasks (the REST task reads need view_all; MCP keeps the UI's broader
  // "own tasks" floor so user-context keys can still read their queue)
  tasks_list: 'tasks.view_own',
  tasks_get: 'tasks.view_own',
  // Task attachments: readers of the task (the download link is audited by the service).
  tasks_attachments_list: 'tasks.view_own',
  tasks_subtasks_list: 'tasks.view_own',
  tasks_attachments_download_url: 'tasks.view_own',
  // The acting person's followed tasks (visibility re-checked per row by the database).
  tasks_following: 'tasks.view_own',
  // The acting person's unread count.
  tasks_unread_count: 'tasks.view_own',
  tasks_viewers_list: 'tasks.view_own',
  // Timeline: run scope or can_view_run_progress / canViewTask, checked in the service (lib/services/run-timeline).
  tasks_timeline: 'tasks.view_own',
  workflows_run_timeline: 'tasks.view_own',
  tasks_priority_summary: 'tasks.view_own',
  // Autocomplete / lookup suggestions for a task the caller can act on
  // (no write; the service checks the task and runs only the stored config).
  tasks_lookup: 'tasks.complete',
  tasks_data_table: 'tasks.complete',
  // workflows
  workflows_catalog: 'workflows.view',
  workflows_preflight: 'workflows.view',
  workflows_validate: 'workflows.view',
  workflows_resolve_dependencies: 'workflows.view',
  workflows_list: 'workflows.view',
  workflows_get: 'workflows.view',
  workflows_versions_list: 'workflows.view',
  workflows_version_get: 'workflows.view',
  workflows_get_definition: 'workflows.view',
  workflows_inputs_get: 'workflows.view',
  // Run lists: view_queue (involved + granted), view_runs (all) — scoped in the tool / service.
  workflows_runs_list: 'workflows.view_queue',
  workflows_run_get: 'workflows.view_queue',
  workflows_instances_list: 'workflows.view_queue',
  trace_get: 'workflows.view_runs',
  // agents
  agents_list: 'agents.view',
  agents_get: 'agents.view',
  agents_runs_list: 'agents.view',
  agent_runs_list: 'agents.view',
  agent_runs_get: 'agents.view',
  agents_job_get: 'agents.view',
  agents_versions_list: 'agents.view',
  agents_eval_cases_list: 'agents.view',
  agents_eval_run_get: 'agents.view',
  agents_eval_runs_list: 'agents.view',
  agents_usage_get: 'agents.view',
  agents_workspace_usage_get: 'agents.view',
  // agent insights: any member; the service decides the scope (own runs / reports / teams led / workspace)
  agents_insights_get: 'tasks.view_own',
  // data
  data_tables_list: 'data.view',
  data_tables_get: 'data.view',
  data_rows_query: 'data.view',
  data_rows_search: 'data.view',
  data_rows_get: 'data.view',
  data_views_get: 'data.view',
  data_views_options: 'data.view',
  data_rows_groups: 'data.view',
  data_rows_children: 'data.view',
  // reports
  reports_query: 'reports.view',
  reports_sources_list: 'reports.view',
  reports_source_get: 'reports.view',
  reports_preview: 'reports.view',
  reports_list: 'reports.view',
  reports_get: 'reports.view',
  reports_export: 'reports.view',
  // integrations
  connectors_list: 'integrations.view',
  connectors_get: 'integrations.view',
  connectors_list_installed: 'integrations.view',
  integrations_list: 'integrations.view',
  integrations_get: 'integrations.view',
  references_list: 'integrations.view',
  references_get: 'integrations.view',
  objects_list: 'integrations.view',
  objects_get: 'integrations.view',
  integration_calls_list: 'integrations.view',
  integration_calls_get: 'integrations.view',
  // governance
  users_list: 'team.view_members',
  users_manager_get: 'team.view_members',
  users_reports: 'team.view_members',
  roles_list: 'team.view_members',
  roles_get: 'team.view_members',
  team_members_list: 'team.view_members',
  teams_list: 'team.view_members',
  teams_get: 'team.view_members',
  // organization: the org-wide reads need org.view; self-scoped reads (your own
  // profile, reports, chain, peers, scope, projects) sit at the floor every role
  // holds and the service requires org.view / projects.view for anyone else
  org_chart: 'org.view',
  org_units_list: 'org.view',
  org_unit_get: 'org.view',
  org_unit_members: 'org.view',
  org_team_tree: 'org.view',
  org_team_members: 'org.view',
  org_export: 'org.view',
  org_person_get: 'tasks.view_own',
  org_subordinates: 'tasks.view_own',
  org_manager_chain: 'tasks.view_own',
  org_peers: 'tasks.view_own',
  org_scope_resolve: 'tasks.view_own',
  // projects (get / members: projects.view, or being on the project — checked in the service)
  apps_list: 'apps.view',
  apps_get: 'apps.view',
  apps_widget_types: 'apps.view',
  apps_pages_list: 'apps.view',
  apps_page_get: 'apps.view',
  apps_access_check: 'apps.view',
  apps_package_preview: 'packages.view',
  apps_rule_types: 'apps.view',
  apps_plan: 'apps.view',
  apps_search: 'apps.view',
  apps_object_details: 'apps.view',
  apps_spec_reference: 'apps.view',
  apps_versions: 'apps.view',
  apps_version_get: 'apps.view',
  apps_compare: 'apps.view',
  projects_list: 'projects.view',
  projects_mine: 'tasks.view_own',
  projects_get: 'tasks.view_own',
  projects_members: 'tasks.view_own',
  audit_log_query: 'team.change_roles', // permission log, as on the governance page
  invitations_list: 'team.invite',
  api_keys_list: 'settings.manage_api_keys',
  object_audit_log_query: 'settings.view', // as the /activity feed
  // decision tables / email templates (workflow building blocks)
  decision_tables_list: 'workflows.view',
  decision_tables_get: 'workflows.view',
  decision_tables_export: 'workflows.view',
  decision_tables_test: 'workflows.view',
  email_templates_list: 'workflows.view',
  email_templates_get: 'workflows.view',
  email_templates_preview: 'workflows.view',
  // reusable task forms and form themes
  forms_list: 'forms.view',
  forms_wizard_list: 'forms.wizard',
  forms_wizard_get: 'forms.wizard',
  // The results page: the owner, the chosen roles / teams or forms.edit (checked in the service).
  forms_wizard_results: 'forms.submit',
  forms_get: 'forms.view',
  forms_draft_get: 'forms.edit',
  forms_data_event: 'forms.edit',
  forms_draft_compare: 'forms.edit',
  forms_draft_reviewers_list: 'forms.edit',
  forms_versions: 'forms.view',
  forms_version_get: 'forms.view',
  forms_usages: 'forms.view',
  data_tables_usages: 'data.view',
  forms_governance_get: 'forms.view',
  forms_anonymous_get: 'forms.view',
  forms_links: 'forms.view',
  forms_system_name_check: 'forms.view',
  anonymous_forms_settings_get: 'settings.view',
  object_permissions_list: 'team.change_roles',
  forms_check_accessibility: 'forms.view',
  forms_data_source: 'forms.view',
  forms_submissions_list: 'forms.submit',
  forms_submission_get: 'forms.submit',
  forms_lookup: 'forms.submit',
  forms_data_table: 'forms.submit',
  form_themes_list: 'forms.view',
  form_themes_get: 'forms.view',
  // extensibility
  workflow_activities_list: 'extensibility.view',
  workflow_activities_get: 'extensibility.view',
  workflow_activities_export: 'extensibility.view',
  workflow_activities_usages: 'extensibility.view',
  workflow_activities_version_get: 'extensibility.view',
  form_controls_list: 'extensibility.view',
  form_controls_get: 'extensibility.view',
  form_controls_version_get: 'extensibility.view',
  form_controls_usages: 'extensibility.view',
  form_controls_export: 'extensibility.view',
  // retention
  retention_policies_list: 'settings.view',
  retention_policies_list_assets: 'settings.view',
  retention_policies_get: 'settings.view',
  // event stream (audit/security categories also need settings.view, checked in lib/services/events)
  events_list: 'observability.view',
  directory_sync_list: 'settings.view',
  directory_sync_get: 'settings.view',
  directory_sync_runs_list: 'settings.view',
  directory_sources_list: 'settings.view',
  importers_list: 'workflows.view',
  importers_analyze: 'workflows.view',
  directory_source_entries: 'settings.view',
  directory_capabilities: 'workflows.view',
  directory_entra_groups_search: 'workflows.view',
  scim_tokens_list: 'settings.view',
  log_destinations_list: 'observability.view',
  log_destinations_get: 'observability.view',
  log_destinations_status: 'observability.view',
  gateways_list: 'integrations.view',
  gateways_get: 'integrations.view',
  // webhooks (reads expose payload mappings and urls: same permission as writes)
  webhooks_list: 'settings.manage_webhooks',
  webhooks_get: 'settings.manage_webhooks',
  // home: the acting person's own rows (tasks.view_own is the floor every role holds)
  home_metrics: 'tasks.view_own',
  home_stats: 'tasks.view_own',
  home_tasks: 'tasks.view_own',
  home_queue: 'tasks.view_own',
  home_following: 'tasks.view_own',
  home_run_progress: 'tasks.view_own',
  home_submissions: 'forms.submit',
  home_favorite_forms: 'forms.submit',
  home_favorite_apps: 'apps.view',
  home_favorite_reports: 'reports.view',
  home_favorites: 'tasks.view_own',
  home_report_widgets: 'reports.view',
  home_report_widget_data: 'reports.view',
  home_workspace_widgets: 'settings.edit',
  // agent insight widgets: anyone may see their own runs; wider scopes are checked per read (lib/services/agent-insights.ts)
  home_agent_widgets: 'tasks.view_own',
  home_agent_widget_data: 'tasks.view_own',
  // workspace theme: readable by any member (REST needs no permission);
  // tasks.view_own is the floor every role holds
  workspace_theme_get: 'tasks.view_own',
  workspace_address_get: 'tasks.view_own',
  workspace_address_check: 'tasks.view_own',
  workspace_embedding_get: 'settings.view',
  task_completion_settings_get: 'tasks.view_own',
  form_sign_in_page_get: 'tasks.view_own',
  sign_in_page_get: 'tasks.view_own',
  workspace_sso_get: 'tasks.view_own',
  workspace_domains_list: 'settings.view',
  tasks_next_step: 'tasks.view_own',
  workspace_theme_presets_list: 'tasks.view_own',
  document_ocr_get: 'settings.view',
  // the service checks settings.view (self-hosted) or instance admin (cloud)
  query_settings_get: 'tasks.view_own',
  // out of office / delegations: the service checks self / manager chain / tasks.manage_delegations
  out_of_office_get: 'tasks.view_own',
  out_of_office_away: 'tasks.view_own',
  delegations_list: 'tasks.view_own',
  delegations_get: 'tasks.view_own',
  // tags: readable by any member (usage counts only what the caller may view)
  tags_list: 'tasks.view_own',
  tags_settings_get: 'tasks.view_own',
  tags_suggest: 'tasks.view_own',
  // the type's view permission is checked in lib/services/tags
  tags_objects: 'tasks.view_own',
  // config export: per-section view permissions are checked in lib/services/config
  config_export: 'tasks.view_own',
  // packages (dry runs: install plan, inspect)
  packages_list: 'packages.view',
  packages_get: 'packages.view',
  packages_preview: 'packages.view',
  packages_contents: 'packages.view',
  packages_assets_search: 'packages.view',
  packages_versions_list: 'packages.view',
  packages_version_get: 'packages.view',
  packages_download: 'packages.view',
  packages_inspect: 'packages.view',
  packages_installs_list: 'packages.view',
  packages_installs_get: 'packages.view',
  packages_install_plan: 'packages.view',
  packages_history: 'packages.view',
  packages_history_get: 'packages.view',
  packages_items_list: 'packages.view',
  extensions_list: 'settings.view',
  extensions_get: 'settings.view',
  extensions_settings_get: 'settings.view',
}

/** Permission a tool needs (mutation or read), or undefined for an unclassified tool. */
export function requiredToolPermission(toolName: string): Permission | undefined {
  return TOOL_PERMISSIONS[toolName] ?? READ_TOOL_PERMISSIONS[toolName] ?? (toolName.startsWith('ext_') ? extensionToolPermission(toolName) as Permission | undefined : undefined)
}

// Tools whose service layer (lib/services/*) writes its own, richer audit row;
// auditToolCall skips them so each mutation is audited exactly once.
// Tests/executions are not audited by the services, so they stay here.
export const AUDITED_IN_SERVICE: ReadonlySet<string> = new Set([
  'home_workspace_widget_share',
  'home_workspace_widget_update',
  'home_workspace_widget_remove',
  'home_workspace_widgets_reorder',
  'out_of_office_set',
  'out_of_office_clear',
  'delegations_create',
  'delegations_update',
  'delegations_delete',
  'delegations_reorder',
  'tags_set_style',
  'tags_reset_style',
  'tags_rename',
  'tags_settings_update',
  'tags_remove',
  'tags_apply',
  'tasks_claim',
  'tasks_attachments_add',
  'tasks_attachments_add_init',
  'tasks_attachments_complete',
  'tasks_attachments_delete',
  'packages_create',
  'extensions_enable',
  'extensions_disable',
  'extensions_settings_update',
  'packages_update',
  'packages_delete',
  'packages_build',
  'packages_install',
  'packages_upgrade',
  'packages_complete_setup',
  'packages_uninstall',
  'packages_items_add',
  'packages_items_remove',
  'packages_install_detach',
  'packages_install_adopt',
  'config_apply',
  'integrations_create',
  'integrations_create_bundle',
  'integrations_import_api_spec',
  'integrations_update',
  'integrations_delete',
  'connectors_create',
  'connectors_update',
  'connectors_delete',
  'references_create',
  'references_update',
  'references_delete',
  'objects_create',
  'objects_update',
  'references_bulk_delete',
  'objects_delete',
  'workflow_activities_create',
  'workflow_activities_update',
  'workflow_activities_delete',
  'workflow_activities_import',
  'workflow_activities_upload',
  'workflow_activities_secrets_set',
  'workflow_activities_test',
  'form_controls_create',
  'form_controls_update',
  'form_controls_delete',
  'form_controls_import',
  'email_templates_create',
  'email_templates_update',
  'email_templates_delete',
  'forms_create',
  'forms_wizard_create',
  'forms_import_infopath',
  'importers_import',
  'forms_wizard_update',
  'forms_update',
  'forms_patch',
  'forms_draft_save',
  'forms_publish',
  'forms_draft_discard',
  'forms_draft_reviewers_add',
  'forms_draft_reviewers_remove',
  'forms_version_restore',
  'forms_duplicate',
  'forms_delete',
  'forms_legal_hold',
  'forms_anonymous_update',
  'forms_anonymous_regenerate',
  'anonymous_forms_settings_update',
  'object_permissions_set',
  'object_permissions_remove',
  'retention_policies_assign',
  'form_themes_create',
  'form_themes_update',
  'form_themes_delete',
  'decision_tables_create',
  'decision_tables_update',
  'decision_tables_delete',
  'decision_tables_import',
  'reports_import',
  'data_tables_create',
  'data_tables_update_schema',
  'data_tables_delete',
  'workflows_create',
  'workflows_update',
  'workflows_layout',
  'workflows_patch',
  'workflows_publish',
  'workflows_delete',
  'workflows_toggle',
  'roles_manage',
  'teams_create',
  'teams_update',
  'teams_delete',
  'teams_add_member',
  'users_manager_set',
  'teams_remove_member',
  'org_person_update',
  'org_person_detach',
  'org_unit_create',
  'org_unit_update',
  'org_unit_delete',
  'org_unit_detach',
  'org_unit_member_add',
  'org_unit_member_remove',
  'org_import',
  'apps_create',
  'apps_update',
  'apps_media_upload',
  'apps_delete',
  'apps_page_create',
  'apps_page_update',
  'apps_page_delete',
  'apps_pages_reorder',
  'apps_access_grant',
  'apps_package',
  'apps_run_rule_action',
  'apps_apply_spec',
  'apps_publish',
  'apps_draft_discard',
  'apps_version_restore',
  'projects_create',
  'projects_update',
  'projects_archive',
  'projects_delete',
  'projects_member_add',
  'projects_member_remove',
  'projects_team_attach',
  'projects_team_detach',
  'invitations_send',
  'invitations_revoke',
  'invitations_resend',
  'api_keys_create',
  'api_keys_revoke',
  'api_keys_delete',
  'webhooks_create',
  'webhooks_update',
  'webhooks_delete',
  'webhooks_rotate',
  'directory_sync_connect',
  'directory_sync_update',
  'directory_sync_disconnect',
  'scim_tokens_create',
  'scim_tokens_rotate',
  'scim_tokens_delete',
  'log_destinations_create',
  'log_destinations_update',
  'log_destinations_delete',
  'log_destinations_reset_cursor',
  'log_destinations_test',
  'workspace_theme_update',
  'workspace_address_set',
  'workspace_embedding_set',
  'gateways_create',
  'gateways_update',
  'gateways_revoke',
  'gateways_add_instance',
  'gateways_revoke_instance',
  'task_completion_settings_update',
  'form_sign_in_page_update',
  'sign_in_page_update',
  'workspace_sso_update',
  'workspace_domains_add',
  'workspace_domains_verify',
  'workspace_domains_remove',
  'workspace_theme_apply_preset',
  'workspace_theme_font_upload',
  'document_ocr_update',
  'document_ocr_remove_key',
  'document_ocr_test',
  'query_settings_update',
  'query_rollups_run',
])

// Category prefix → audit object type (best-effort; some are cast strings that
// aren't in AuditObjectType but are still useful audit rows).
const CATEGORY_AUDIT_TYPE: Record<string, AuditObjectType | string> = {
  agents: 'agent',
  apps: 'app',
  api: 'api_key',
  data: 'data_table',
  decision: 'decision_table',
  directory: 'directory_sync',
  scim: 'directory_sync',
  retention: 'retention_policy',
  workflow_activities: 'workflow_activity',
  form_controls: 'form_control',
  email: 'email_template',
  forms: 'form',
  form: 'form_theme',
  importers: 'workflow',
  roles: 'role',
  teams: 'team',
  org: 'org_unit',
  projects: 'project',
  invitations: 'team',
  integrations: 'integration',
  connectors: 'integration',
  references: 'integration_reference',
  objects: 'integration',
  reports: 'report',
  tasks: 'task',
  workflows: 'workflow',
}

function auditActionFor(toolName: string): AuditAction | string {
  if (toolName.includes('_delete')) return 'delete'
  if (toolName.includes('_publish')) return 'publish'
  if (toolName.includes('_toggle')) return 'toggle'
  if (toolName.includes('_execute') || toolName.includes('_run')) return 'execute'
  if (toolName.includes('_create') || toolName.includes('_import') || toolName.includes('_scaffold') || toolName.includes('_upload')) return 'create'
  if (toolName.includes('_revoke')) return 'revoke'
  if (toolName.includes('_send')) return 'create'
  return 'update'
}

function auditTypeFor(toolName: string): AuditObjectType | string {
  const prefix = toolName.split('_')[0]
  return CATEGORY_AUDIT_TYPE[toolName.startsWith('workflow_activities') ? 'workflow_activities' : toolName.startsWith('form_controls') ? 'form_controls' : prefix] ?? prefix
}

/** Best-effort object id: an *_id arg, an `id` arg, or an id parsed from the result. */
function extractObjectId(args: any, result: any): string {
  if (args && typeof args === 'object') {
    if (typeof args.id === 'string') return args.id
    for (const [k, v] of Object.entries(args)) {
      if (k.endsWith('_id') && typeof v === 'string' && v) return v as string
    }
  }
  try {
    const text = result?.content?.[0]?.text
    if (typeof text === 'string') {
      const parsed = JSON.parse(text)
      const found = findId(parsed)
      if (found) return found
    }
  } catch {
    /* result isn't JSON — ignore */
  }
  return 'unknown'
}

function findId(obj: any, depth = 0): string | null {
  if (!obj || typeof obj !== 'object' || depth > 3) return null
  if (typeof obj.id === 'string') return obj.id
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const nested = findId(v, depth + 1)
      if (nested) return nested
    }
  }
  return null
}

/** True when gating should run (live route sets a permissions array). */
function gatingActive(ctx: McpContext): boolean {
  return Array.isArray((ctx as any).permissions)
}

export function ctxHasPermission(ctx: McpContext, permission: Permission): boolean {
  const perms = (ctx as any).permissions as string[] | undefined
  if (!Array.isArray(perms)) return true // gating disabled
  // Implied permissions count (view_runs ⊃ view_queue) even on a raw list.
  return expandPermissions(perms).includes(permission)
}

/**
 * Enforce the tool's required permission. Returns an mcpErr response to short-circuit
 * with, or null to proceed.
 */
export function checkToolPermission(ctx: McpContext, toolName: string): { content: any[]; isError: true } | null {
  if (!gatingActive(ctx)) return null
  const required = requiredToolPermission(toolName)
  if (!required) return mcpErr(`Forbidden: ${toolName} has no permission mapping`)
  if (ctxHasPermission(ctx, required)) return null
  return mcpErr(`Forbidden: this API key lacks the '${required}' permission required for ${toolName}`)
}

/**
 * Writes that a per-object grant also allows when the caller lacks the
 * tool's role permission — checked per call on the object the arguments
 * name (checkToolObjectGrant), the services checking it again:
 *  - workflow / form: an Edit grant on that workflow or form
 *    (lib/services/design-access.ts) — for the signed-in person only, i.e.
 *    the in-app Agent acting on their behalf (via 'agent'); API keys and
 *    OAuth tokens keep exactly their permissions;
 *  - app: being named as an editor of that app (lib/services/apps.ts) — any
 *    credential acting as that person.
 */
export const OBJECT_GRANT_TOOLS: Readonly<Record<string, { object: 'workflow' | 'form' | 'app'; idArg: string }>> = {
  workflows_update: { object: 'workflow', idArg: 'workflow_id' },
  workflows_layout: { object: 'workflow', idArg: 'workflow_id' },
  workflows_patch: { object: 'workflow', idArg: 'workflow_id' },
  forms_update: { object: 'form', idArg: 'form_id' },
  forms_patch: { object: 'form', idArg: 'form_id' },
  forms_draft_save: { object: 'form', idArg: 'form_id' },
  apps_update: { object: 'app', idArg: 'app_id' },
  apps_media_upload: { object: 'app', idArg: 'app_id' },
  apps_page_create: { object: 'app', idArg: 'app_id' },
  apps_page_update: { object: 'app', idArg: 'app_id' },
  apps_page_delete: { object: 'app', idArg: 'app_id' },
  apps_pages_reorder: { object: 'app', idArg: 'app_id' },
  apps_apply_spec: { object: 'app', idArg: 'app_id' },
  apps_publish: { object: 'app', idArg: 'app_id' },
  apps_draft_discard: { object: 'app', idArg: 'app_id' },
  apps_version_restore: { object: 'app', idArg: 'app_id' },
}

/**
 * The per-object path of the gate: true when the tool is in
 * OBJECT_GRANT_TOOLS and the caller holds the grant on the object its
 * arguments name. Never throws (false: the role permission's refusal stands).
 */
export async function checkToolObjectGrant(ctx: McpContext, toolName: string, args: any): Promise<boolean> {
  const spec = OBJECT_GRANT_TOOLS[toolName]
  if (!spec || !gatingActive(ctx) || !ctx.actingUserId || ctx.keyType !== 'user') return false
  const id = typeof args?.[spec.idArg] === 'string' ? args[spec.idArg].trim() : ''
  if (!id) return false
  try {
    const { fromMcpContext } = await import('@/lib/services/context')
    const svc = fromMcpContext(ctx)
    if (spec.object === 'app') {
      const { loadApp } = await import('@/lib/services/apps')
      await loadApp(svc, id, 'edit')
      return true
    }
    if (ctx.via !== 'agent') return false
    const { canDesignObject } = await import('@/lib/services/design-access')
    return await canDesignObject(svc, spec.object, id)
  } catch {
    return false
  }
}

/** Emit a fire-and-forget audit row for a successful mutation. No-op for reads/standalone. */
export function auditToolCall(ctx: McpContext, toolName: string, args: any, result: any): void {
  if (!TOOL_PERMISSIONS[toolName]) return // only audit mutations
  if (AUDITED_IN_SERVICE.has(toolName)) return // the service already wrote the row
  if (result?.isError) return
  const supabase = (ctx as any).supabase
  if (!ctx?.tenantId || typeof supabase?.from !== 'function') return

  void writeAudit({
    supabase,
    tenantId: ctx.tenantId,
    actorId: ctx.actingUserId ?? null,
    objectType: auditTypeFor(toolName) as AuditObjectType,
    objectId: extractObjectId(args, result),
    action: auditActionFor(toolName),
    summary: `MCP: ${toolName}`,
    metadata: { via: 'mcp', tool: toolName, key_type: (ctx as any).keyType ?? null, ...(ctx.via === 'agent' ? { agent: true } : {}) },
  })
}
