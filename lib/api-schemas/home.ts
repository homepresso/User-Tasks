import { z } from 'zod'
import { defineEndpoint } from './registry'
import { idParams, itemResponse, listResponse, looseObject, paginationQuery } from './common'
import { DESKTOP_COLS, HOME_WIDGET_IDS, MAX_LAYOUT_BYTES, ROW_PX, homeLayoutInputSchema } from '@/lib/home/layout'
import { HOME_AGENT_WIDGET_TYPES, MAX_HOME_AGENT_WIDGETS, addAgentWidgetInputSchema, updateAgentWidgetInputSchema } from '@/lib/home/agent-widgets'
import {
  MAIN_REPORT_WIDGET, MAX_PERSONAL_REPORT_WIDGETS, MAX_WORKSPACE_REPORT_WIDGETS, addReportWidgetInputSchema, shareReportWidgetInputSchema,
  updateReportWidgetInputSchema, updateWorkspaceWidgetInputSchema,
} from '@/lib/home/report-widgets'

/*
 * Home: the calling person's metrics, submissions (with the progress of the
 * runs they started), followed runs, favourite forms and claimable tasks.
 * Everything is the caller's own, so these need a user-bound credential
 * (a tenant-wide key gets 403).
 */

const tags = ['Home']
const PERSONAL = 'Personal: needs a credential bound to a user (tenant-wide keys get 403).'
const progressStatus = z.enum(['all', 'active', 'completed', 'failed']).optional().describe('all (default), active (running, waiting or starting), completed, failed (failed or cancelled)')
const STAGE_NOTE = 'Each item has status (queued, running, waiting, completed, failed, cancelled, none), status_label ("Waiting on Manager approval"), stages [{ node_id, name, assignees [{ id, name }], team, since, due_date }] (where the run is and who has it) and people (names).'

export const getHomeMetricsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/metrics', operationId: 'getHomeMetrics', tags,
  summary: 'The Home cards: my tasks, my submissions in progress, runs I follow', permission: null,
  description: `tasks { open, overdue, sla_breached, completed_30d, queue } (null without tasks.view_own), submissions { in_progress, completed_30d, submitted_30d } (null without forms.submit), following { active, updated_today, total }. ${PERSONAL}`,
  response: z.looseObject({ tasks: looseObject.nullable(), submissions: looseObject.nullable(), following: looseObject }),
  cli: { resource: 'home', verb: 'metrics' },
})

export const getHomeStatsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/stats', operationId: 'getHomeStats', tags,
  summary: 'My activity over 7, 30 or 90 days: tasks completed, decisions, durations, on time, submissions', permission: null,
  description: `The Home "My activity" charts, computed on the server for the calling person only. period (default 30d) and timezone (day / week buckets; default your profile's time zone, else UTC; 90d uses ISO weeks starting Monday). tasks (null without tasks.view_own): period { days, unit, timezone, start, end }, completed { total, buckets [{ start, count, median_s, p90_s }] }, decisions { total, approved, rejected, returned, approval_rate (approve ÷ decisions; null when none), non_decision, groups [{ kind, label, count }], non_decision_labels }, durations { count, median_s, p90_s, pickup { count, median_s, p90_s } } (assigned → completed / accepted, seconds), on_time { with_deadline, on_time, late, no_deadline, rate } (due date, else the run's SLA), top_processes [{ workflow_id, name, count }]. submissions (null without forms.submit): { total, completed, in_progress, failed, cancelled, no_process, median_s, p90_s } (submitted → process completed). Outcome kinds: approve, reject, return, other (a choice between two or more outcomes), completion (not a decision). ${PERSONAL}`,
  query: z.object({
    period: z.enum(['7d', '30d', '90d']).optional().describe('7d, 30d (default) or 90d'),
    timezone: z.string().max(64).optional().describe('IANA time zone for day / week buckets, e.g. Pacific/Auckland'),
  }),
  response: z.looseObject({ period: z.number(), timezone: z.string(), tasks: looseObject.nullable(), submissions: looseObject.nullable() }),
  cli: { resource: 'home', verb: 'stats' },
})

export const listMySubmissionsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/submissions', operationId: 'listMySubmissions', tags,
  summary: 'Forms I submitted, with the process each one started and where it is now', permission: 'forms.submit',
  description: `Newest first. Task-form submissions are task completions and are not listed. Each carries \`submission\`, the metadata workflows see as {{submission.*}} (reference, submitted_at, submitted_by, form { id, name, version }, source). ${STAGE_NOTE} ${PERSONAL}`,
  query: paginationQuery.extend({ search: z.string().max(200).optional().describe('Form or process name contains'), status: progressStatus }),
  response: listResponse('submissions'), listKey: 'submissions',
  cli: { resource: 'home', verb: 'submissions' },
})

export const listFollowedRunsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/following', operationId: 'listFollowedRuns', tags,
  summary: 'Workflow runs I follow, with where they are and who has them', permission: null,
  description: `Active runs first, then by last update. Runs I start (form submissions included) are followed automatically unless auto_follow_runs is off (PATCH /home/preferences). ${STAGE_NOTE} ${PERSONAL}`,
  query: paginationQuery.extend({ search: z.string().max(200).optional().describe('Process name or run title contains'), status: progressStatus }),
  response: listResponse('runs'), listKey: 'runs',
  cli: { resource: 'home', verb: 'following' },
})

export const followRunEndpoint = defineEndpoint({
  method: 'PUT', path: '/home/following/{id}', operationId: 'followRun', tags,
  summary: 'Follow a workflow run', permission: null,
  description: `You can follow a run you started, one your form submission started, one you have a task in, or any run with workflows.view_runs (404 otherwise). Idempotent. ${PERSONAL}`,
  params: idParams, response: z.looseObject({ run_id: z.string(), following: z.boolean() }),
  cli: { resource: 'home', verb: 'follow', positional: ['id'] },
})

export const unfollowRunEndpoint = defineEndpoint({
  method: 'DELETE', path: '/home/following/{id}', operationId: 'unfollowRun', tags,
  summary: 'Stop following a workflow run', permission: null, description: `Idempotent. ${PERSONAL}`,
  params: idParams, response: z.looseObject({ run_id: z.string(), following: z.boolean() }),
  cli: { resource: 'home', verb: 'unfollow', positional: ['id'] },
})

export const getRunProgressEndpoint = defineEndpoint({
  method: 'GET', path: '/home/runs/{id}/progress', operationId: 'getRunProgress', tags,
  summary: 'A run\'s progress (the submitter-safe flow view)', permission: null,
  description: `For a run you can see (as for following): run { status, status_label, started_at, completed_at, updated_at }, process { name }, flow { nodes (id, type, label, position — no configs), edges, sections, overlay (per-step status) }, stages (where it is now), steps (its tasks: name, status, assignees, team, dates), tasks (its User Tasks with people, history and your per-task can_open / can_act — see GET /workflows/runs/{id}) and submission (when it was your form). Never step configs, outputs, errors, variables or form values. ${PERSONAL}`,
  params: idParams, response: itemResponse('progress'),
  cli: { resource: 'home', verb: 'progress', positional: ['id'] },
})

export const listFavoriteFormsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/favorite-forms', operationId: 'listFavoriteForms', tags,
  summary: 'My favourite forms (that I can still open), alphabetical', permission: null,
  description: `A favourite is hidden while you cannot open the form (no forms.submit). ${PERSONAL}`,
  response: listResponse('forms'), listKey: 'forms',
  cli: { resource: 'home', verb: 'favorites' },
})

export const favoriteFormEndpoint = defineEndpoint({
  method: 'PUT', path: '/home/favorite-forms/{id}', operationId: 'favoriteForm', tags,
  summary: 'Star a form', permission: 'forms.submit', description: `Only forms you can open (404 otherwise). Idempotent. ${PERSONAL}`,
  params: idParams, response: z.looseObject({ form_id: z.string(), favorite: z.boolean() }),
  cli: { resource: 'home', verb: 'favorite', positional: ['id'] },
})

export const unfavoriteFormEndpoint = defineEndpoint({
  method: 'DELETE', path: '/home/favorite-forms/{id}', operationId: 'unfavoriteForm', tags,
  summary: 'Unstar a form', permission: null, description: `Idempotent. ${PERSONAL}`,
  params: idParams, response: z.looseObject({ form_id: z.string(), favorite: z.boolean() }),
  cli: { resource: 'home', verb: 'unfavorite', positional: ['id'] },
})

const preferences = z.looseObject({ auto_follow_runs: z.boolean() })

export const getHomePreferencesEndpoint = defineEndpoint({
  method: 'GET', path: '/home/preferences', operationId: 'getHomePreferences', tags,
  summary: 'My Home preferences (auto-follow)', permission: null, description: PERSONAL,
  response: itemResponse('preferences', preferences),
  cli: { resource: 'home', verb: 'preferences' },
})

export const updateHomePreferencesEndpoint = defineEndpoint({
  method: 'PATCH', path: '/home/preferences', operationId: 'updateHomePreferences', tags,
  summary: 'Change my Home preferences', permission: null,
  description: `auto_follow_runs (default true): follow the runs you start, form submissions included. Runs already followed stay followed. ${PERSONAL}`,
  body: z.object({ auto_follow_runs: z.boolean().optional() }),
  response: itemResponse('preferences', preferences),
  cli: { resource: 'home', verb: 'set-preferences' },
})

const LAYOUT_NOTE = `layout { items [{ id, w, h }] (visible widgets in reading order; w = columns of the ${DESKTOP_COLS}-column desktop grid, h = rows of ${ROW_PX}px), hidden [ids] }, customised (false = the default layout), updated_at, grid { columns, row_px, gap_px } and widgets [{ id, title, group, available, default, min, max }]. Widget ids: ${HOME_WIDGET_IDS.join(', ')}, plus report widgets: report:<key> (mine, from /home/report-widgets) and ws:<key> (the workspace library's), and agent insight widgets: agent:<key> (mine, from /home/agent-widgets; agent:starter is the starter Agent KPIs tile, on the default layout of people who ran agents in the last 30 days or may read the workspace's agent insights). report_widgets [{ id, source, key, title, kind, available, w, h, report_id, report_name, widget_id, default_on, locked }] and agent_widgets [{ id, key, type, title, title_override, config, w, h, starter, default_on }] describe them. Stored per person and per workspace; tablets derive their widths from these and phones stack the same order.`
const layoutResponse = z.looseObject({ layout: z.looseObject({ items: z.array(z.looseObject({ id: z.string(), w: z.number(), h: z.number() })), hidden: z.array(z.string()) }), customised: z.boolean(), updated_at: z.string().nullable(), grid: looseObject, widgets: z.array(looseObject) })

export const getHomeLayoutEndpoint = defineEndpoint({
  method: 'GET', path: '/home/layout', operationId: 'getHomeLayout', tags,
  summary: 'My Home layout in this workspace: widget order, sizes and hidden widgets', permission: null,
  description: `${LAYOUT_NOTE} ${PERSONAL}`,
  response: layoutResponse,
  cli: { resource: 'home', verb: 'layout' },
})

export const updateHomeLayoutEndpoint = defineEndpoint({
  method: 'PUT', path: '/home/layout', operationId: 'updateHomeLayout', tags,
  summary: 'Save my Home layout in this workspace', permission: null,
  description: `Replaces the layout. Known widget ids only, each at most once; sizes are clamped to each widget's min / max; widgets you leave out of both items and hidden are put back in their default spot. At most ${MAX_LAYOUT_BYTES} bytes. Returns the saved layout (as GET). ${PERSONAL}`,
  body: homeLayoutInputSchema,
  response: layoutResponse,
  cli: { resource: 'home', verb: 'set-layout' },
})

export const resetHomeLayoutEndpoint = defineEndpoint({
  method: 'DELETE', path: '/home/layout', operationId: 'resetHomeLayout', tags,
  summary: 'Reset my Home layout in this workspace to the default', permission: null,
  description: `Other workspaces keep their layouts. Idempotent. Returns the default layout (as GET). ${PERSONAL}`,
  response: layoutResponse,
  cli: { resource: 'home', verb: 'reset-layout' },
})

export const listMyHomeTasksEndpoint = defineEndpoint({
  method: 'GET', path: '/home/tasks', operationId: 'listMyHomeTasks', tags,
  summary: 'My open tasks with their process and stage', permission: 'tasks.view_own',
  description: `Open tasks assigned to me that I have accepted or that were added straight to my list. By default not those still waiting for my acceptance (see /home/queue) — unchanged for existing callers. With include_pending=true also those (assigned to me, or a pending collaboration), as the app's My tasks shows them: each with action "accept" and awaiting_acceptance true (accept / decline: POST /tasks/{id}/action); my teams' unclaimed tasks stay in /home/queue. Each has process { workflow_id, name }, stage (the step's name), due_date, overdue, sla_status, priority and assigned_at. ${PERSONAL}`,
  query: paginationQuery.extend({
    search: z.string().max(200).optional().describe('Title contains'),
    sort: z.enum(['due', 'priority', 'newest']).optional().describe('due (default, soonest first), priority, newest'),
    include_pending: z.enum(['true', 'false']).optional().describe('true: also tasks waiting for my acceptance (awaiting_acceptance true, action accept), as the app\'s My tasks lists them. Default false.'),
  }),
  response: listResponse('tasks'), listKey: 'tasks',
  cli: { resource: 'home', verb: 'tasks' },
})

export const listQueueTasksEndpoint = defineEndpoint({
  method: 'GET', path: '/home/queue', operationId: 'listHomeQueue', tags,
  summary: 'Tasks I can take: waiting for my acceptance, or unassigned in my teams', permission: 'tasks.view_own',
  description: `The tasks the app's My tasks list shows with status Queued (whether a new task is queued follows the assignee's queue rules). Each has action: accept (POST /tasks/{id}/action with accept) or claim (POST /tasks/{id}/claim). ${PERSONAL}`,
  query: paginationQuery.extend({ search: z.string().max(200).optional().describe('Title contains') }),
  response: listResponse('tasks'), listKey: 'tasks',
  cli: { resource: 'home', verb: 'queue' },
})

const FAVORITE_APP_ACCESS = 'A favourite is listed only while you can open the app (its audience, an editor, or apps.manage); one you lost access to is hidden and comes back with access.'
const favoriteApp = z.looseObject({
  id: z.string(), slug: z.string(), name: z.string(), subtitle: z.string().nullable(), icon: z.string().nullable(), color: z.string().nullable(),
  home_page: z.string().nullable(), position: z.number(), expanded: z.boolean(), favorited_at: z.string().nullable(),
})
const favoriteAppsList = z.looseObject({ apps: z.array(favoriteApp), total: z.number(), max: z.number(), migration_pending: z.boolean().optional() })
const favoriteAppResult = z.looseObject({ app_id: z.string(), favorite: z.boolean() })

export const listFavoriteAppsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/favorite-apps', operationId: 'listFavoriteApps', tags,
  summary: 'My favourite apps (side menu Favourites), in my order', permission: null,
  description: `Per workspace. Each app: id, slug, name, subtitle, icon, color, home_page, position, expanded (its navigation is shown open in the side menu), favorited_at. max is the most favourites you can have (20). ${FAVORITE_APP_ACCESS} ${PERSONAL}`,
  response: favoriteAppsList, listKey: 'apps',
  cli: { resource: 'home', verb: 'favorite-apps' },
})

export const favoriteAppEndpoint = defineEndpoint({
  method: 'PUT', path: '/home/favorite-apps/{id}', operationId: 'favoriteApp', tags,
  summary: 'Add an app to my favourites', permission: null,
  description: `id: the app's id or slug. Only apps you can open (404 otherwise); a new favourite goes last; at most 20. Idempotent. ${PERSONAL}`,
  params: idParams, response: favoriteAppResult,
  cli: { resource: 'home', verb: 'favorite-app', positional: ['id'] },
})

export const updateFavoriteAppEndpoint = defineEndpoint({
  method: 'PATCH', path: '/home/favorite-apps/{id}', operationId: 'updateFavoriteApp', tags,
  summary: 'Show a favourite app\'s navigation open or closed in the side menu', permission: null,
  description: `id: the app's id or slug; 404 when it is not one of your favourites. ${PERSONAL}`,
  params: idParams, body: z.object({ expanded: z.boolean().describe('true: the app\'s pages are listed under it in the side menu') }),
  response: z.looseObject({ app_id: z.string(), expanded: z.boolean() }),
  cli: { resource: 'home', verb: 'expand-favorite-app', positional: ['id'] },
})

export const unfavoriteAppEndpoint = defineEndpoint({
  method: 'DELETE', path: '/home/favorite-apps/{id}', operationId: 'unfavoriteApp', tags,
  summary: 'Remove an app from my favourites', permission: null,
  description: `id: the app's id or slug. Works after you lost access to the app. Idempotent. ${PERSONAL}`,
  params: idParams, response: favoriteAppResult,
  cli: { resource: 'home', verb: 'unfavorite-app', positional: ['id'] },
})

export const reorderFavoriteAppsEndpoint = defineEndpoint({
  method: 'PUT', path: '/home/favorite-apps/order', operationId: 'reorderFavoriteApps', tags,
  summary: 'Reorder my favourite apps', permission: null,
  description: `ids: app ids in the order you want them; favourites not listed keep their order after them, ids that are not favourites are ignored. Returns the list as shown. ${PERSONAL}`,
  body: z.object({ ids: z.array(z.string()).max(500).describe('App ids, first to last') }),
  response: favoriteAppsList,
  cli: { resource: 'home', verb: 'reorder-favorite-apps' },
})

const FAVORITE_REPORT_ACCESS = 'A favourite is listed only while you can see the report (your own or a shared one, reports.view, object grants, and sources you may read); one you lost access to is hidden — its name is never returned — and comes back with access.'
const favoriteReport = z.looseObject({
  id: z.string(), name: z.string(), visualization: z.string().nullable(), position: z.number(), favorited_at: z.string().nullable(),
})
const favoriteReportsList = z.looseObject({ reports: z.array(favoriteReport), total: z.number(), max: z.number(), migration_pending: z.boolean().optional() })
const favoriteReportResult = z.looseObject({ report_id: z.string(), favorite: z.boolean() })

export const listFavoriteReportsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/favorite-reports', operationId: 'listFavoriteReports', tags,
  summary: 'My favourite reports (side menu Favourites), in my order', permission: null,
  description: `Per workspace. Each report: id, name, visualization (its chart type: the menu icon), position, favorited_at. position shares one order with /home/favorite-apps (the side menu lists both, merged by position: see /home/favorites). max is the most favourite reports you can have (20). ${FAVORITE_REPORT_ACCESS} ${PERSONAL}`,
  response: favoriteReportsList, listKey: 'reports',
  cli: { resource: 'home', verb: 'favorite-reports' },
})

export const favoriteReportEndpoint = defineEndpoint({
  method: 'PUT', path: '/home/favorite-reports/{id}', operationId: 'favoriteReport', tags,
  summary: 'Add a report to my favourites', permission: null,
  description: `id: the saved report's id. Only reports you can see (404 otherwise); a new favourite goes last in the side menu; at most 20. Idempotent. ${PERSONAL}`,
  params: idParams, response: favoriteReportResult,
  cli: { resource: 'home', verb: 'favorite-report', positional: ['id'] },
})

export const unfavoriteReportEndpoint = defineEndpoint({
  method: 'DELETE', path: '/home/favorite-reports/{id}', operationId: 'unfavoriteReport', tags,
  summary: 'Remove a report from my favourites', permission: null,
  description: `id: the saved report's id. Works after you lost access to the report. Idempotent. ${PERSONAL}`,
  params: idParams, response: favoriteReportResult,
  cli: { resource: 'home', verb: 'unfavorite-report', positional: ['id'] },
})

const favoriteMenuItem = z.looseObject({
  kind: z.enum(['app', 'report']), id: z.string(), name: z.string(), position: z.number(), favorited_at: z.string().nullable(),
})
const favoritesMenu = z.looseObject({ items: z.array(favoriteMenuItem), total: z.number(), migration_pending: z.boolean().optional() })

export const listFavoritesEndpoint = defineEndpoint({
  method: 'GET', path: '/home/favorites', operationId: 'listFavorites', tags,
  summary: 'My side menu Favourites: favourite apps and reports in one order', permission: null,
  description: `Per workspace. items: each with kind (app or report), id, name, position, favorited_at, and the fields of /home/favorite-apps (kind app) or /home/favorite-reports (kind report). Only apps you can open and reports you can see. ${PERSONAL}`,
  response: favoritesMenu, listKey: 'items',
  cli: { resource: 'home', verb: 'favorites-menu' },
})

export const reorderFavoritesEndpoint = defineEndpoint({
  method: 'PUT', path: '/home/favorites/order', operationId: 'reorderFavorites', tags,
  summary: 'Reorder my side menu Favourites (apps and reports together)', permission: null,
  description: `items: favourites as "app:<id>" or "report:<id>", in the order you want them; favourites not listed keep their order after them, entries that are not favourites are ignored. Returns the list as shown. ${PERSONAL}`,
  body: z.object({ items: z.array(z.string().max(200)).max(1000).describe('app:<id> / report:<id>, first to last') }),
  response: favoritesMenu,
  cli: { resource: 'home', verb: 'reorder-favorites' },
})

/* ── Report widgets on Home ── */

const REPORT_WIDGET_NOTE = `A Home report widget references one widget of a saved report — a summary chart or number card (its chart id) or ${MAIN_REPORT_WIDGET} (the report's main chart or table) — and re-runs it live with the caller's own access (reports.view, the report shared or theirs, its object grants and its sources' permissions). The report's query, filters and formatting stay the report's. filters: mode all (the report's saved filters) or filtered — conditions on the report's fields whose values are static, the logged-in user (id / email / name / my teams), a date or a date range (relative ones in the viewer's time zone); they are ANDed onto the report's filters, so they only narrow it. viewer_override lets viewers change them on the widget.`
const reportWidgetMeta = z.looseObject({ id: z.string(), source: z.enum(['personal', 'workspace']), key: z.string(), title: z.string(), kind: z.enum(['number', 'chart', 'table']), available: z.boolean(), w: z.number(), h: z.number() })
const widgetKeyParams = z.object({ id: z.string().describe('Widget key (or report:<key> / ws:<key>)') })

export const listHomeReportWidgetsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/report-widgets', operationId: 'getHomeReportWidgets', tags,
  summary: 'My report widgets on Home, and the workspace widgets I can add', permission: 'reports.view',
  description: `personal: the widgets I added (available false = its report or widget was deleted or I can no longer open it: no name or data is shown). workspace: the workspace library's widgets whose report I can open (default_on: on everyone's Home unless hidden; locked: can't be hidden). ${REPORT_WIDGET_NOTE} ${PERSONAL}`,
  response: z.looseObject({ personal: z.array(reportWidgetMeta), workspace: z.array(reportWidgetMeta) }),
  cli: { resource: 'home', verb: 'report-widgets' },
})

export const addHomeReportWidgetEndpoint = defineEndpoint({
  method: 'POST', path: '/home/report-widgets', operationId: 'addHomeReportWidget', tags,
  summary: 'Add a report widget to my Home', permission: 'reports.view',
  description: `Goes last on my Home. 404 when I can't open the report or it has no such widget. Adding the same widget with the same filters returns the existing one (created false). At most ${MAX_PERSONAL_REPORT_WIDGETS}. ${REPORT_WIDGET_NOTE} ${PERSONAL}`,
  body: addReportWidgetInputSchema,
  response: z.looseObject({ widget: reportWidgetMeta, created: z.boolean() }),
  cli: { resource: 'home', verb: 'add-report-widget' },
})

export const updateHomeReportWidgetEndpoint = defineEndpoint({
  method: 'PATCH', path: '/home/report-widgets/{id}', operationId: 'updateHomeReportWidget', tags,
  summary: 'Rename one of my Home report widgets or change its filters', permission: 'reports.view',
  description: `title null or empty: the widget's own title. ${PERSONAL}`,
  params: widgetKeyParams, body: updateReportWidgetInputSchema, response: reportWidgetMeta,
  cli: { resource: 'home', verb: 'update-report-widget', positional: ['id'] },
})

export const removeHomeReportWidgetEndpoint = defineEndpoint({
  method: 'DELETE', path: '/home/report-widgets/{id}', operationId: 'removeHomeReportWidget', tags,
  summary: 'Remove one of my Home report widgets', permission: null,
  description: `Works after the report was deleted or access revoked. Idempotent. ${PERSONAL}`,
  params: widgetKeyParams, response: z.looseObject({ removed: z.boolean() }),
  cli: { resource: 'home', verb: 'remove-report-widget', positional: ['id'] },
})

export const getHomeReportWidgetDataEndpoint = defineEndpoint({
  method: 'GET', path: '/home/report-widgets/{id}/data', operationId: 'getHomeReportWidgetData', tags,
  summary: 'Run one Home report widget (mine or a workspace one) with my access', permission: 'reports.view',
  description: `id: report:<key>, ws:<key> or a bare personal key. status ok: title, report { id, name, href }, widget { id, kind, spec | visualization, chart_style }, and chart (number / chart widgets: the report chart result) or rows + columns + total (the main view, at most 500 rows); error when the report can't run for me. status unavailable: the widget, report or chart is gone or I can't open it — nothing else is returned. ${PERSONAL}`,
  params: widgetKeyParams,
  query: z.object({ timezone: z.string().max(64).optional().describe('IANA time zone for chart time buckets (default UTC)') }),
  response: z.looseObject({ status: z.enum(['ok', 'unavailable']), id: z.string() }),
  cli: { resource: 'home', verb: 'report-widget-data', positional: ['id'] },
})

/* ── Agent insight widgets on Home ── */

const AGENT_WIDGET_NOTE = `A Home agent insight widget (${HOME_AGENT_WIDGET_TYPES.join(', ')}) is the app page widget of the same type on my Home, with the app widget's settings minus page bindings. Its data is read with my own scope, enforced on the server: scope auto (default: the widest I may see), me (anyone), reports (me and my reporting line), my_teams / team (teams I lead; any team with workspace access), workspace (agents.view, observability.view or assistants.manage; figures per person need observability.view or assistants.manage). A scope I may not use — or no longer may — returns data { type: empty, reason }, never data.`
const agentWidgetMeta = z.looseObject({ id: z.string(), key: z.string(), type: z.enum(HOME_AGENT_WIDGET_TYPES), title: z.string(), title_override: z.string().nullable(), config: z.record(z.string(), z.unknown()), w: z.number(), h: z.number(), starter: z.boolean(), default_on: z.boolean() })
const agentWidgetParams = z.object({ id: z.string().describe('Widget key (or agent:<key>; starter = the starter tile)') })

export const listHomeAgentWidgetsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/agent-widgets', operationId: 'getHomeAgentWidgets', tags,
  summary: 'My agent insight widgets on Home', permission: null,
  description: `My own widgets, then the starter tile (starter true; default_on: on my default layout). ${AGENT_WIDGET_NOTE} ${PERSONAL}`,
  response: z.array(agentWidgetMeta),
  cli: { resource: 'home', verb: 'agent-widgets' },
})

export const addHomeAgentWidgetEndpoint = defineEndpoint({
  method: 'POST', path: '/home/agent-widgets', operationId: 'addHomeAgentWidget', tags,
  summary: 'Add an agent insight widget to my Home', permission: null,
  description: `Goes last on my Home. 400 when the settings don't validate (page bindings are not allowed). At most ${MAX_HOME_AGENT_WIDGETS}. ${AGENT_WIDGET_NOTE} ${PERSONAL}`,
  body: addAgentWidgetInputSchema,
  response: z.looseObject({ widget: agentWidgetMeta }),
  cli: { resource: 'home', verb: 'add-agent-widget' },
})

export const updateHomeAgentWidgetEndpoint = defineEndpoint({
  method: 'PATCH', path: '/home/agent-widgets/{id}', operationId: 'updateHomeAgentWidget', tags,
  summary: 'Rename, resize or change the settings of one of my Home agent widgets', permission: null,
  description: `title null or empty: the type's title. config replaces the settings. ${PERSONAL}`,
  params: agentWidgetParams, body: updateAgentWidgetInputSchema, response: agentWidgetMeta,
  cli: { resource: 'home', verb: 'update-agent-widget', positional: ['id'] },
})

export const removeHomeAgentWidgetEndpoint = defineEndpoint({
  method: 'DELETE', path: '/home/agent-widgets/{id}', operationId: 'removeHomeAgentWidget', tags,
  summary: 'Remove one of my Home agent widgets', permission: null,
  description: `Also leaves my saved layout. Removing the starter tile stops it being offered on my default layout. Idempotent. ${PERSONAL}`,
  params: agentWidgetParams, response: z.looseObject({ removed: z.boolean() }),
  cli: { resource: 'home', verb: 'remove-agent-widget', positional: ['id'] },
})

export const getHomeAgentWidgetDataEndpoint = defineEndpoint({
  method: 'GET', path: '/home/agent-widgets/{id}/data', operationId: 'getHomeAgentWidgetData', tags,
  summary: 'Read one of my Home agent widgets with my own scope', permission: null,
  description: `id, type, title and data: the app widget's data for its type (KPI tiles, trend points, breakdown / leaderboard rows, recent runs, each with scope_label, period and notes), or { type: empty, reason }. ${AGENT_WIDGET_NOTE} ${PERSONAL}`,
  params: agentWidgetParams,
  response: z.looseObject({ id: z.string(), title: z.string(), data: z.looseObject({ type: z.string() }) }),
  cli: { resource: 'home', verb: 'agent-widget-data', positional: ['id'] },
})

const WORKSPACE_NOTE = 'The workspace widget library: report widgets everyone can add from Home\'s Add widget; each person sees one only if they can open its report, with the data their own access allows. Managed by people with settings.edit; share and unshare are recorded in the report\'s audit history.'
const workspaceWidget = reportWidgetMeta.extend({ default_on: z.boolean(), locked: z.boolean(), title_override: z.string().nullable() })

export const listWorkspaceReportWidgetsEndpoint = defineEndpoint({
  method: 'GET', path: '/home/workspace-widgets', operationId: 'getWorkspaceReportWidgets', tags,
  summary: 'The workspace widget library (admins)', permission: 'settings.edit',
  description: `In the order Home's gallery shows them. ${WORKSPACE_NOTE}`,
  response: z.array(workspaceWidget),
  cli: { resource: 'home', verb: 'workspace-widgets' },
})

export const shareWorkspaceReportWidgetEndpoint = defineEndpoint({
  method: 'POST', path: '/home/workspace-widgets', operationId: 'shareWorkspaceReportWidget', tags,
  summary: 'Share a report widget to workspace dashboards', permission: 'settings.edit',
  description: `The report must be shared with the workspace and openable by the caller. default_on: added to everyone's Home (new and existing people); locked (with default_on): people can't hide it. 409 when the same widget (and filters) is already shared. At most ${MAX_WORKSPACE_REPORT_WIDGETS}. ${WORKSPACE_NOTE}`,
  body: shareReportWidgetInputSchema, response: workspaceWidget,
  cli: { resource: 'home', verb: 'share-workspace-widget' },
})

export const updateWorkspaceReportWidgetEndpoint = defineEndpoint({
  method: 'PATCH', path: '/home/workspace-widgets/{id}', operationId: 'updateWorkspaceReportWidget', tags,
  summary: 'Rename, resize, or change default-on / lock of a workspace widget', permission: 'settings.edit',
  description: WORKSPACE_NOTE,
  params: idParams, body: updateWorkspaceWidgetInputSchema, response: workspaceWidget,
  cli: { resource: 'home', verb: 'update-workspace-widget', positional: ['id'] },
})

export const removeWorkspaceReportWidgetEndpoint = defineEndpoint({
  method: 'DELETE', path: '/home/workspace-widgets/{id}', operationId: 'removeWorkspaceReportWidget', tags,
  summary: 'Remove a widget from workspace dashboards (it leaves everyone\'s Home)', permission: 'settings.edit',
  description: `Idempotent. ${WORKSPACE_NOTE}`,
  params: idParams, response: z.looseObject({ removed: z.boolean() }),
  cli: { resource: 'home', verb: 'remove-workspace-widget', positional: ['id'] },
})

export const reorderWorkspaceReportWidgetsEndpoint = defineEndpoint({
  method: 'PUT', path: '/home/workspace-widgets/order', operationId: 'reorderWorkspaceReportWidgets', tags,
  summary: 'Re-order the workspace widget library', permission: 'settings.edit',
  description: `keys first in this order; the rest keep their order after them. ${WORKSPACE_NOTE}`,
  body: z.object({ keys: z.array(z.string()).max(MAX_WORKSPACE_REPORT_WIDGETS * 2).describe('Widget keys, first to last') }),
  response: z.array(workspaceWidget),
  cli: { resource: 'home', verb: 'reorder-workspace-widgets' },
})

export const claimTaskEndpoint = defineEndpoint({
  method: 'POST', path: '/tasks/{id}/claim', operationId: 'claimTask', tags: ['Tasks'],
  summary: 'Claim an unassigned team task (a member of its team becomes its assignee)', permission: 'tasks.complete',
  description: `Atomic: if someone claimed it first, 409. ${PERSONAL}`,
  params: idParams, response: z.looseObject({ claimed: z.literal(true), task_id: z.string() }),
  cli: { resource: 'tasks', verb: 'claim', positional: ['id'] },
})

export const homeEndpoints = [
  getHomeMetricsEndpoint, getHomeStatsEndpoint, listMyHomeTasksEndpoint, listQueueTasksEndpoint, listMySubmissionsEndpoint, getRunProgressEndpoint,
  listFollowedRunsEndpoint, followRunEndpoint, unfollowRunEndpoint,
  listFavoriteFormsEndpoint, favoriteFormEndpoint, unfavoriteFormEndpoint,
  listFavoriteAppsEndpoint, reorderFavoriteAppsEndpoint, favoriteAppEndpoint, updateFavoriteAppEndpoint, unfavoriteAppEndpoint,
  listFavoriteReportsEndpoint, favoriteReportEndpoint, unfavoriteReportEndpoint, listFavoritesEndpoint, reorderFavoritesEndpoint,
  getHomePreferencesEndpoint, updateHomePreferencesEndpoint,
  getHomeLayoutEndpoint, updateHomeLayoutEndpoint, resetHomeLayoutEndpoint,
  listHomeReportWidgetsEndpoint, addHomeReportWidgetEndpoint, updateHomeReportWidgetEndpoint, removeHomeReportWidgetEndpoint, getHomeReportWidgetDataEndpoint,
  listHomeAgentWidgetsEndpoint, addHomeAgentWidgetEndpoint, updateHomeAgentWidgetEndpoint, removeHomeAgentWidgetEndpoint, getHomeAgentWidgetDataEndpoint,
  listWorkspaceReportWidgetsEndpoint, shareWorkspaceReportWidgetEndpoint, reorderWorkspaceReportWidgetsEndpoint, updateWorkspaceReportWidgetEndpoint, removeWorkspaceReportWidgetEndpoint,
  claimTaskEndpoint,
]

