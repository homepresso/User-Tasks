import { MCP_CORE_TOOL_DESCRIPTIONS } from '@/lib/mcp/descriptions'

export const mcpDescriptionGolden = {
  workflows_preflight: MCP_CORE_TOOL_DESCRIPTIONS.workflows_preflight,
  workflows_validate: MCP_CORE_TOOL_DESCRIPTIONS.workflows_validate,
  workflows_layout: MCP_CORE_TOOL_DESCRIPTIONS.workflows_layout,
  workflows_patch: MCP_CORE_TOOL_DESCRIPTIONS.workflows_patch,
  forms_patch: MCP_CORE_TOOL_DESCRIPTIONS.forms_patch,
  retention_policies_create: MCP_CORE_TOOL_DESCRIPTIONS.retention_policies_create,
  workflow_activities_create: MCP_CORE_TOOL_DESCRIPTIONS.workflow_activities_create,
  reports_create: MCP_CORE_TOOL_DESCRIPTIONS.reports_create,
  org_scope_resolve: MCP_CORE_TOOL_DESCRIPTIONS.org_scope_resolve,
  projects_members: MCP_CORE_TOOL_DESCRIPTIONS.projects_members,
  tasks_follow: MCP_CORE_TOOL_DESCRIPTIONS.tasks_follow,
  tasks_following: MCP_CORE_TOOL_DESCRIPTIONS.tasks_following,
  tasks_add_subtask: MCP_CORE_TOOL_DESCRIPTIONS.tasks_add_subtask,
  forms_wizard_create: MCP_CORE_TOOL_DESCRIPTIONS.forms_wizard_create,
  apps_media_upload: MCP_CORE_TOOL_DESCRIPTIONS.apps_media_upload,
  apps_update: MCP_CORE_TOOL_DESCRIPTIONS.apps_update,
  home_report_widget_add: MCP_CORE_TOOL_DESCRIPTIONS.home_report_widget_add,
  home_workspace_widget_share: MCP_CORE_TOOL_DESCRIPTIONS.home_workspace_widget_share,
} as const
