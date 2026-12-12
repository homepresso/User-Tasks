/**
 * Asset scope — the "Personal builder" governance concept.
 *
 * A role carries an asset scope (roles.asset_scope, migration
 * 20270220100000_personal_builder_scope.sql):
 *
 *  - 'all' (every role until now): the role's permissions reach every asset
 *    of the workspace (still trimmed by object grants, lib/services/object-access.ts).
 *  - 'own_and_shared' (Personal builder): for each SCOPED asset type, the
 *    person sees and works on only
 *      (a) the assets they created (created_by), and
 *      (b) the assets explicitly granted to them (object_permissions naming
 *          them, a team of the workspace they are in, or a role they hold).
 *    Nothing else of that type shows up anywhere (lists, search, pickers,
 *    references, the Agent / MCP tools, the REST API, exports).
 *
 * Holding ANY role with the 'own_and_shared' scope makes the person scoped in
 * that workspace (restrictive: a broader role held alongside doesn't lift
 * it), except people who hold Manage roles (team.change_roles — owners and
 * admins), who always see everything. Enforced in the services
 * (lib/services/object-access.ts, design-access.ts) and in RLS
 * (rls_scoped_tenant_ids / rls_scope_allowed_ids).
 *
 * `can_share` (roles.can_share) lets the person share the assets they own —
 * View / Edit / Run grants to people and teams of the workspace — from the
 * asset's Access panel. Every grant is audited.
 *
 * Pure and dependency-free: the role editor, the services, the REST / MCP
 * schemas and the docs all read it.
 */

import type { Permission } from './permissions'

export const ASSET_SCOPES = ['all', 'own_and_shared'] as const
export type AssetScope = (typeof ASSET_SCOPES)[number]

export function isAssetScope(value: unknown): value is AssetScope {
  return typeof value === 'string' && (ASSET_SCOPES as readonly string[]).includes(value)
}

/** Object types an 'own_and_shared' role scopes (object_permissions.object_type values). */
export const SCOPED_ASSET_TYPES = ['workflow', 'form', 'agent', 'data_table', 'report', 'integration'] as const
export type ScopedAssetType = (typeof SCOPED_ASSET_TYPES)[number]

export function isScopedAssetType(value: unknown): value is ScopedAssetType {
  return typeof value === 'string' && (SCOPED_ASSET_TYPES as readonly string[]).includes(value)
}

/** Table and creator column of each scoped type (the "own" half of the rule). */
export const SCOPED_ASSET_TABLES: Record<ScopedAssetType, { table: string; owner: 'created_by' }> = {
  workflow: { table: 'workflows', owner: 'created_by' },
  form: { table: 'forms', owner: 'created_by' },
  agent: { table: 'agents', owner: 'created_by' },
  data_table: { table: 'custom_tables', owner: 'created_by' },
  report: { table: 'reports', owner: 'created_by' },
  integration: { table: 'integrations', owner: 'created_by' },
}

/* ── Builder capabilities (the Personal builder template) ─────────────── */

export const BUILDER_CAPABILITY_KEYS = ['workflows', 'forms', 'agents', 'data', 'reports', 'connectors'] as const
export type BuilderCapability = (typeof BUILDER_CAPABILITY_KEYS)[number]

export interface BuilderCapabilityDef {
  key: BuilderCapability
  label: string
  description: string
  type: ScopedAssetType
  permissions: Permission[]
}

/**
 * What each capability of the template grants. The picker in the role editor
 * adds or removes exactly these permissions; the role's scope keeps them on
 * the person's own and shared assets.
 */
export const BUILDER_CAPABILITIES: BuilderCapabilityDef[] = [
  { key: 'workflows', type: 'workflow', label: 'Workflows', description: 'Build, test, publish and run their own workflows (and run the ones shared with them)',
    permissions: ['workflows.view', 'workflows.create', 'workflows.edit', 'workflows.activate', 'workflows.delete', 'workflows.view_queue'] },
  { key: 'forms', type: 'form', label: 'Forms', description: 'Build and publish their own forms and see their submissions',
    permissions: ['forms.view', 'forms.edit', 'forms.delete', 'forms.wizard'] },
  { key: 'agents', type: 'agent', label: 'AI agents', description: 'Build, test and run their own AI agents',
    permissions: ['agents.view', 'agents.create', 'agents.edit', 'agents.test', 'agents.delete'] },
  { key: 'data', type: 'data_table', label: 'Data tables', description: 'Create their own data tables, change their columns and manage their rows',
    permissions: ['data.view', 'data.create', 'data.edit_schema', 'data.manage_rows', 'data.delete'] },
  { key: 'reports', type: 'report', label: 'Reports', description: 'Build their own reports over the data they can see',
    permissions: ['reports.view', 'reports.create', 'reports.edit_own', 'reports.delete'] },
  { key: 'connectors', type: 'integration', label: 'Connectors', description: 'Create their own integrations (connectors) and references, and use the ones shared with them',
    permissions: ['integrations.view', 'integrations.create', 'integrations.edit', 'integrations.test', 'integrations.delete', 'integrations.manage_references'] },
]

/** What every Personal builder gets whatever they build: their own tasks, submitting forms, seeing people (to share with). */
export const BUILDER_BASE_PERMISSIONS: Permission[] = [
  'tasks.create', 'tasks.view_own', 'tasks.complete', 'tasks.assign',
  'forms.submit', 'apps.view', 'team.view_members', 'org.view', 'projects.view',
]

/**
 * Permissions a scoped role may not carry: each reaches every asset of the
 * workspace (or bypasses the scope) by design, so it would defeat "only
 * their own and shared":
 *  - team.change_roles: manages grants and bypasses every restriction;
 *  - apps.manage: edits every app (app editors keep per-app editing);
 *  - workflows.view_runs / workflows.manage_runs: every run of every workflow;
 *  - settings.manage_api_keys: tenant-wide keys act as nobody (not scoped);
 *  - observability.view: the event stream of every workflow, agent and integration;
 *  - sync.* / packages.manage / packages.install: export and import every asset.
 */
export const SCOPE_INCOMPATIBLE_PERMISSIONS: Permission[] = [
  'team.change_roles', 'apps.manage', 'workflows.view_runs', 'workflows.manage_runs',
  'settings.manage_api_keys', 'observability.view',
  'sync.view', 'sync.manage', 'sync.deploy', 'packages.manage', 'packages.install',
]

/** The permissions of a Personal builder role with these capabilities (base first, deduplicated). */
export function personalBuilderPermissions(capabilities: Iterable<string>): Permission[] {
  const out = new Set<Permission>(BUILDER_BASE_PERMISSIONS)
  const wanted = new Set(capabilities)
  for (const cap of BUILDER_CAPABILITIES) if (wanted.has(cap.key)) for (const p of cap.permissions) out.add(p)
  return [...out]
}

/** The capabilities a permission list fully includes (the picker's checked boxes). */
export function builderCapabilitiesOf(permissions: Iterable<string>): BuilderCapability[] {
  const held = new Set(permissions)
  return BUILDER_CAPABILITIES.filter((cap) => cap.permissions.every((p) => held.has(p))).map((cap) => cap.key)
}

/** Toggle one capability in a permission list (adds or removes its permissions; base permissions stay). */
export function withBuilderCapability(permissions: readonly string[], capability: BuilderCapability, on: boolean): string[] {
  const def = BUILDER_CAPABILITIES.find((c) => c.key === capability)
  if (!def) return [...permissions]
  if (on) return [...new Set([...permissions, ...def.permissions])]
  const base = new Set<string>(BUILDER_BASE_PERMISSIONS)
  // A permission another checked capability also needs stays.
  const keep = new Set<string>()
  for (const other of BUILDER_CAPABILITIES) {
    if (other.key === capability) continue
    if (other.permissions.every((p) => permissions.includes(p))) for (const p of other.permissions) keep.add(p)
  }
  return permissions.filter((p) => base.has(p) || keep.has(p) || !def.permissions.includes(p as Permission))
}

/** The permissions in the list a scoped role may not carry (empty = fine). */
export function scopeConflicts(permissions: Iterable<string>): Permission[] {
  const held = new Set(permissions)
  return SCOPE_INCOMPATIBLE_PERMISSIONS.filter((p) => held.has(p))
}

/** One line for lists and audit summaries: "Personal builder: workflows, forms". */
export function describeAssetScope(scope: AssetScope, permissions: Iterable<string>): string {
  if (scope !== 'own_and_shared') return 'All assets'
  const caps = builderCapabilitiesOf(permissions)
  const labels = BUILDER_CAPABILITIES.filter((c) => caps.includes(c.key)).map((c) => c.label.toLowerCase())
  return `Personal builder${labels.length ? `: ${labels.join(', ')}` : ''}`
}

/* ── The rule (pure, shared by the services and the tests) ─────────────── */

export interface ScopeGrant {
  object_id: string
  user_id: string | null
  role_id: string | null
  team_id: string | null
  can_view: boolean
  can_edit: boolean
  can_delete: boolean
  can_execute: boolean
}

export type ScopeCapability = 'view' | 'edit' | 'delete' | 'execute'

/**
 * The ids a scoped person may use for `capability`: everything they own, plus
 * the objects a grant naming them gives that capability (view = any
 * capability; execute on a type without an Execute column = view, decided by
 * the caller through `columns`).
 */
export function scopeAllowedIds(input: {
  owned: Iterable<string>
  grants: readonly ScopeGrant[]
  names: (grant: ScopeGrant) => boolean
  columns: ReadonlyArray<'can_view' | 'can_edit' | 'can_delete' | 'can_execute'>
}): Set<string> {
  const out = new Set<string>()
  for (const id of input.owned) out.add(String(id))
  for (const g of input.grants) {
    if (input.names(g) && input.columns.some((c) => g[c] === true)) out.add(String(g.object_id))
  }
  return out
}

/** The permissions that build a type (its capability's, minus plain viewing): a creator shares only while they still hold one. */
export function buildPermissionsFor(type: ScopedAssetType): string[] {
  const def = BUILDER_CAPABILITIES.find((c) => c.type === type)
  return def ? def.permissions.filter((p) => !p.endsWith('.view') && !p.endsWith('.view_queue')) : []
}

/** A grant row as the creator-sharing rules see it. */
export interface ManagedGrant { role_id?: string | null; can_delete?: boolean | null; scope_share?: boolean | null }

/**
 * May an object's creator (a Personal builder who may share) change or remove
 * this grant? Only the shares they made (scope_share): an owner's / admin's
 * grant — a role grant, a Delete grant, a restriction — is theirs to keep.
 */
export function creatorMayManageGrant(grant: ManagedGrant): boolean {
  return grant.scope_share === true && !grant.role_id && grant.can_delete !== true
}
