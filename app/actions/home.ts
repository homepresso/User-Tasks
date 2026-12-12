'use server'

import type { ActionResult } from '@/lib/action-result'
import { runAction } from '@/lib/actions/run-action'
import { fromSession } from '@/lib/services/context'
import * as home from '@/lib/services/home'
import * as reportWidgets from '@/lib/services/home-report-widgets'
import * as agentWidgets from '@/lib/services/home-agent-widgets'

/*
 * Home (/home) writes: follow / unfollow a run, star / unstar a form, claim
 * a team task and the auto-follow preference. Thin wrappers over
 * lib/services/home (access checks live there).
 */

function run<T>(label: string, fallback: string, fn: (ctx: Awaited<ReturnType<typeof fromSession>>) => Promise<T>): Promise<ActionResult<T>> {
  return runAction(label, fallback, async () => fn(await fromSession()))
}

export async function setRunFollowed(runId: string, follow: boolean) {
  return run('setRunFollowed', follow ? 'Could not follow the run.' : 'Could not unfollow the run.', (ctx) => home.setRunFollowed(ctx, runId, follow))
}

export async function setFormFavorite(formId: string, favorite: boolean) {
  return run('setFormFavorite', 'Could not update your favourites.', (ctx) => home.setFormFavorite(ctx, formId, favorite))
}

export async function claimTask(taskId: string) {
  return run('claimTask', 'Could not claim the task.', (ctx) => home.claimTask(ctx, taskId))
}

export async function saveHomeLayout(layout: unknown) {
  return run('saveHomeLayout', 'Could not save your layout.', (ctx) => home.setHomeLayout(ctx, layout))
}

export async function resetHomeLayout() {
  return run('resetHomeLayout', 'Could not reset your layout.', (ctx) => home.resetHomeLayout(ctx))
}

export async function setHomePreferences(input: { auto_follow_runs?: boolean; auto_follow_acted_runs?: boolean }) {
  return run('setHomePreferences', 'Could not save the setting.', (ctx) => home.setHomePreferences(ctx, input))
}

/* Report widgets on Home (lib/services/home-report-widgets: access checks live there). */

export async function addReportWidgetToHome(input: unknown) {
  return run('addReportWidgetToHome', 'Could not add the widget to your Home.', (ctx) => reportWidgets.addPersonalReportWidget(ctx, input))
}

export async function updateHomeReportWidget(key: string, input: unknown) {
  return run('updateHomeReportWidget', 'Could not update the widget.', (ctx) => reportWidgets.updatePersonalReportWidget(ctx, key, input))
}

export async function removeHomeReportWidget(key: string) {
  return run('removeHomeReportWidget', 'Could not remove the widget.', (ctx) => reportWidgets.removePersonalReportWidget(ctx, key))
}

export async function shareReportWidgetToWorkspace(input: unknown) {
  return run('shareReportWidgetToWorkspace', 'Could not share the widget.', (ctx) => reportWidgets.shareReportWidgetToWorkspace(ctx, input))
}

export async function updateWorkspaceReportWidget(key: string, input: unknown) {
  return run('updateWorkspaceReportWidget', 'Could not update the widget.', (ctx) => reportWidgets.updateWorkspaceReportWidget(ctx, key, input))
}

export async function reorderWorkspaceReportWidgets(keys: string[]) {
  return run('reorderWorkspaceReportWidgets', 'Could not re-order the widgets.', (ctx) => reportWidgets.reorderWorkspaceReportWidgets(ctx, keys))
}

export async function removeWorkspaceReportWidget(key: string) {
  return run('removeWorkspaceReportWidget', 'Could not remove the widget.', (ctx) => reportWidgets.removeWorkspaceReportWidget(ctx, key))
}

/* Agent insight widgets on Home (lib/services/home-agent-widgets: scope checks live in the data read). */

export async function addHomeAgentWidget(input: unknown) {
  return run('addHomeAgentWidget', 'Could not add the widget to your Home.', (ctx) => agentWidgets.addAgentWidget(ctx, input))
}

export async function updateHomeAgentWidget(key: string, input: unknown) {
  return run('updateHomeAgentWidget', 'Could not update the widget.', (ctx) => agentWidgets.updateAgentWidget(ctx, key, input))
}

export async function removeHomeAgentWidget(key: string) {
  return run('removeHomeAgentWidget', 'Could not remove the widget.', (ctx) => agentWidgets.removeAgentWidget(ctx, key))
}
