import type { Permission } from './permissions'
import { hasExtensibilityFeatureAccess } from './extensibility-access'

export type RouteRule = {
  prefix: string
  anyOf?: Permission[]
  allOf?: Permission[]
}

/**
 * Page guards, first match wins (so a more specific prefix comes first). The
 * shell renders "Not authorized" for a page the person may not open; the
 * data behind every page is enforced again server-side (ui-reads `perm`,
 * services, RLS). Every app/(dashboard) page must match a rule here or be
 * listed in OPEN_ROUTES (__tests__/route-guards.test.ts).
 */
export const ROUTE_RULES: RouteRule[] = [
  { prefix: '/settings/governance', allOf: ['team.change_roles'] },
  { prefix: '/settings/oauth-apps', allOf: ['settings.manage_api_keys'] },
  { prefix: '/settings/github-sync', anyOf: ['sync.view', 'settings.view'] },
  { prefix: '/settings/sso', allOf: ['settings.view'] },
  { prefix: '/settings/theme', allOf: ['settings.view'] },
  { prefix: '/settings/tags', anyOf: ['settings.view', 'tags.manage'] },
  { prefix: '/settings/out-of-office', anyOf: ['tasks.view_own', 'tasks.view_all'] },
  { prefix: '/settings/api-keys', allOf: ['settings.manage_api_keys'] },
  { prefix: '/settings/webhooks', allOf: ['settings.manage_webhooks'] },
  { prefix: '/settings/invitations', allOf: ['team.invite'] },
  { prefix: '/settings/mcp', allOf: ['settings.view'] },
  { prefix: '/settings/logs', allOf: ['settings.view'] },
  { prefix: '/settings/log-export', allOf: ['observability.view'] },
  { prefix: '/settings/gateways', allOf: ['integrations.view'] },
  { prefix: '/settings/embedding', allOf: ['settings.view'] },
  { prefix: '/settings/document-ocr', allOf: ['settings.view'] },
  { prefix: '/settings/assistants', allOf: ['assistants.manage'] },
  { prefix: '/settings/packages', allOf: ['packages.view'] },
  { prefix: '/packages', allOf: ['packages.view'] },
  { prefix: '/activity', allOf: ['settings.view'] },
  { prefix: '/team', allOf: ['team.view_members'] },
  { prefix: '/org/manage', anyOf: ['org.manage', 'projects.manage'] },
  { prefix: '/org', anyOf: ['org.view', 'projects.view'] },
  { prefix: '/agents', allOf: ['agents.view'] },
  { prefix: '/integrations', allOf: ['integrations.view'] },
  { prefix: '/extensibility', allOf: ['extensibility.view'] },
  // Queue and run pages: involved-only with view_queue, everything with
  // view_runs (which implies view_queue) — scoped server-side (lib/services/run-visibility).
  { prefix: '/automations/queue', allOf: ['workflows.view_queue'] },
  { prefix: '/automations/runs', allOf: ['workflows.view_queue'] },
  { prefix: '/automations/rules', allOf: ['workflows.view'] },
  // A new form is created in the designer page (forms.edit); a saved form's page opens with
  // forms.view (read only without forms.edit, which the services enforce on save).
  { prefix: '/automations/forms/new', allOf: ['forms.view', 'forms.edit'] },
  { prefix: '/automations/forms', allOf: ['forms.view'] },
  // The form wizard (build) and a wizard form's results page (the owner and
  // the people chosen in the wizard — checked server-side, lib/services/form-wizard).
  { prefix: '/forms/wizard', allOf: ['forms.wizard'] },
  { prefix: '/forms/results', allOf: ['forms.submit'] },
  { prefix: '/f', allOf: ['forms.submit'] },
  { prefix: '/fill', allOf: ['forms.submit'] },
  { prefix: '/form', allOf: ['forms.submit'] },
  { prefix: '/automations', allOf: ['workflows.view'] },
  // Workspace-wide analytics need the domain's permission on top of reports.view.
  { prefix: '/reports/tasks', allOf: ['reports.view', 'tasks.view_all'] },
  { prefix: '/reports/workflows', allOf: ['reports.view', 'workflows.view_runs'] },
  { prefix: '/reports/integrations', allOf: ['reports.view', 'integrations.view'] },
  { prefix: '/reports/business-rules', allOf: ['reports.view', 'workflows.view'] },
  { prefix: '/reports/retention', allOf: ['reports.view'], anyOf: ['team.change_roles', 'settings.view'] },
  { prefix: '/reports/builder', allOf: ['reports.view', 'reports.create'] },
  { prefix: '/reports', allOf: ['reports.view'] },
  // Apps: each app's audience and editors decide (lib/services/apps.ts); the page needs Use apps or Build apps.
  { prefix: '/apps', anyOf: ['apps.view', 'apps.manage'] },
  { prefix: '/data', allOf: ['data.view'] },
  // Task tracker: Following for everyone with task access (followed and shared-with-me tasks); its other tabs read tasks.assigned (tasks.view_all).
  { prefix: '/tasks/assigned', anyOf: ['tasks.view_own', 'tasks.view_all'] },
  { prefix: '/tasks/new', allOf: ['tasks.create'] },
  { prefix: '/tasks', anyOf: ['tasks.view_own', 'tasks.view_all'] },
]

/**
 * Pages every signed-in member may open (no rule), each with the reason. The
 * pages themselves only show the person's own data or gate their controls.
 */
export const OPEN_ROUTES: Readonly<Record<string, string>> = {
  '/home': 'Landing page: own tasks, followed runs, own submissions (services scope to the person)',
  '/home/runs/[id]': "A run's progress: visibleRun / can_view_run_progress (started it, own submission, own task, or workflows.view_runs)",
  '/timeline/[runId]': "A run's timeline: run scope or can_view_run_progress (lib/services/run-timeline) — not found otherwise",
  '/onboarding': 'First-run workspace setup; its writes need settings.edit',
  '/settings': 'Settings home: personal profile and preferences; workspace tabs gate on settings.view / settings.edit',
  '/settings/infrastructure': 'Instance admin only — enforced server-side (viewerCanSeeInfrastructure), not a workspace permission',
  '/settings/limits': 'Instance limits: instance admin only — enforced server-side (viewerCanSeeInfrastructure); every action re-checks (app/actions/limits.ts)',
  '/settings/setup': 'Setup wizard: instance admin only — enforced server-side (viewerCanSeeInfrastructure); every action re-checks',
  '/settings/workspace-dns': 'Instance admin only — enforced server-side (viewerCanSeeInfrastructure)',
  '/settings/query': 'Query settings: self-hosted needs settings.view (settings.edit to change); the hosted sandbox is instance admin only, 404 otherwise — enforced server-side (lib/services/query-settings, queryPageAccess)',
  '/settings/licence': 'Instance admin only — enforced server-side (viewerCanSeeInfrastructure); every licence action re-checks',
  '/settings/gallery-review': 'Gallery moderators only — enforced server-side (requireModerator)',
  '/settings/requests': 'Team requests: instance admin only — enforced server-side (lib/services/team-requests, viewerCanSeeInfrastructure); every action re-checks',
  '/dev/ui': 'Style guide; notFound() in production',
  '/forms/[id]/draft-preview': 'A form draft preview: editors (forms.edit) and the people / teams it is shared with — enforced server-side (getDraftPreview), 404 for anyone else',
  '/agents/[id]/runs/[runId]': 'One agent run: readable with agents.view or by the person it acted for / who started it (RLS on agent_runs)',
  '/settings/extensions': 'Extensions in this build: reading needs settings.view, enabling / disabling settings.edit — enforced server-side (lib/services/extensions)',
  '/settings/extensions/[ext]/[page]': 'One typed settings page of an extension: workspace pages need settings.view / settings.edit, instance pages an instance admin, personal pages any member — enforced server-side (lib/services/extensions)',
  '/x/[ext]/[[...path]]': "An extension's custom page: the extension must be enabled and licensed in the workspace and the page's manifest guard (permission, licence feature, setting) must pass — checked server-side before rendering, not found otherwise",
}

const AGENT_RUN_PAGE = /^\/agents\/[0-9a-f-]{36}\/runs\/[0-9a-f-]{36}\/?$/i

function matchesPrefix(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`)
}

export function canAccessPath(pathname: string, permissions: Iterable<string>) {
  const permissionSet = permissions instanceof Set ? permissions : new Set(permissions)
  if (matchesPrefix(pathname, '/extensibility')) {
    return hasExtensibilityFeatureAccess(permissionSet)
  }
  // One agent run's page: anyone signed in may open it — the run record is
  // readable with agents.view, or by the person the run acted for / who
  // started it (RLS on agent_runs, migration 20261124000000); others get
  // "not found".
  if (AGENT_RUN_PAGE.test(pathname)) return true
  const rule = ROUTE_RULES.find((candidate) => matchesPrefix(pathname, candidate.prefix))
  if (!rule) return true
  if (rule.allOf && !rule.allOf.every((permission) => permissionSet.has(permission))) return false
  if (rule.anyOf && !rule.anyOf.some((permission) => permissionSet.has(permission))) return false
  return true
}
