'use server'

import type { ActionResult } from '@/lib/action-result'
import { runAction } from '@/lib/actions/run-action'
import { fromSession } from '@/lib/services/context'
import * as apps from '@/lib/services/apps'
import * as widgetActions from '@/lib/services/app-widget-actions'
import * as favorites from '@/lib/services/app-favorites'
import * as reportFavorites from '@/lib/services/report-favorites'
import * as menuFavorites from '@/lib/services/favorites'
import type { AppCreateInput, AppUpdateInput, PageCreateInput, PageUpdateInput } from '@/lib/apps/schema'

/*
 * App builder writes from the dashboard: thin wrappers over
 * lib/services/apps (every access check lives there).
 */

function run<T>(label: string, fallback: string, fn: (ctx: Awaited<ReturnType<typeof fromSession>>) => Promise<T>): Promise<ActionResult<T>> {
  return runAction(label, fallback, async () => fn(await fromSession()))
}

/* Favourite apps (side menu Favourites): the person's own, per workspace. */

export async function setAppFavorite(app: string, favorite: boolean) {
  return run('setAppFavorite', 'Could not update your favourite apps.', (ctx) => favorites.setAppFavorite(ctx, app, favorite))
}

export async function reorderFavoriteApps(ids: string[]) {
  return run('reorderFavoriteApps', 'Could not reorder your favourite apps.', (ctx) => favorites.reorderFavoriteApps(ctx, ids))
}

export async function setFavoriteAppExpanded(app: string, expanded: boolean) {
  return run('setFavoriteAppExpanded', 'Could not save the menu state.', (ctx) => favorites.setFavoriteAppExpanded(ctx, app, expanded))
}

/* Favourite reports (side menu Favourites, one order with apps). Access checks live in the services. */

export async function setReportFavorite(report: string, favorite: boolean) {
  return run('setReportFavorite', 'Could not update your favourite reports.', (ctx) => reportFavorites.setReportFavorite(ctx, report, favorite))
}

/** Reorder the side menu's Favourites across apps and reports (`app:<id>` / `report:<id>`). */
export async function reorderFavorites(keys: string[]) {
  return run('reorderFavorites', 'Could not reorder your favourites.', (ctx) => menuFavorites.reorderFavorites(ctx, keys))
}

export async function createApp(input: AppCreateInput) {
  return run('createApp', 'Could not create the app.', (ctx) => apps.createApp(ctx, input))
}

export async function updateApp(app: string, input: AppUpdateInput) {
  return run('updateApp', 'Could not save the app.', (ctx) => apps.updateApp(ctx, app, input))
}

export async function deleteApp(app: string) {
  return run('deleteApp', 'Could not delete the app.', (ctx) => apps.deleteApp(ctx, app))
}

export async function createAppPage(app: string, input: PageCreateInput) {
  return run('createAppPage', 'Could not add the page.', (ctx) => apps.createPage(ctx, app, input))
}

export async function updateAppPage(app: string, page: string, input: PageUpdateInput) {
  return run('updateAppPage', 'Could not save the page.', (ctx) => apps.updatePage(ctx, app, page, input))
}

export async function deleteAppPage(app: string, page: string) {
  return run('deleteAppPage', 'Could not delete the page.', (ctx) => apps.deletePage(ctx, app, page))
}

/** Give the form grants that fix these access issues (or all the caller can fix). */
export async function grantAppAccess(app: string, keys: string[] | 'all') {
  return run('grantAppAccess', 'Could not grant access.', (ctx) => apps.grantAppAccess(ctx, app, keys))
}

export async function reorderAppPages(app: string, order: string[]) {
  return run('reorderAppPages', 'Could not reorder the pages.', (ctx) => apps.reorderPages(ctx, app, order))
}

/* ── Drafts and publishing (lib/services/app-versions.ts) ── */

export async function publishAppAction(app: string, input: { note?: string | null } = {}) {
  return run('publishApp', 'Could not publish the app.', async (ctx) => (await import('@/lib/services/app-versions')).publishApp(ctx, app, input))
}

export async function discardAppDraftAction(app: string) {
  return run('discardAppDraft', 'Could not discard the draft.', async (ctx) => (await import('@/lib/services/app-versions')).discardAppDraft(ctx, app))
}

export async function restoreAppVersionAction(app: string, version: number) {
  return run('restoreAppVersion', 'Could not restore that version.', async (ctx) => (await import('@/lib/services/app-versions')).restoreAppVersion(ctx, app, version))
}

/* ── Widget actions (lib/services/app-widget-actions.ts: the widget must be on the page as the viewer sees it) ── */

/** Editors previewing the draft send draft / as_role: the widget is looked up on the draft page. */
type Preview = { draft?: boolean | null; as_role?: 'viewer' | 'contributor' | null }

export async function moveKanbanTask(input: { app: string; page: string; widget_id: string; task_id: string; status: string } & Preview) {
  return run('moveKanbanTask', 'Could not move the task.', (ctx) => widgetActions.moveKanbanTask(ctx, input))
}

export async function moveKanbanRow(input: { app: string; page: string; widget_id: string; row_id: string; lane: string } & Preview) {
  return run('moveKanbanRow', 'Could not move the card.', (ctx) => widgetActions.moveKanbanRow(ctx, input))
}

export async function updateGridRow(input: { app: string; page: string; widget_id: string; row_id: string; cells: Record<string, unknown> } & Preview) {
  return run('updateGridRow', 'Could not save the row.', (ctx) => widgetActions.updateGridRow(ctx, input))
}

export async function deleteGridRows(input: { app: string; page: string; widget_id: string; row_ids: string[] } & Preview) {
  return run('deleteGridRows', 'Could not delete the rows.', (ctx) => widgetActions.deleteGridRows(ctx, input))
}

export async function exportGridRows(input: { app: string; page: string; widget_id: string; filters?: Record<string, unknown>; params?: { q?: string; sort?: string; dir?: 'asc' | 'desc'; cols?: string[]; eq?: Array<{ column: string; value: string }> }; format: 'csv' | 'xlsx' } & Preview) {
  return run('exportGridRows', 'Could not export the rows.', (ctx) => widgetActions.exportGridRows(ctx, input))
}

/** Export a card view's cards (config.export; lib/services/app-widget-actions.ts exportCardRows). */
export async function exportCardRows(input: { app: string; page: string; widget_id: string; filters?: Record<string, unknown>; params?: { q?: string }; format: 'csv' | 'xlsx' } & Preview) {
  return run('exportCardRows', 'Could not export the cards.', (ctx) => widgetActions.exportCardRows(ctx, input))
}

export async function listGridViews(input: { app: string; page: string; widget_id: string } & Preview) {
  return run('listGridViews', 'Could not load your views.', (ctx) => widgetActions.listGridViews(ctx, input))
}

export async function saveGridView(input: { app: string; page: string; widget_id: string; view: unknown } & Preview) {
  return run('saveGridView', 'Could not save the view.', (ctx) => widgetActions.saveGridView(ctx, input))
}

export async function deleteGridView(input: { app: string; page: string; widget_id: string; id: string } & Preview) {
  return run('deleteGridView', 'Could not delete the view.', (ctx) => widgetActions.deleteGridView(ctx, input))
}

export async function askAppAgent(input: { app: string; page: string; widget_id: string; message: string; history?: Array<{ role: 'user' | 'agent'; text: string }>; parameters?: Record<string, string> } & Preview) {
  return run('askAppAgent', 'Could not send the message.', (ctx) => widgetActions.askAgent(ctx, input))
}

export async function appAgentReply(input: { app: string; page: string; widget_id: string; job_id: string } & Preview) {
  return run('appAgentReply', 'Could not read the reply.', (ctx) => widgetActions.agentReply(ctx, input))
}

export async function claimNextAppTask(input: { app: string; page: string; widget_id: string; index: number } & Preview) {
  return run('claimNextAppTask', 'Could not claim a task.', (ctx) => widgetActions.claimNext(ctx, input))
}

/** Upload a custom app icon: SVG, PNG or WebP (FormData: file, app, tint, fill — "1" / "0"; fill left out: PNG / WebP fill the tile). */
export async function uploadAppIconAction(formData: FormData) {
  return run('uploadAppIcon', 'Could not upload the icon.', async (ctx) => {
    const file = formData.get('file')
    if (!file || typeof file === 'string') throw new Error('No file was uploaded')
    const { uploadAppIcon } = await import('@/lib/services/app-icons')
    const fill = formData.get('fill')
    return uploadAppIcon(ctx, { app: String(formData.get('app') ?? ''), name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()), tint: formData.get('tint') === '1', ...(fill === '1' || fill === '0' ? { fill: fill === '1' } : {}) })
  })
}

/** Upload an app header (banner) image (FormData: file, app). Returns { url } for nav.banner_url; the app is not changed. */
export async function uploadAppBannerAction(formData: FormData) {
  return run('uploadAppBanner', 'Could not upload the image.', async (ctx) => {
    const file = formData.get('file')
    if (!file || typeof file === 'string') throw new Error('No file was uploaded')
    const { uploadAppBanner } = await import('@/lib/services/app-icons')
    return uploadAppBanner(ctx, { app: String(formData.get('app') ?? ''), name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) })
  })
}

/** Package / Export: what the app's package would include (the dialog's list). */
export async function previewAppPackageAction(app: string, input: { excluded?: Array<{ type: string; id: string }>; data_modes?: Record<string, 'schema' | 'rows'>; content?: 'published' | 'draft' } = {}) {
  return run('previewAppPackage', 'Could not list what the app uses.', async (ctx) => (await import('@/lib/services/app-packages')).previewAppPackage(ctx, app, input))
}

/** Package / Export: build the next version of the app's package and return the .utpkg (base64). */
export async function packageAppAction(app: string, input: { excluded?: Array<{ type: string; id: string }>; data_modes?: Record<string, 'schema' | 'rows'>; notes?: string | null; content?: 'published' | 'draft' } = {}) {
  return run('packageApp', 'Could not package the app.', async (ctx) => (await import('@/lib/services/app-packages')).packageApp(ctx, app, input))
}

/** The Rules dialog's Test on an API reference call / table lookup (editors; read-only; lib/services/app-rule-actions.ts testAppRuleAction). */
export async function testAppRuleActionAction(app: string, input: { action: unknown; sample?: Record<string, unknown> | null }) {
  return run('testAppRuleAction', 'The test could not run.', async (ctx) => (await import('@/lib/services/app-rule-actions')).testAppRuleAction(ctx, app, input))
}

/** An app rule's server action (lib/services/app-rule-actions.ts; the same service as POST /api/v1/apps/{id}/actions). */
export async function runAppRuleActionAction(app: string, input: { page?: string | null; rule_id: string; path: string; values?: Record<string, string>; idempotency_key: string; preview?: { draft?: boolean | null; as_role?: 'viewer' | 'contributor' | null } | null }) {
  return run('runAppRuleAction', 'That step could not run.', async (ctx) => (await import('@/lib/services/app-rule-actions')).runAppRuleAction(ctx, app, input))
}

/**
 * Reveal a run's one-time secret ONCE to the person who started the run
 * (lib/services/workflow-run-secrets.ts) — a button's on_result reveal.
 * Browser sessions only; the value is returned to this caller and nowhere else.
 */
export async function revealRunSecretAction(runId: string, variable: string) {
  return run('revealRunSecret', 'This secret isn’t available.', async (ctx) => (await import('@/lib/services/workflow-run-secrets')).revealRunSecret(ctx, runId, variable))
}

/**
 * A prompt file field with a destination: send the person's uploaded files to
 * the connector's upload reference from the saved rule (lib/services/app-prompt-uploads.ts); the URLs.
 */
export async function storePromptFilesAction(app: string, input: { page?: string | null; rule_id: string; path: string; field: string; file_ids: string[]; values?: Record<string, string>; preview?: { draft?: boolean | null; as_role?: 'viewer' | 'contributor' | null } | null }) {
  return run('storePromptFiles', 'The files could not be uploaded.', async (ctx) => (await import('@/lib/services/app-prompt-uploads')).storePromptFiles(ctx, app, input))
}
