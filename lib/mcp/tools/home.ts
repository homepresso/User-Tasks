import type { McpToolServer } from '../server'
import type { McpContext } from '../server'
import { mcpErr, mcpOk } from '../server'
import { z } from 'zod'
import { fromMcpContext } from '@/lib/services/context'
import * as home from '@/lib/services/home'
import * as appFavorites from '@/lib/services/app-favorites'
import * as reportFavorites from '@/lib/services/report-favorites'
import * as menuFavorites from '@/lib/services/favorites'
import { getHomeActivityStats } from '@/lib/services/home-stats'
import { messageOf } from './_util'
import { MCP_CORE_TOOL_DESCRIPTIONS } from '../descriptions'
import { HOME_WIDGET_IDS } from '@/lib/home/layout'
import * as reportWidgets from '@/lib/services/home-report-widgets'
import { MAIN_REPORT_WIDGET, addReportWidgetInputSchema, shareReportWidgetInputSchema, updateReportWidgetInputSchema, updateWorkspaceWidgetInputSchema } from '@/lib/home/report-widgets'
import * as agentWidgets from '@/lib/services/home-agent-widgets'
import { HOME_AGENT_WIDGET_TYPES, addAgentWidgetInputSchema, toAgentGridId, updateAgentWidgetInputSchema } from '@/lib/home/agent-widgets'

/*
 * Home tools: the acting person's metrics, tasks, queue (claim), followed
 * runs, submissions with their runs' progress, the submitter-safe run
 * progress, favourite forms, favourite apps and the auto-follow preference. Thin wrappers
 * over lib/services/home (access rules live there). Personal: they need a
 * key bound to a user.
 */

async function run(fn: () => Promise<unknown>) {
  try {
    return mcpOk(await fn())
  } catch (error) {
    return mcpErr(messageOf(error, 'Request failed'))
  }
}

const page = (limit?: number, offset?: number) => ({ limit: Math.max(1, Math.min(limit ?? 25, 100)), offset: Math.max(0, offset ?? 0) })
const status = z.enum(['all', 'active', 'completed', 'failed']).optional().describe('all (default), active, completed, failed')
const STAGES = 'Each has status, status_label ("Waiting on Manager approval"), stages [{ name, assignees, team, since, due_date }] and people.'

export function registerHomeTools(server: McpToolServer, ctx: McpContext) {
  const svc = () => fromMcpContext(ctx)

  server.tool('home_metrics', 'The acting person\'s Home cards: tasks { open, overdue, sla_breached, completed_30d, queue }, submissions { in_progress, completed_30d, submitted_30d }, following { active, updated_today, total }.', {},
    async () => run(() => home.getHomeMetrics(svc())))

  server.tool('home_stats', 'The acting person\'s activity over 7, 30 or 90 days (Home → My activity): tasks completed per day / week, decisions with approval rate (approve ÷ decisions), time to complete and to pick up (median, p90, seconds), on time vs late (due date, else the run SLA), top processes, and their form submissions by process status with the median end-to-end time.', {
    period: z.enum(['7d', '30d', '90d']).optional().describe('7d, 30d (default) or 90d'),
    timezone: z.string().optional().describe('IANA time zone for day / week buckets (default: profile, else UTC)'),
  }, async (args) => run(() => getHomeActivityStats(svc(), { period: args.period, timezone: args.timezone })))

  server.tool('home_tasks', 'The acting person\'s open tasks with process name, stage (step name), due date, overdue, SLA and priority. By default only tasks they have accepted (or that needed no acceptance); include_pending: true adds the ones waiting for their acceptance (awaiting_acceptance true, action accept → tasks_respond), as the app\'s My tasks shows them. Their teams\' unclaimed tasks are in home_queue.', {
    search: z.string().optional().describe('Title contains'),
    sort: z.enum(['due', 'priority', 'newest']).optional().describe('due (default), priority, newest'),
    include_pending: z.boolean().optional().describe('Also tasks waiting for my acceptance (default false)'),
    limit: z.number().optional(), offset: z.number().optional(),
  }, async (args) => run(() => home.listMyTasks(svc(), { search: args.search, sort: args.sort, include_pending: args.include_pending === true }, page(args.limit, args.offset))))

  server.tool('home_queue', 'Tasks the acting person can take: waiting for their acceptance (action accept → tasks_respond) or unassigned in their teams (action claim → tasks_claim).', {
    search: z.string().optional().describe('Title contains'),
    limit: z.number().optional(), offset: z.number().optional(),
  }, async (args) => run(() => home.listQueueTasks(svc(), { search: args.search }, page(args.limit, args.offset))))

  server.tool('tasks_claim', 'Claim an unassigned team task: a member of its team becomes its assignee (409 if someone claimed it first).', {
    task_id: z.string().describe('Task ID'),
  }, async (args) => run(() => home.claimTask(svc(), args.task_id)))

  server.tool('home_submissions', `Forms the acting person submitted, newest first, with the process each started and where it is now. ${STAGES}`, {
    search: z.string().optional().describe('Form or process name contains'),
    status, limit: z.number().optional(), offset: z.number().optional(),
  }, async (args) => run(() => home.listMySubmissions(svc(), { search: args.search, status: args.status }, page(args.limit, args.offset))))

  server.tool('home_following', `Workflow runs the acting person follows (active first). ${STAGES}`, {
    search: z.string().optional().describe('Process name or run title contains'),
    status, limit: z.number().optional(), offset: z.number().optional(),
  }, async (args) => run(() => home.listFollowedRuns(svc(), { search: args.search, status: args.status }, page(args.limit, args.offset))))

  server.tool('home_follow', 'Follow (follow: true) or unfollow (false) a workflow run. Following needs a run you started, your form submission started, you have a task in, or workflows.view_runs.', {
    run_id: z.string().describe('Run ID'),
    follow: z.boolean().optional().describe('true (default) to follow, false to unfollow'),
  }, async (args) => run(() => home.setRunFollowed(svc(), args.run_id, args.follow !== false)))

  server.tool('home_run_progress', 'A run\'s progress as its submitter sees it: step names, per-step status, current stages, assignees and dates. Never configs, outputs, variables or form values.', {
    run_id: z.string().describe('Run ID'),
  }, async (args) => run(async () => ({ progress: await home.getRunProgress(svc(), args.run_id) })))

  server.tool('home_favorite_forms', 'The acting person\'s favourite forms they can still open, alphabetical.', {},
    async () => run(async () => ({ forms: await home.listFavoriteForms(svc()) })))

  server.tool('home_favorite_form', 'Star (favorite: true) or unstar (false) a form. Only forms you can open.', {
    form_id: z.string().describe('Form ID'),
    favorite: z.boolean().optional().describe('true (default) to star, false to unstar'),
  }, async (args) => run(() => home.setFormFavorite(svc(), args.form_id, args.favorite !== false)))

  server.tool('home_favorite_apps', 'The acting person\'s favourite apps (the side menu Favourites) in their order, per workspace: id, slug, name, icon, color, home_page, position, expanded. Only apps they can still open.', {},
    async () => run(() => appFavorites.listFavoriteApps(svc())))

  server.tool('home_favorite_app', 'Add (favorite: true) or remove (false) an app from the acting person\'s favourite apps, or show its navigation open / closed in the side menu (expanded). Adding needs access to the app; at most 20; a new favourite goes last.', {
    app: z.string().describe('App id or slug'),
    favorite: z.boolean().optional().describe('true (default) to add, false to remove'),
    expanded: z.boolean().optional().describe('Show the app\'s pages open in the side menu (a favourite only)'),
  }, async (args) => run(async () => {
    const result = await appFavorites.setAppFavorite(svc(), args.app, args.favorite !== false)
    if (args.favorite !== false && typeof args.expanded === 'boolean') return { ...result, ...(await appFavorites.setFavoriteAppExpanded(svc(), result.app_id, args.expanded)) }
    return result
  }))

  server.tool('home_favorite_apps_reorder', 'Reorder the acting person\'s favourite apps: ids first in that order, favourites not listed keep their order after them. Returns the list as shown.', {
    ids: z.array(z.string()).max(500).describe('App ids, first to last'),
  }, async (args) => run(() => appFavorites.reorderFavoriteApps(svc(), args.ids)))

  server.tool('home_favorite_reports', 'The acting person\'s favourite saved reports (listed in the side menu Favourites with their favourite apps) in their order, per workspace: id, name, visualization, position. Only reports they can still see.', {},
    async () => run(() => reportFavorites.listFavoriteReports(svc())))

  server.tool('home_favorite_report', 'Add (favorite: true) or remove (false) a saved report from the acting person\'s favourites. Adding needs access to the report (404 otherwise); at most 20; a new favourite goes last in the side menu.', {
    report_id: z.string().describe('Saved report id'),
    favorite: z.boolean().optional().describe('true (default) to add, false to remove'),
  }, async (args) => run(() => reportFavorites.setReportFavorite(svc(), args.report_id, args.favorite !== false)))

  server.tool('home_favorites', 'The acting person\'s side menu Favourites: favourite apps and reports in one order (items with kind app or report, id, name, position). Only apps they can open and reports they can see.', {},
    async () => run(() => menuFavorites.listFavorites(svc())))

  server.tool('home_favorites_reorder', 'Reorder the acting person\'s side menu Favourites across apps and reports: items ("app:<id>" / "report:<id>") first in that order, the rest keep their order after them. Returns the list as shown.', {
    items: z.array(z.string()).max(1000).describe('app:<id> / report:<id>, first to last'),
  }, async (args) => run(() => menuFavorites.reorderFavorites(svc(), args.items)))

  server.tool('home_preferences', 'Read or change the acting person\'s Home preferences. auto_follow_runs (default true): follow the runs they start, form submissions included.', {
    auto_follow_runs: z.boolean().optional().describe('Set auto-follow; omit to read'),
  }, async (args) => run(async () => ({
    preferences: typeof args.auto_follow_runs === 'boolean'
      ? await home.setHomePreferences(svc(), { auto_follow_runs: args.auto_follow_runs })
      : await home.getHomePreferences(svc()),
  })))

  server.tool('home_layout', `Read, save or reset the acting person's Home layout in this workspace: layout { items [{ id, w, h }] (visible widgets in reading order; w = columns of the 12-column grid, h = rows), hidden [ids] }, customised, widgets (ids, titles, min / max sizes). Widget ids: ${HOME_WIDGET_IDS.join(', ')}, plus report widgets report:<key> (mine) and ws:<key> (workspace library; see home_report_widgets) and agent insight widgets agent:<key> (mine; see home_agent_widgets; agent:starter is the starter Agent KPIs tile). Omit layout and reset to read.`, {
    layout: z.object({
      items: z.array(z.object({ id: z.string(), w: z.number(), h: z.number() })).describe('Visible widgets in reading order'),
      hidden: z.array(z.string()).optional().describe('Widgets to hide'),
    }).optional().describe('The layout to save (replaces the current one)'),
    reset: z.boolean().optional().describe('true: back to the default layout'),
  }, async (args) => run(() => (args.reset
    ? home.resetHomeLayout(svc())
    : args.layout ? home.setHomeLayout(svc(), args.layout) : home.getHomeLayout(svc()))))

  /* Report widgets on Home: references to one widget of a saved report, re-run live with the acting person's access. */
  const REF = `A report widget is a summary chart / number card (its chart id) or ${MAIN_REPORT_WIDGET} (the report's main chart or table) of a saved report; it re-runs live with the acting person's own report access.`

  server.tool('home_report_widgets', `The acting person's Home report widgets (personal; available false = report or widget deleted or access revoked) and the workspace library widgets they can open (workspace; default_on, locked). ${REF}`, {},
    async () => run(() => reportWidgets.listMyReportWidgets(svc())))

  server.tool('home_report_widget_add', MCP_CORE_TOOL_DESCRIPTIONS.home_report_widget_add, addReportWidgetInputSchema.shape,
    async (args) => run(() => reportWidgets.addPersonalReportWidget(svc(), args)))

  server.tool('home_report_widget_update', 'Rename one of the acting person\'s Home report widgets or change its filters (as home_report_widget_add).', {
    key: z.string().describe('Widget key'), ...updateReportWidgetInputSchema.shape,
  }, async ({ key, ...patch }) => run(() => reportWidgets.updatePersonalReportWidget(svc(), key.replace(/^report:/, ''), patch)))

  server.tool('home_report_widget_remove', 'Remove one of the acting person\'s Home report widgets (works after the report was deleted). Idempotent.', {
    key: z.string().describe('Widget key'),
  }, async (args) => run(() => reportWidgets.removePersonalReportWidget(svc(), args.key.replace(/^report:/, ''))))

  server.tool('home_report_widget_data', 'Run one Home report widget (report:<key>, ws:<key> or a bare personal key) now, with the acting person\'s access — never from a cache. status unavailable: deleted, removed or no access (no name, no data). override: the person\'s own conditions, only when the widget allows viewer_override (still only narrowing).', {
    id: z.string().describe('report:<key>, ws:<key> or a personal key'),
    timezone: z.string().optional().describe('IANA time zone for chart time buckets and relative dates (default: profile, else UTC)'),
    override: z.array(z.record(z.string(), z.unknown())).max(8).optional().describe('Conditions [{ field, operator, value }] replacing the widget\'s, when it allows viewer_override'),
  }, async (args) => run(() => reportWidgets.getReportWidgetData(svc(), reportWidgets.toGridId(args.id), { timezone: args.timezone, override: args.override })))

  /* Agent insight widgets on Home: the person's own, read with their own scope (lib/services/agent-insights.ts decides). */
  const AGENT_REF = `An agent insight widget (${HOME_AGENT_WIDGET_TYPES.join(', ')}) shows agent usage for a scope — auto (default: the widest the person may see), me, reports, my_teams, team, workspace — enforced on the server for the acting person: members see their own runs, team leads their teams, managers their reports, View agents / View event stream / Manage the Agent the workspace. A scope the person may not use answers { type: empty, reason }, never data.`

  server.tool('home_agent_widgets', `The acting person's Home agent insight widgets: agent:<key>, type, title, config, size; the starter tile (starter true, default_on: on their default layout). ${AGENT_REF}`, {},
    async () => run(() => agentWidgets.listMyAgentWidgets(svc())))

  server.tool('home_agent_widget_add', `Add an agent insight widget to the acting person's Home (it goes last). config: the app widget's settings without page bindings. ${AGENT_REF}`, addAgentWidgetInputSchema.shape,
    async (args) => run(() => agentWidgets.addAgentWidget(svc(), args)))

  server.tool('home_agent_widget_update', 'Rename, resize or change the settings of one of the acting person\'s Home agent widgets (as home_agent_widget_add; key "starter" edits the starter tile).', {
    key: z.string().describe('Widget key (or agent:<key>)'), ...updateAgentWidgetInputSchema.shape,
  }, async ({ key, ...patch }) => run(() => agentWidgets.updateAgentWidget(svc(), key.replace(/^agent:/, ''), patch)))

  server.tool('home_agent_widget_remove', 'Remove one of the acting person\'s Home agent widgets (key "starter": the starter tile is no longer offered on their default layout). Idempotent.', {
    key: z.string().describe('Widget key (or agent:<key>)'),
  }, async (args) => run(() => agentWidgets.removeAgentWidget(svc(), args.key.replace(/^agent:/, ''))))

  server.tool('home_agent_widget_data', `Read one Home agent widget (agent:<key> or a bare key) now, with the acting person's own scope. data: as the app widget of the same type, or { type: empty, reason }. ${AGENT_REF}`, {
    id: z.string().describe('agent:<key> or a key'),
  }, async (args) => run(() => agentWidgets.getAgentWidgetData(svc(), toAgentGridId(args.id))))

  server.tool('home_workspace_widgets', 'The workspace widget library (settings.edit): report widgets everyone who can open the report may add to Home.', {},
    async () => run(() => reportWidgets.listWorkspaceReportWidgets(svc())))

  server.tool('home_workspace_widget_share', MCP_CORE_TOOL_DESCRIPTIONS.home_workspace_widget_share, shareReportWidgetInputSchema.shape,
    async (args) => run(() => reportWidgets.shareReportWidgetToWorkspace(svc(), args)))

  server.tool('home_workspace_widget_update', 'Rename, resize or change default-on / lock of a workspace widget (settings.edit).', {
    key: z.string().describe('Widget key'), ...updateWorkspaceWidgetInputSchema.shape,
  }, async ({ key, ...patch }) => run(() => reportWidgets.updateWorkspaceReportWidget(svc(), key.replace(/^ws:/, ''), patch)))

  server.tool('home_workspace_widget_remove', 'Remove a widget from workspace dashboards: it leaves everyone\'s Home (settings.edit). Audited on the report.', {
    key: z.string().describe('Widget key'),
  }, async (args) => run(() => reportWidgets.removeWorkspaceReportWidget(svc(), args.key.replace(/^ws:/, ''))))

  server.tool('home_workspace_widgets_reorder', 'Re-order the workspace widget library: keys first in this order, the rest after (settings.edit).', {
    keys: z.array(z.string()).max(80).describe('Widget keys, first to last'),
  }, async (args) => run(() => reportWidgets.reorderWorkspaceReportWidgets(svc(), args.keys)))
}
