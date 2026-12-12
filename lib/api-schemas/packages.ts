import { z } from 'zod'
import { defineEndpoint } from './registry'
import { csvFilter, deletedResponse, idParams, itemResponse, listResponse, looseObject, paginationQuery, tagQueryField, tagsBodyField } from './common'

/**
 * Packages: author / build / sign .utpkg files (packages, versions) and the
 * per-workspace package library (package-installs: plan, install, upgrade,
 * complete setup, uninstall). Services: lib/services/packages and
 * lib/services/package-installs.
 */

const ASSET_TYPES = ['workflow', 'workflow_activity', 'data_table', 'integration', 'connector', 'decision_table', 'email_template', 'agent', 'report', 'role', 'mcp_server', 'retention_policy', 'log_destination', 'form', 'form_theme', 'form_control', 'app'] as const

const itemRef = z.object({
  type: z.enum(ASSET_TYPES).describe('Artifact type'),
  id: z.string().describe('Artifact id in this workspace'),
})
const dataModes = z.record(z.string(), z.enum(['schema', 'rows'])).describe('Per data table id: "schema" (default) or "rows" (schema + rows, at most 10,000)')
const requirementValues = z.record(z.string(), z.record(z.string(), z.any()))
  .describe('{ <requirement id>: { <field key>: value } } — e.g. { "connector:connectors:<id>": { "credentials.password": "…" } }. ${env:VAR} is substituted by the CLI')

const packageRow = z.looseObject({
  id: z.string(),
  package_uid: z.string().describe('Stable package id (the same in every environment)'),
  name: z.string(),
  slug: z.string(),
  description: z.string().nullable(),
  roots: z.array(itemRef),
  items: z.array(itemRef),
  excluded: z.array(itemRef),
  data_modes: z.record(z.string(), z.string()),
  latest_version: z.string().nullable(),
  tags: z.array(z.string()).optional().describe('Tags'),
})
const versionRow = z.looseObject({
  id: z.string(),
  package_id: z.string(),
  version: z.string(),
  checksum: z.string(),
  signed: z.boolean(),
  fingerprint: z.string().nullable(),
  size_bytes: z.number().int(),
  asset_count: z.number().int(),
  created_at: z.string(),
})
const requirement = z.looseObject({
  id: z.string(),
  kind: z.enum(['connector', 'integration_auth', 'secret', 'email_template', 'role', 'user', 'env']),
  label: z.string(),
  description: z.string(),
  required: z.boolean(),
  fields: z.array(z.looseObject({ key: z.string(), label: z.string(), type: z.string(), secret: z.boolean(), default: z.any().optional() })),
  status: z.enum(['met', 'missing']).optional(),
})
const verification = z.looseObject({
  valid: z.boolean(), checksum: z.string().nullable(), checksum_ok: z.boolean(), files_ok: z.boolean(),
  signed: z.boolean(), signature_ok: z.boolean().nullable(), fingerprint: z.string().nullable(),
  trust: z.enum(['instance', 'instance_other_workspace', 'trusted', 'untrusted', 'unsigned']), errors: z.array(z.string()),
})
const installRow = z.looseObject({
  id: z.string(),
  package_uid: z.string(),
  name: z.string(),
  slug: z.string(),
  version: z.string(),
  previous_version: z.string().nullable(),
  source: z.string(),
  status: z.enum(['complete', 'incomplete']),
  signed: z.boolean(),
  fingerprint: z.string().nullable(),
  requirements: z.array(requirement),
  checklist: z.array(looseObject),
  incomplete_count: z.number().int(),
})

export const packageCreateBody = z.object({
  name: z.string().min(1).max(200),
  slug: z.string().max(80).optional().describe('Default: from the name'),
  description: z.string().max(2000).nullable().optional(),
  author: z.string().max(200).nullable().optional(),
  icon: z.string().max(60).nullable().optional(),
  readme: z.string().max(100_000).nullable().optional().describe('Markdown shown before install'),
  roots: z.array(itemRef).min(1).describe('Root artifacts (e.g. a workflow); everything they use is added automatically'),
  items: z.array(itemRef).optional().describe('Extra artifacts added by hand'),
  excluded: z.array(itemRef).optional().describe('Auto-included artifacts to leave out'),
  data_modes: dataModes.optional(),
  package_uid: z.string().uuid().optional().describe('Re-create a package with an existing identity (another workspace)'),
  tags: tagsBodyField,
})

export const packageUpdateBody = z.object({
  name: z.string().min(1).max(200).optional(),
  slug: z.string().max(80).optional(),
  description: z.string().max(2000).nullable().optional(),
  author: z.string().max(200).nullable().optional(),
  icon: z.string().max(60).nullable().optional(),
  readme: z.string().max(100_000).nullable().optional(),
  roots: z.array(itemRef).optional(),
  items: z.array(itemRef).optional(),
  excluded: z.array(itemRef).optional(),
  add: z.array(itemRef).optional().describe('Add artifacts (and their dependencies)'),
  remove: z.array(itemRef).optional().describe('Leave artifacts out'),
  data_modes: dataModes.optional().describe('Merged over the stored modes'),
  tags: tagsBodyField,
})

export const packagePreviewBody = z.object({
  roots: z.array(itemRef).min(1),
  items: z.array(itemRef).optional(),
  excluded: z.array(itemRef).optional(),
  data_modes: dataModes.optional(),
})

export const packageBuildBody = z.object({
  version: z.string().max(64).optional().describe('Semantic version; default: the latest version bumped by `bump`, or 1.0.0'),
  bump: z.enum(['major', 'minor', 'patch']).optional().describe('Default patch'),
  notes: z.string().max(5000).nullable().optional(),
  dependencies: z.array(z.object({ package_slug: z.string(), version_range: z.string() })).optional().describe('Packages that must be installed first, e.g. [{ "package_slug": "vendor-master", "version_range": "^1.0.0" }]'),
  include_file: z.boolean().optional().describe('Return the .utpkg as file_base64'),
  update_install: z.boolean().optional().describe('When the package is installed in this workspace (built and installed here): update that install to the new version, so uninstall removes items added since and keeps items removed. Needs packages.install'),
})

export const packageItemsAddBody = z.object({
  items: z.array(itemRef).min(1).max(500).describe('Workspace items to add (find them with GET /packages/assets)'),
  with_dependencies: z.boolean().optional().describe('Also add what they use that is not in the package yet (default true); false leaves those out'),
  dry_run: z.boolean().optional().describe('Only list the items and the dependencies they would bring in'),
})
export const packageItemsRemoveBody = z.object({
  items: z.array(itemRef).min(1).max(500).describe('Items in the package to remove (nothing in the workspace is deleted)'),
  force: z.boolean().optional().describe('Remove even when other items in the package use them'),
  dry_run: z.boolean().optional().describe('Only list the items and what in the package still uses them'),
})
export const installItemsBody = z.object({
  items: z.array(itemRef).min(1).max(500).describe('Items by type and their id in this workspace'),
  dry_run: z.boolean().optional(),
  update_package: z.boolean().optional().describe('Packages authored here (self-installed): also change the package itself, so its next build keeps the change (default true; needs packages.manage)'),
})

const fileFields = {
  file: z.string().optional().describe('The .utpkg file, base64 (or send multipart/form-data with a `file` field)'),
  file_name: z.string().optional(),
  package_id: z.string().optional().describe('Instead of file: a package built in this workspace'),
  version: z.string().optional().describe('With package_id: the version (default latest)'),
}

export const packageInspectBody = z.object(fileFields)

export const packageInstallBody = z.object({
  ...fileFields,
  values: requirementValues.optional(),
  keep_incomplete: z.boolean().optional().describe('Install even when required values are missing: affected assets are installed disabled ("Needs configuration") until complete setup'),
  adopt_by_name: z.boolean().optional().describe('First install: adopt existing assets with the same unique name'),
  data: z.record(z.string(), z.enum(['merge', 'replace', 'skip'])).optional().describe('Per package data table id: merge (default), replace or skip its rows'),
  keep_local_changes: z.boolean().optional().describe('Upgrade: keep assets changed in this workspace since the last install'),
  allow_downgrade: z.boolean().optional(),
  ignore_dependencies: z.boolean().optional(),
  source: z.enum(['file', 'library', 'api', 'cli', 'mcp']).optional(),
  source_label: z.string().max(200).optional().describe('Where the file came from (shown in the library)'),
})

const callerSource = z.enum(['api', 'cli', 'mcp']).optional().describe('Recorded in the package history as the channel (the CLI sends "cli")')

export const packageCompleteBody = z.object({
  values: requirementValues.optional(),
  dry_run: z.boolean().optional(),
  source: callerSource,
})

export const packageUninstallBody = z.object({
  dry_run: z.boolean().optional().describe('List what would be removed (plan, active runs, blockers)'),
  force: z.boolean().optional().describe('Also remove assets changed in this workspace since install'),
  delete_data: z.boolean().optional().describe('Also delete data tables that hold rows (the rows are lost)'),
  cancel_runs: z.boolean().optional().describe("Cancel unfinished runs of the package's workflows first (needs workflows.activate); without it they block the uninstall"),
  source: callerSource,
})

const ACTIONS = ['install', 'upgrade', 'reinstall', 'downgrade', 'reconfigure', 'uninstall'] as const
const packageEventRow = z.looseObject({
  id: z.string(),
  install_id: z.string().nullable(),
  package_uid: z.string().nullable(),
  package_name: z.string(),
  package_slug: z.string().nullable(),
  action: z.enum(ACTIONS).describe('reconfigure = Complete setup'),
  status: z.enum(['succeeded', 'partial', 'failed']),
  from_version: z.string().nullable(),
  to_version: z.string().nullable(),
  channel: z.enum(['ui', 'cli', 'api', 'mcp']),
  source: z.string().nullable().describe('Where the file came from: file, library, api, cli or mcp'),
  source_label: z.string().nullable(),
  signed: z.boolean().nullable(),
  signature_valid: z.boolean().nullable(),
  fingerprint: z.string().nullable(),
  trust: z.string().nullable(),
  counts: z.record(z.string(), z.number()).describe('created / updated / unchanged / removed / skipped / gone / errors / rows_* / runs_cancelled'),
  requirement_changes: z.array(z.looseObject({ id: z.string(), label: z.string(), before: z.string().nullable(), after: z.string().nullable() })),
  options: looseObject,
  errors: z.array(z.any()),
  error: z.string().nullable(),
  summary: z.string().nullable(),
  actor: z.looseObject({ id: z.string(), name: z.string().nullable(), email: z.string().nullable() }).nullable(),
  backfilled: z.boolean().describe('Reconstructed from the audit log when history was introduced'),
  created_at: z.string(),
})
export const packageEventsQuery = paginationQuery.extend({
  package: z.string().optional().describe('Install id, package id (uid) or package slug'),
  action: csvFilter('install, upgrade, reinstall, downgrade, reconfigure, uninstall'),
  status: csvFilter('succeeded, partial, failed'),
  channel: csvFilter('ui, cli, api, mcp'),
  actor: z.string().optional().describe('User id or email'),
  since: z.string().optional().describe('From this date (YYYY-MM-DD) or timestamp'),
  until: z.string().optional().describe('Up to and including this date (YYYY-MM-DD) or timestamp'),
})

const installPlanResponse = z.looseObject({
  dry_run: z.boolean(),
  mode: z.enum(['install', 'upgrade', 'reinstall', 'downgrade']),
  package: looseObject,
  verification,
  installed_version: z.string().nullable(),
  plan: z.looseObject({ assets: z.array(looseObject), summary: z.record(z.string(), z.number()) }),
  removed_upstream: z.array(looseObject),
  requirements: z.array(requirement),
  data: z.array(looseObject),
  dependencies: z.array(looseObject),
  blockers: z.array(z.string()).describe('Why a real install would be refused'),
  warnings: z.array(looseObject),
  apps: z.array(z.looseObject({
    source_id: z.string(), name: z.string(), slug: z.string(), pages: z.number().int(),
    local_id: z.string().nullable(), local_slug: z.string().nullable(),
    embed_origins: z.array(z.string()), embed_origins_missing: z.array(z.string()).describe('Sites its Embed widgets frame that Settings → Embedding does not allow yet'),
    set_audience: z.boolean().describe('A new app: its audience is empty until the installer shares it'),
    slug_conflict: z.string().optional().describe('The slug is taken here: the address the new app gets instead'),
  })).optional().describe('Apps in the package (audience and editors never travel: the installer becomes the editor)'),
  install: installRow.optional(),
  result: looseObject.optional(),
})

const summaryResponse = z.looseObject({
  package: looseObject, verification, size_bytes: z.number().int(), assets: z.array(looseObject),
  data: z.array(looseObject), requirements: z.array(requirement), dependencies: z.array(looseObject),
  network_controls: z.array(z.object({ tag: z.string(), name: z.string(), hosts: z.array(z.string()) })).describe('Form controls that need network access: their hosts stay blocked until an admin approves them').optional(),
})

const tags = ['Packages']
export const listPackageEventsEndpoint = defineEndpoint({
  method: 'GET', path: '/package-events', operationId: 'listPackageEvents', tags,
  summary: 'Package history: every install, upgrade, reconfigure (complete setup) and uninstall, failed attempts included (newest first)',
  description: 'Who, when, channel (UI / CLI / API / MCP), version from → to, signature status, counts, requirement changes and errors. Uninstalled packages keep their history. GET /package-events/{id} adds the full plan / diff that was applied.',
  permission: 'packages.view', query: packageEventsQuery, response: listResponse('events', packageEventRow), listKey: 'events',
  cli: { resource: 'package-events', verb: 'list' },
})
export const getPackageEventEndpoint = defineEndpoint({
  method: 'GET', path: '/package-events/{id}', operationId: 'getPackageEvent', tags, summary: 'One package history event with the full plan / diff that was applied (secrets masked)',
  permission: 'packages.view', params: z.object({ id: z.string().describe('Event id') }),
  response: z.looseObject({ event: packageEventRow.extend({ plan: z.any().nullable() }) }),
  cli: { resource: 'package-events', verb: 'get', positional: ['id'] },
})
const versionParams = z.object({ id: z.string().describe('Package id or slug'), versionId: z.string().describe('Version id, version number (1.2.0) or "latest"') })
const packageParams = z.object({ id: z.string().describe('Package id or slug') })

export const listPackagesEndpoint = defineEndpoint({
  method: 'GET', path: '/packages', operationId: 'listPackages', tags, summary: 'List packages authored in this workspace',
  permission: 'packages.view', query: paginationQuery.extend({ tag: tagQueryField }), response: listResponse('packages', packageRow), listKey: 'packages',
  cli: { resource: 'packages', verb: 'list' },
})
export const createPackageEndpoint = defineEndpoint({
  method: 'POST', path: '/packages', operationId: 'createPackage', tags, summary: 'Create a package from root artifacts (dependencies are included automatically)',
  permission: 'packages.manage', body: packageCreateBody, successStatus: 201, response: itemResponse('package', packageRow),
  cli: { resource: 'packages', verb: 'create' },
})
export const previewPackageEndpoint = defineEndpoint({
  method: 'POST', path: '/packages/preview', operationId: 'previewPackage', tags, summary: 'Preview what a package of these roots would contain (dependencies and requirements)',
  permission: 'packages.view', body: packagePreviewBody, response: z.looseObject({ items: z.array(looseObject), requirements: z.array(requirement), warnings: z.array(z.string()) }),
  cli: { resource: 'packages', verb: 'preview' },
})
const assetHit = z.looseObject({
  type: z.enum(ASSET_TYPES),
  id: z.string(),
  name: z.string(),
  label: z.string().describe('Type label, e.g. "Decision table"'),
  description: z.string().nullable(),
  updated_at: z.string().nullable(),
  created_by: z.string().nullable(),
  tags: z.array(z.string()).describe('Tags (or the report category)'),
  matched_reference: z.string().optional().describe('Integrations found through a reference: the reference name'),
  in_package: z.enum(['root', 'manual', 'dependency', 'excluded']).nullable().optional().describe('With `package`: how the asset is in that package (null = not in it)'),
})
export const packageAssetsQuery = z.object({
  search: z.string().max(200).optional().describe('Case-insensitive substring of the name or description (integrations: also their reference names)'),
  type: csvFilter(`Asset types: ${ASSET_TYPES.join(', ')} (default every type you may view)`),
  tag: z.string().max(100).optional().describe('Tag (workflows, custom steps, integrations, agents) or report category'),
  owner: z.string().optional().describe('Created by: user id or "me"'),
  updated_since: z.string().optional().describe('Updated on or after: YYYY-MM-DD, a timestamp, or relative (24h, 7d, 4w)'),
  sort: z.enum(['name', 'updated']).optional().describe('name (A–Z, default) or updated (newest first)'),
  limit: z.coerce.number().int().min(1).max(100).optional().describe('Page size (1-100, default 50)'),
  after: z.string().optional().describe('Cursor: the previous page\'s next_cursor'),
  package: z.string().optional().describe('Package id or slug: mark each asset as in that package (in_package)'),
})
export const searchPackageAssetsEndpoint = defineEndpoint({
  method: 'GET', path: '/packages/assets', operationId: 'searchPackageAssets', tags,
  summary: 'Search the assets a package can contain (every type, paged, with counts)',
  description: 'Server-side search across workflows, custom steps, data tables, integrations (and their references), connectors, decision tables, email templates, agents, reports, roles, MCP servers, retention policies and log destinations. Only types you may view are searched (`hidden_types` lists the others). Cursor-paged: pass next_cursor as `after` with the same filters. `total` and `counts` (per type) cover every match, not just the page.',
  permission: 'packages.view', query: packageAssetsQuery,
  response: z.looseObject({
    assets: z.array(assetHit), total: z.number().int(), counts: z.record(z.string(), z.number().int()),
    next_cursor: z.string().nullable().describe('Pass as `after` for the next page (null on the last page)'),
    types: z.array(z.looseObject({ type: z.string(), label: z.string() })), hidden_types: z.array(z.string()),
    facets: z.looseObject({ tags: z.array(z.string()) }).optional().describe('First page only: tags and report categories in use'),
  }),
  listKey: 'assets',
  cli: { resource: 'packages', verb: 'assets' },
})
export const getPackageEndpoint = defineEndpoint({
  method: 'GET', path: '/packages/{id}', operationId: 'getPackage', tags, summary: 'Get a package and its recent versions',
  permission: 'packages.view', params: packageParams, response: z.looseObject({ package: packageRow, versions: z.array(versionRow) }),
  cli: { resource: 'packages', verb: 'get', positional: ['id'] },
})
export const updatePackageEndpoint = defineEndpoint({
  method: 'PATCH', path: '/packages/{id}', operationId: 'updatePackage', tags, summary: 'Update a package (metadata, items, data modes)',
  permission: 'packages.manage', params: packageParams, body: packageUpdateBody, response: itemResponse('package', packageRow),
  roundTrip: { unwrap: 'package' },
  cli: { resource: 'packages', verb: 'update', positional: ['id'] },
})
export const deletePackageEndpoint = defineEndpoint({
  method: 'DELETE', path: '/packages/{id}', operationId: 'deletePackage', tags, summary: 'Delete a package and its built versions (installs elsewhere are unaffected)',
  permission: 'packages.manage', params: packageParams, response: deletedResponse,
  cli: { resource: 'packages', verb: 'delete', positional: ['id'] },
})
export const getPackageContentsEndpoint = defineEndpoint({
  method: 'GET', path: '/packages/{id}/contents', operationId: 'getPackageContents', tags, summary: 'What the package contains now: artifacts (and why), data modes, requirements',
  permission: 'packages.view', params: packageParams, response: z.looseObject({ items: z.array(looseObject), excluded: z.array(looseObject), requirements: z.array(requirement), warnings: z.array(z.string()) }),
  cli: { resource: 'packages', verb: 'contents', positional: ['id'] },
})
export const listPackageVersionsEndpoint = defineEndpoint({
  method: 'GET', path: '/packages/{id}/versions', operationId: 'listPackageVersions', tags, summary: 'List built versions of a package',
  permission: 'packages.view', params: packageParams, query: paginationQuery, response: listResponse('versions', versionRow), listKey: 'versions',
  cli: { resource: 'packages', verb: 'versions', positional: ['id'] },
})
export const buildPackageVersionEndpoint = defineEndpoint({
  method: 'POST', path: '/packages/{id}/versions', operationId: 'buildPackageVersion', tags,
  summary: 'Build, sign and publish a new version (.utpkg)',
  description: 'Exports every artifact with secrets removed (each credential becomes a requirement), adds data rows for tables in "rows" mode, signs with the instance key and stores the version. `usertasks packages build -o file.utpkg` builds and downloads in one step.',
  permission: 'packages.manage', params: packageParams, body: packageBuildBody, successStatus: 201,
  response: z.looseObject({ version: versionRow, manifest: looseObject, warnings: z.array(z.string()), file_name: z.string(), file_base64: z.string().optional() }),
  async: true,
})
export const getPackageVersionEndpoint = defineEndpoint({
  method: 'GET', path: '/packages/{id}/versions/{versionId}', operationId: 'getPackageVersion', tags, summary: 'Get a built version (its manifest: requirements, files, checksum, signature)',
  permission: 'packages.view', params: versionParams, response: z.looseObject({ version: versionRow }),
  cli: { resource: 'packages', verb: 'version', positional: ['id', 'versionId'] },
})
export const downloadPackageVersionEndpoint = defineEndpoint({
  method: 'GET', path: '/packages/{id}/versions/{versionId}/download', operationId: 'downloadPackageVersion', tags, summary: 'Download a built version as a .utpkg file (base64 in JSON)',
  permission: 'packages.view', params: versionParams,
  response: z.looseObject({ file_name: z.string(), checksum: z.string(), size_bytes: z.number().int(), file_base64: z.string() }),
})
export const inspectPackageEndpoint = defineEndpoint({
  method: 'POST', path: '/packages/inspect', bodyLimit: 'package', operationId: 'inspectPackage', tags, summary: 'Verify and describe a .utpkg file (nothing is installed)',
  permission: 'packages.view', body: packageInspectBody, multipart: { files: { file: { name: 'file_name', content: 'file' } } },
  response: summaryResponse.extend({ installed: z.looseObject({ id: z.string(), version: z.string(), status: z.string() }).nullable() }),
})

export const listPackageInstallsEndpoint = defineEndpoint({
  method: 'GET', path: '/package-installs', operationId: 'listPackageInstalls', tags, summary: 'The package library: installed packages with version, source and status',
  permission: 'packages.view', query: paginationQuery, response: listResponse('installs', installRow), listKey: 'installs',
  cli: { resource: 'package-installs', verb: 'list' },
})
export const getPackageInstallEndpoint = defineEndpoint({
  method: 'GET', path: '/package-installs/{id}', operationId: 'getPackageInstall', tags, summary: 'An installed package: requirement checklist and installed assets',
  permission: 'packages.view', params: z.object({ id: z.string().describe('Install id or package slug') }),
  response: z.looseObject({ install: installRow, assets: z.array(looseObject), data_rows: z.number().int() }),
  cli: { resource: 'package-installs', verb: 'get', positional: ['id'] },
})
export const planPackageInstallEndpoint = defineEndpoint({
  method: 'POST', path: '/package-installs/plan', bodyLimit: 'package', operationId: 'planPackageInstall', tags,
  summary: 'Dry run: verify a package and show what installing or upgrading it would do',
  description: 'Per asset create / update / unchanged with field diffs (upgrade in place: assets map onto their earlier install), locally modified assets, assets removed in this version (never deleted), requirement status, data rows and dependencies. `blockers` lists why a real install would be refused.',
  permission: 'packages.view', body: packageInstallBody, multipart: { files: { file: { name: 'file_name', content: 'file' } } }, response: installPlanResponse,
})
export const installPackageEndpoint = defineEndpoint({
  method: 'POST', path: '/package-installs', bodyLimit: 'package', operationId: 'installPackage', tags,
  summary: 'Install or upgrade a package (upgrade in place when it is installed already)',
  description: 'Verifies checksum and signature (tampered packages are refused), applies the assets (each section also needs its own create / edit permission) and records the install. Missing required values fail the install unless keep_incomplete: affected assets are then disabled and dependent workflows cannot be activated until POST /package-installs/{id}/complete. Upgrades keep local requirement values.',
  permission: 'packages.install', body: packageInstallBody, multipart: { files: { file: { name: 'file_name', content: 'file' } } },
  successStatus: 201, response: installPlanResponse,
  async: true,
})
export const upgradePackageInstallEndpoint = defineEndpoint({
  method: 'POST', path: '/package-installs/{id}/upgrade', bodyLimit: 'package', operationId: 'upgradePackageInstall', tags,
  summary: 'Upgrade an installed package to the version in the file (dry_run for the diff)',
  permission: 'packages.install', params: z.object({ id: z.string().describe('Install id or package slug') }),
  body: packageInstallBody.extend({ dry_run: z.boolean().optional() }), multipart: { files: { file: { name: 'file_name', content: 'file' } } },
  response: installPlanResponse,
  async: true,
})
export const completePackageInstallEndpoint = defineEndpoint({
  method: 'POST', path: '/package-installs/{id}/complete', operationId: 'completePackageInstall', tags,
  summary: 'Complete setup: fill missing requirement values and enable what they unblock',
  permission: 'packages.install', params: z.object({ id: z.string().describe('Install id or package slug') }), body: packageCompleteBody,
  response: z.looseObject({ dry_run: z.boolean(), status: z.enum(['complete', 'incomplete']), requirements: z.array(requirement), plan: looseObject, warnings: z.array(looseObject), install: installRow.optional() }),
})
export const uninstallPackageEndpoint = defineEndpoint({
  method: 'POST', path: '/package-installs/{id}/uninstall', operationId: 'uninstallPackage', tags,
  summary: 'Uninstall: remove package-owned assets (dry_run lists them; locally changed assets and tables with rows are kept unless force / delete_data)',
  description: "The dry run lists every asset and what happens to it (delete / skip with the reason / gone), rows of data tables, unfinished runs of the package's workflows (`active_runs`) and `blockers`: missing delete permissions of a section, or runs in progress unless cancel_runs. Recorded in the package history.",
  permission: 'packages.install', params: z.object({ id: z.string().describe('Install id or package slug') }), body: packageUninstallBody,
  response: z.looseObject({
    dry_run: z.boolean(), plan: z.array(looseObject), summary: z.record(z.string(), z.number()),
    active_runs: z.array(looseObject), active_run_count: z.number().int(), missing_permissions: z.array(z.string()), blockers: z.array(z.string()),
    errors: z.array(looseObject).optional(), runs_cancelled: z.number().int().optional(),
  }),
  async: true,
})

const itemView = z.looseObject({ type: z.enum(ASSET_TYPES), id: z.string(), name: z.string(), label: z.string() })
export const listPackageItemsEndpoint = defineEndpoint({
  method: 'GET', path: '/packages/{id}/items', operationId: 'listPackageItems', tags,
  summary: 'The items in a package, grouped by type, with what each uses / is used by and the changes since the last built version',
  description: '`changes.unpublished` is true when items were added or removed since `changes.since_version` (or it was never built): build a new version to publish them. `install` is set when the package is installed in this workspace (built and installed here): build with update_install to keep that install in step.',
  permission: 'packages.view', params: packageParams,
  response: z.looseObject({
    package: looseObject,
    items: z.array(itemView.extend({ section: z.string(), included_as: z.enum(['root', 'manual', 'dependency']), required_by: itemView.nullable(), uses: z.array(itemView), used_by: z.array(itemView) })),
    groups: z.array(z.looseObject({ type: z.string(), label: z.string(), count: z.number().int() })),
    excluded: z.array(looseObject),
    changes: z.looseObject({ since_version: z.string().nullable(), unpublished: z.boolean(), added: z.array(itemView), removed: z.array(itemView) }),
    install: z.looseObject({ id: z.string(), version: z.string(), status: z.string() }).nullable(),
  }),
  listKey: 'items',
  cli: { resource: 'packages', verb: 'items', positional: ['id'] },
})
const itemChangeResponse = z.looseObject({ dry_run: z.boolean(), package: packageRow.optional() })
export const addPackageItemsEndpoint = defineEndpoint({
  method: 'POST', path: '/packages/{id}/items', operationId: 'addPackageItems', tags,
  summary: 'Add workspace items to a package (and, by default, what they use)',
  description: 'dry_run lists `dependencies`: what the items use that is not in the package yet (left_out: the author left it out earlier). with_dependencies (default true) adds them too; false leaves them out (they must then exist where the package is installed). Changes the draft only — build a new version to publish.',
  permission: 'packages.manage', params: packageParams, body: packageItemsAddBody,
  response: itemChangeResponse.extend({ adding: z.array(looseObject), dependencies: z.array(looseObject), dependencies_added: z.number().int(), dependencies_left_out: z.number().int() }),
  cli: { resource: 'packages', verb: 'add-items', positional: ['id'] },
})
export const removePackageItemsEndpoint = defineEndpoint({
  method: 'POST', path: '/packages/{id}/items/remove', operationId: 'removePackageItems', tags,
  summary: 'Remove items from a package (refused while other items use them, unless force)',
  description: 'Nothing in the workspace is deleted. When another item in the package uses one ("Workflow X uses this form") the request is refused with 409 unless force; dry_run lists `dependents` and `warnings` first. Items something still pulls in are left out (excluded). Build a new version to publish.',
  permission: 'packages.manage', params: packageParams, body: packageItemsRemoveBody,
  response: itemChangeResponse.extend({ removing: z.array(looseObject), dependents: z.array(looseObject), warnings: z.array(z.string()), left_out: z.array(looseObject) }),
  cli: { resource: 'packages', verb: 'remove-items', positional: ['id'] },
})
const installItemsResponse = z.looseObject({
  dry_run: z.boolean(), install_id: z.string(), items: z.array(looseObject), skipped: z.array(looseObject), used_by: z.array(looseObject),
  authored_package: looseObject.nullable().describe('The package authored here this install came from (null: gallery / another workspace)'),
  package_updated: z.boolean(), warnings: z.array(z.string()),
})
export const detachInstallItemsEndpoint = defineEndpoint({
  method: 'POST', path: '/package-installs/{id}/detach', operationId: 'detachInstallItems', tags,
  summary: 'Remove items from an installed package: they stay in the workspace and uninstall keeps them',
  description: 'Any install (gallery, file or built here). Later upgrades leave detached items alone. `used_by` lists items still owned by the install that use them. For a package authored here the package itself drops them too (update_package, default true). Audited.',
  permission: 'packages.install', params: z.object({ id: z.string().describe('Install id or package slug') }), body: installItemsBody, response: installItemsResponse,
  cli: { resource: 'package-installs', verb: 'detach', positional: ['id'] },
})
export const adoptInstallItemsEndpoint = defineEndpoint({
  method: 'POST', path: '/package-installs/{id}/adopt', operationId: 'adoptInstallItems', tags,
  summary: 'Add existing workspace items to an installed package, so uninstall removes them (packages authored here only)',
  description: 'Only for an install of a package authored in this workspace (self-installed); a gallery or third-party install answers 403 (detach is allowed there). The package itself gains them too (update_package, default true) so its next build keeps them. Audited.',
  permission: 'packages.install', params: z.object({ id: z.string().describe('Install id or package slug') }), body: installItemsBody, response: installItemsResponse,
  cli: { resource: 'package-installs', verb: 'adopt', positional: ['id'] },
})

export const packageEndpoints = [
  listPackagesEndpoint, createPackageEndpoint, previewPackageEndpoint, inspectPackageEndpoint, searchPackageAssetsEndpoint, getPackageEndpoint, updatePackageEndpoint, deletePackageEndpoint,
  getPackageContentsEndpoint, listPackageVersionsEndpoint, buildPackageVersionEndpoint, getPackageVersionEndpoint, downloadPackageVersionEndpoint,
  listPackageInstallsEndpoint, planPackageInstallEndpoint, installPackageEndpoint, getPackageInstallEndpoint, upgradePackageInstallEndpoint,
  completePackageInstallEndpoint, uninstallPackageEndpoint, listPackageEventsEndpoint, getPackageEventEndpoint,
  listPackageItemsEndpoint, addPackageItemsEndpoint, removePackageItemsEndpoint, detachInstallItemsEndpoint, adoptInstallItemsEndpoint,
]
