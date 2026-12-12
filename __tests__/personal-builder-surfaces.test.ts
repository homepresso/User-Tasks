/**
 * Personal builder (lib/asset-scope.ts): a person whose role is scoped to
 * "own and shared" sees only the workflows, forms, agents, data tables,
 * reports and connectors they built or that were shared with them.
 *
 * Reads with the signed-in (cookie) client are trimmed by the restrictive
 * RLS policies (supabase/migrations/20270220100000_personal_builder_scope.sql).
 * Reads with the service role (REST API keys, OAuth, MCP, the in-app Agent,
 * CLI, background work) bypass RLS, so the app layer must apply the scope —
 * lib/services/object-access.ts (deniedObjectIds / applyIdFilter /
 * canAccessObject / requireObjectAccess / filterAccessibleObjects) or a
 * wrapper built on it.
 *
 * This test enumerates every file under lib/ and app/ that reads one of the
 * scoped tables and fails when it neither calls one of those helpers nor is
 * on the reviewed exemption list below. A new read path must apply the scope
 * — or be added below with the reason it doesn't need to.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

const TABLES = [
  'workflows', 'workflow_versions', 'forms', 'form_versions', 'agents', 'agent_versions',
  'custom_tables', 'custom_table_rows', 'reports', 'integrations', 'integration_references',
]

/** The scope helpers (lib/services/object-access.ts and the wrappers built on it). */
const HELPERS = [
  'deniedObjectIds', 'filterAccessibleObjects', 'filterAccessibleIds', 'requireObjectAccess', 'canAccessObject',
  'applyIdFilter', 'requireDesignAccess', 'canDesignObject', 'trimTables', 'deniedTablesIn', 'canUseTable',
  'requireTableAccess', 'requireUsableTable', 'requireUsableTableForUser', 'trimTablesForUser',
  'assertRunMayUseObject', 'delegatedMayUse', 'userMayAccess', 'deniedObjectIdsForUser', 'assertObjectsBindable',
  'requireWorkflowAccess', 'workflowRefusal', 'requireReportAccess', 'filterReportsForContext', 'reportSourceAccess',
  'reportSourceAccessForUser', 'requireOwnSourceAccess', 'requireDelegatedSourceAccess', 'isAssetScoped', 'visibleTo', 'scopeAllowedIdsWith',
]

const ENGINE = 'engine / background job: runs as the workflow or the system, no person browsing (run-time object checks: assertRunMayUseObject)'
const RUNTIME = 'end-user run time: submitting a form, working a task, using an app page they were given — not building (the builder scope limits what they build and browse)'
const ADMIN_ONLY = 'needs a permission a Personal builder role cannot hold (SCOPE_INCOMPATIBLE_PERMISSIONS: team.change_roles, apps.manage, run admin, API keys, observability, sync, packages) or settings.*'
const SESSION_RLS = 'reads with the signed-in client only: the restrictive RLS policies trim it'
const INBOUND = 'inbound webhook / public link: no signed-in person'
const INSTANCE = 'instance admin (cloud admin app), not a workspace person'
const WRITE_ONLY = 'writes / deletes by id; the caller checked the object first'

/** Files that read a scoped table but don't apply the scope (reviewed). */
const EXEMPT: Record<string, string> = {
  'lib/agents/parameter-resolve.ts': 'reads only the declared parameters (output_config) of an agent the caller was already checked to run (requireObjectAccess execute / the run\'s own agent)',
  'app/actions/kitchen-sink.ts': ADMIN_ONLY,
  'app/actions/log-destinations.ts': ADMIN_ONLY,
  'app/actions/retention-policies.ts': ADMIN_ONLY,
  'app/api/db/route.ts': `${SESSION_RLS} (the database connector console)`,
  'app/api/integrations/reference-usage/route.ts': SESSION_RLS,
  'app/api/integrations/test-reference/route.ts': SESSION_RLS,
  'app/api/reports/workflows/[id]/flow-stats/route.ts': SESSION_RLS,
  'app/api/webhooks/esign/[provider]/[integrationId]/route.ts': INBOUND,
  'app/embed/f/[id]/page.tsx': INBOUND,
  'app/files/[bucket]/[...key]/route.ts': `${RUNTIME} (file download: the file's own access rule)`,
  'lib/admin/processing-status.ts': INSTANCE,
  'lib/agent-references.ts': `${WRITE_ONLY} (pauses workflows that use a deleted agent)`,
  'lib/agents/error-trigger-dispatch.ts': ENGINE,
  'lib/agents/pins.ts': `${ENGINE} (agent versions pinned at publish)`,
  'lib/agents/prepare.ts': ENGINE,
  'lib/agents/tools/actions.ts': `${ENGINE} (the agent acts with its own grants)`,
  'lib/agents/tools/knowledge.ts': ENGINE,
  'lib/agents/tools/runtime.ts': ENGINE,
  'lib/agents/trial.ts': `${ENGINE} (the workspace AI provider; nothing listed)`,
  'lib/assistants/assignment.ts': 'reads the workflow the Agent just built or updated (the build path checked it)',
  'lib/assistants/chat.ts': `${RUNTIME} (screen context of the page the person is on)`,
  'lib/assistants/settings.ts': `${ENGINE} (the workspace AI provider; nothing listed)`,
  'lib/assistants/tools/read-screen.ts': RUNTIME,
  'lib/assistants/transcribe.ts': `${ENGINE} (the workspace speech provider)`,
  'lib/connectors/firebase/webhook.ts': INBOUND,
  'lib/connectors/github/webhook.ts': INBOUND,
  'lib/data-table-row-merge.ts': WRITE_ONLY,
  'lib/data-table-row-numbers.ts': WRITE_ONLY,
  'lib/data-table-workflow-triggers.ts': ENGINE,
  'lib/deletion-queue.ts': `${ENGINE} (deletes queued by a checked request)`,
  'lib/doc-handlers.ts': ENGINE,
  'lib/documents/handlers.ts': ENGINE,
  'lib/documents/pii/ai.ts': ENGINE,
  'lib/esign/service.ts': ENGINE,
  'lib/esign/triggers.ts': ENGINE,
  'lib/extensions/connections.ts': `${ENGINE} (an extension's own connection)`,
  'lib/extensions/forms.ts': "an extension's own bound forms (callers go through objects-host ownForm, scoped)",
  'lib/extensions/inputs-host.ts': 'callers resolve the workflow with objects-host ownWorkflow first (scoped)',
  'lib/extensions/triggers.ts': ENGINE,
  'lib/gallery/verify-core.ts': INSTANCE,
  'lib/importers/nintex/importer.ts': `${WRITE_ONLY} (creates new workflows: the importer owns them)`,
  'lib/jobs/agent-queue.ts': ENGINE,
  'lib/jobs/cleanup-logs.ts': ENGINE,
  'lib/jobs/retention.ts': ENGINE,
  'lib/jobs/schedules.ts': ENGINE,
  'lib/media/credentials.ts': ENGINE,
  'lib/objects/run.ts': ENGINE,
  'lib/objects/shape.ts': ENGINE,
  'lib/portability/dependencies.ts': 'dependency closure of ids the caller already trimmed (config export filters with filterAccessibleIds; packages need packages.*)',
  'lib/portability/export.ts': 'builds the manifest for ids the caller already trimmed (lib/services/config.ts exportConfig; packages need packages.*)',
  'lib/portability/import.ts': `${ADMIN_ONLY} (config apply checks Edit per object in lib/services/config.ts)`,
  'lib/portability/table-rows.ts': 'rows of tables the caller already trimmed',
  'lib/reference-executor.ts': ENGINE,
  'lib/report-source-registry.ts': 'source catalogue; report reads trim with reportSourceAccess',
  'lib/report-workflow-variables.ts': 'workflow-runs report source: needs workflows.view_runs (scope-incompatible)',
  'lib/retention-policy-api.ts': ADMIN_ONLY,
  'lib/services/active-tasks.ts': `${RUNTIME} (tasks the person is involved in)`,
  'lib/services/anonymous-forms.ts': `${INBOUND} (anonymous form links)`,
  'lib/services/app-readability.ts': 'advisory tips for an app draft (apps.manage, scope-incompatible)',
  'lib/services/app-widgets-more.ts': RUNTIME,
  'lib/services/assistants.ts': `${ENGINE} (workspace assistant settings)`,
  'lib/services/embed-tasks.ts': RUNTIME,
  'lib/services/form-control-frame.ts': RUNTIME,
  'lib/services/form-controls.ts': 'custom form controls (extensibility.*); usages count forms by id only',
  'lib/services/form-drafts.ts': RUNTIME,
  'lib/services/form-dynamic-values.ts': RUNTIME,
  'lib/services/form-files.ts': RUNTIME,
  'lib/services/form-integrity.ts': WRITE_ONLY,
  'lib/services/form-links.ts': `${RUNTIME} (a form's public link; system names are unique workspace-wide)`,
  'lib/services/form-qr.ts': `${RUNTIME} (a QR code of a form's link)`,
  'lib/services/form-sign-in-page.ts': ADMIN_ONLY,
  'lib/services/form-wizard.ts': `${WRITE_ONLY} (the wizard creates and owns its project's assets; the AI provider is used, not listed)`,
  'lib/services/home.ts': `${RUNTIME} (Available forms, my tasks)`,
  'lib/services/infopath-import.ts': `${WRITE_ONLY} (creates new assets the importer owns)`,
  'lib/services/instance-admin/deletion.ts': INSTANCE,
  'lib/services/instance-admin/inventory.ts': INSTANCE,
  'lib/services/instance-admin/workflow-step.ts': INSTANCE,
  'lib/services/manager-tasks.ts': `${RUNTIME} (a manager's reports' tasks)`,
  'lib/services/onboarding.ts': ADMIN_ONLY,
  'lib/services/package-assets.ts': ADMIN_ONLY,
  'lib/services/package-installs.ts': ADMIN_ONLY,
  'lib/services/run-tasks.ts': RUNTIME,
  'lib/services/task-attachments.ts': RUNTIME,
  'lib/services/task-completion-screen.ts': RUNTIME,
  'lib/services/task-follows.ts': RUNTIME,
  'lib/services/task-list-query.ts': RUNTIME,
  'lib/services/task-search.ts': RUNTIME,
  'lib/services/ui-reads/tasks.ts': RUNTIME,
  'lib/services/webhooks.ts': ADMIN_ONLY,
  'lib/services/workflow-activities.ts': 'custom workflow activities (extensibility.*); not a scoped asset type',
  'lib/services/workflow-governance.ts': ADMIN_ONLY,
  'lib/services/workflow-task-actions.ts': RUNTIME,
  'lib/storage/files.ts': ENGINE,
  'lib/workflow-sla.ts': ENGINE,
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    const st = statSync(path)
    if (st.isDirectory()) walk(path, out)
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts') && !name.endsWith('.generated.ts') && name !== 'database.types.ts') out.push(path)
  }
  return out
}

const READS = new RegExp(`from\\(\\s*['"](${TABLES.join('|')})['"]\\s*\\)`)
const USES_HELPER = new RegExp(`\\b(${HELPERS.join('|')})\\b`)

function scan() {
  const files = [...walk(join(ROOT, 'lib')), ...walk(join(ROOT, 'app'))]
  const reading: string[] = []
  const unscoped: string[] = []
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    if (!READS.test(src)) continue
    const rel = relative(ROOT, file)
    reading.push(rel)
    if (!USES_HELPER.test(src)) unscoped.push(rel)
  }
  return { reading, unscoped }
}

describe('Personal builder scope: every read of a scoped asset table is scoped or reviewed', () => {
  const { reading, unscoped } = scan()

  it('finds the read paths (the scan works)', () => {
    expect(reading.length).toBeGreaterThan(100)
    for (const known of ['lib/services/workflows.ts', 'lib/services/forms.ts', 'lib/services/agents.ts', 'lib/services/data-tables.ts', 'lib/services/search.ts', 'lib/mcp/tools/workflows.ts']) {
      expect(reading, known).toContain(known)
    }
  })

  it('every unscoped reader is on the reviewed list', () => {
    const missing = unscoped.filter((f) => !(f in EXEMPT))
    expect(missing, 'apply the scope (lib/services/object-access.ts) or add the file to EXEMPT with the reason').toEqual([])
  })

  it('the reviewed list has no stale entries', () => {
    const stale = Object.keys(EXEMPT).filter((f) => !unscoped.includes(f))
    expect(stale, 'remove entries that now apply the scope or no longer read a scoped table').toEqual([])
  })

  it('the builder surfaces apply the scope', () => {
    for (const file of [
      'lib/services/workflows.ts', 'lib/services/workflow-start.ts', 'lib/services/forms.ts', 'lib/services/form-submissions.ts',
      'lib/services/agents.ts', 'lib/services/data-tables.ts', 'lib/services/reports.ts', 'lib/services/integrations.ts',
      'lib/services/search.ts', 'lib/services/app-search.ts', 'lib/services/config.ts', 'lib/services/run-visibility.ts',
      'lib/mcp/tools/workflows.ts', 'lib/mcp/tools/agents.ts', 'lib/mcp/tools/data.ts', 'lib/mcp/tools/reports.ts',
      'app/api/v1/workflows/route.ts', 'app/api/v1/workflows/[id]/route.ts', 'app/api/v1/agents/route.ts', 'app/api/v1/reports/route.ts',
      'lib/assistants/tools/workflow-run.ts', 'lib/extensions/objects-host.ts', 'lib/extensions/insights-host.ts', 'lib/user-jobs/kinds/bulk.ts',
    ]) {
      expect(USES_HELPER.test(readFileSync(join(ROOT, file), 'utf8')), file).toBe(true)
    }
  })
})
