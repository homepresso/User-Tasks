import { getServiceDb } from '@/lib/providers/db'
import { deleteInstanceSetting, invalidateInstanceSettingsCache, setInstanceSetting } from '@/lib/config/instance-settings'
import { publishInvalidation } from '@/lib/providers/cache/invalidation'
import { SUPPORT_ACTOR_LABEL, SUPPORT_AUDIT_VIA } from '@/lib/instance-admin/schema'
import { ServiceError } from '@/lib/services/context'
import {
  formatLimitValue, getLimitDef, isConfigurable, isFractional, LIMIT_CATEGORY_LABELS, LIMITS, limitEnvName, limitSettingKey, LIMIT_SETTING_PREFIX,
  type LimitCategory, type LimitDef, type LimitUnit,
} from './registry'
import { isPinned, limitWarnings, LimitValueError, parseLimitInput, type Env, type LimitSource } from './resolve'
import { invalidateLimitOverrides, OVERRIDES_TABLE, primeLimits } from './server'
import { readOverridesSnapshot, resolveLimitSync } from './state'

/**
 * Instance limits administration: the views Settings → Limits, the REST API
 * (/api/v1/instance/limits) and `usertasks` CLI show, and the changes they
 * make. Callers authorise first — an instance admin only (the UI's server
 * actions: viewerCanSeeInfrastructure; the API: requireInstanceAdmin) — and
 * pass that admin in. No workspace role reaches these functions, so a
 * workspace admin cannot raise their own workspace's limits.
 *
 * Every change (and every refused change) is recorded in the instance admin
 * audit trail (instance_admin_audit, action limits.*), with the old and new
 * value; a workspace override is also recorded in that workspace's own audit
 * log as "UserTasks support (on behalf)". Without the audit table (migration
 * 20270129090000) changes are refused: nothing changes unaudited.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped service-role rows */

export interface LimitAdmin {
  userId: string
  email: string
  via: 'api' | 'app' | 'workflow' | 'cli' | 'mcp' | 'ui'
}

export type LimitAuditAction = 'limits.set' | 'limits.reset' | 'limits.workspace_set' | 'limits.workspace_reset'

export interface LimitView {
  key: string
  label: string
  description: string
  category: LimitCategory
  category_label: string
  unit: LimitUnit
  applies_to: string
  value: number
  value_label: string
  source: LimitSource
  locked: boolean
  fixed: string | null
  default: number
  default_label: string
  min: number
  max: number
  ceiling: string
  risk: string
  env: string
  env_value: number | null
  instance_value: number | null
  workspace_overridable: boolean
  /** The workspace's override (when asked for a workspace). */
  workspace_value: number | null
  warnings: string[]
  platform_note: string | null
  /** The limit's ceiling on Vercel (its own unit), when one applies. */
  platform_max: number | null
  fractional: boolean
  updated_at: string | null
  updated_by: string | null
}

export interface LimitHistoryEntry {
  id: number
  created_at: string
  admin_email: string
  action: string
  key: string | null
  workspace_id: string | null
  workspace: string | null
  old_value: number | null
  new_value: number | null
  reason: string
  outcome: string
  via: string
}

export interface LimitOverrideRow {
  workspace_id: string
  workspace: string | null
  key: string
  value: number
  updated_at: string | null
}

export interface LimitChangeResult {
  key: string
  outcome: 'ok' | 'noop'
  scope: 'instance' | 'workspace'
  workspace_id: string | null
  old_value: number | null
  new_value: number | null
  limit: LimitView
}

/** Dependencies (the real ones by default; tests pass fakes). */
export interface LimitAdminDeps {
  db: () => any
  writeSetting: (settingKey: string, value: number, updatedBy: string) => Promise<void>
  deleteSetting: (settingKey: string) => Promise<void>
  /** After an override write: drop this process's caches and tell the others. */
  overridesChanged: () => Promise<void>
  env: () => Env
}

export const defaultLimitAdminDeps: LimitAdminDeps = {
  db: () => getServiceDb() as any,
  writeSetting: (settingKey, value, updatedBy) => setInstanceSetting(settingKey, value, { updatedBy }),
  deleteSetting: (settingKey) => deleteInstanceSetting(settingKey),
  overridesChanged: async () => {
    invalidateLimitOverrides()
    invalidateInstanceSettingsCache()
    await publishInvalidation('config')
  },
  env: () => process.env as Env,
}

const MIGRATION_AUDIT = '20270129090000_instance_admin.sql'
const MIGRATION_LIMITS = '20270205110000_instance_limits.sql'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const missing = (error: any) => /does not exist|schema cache|relation/i.test(String(error?.message ?? '')) || error?.code === '42P01' || error?.code === 'PGRST205'

function requireDef(key: string): LimitDef {
  const def = getLimitDef(String(key ?? '').trim())
  if (!def) throw ServiceError.notFound(`Unknown limit "${key}"`)
  return def
}

/* ── Views ───────────────────────────────────────────────────────────── */

async function settingMeta(deps: LimitAdminDeps): Promise<Map<string, { updated_at: string | null; updated_by: string | null }>> {
  const out = new Map<string, { updated_at: string | null; updated_by: string | null }>()
  try {
    const { data, error } = await deps.db().from('instance_settings').select('key, updated_at, updated_by').ilike('key', `${LIMIT_SETTING_PREFIX}%`)
    if (error) return out
    for (const row of (data ?? []) as any[]) out.set(String(row.key).slice(LIMIT_SETTING_PREFIX.length), { updated_at: row.updated_at ?? null, updated_by: row.updated_by ?? null })
  } catch {
    // Display only.
  }
  return out
}

function viewOf(def: LimitDef, tenantId: string | null, env: Env, meta?: { updated_at: string | null; updated_by: string | null }): LimitView {
  const r = resolveLimitSync(def.key, { tenantId, env })
  return {
    key: def.key,
    label: def.label,
    description: def.description,
    category: def.category,
    category_label: LIMIT_CATEGORY_LABELS[def.category],
    unit: def.unit,
    applies_to: def.appliesTo,
    value: r.value,
    value_label: formatLimitValue(def, r.value),
    source: r.source,
    locked: r.locked,
    fixed: def.fixed ?? null,
    default: def.default,
    default_label: formatLimitValue(def, def.default),
    min: def.min,
    max: def.max,
    ceiling: def.ceiling,
    risk: def.risk,
    env: limitEnvName(def),
    env_value: r.envValue,
    instance_value: r.instanceValue,
    workspace_overridable: Boolean(def.workspace) && isConfigurable(def),
    workspace_value: r.workspaceValue,
    warnings: isConfigurable(def) ? limitWarnings(def, r.value, env) : [],
    platform_note: def.platform ? def.platform.note : null,
    platform_max: def.platform?.vercel ?? null,
    fractional: isFractional(def),
    updated_at: meta?.updated_at ?? null,
    updated_by: meta?.updated_by ?? null,
  }
}

/** Every limit with its effective value (for a workspace when given). */
export async function listLimitViews(options: { tenantId?: string | null; category?: string | null; q?: string | null } = {}, deps: LimitAdminDeps = defaultLimitAdminDeps): Promise<LimitView[]> {
  await primeLimits()
  const env = deps.env()
  const meta = await settingMeta(deps)
  const q = options.q?.trim().toLowerCase()
  return LIMITS
    .filter((def) => !options.category || def.category === options.category)
    .filter((def) => !q || `${def.key} ${def.label} ${def.description} ${def.appliesTo} ${limitEnvName(def)}`.toLowerCase().includes(q))
    .map((def) => viewOf(def, options.tenantId ?? null, env, meta.get(def.key)))
}

export async function getLimitView(key: string, options: { tenantId?: string | null } = {}, deps: LimitAdminDeps = defaultLimitAdminDeps): Promise<LimitView> {
  const def = requireDef(key)
  await primeLimits()
  const meta = await settingMeta(deps)
  return viewOf(def, options.tenantId ?? null, deps.env(), meta.get(def.key))
}

/** Workspace overrides (all, or one workspace's), with workspace names. */
export async function listLimitOverrides(options: { tenantId?: string | null } = {}, deps: LimitAdminDeps = defaultLimitAdminDeps): Promise<LimitOverrideRow[]> {
  let q = deps.db().from(OVERRIDES_TABLE).select('tenant_id, key, value, updated_at')
  if (options.tenantId) q = q.eq('tenant_id', options.tenantId)
  const { data, error } = await q.order('tenant_id').order('key')
  if (error) {
    if (missing(error)) return []
    throw new Error(`${OVERRIDES_TABLE}: ${error.message}`)
  }
  const rows = (data ?? []) as any[]
  const names = await workspaceNames(deps, rows.map((r) => r.tenant_id))
  return rows.map((r) => ({ workspace_id: r.tenant_id, workspace: names.get(r.tenant_id) ?? null, key: r.key, value: Number(r.value), updated_at: r.updated_at ?? null }))
}

async function workspaceNames(deps: LimitAdminDeps, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const unique = [...new Set(ids.filter((id) => UUID_RE.test(String(id))))]
  for (let i = 0; i < unique.length; i += 200) {
    const { data } = await deps.db().from('tenants').select('id, name').in('id', unique.slice(i, i + 200))
    for (const t of (data ?? []) as any[]) out.set(t.id, t.name)
  }
  return out
}

/** The limits change trail (newest first). */
export async function listLimitHistory(options: { key?: string | null; tenantId?: string | null; limit?: number } = {}, deps: LimitAdminDeps = defaultLimitAdminDeps): Promise<LimitHistoryEntry[]> {
  const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200)
  let q = deps.db().from('instance_admin_audit').select('id, created_at, admin_email, action, target_tenant_id, target_id, reason, outcome, detail, via').ilike('action', 'limits.%')
  if (options.key) q = q.eq('target_id', options.key)
  if (options.tenantId) q = q.eq('target_tenant_id', options.tenantId)
  const { data, error } = await q.order('created_at', { ascending: false }).limit(limit)
  if (error) {
    if (missing(error)) return []
    throw new Error(`instance_admin_audit: ${error.message}`)
  }
  const rows = (data ?? []) as any[]
  const names = await workspaceNames(deps, rows.map((r) => r.target_tenant_id))
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return rows.map((r) => ({
    id: Number(r.id), created_at: r.created_at, admin_email: r.admin_email, action: r.action, key: r.target_id ?? null,
    workspace_id: r.target_tenant_id ?? null, workspace: names.get(r.target_tenant_id) ?? null,
    old_value: num(r.detail?.old_value), new_value: num(r.detail?.new_value), reason: r.reason, outcome: r.outcome, via: r.via,
  }))
}

/* ── Changes ─────────────────────────────────────────────────────────── */

let auditChecked = 0
async function requireAuditTable(deps: LimitAdminDeps): Promise<void> {
  if (Date.now() - auditChecked < 60_000) return
  const { error } = await deps.db().from('instance_admin_audit').select('id', { head: true, count: 'exact' }).limit(1)
  if (error) {
    if (missing(error)) throw new ServiceError('internal', `Limit changes are switched off until the instance admin audit table exists: apply migration ${MIGRATION_AUDIT}`, { status: 503 })
    throw new Error(`instance_admin_audit: ${error.message}`)
  }
  auditChecked = Date.now()
}

/** Tests: re-check the audit table next time. */
export function resetLimitAdminForTests(): void {
  auditChecked = 0
}

function normaliseReason(reason: unknown, fallback: string): string {
  const text = typeof reason === 'string' ? reason.trim() : ''
  return (text.length >= 3 ? text : fallback).slice(0, 1000)
}

async function audit(deps: LimitAdminDeps, admin: LimitAdmin, action: LimitAuditAction, def: LimitDef, tenantId: string | null, reason: string, outcome: 'ok' | 'noop' | 'refused', detail: Record<string, unknown>): Promise<number | null> {
  const { data, error } = await deps.db().from('instance_admin_audit').insert({
    admin_user_id: admin.userId, admin_email: admin.email.slice(0, 320), action, target_tenant_id: tenantId, target_user_id: null,
    target_type: 'limit', target_id: def.key, target_label: def.label.slice(0, 320), reason, outcome,
    detail: { key: def.key, unit: def.unit, ...detail }, via: admin.via,
  }).select('id').single()
  if (error) throw new Error(`instance_admin_audit: ${error.message}`)
  return data?.id !== undefined ? Number(data.id) : null
}

async function workspaceAudit(deps: LimitAdminDeps, admin: LimitAdmin, tenantId: string, def: LimitDef, summary: string, reason: string, auditId: number | null, diff: { before: number | null; after: number | null }): Promise<void> {
  const { error } = await deps.db().from('object_audit_log').insert({
    tenant_id: tenantId, actor_id: null, object_type: 'workspace', object_id: tenantId, action: 'support.limits',
    summary: `${SUPPORT_ACTOR_LABEL}: ${summary}`.slice(0, 500),
    diff: { [def.key]: diff },
    metadata: { via: SUPPORT_AUDIT_VIA, actor_label: SUPPORT_ACTOR_LABEL, support_admin: admin.email, reason, instance_audit_id: auditId, channel: admin.via },
  })
  if (error) console.error('[limits] workspace audit write failed:', error.message)
}

function refuseLocked(def: LimitDef, env: Env): void {
  if (!isConfigurable(def)) throw ServiceError.validation(`${def.key} is fixed: ${def.fixed}`)
  if (isPinned(def, env)) throw ServiceError.validation(`${def.key} is pinned by the ${'LIMITS_PINNED'} environment variable: change ${limitEnvName(def)} in the app's environment instead`)
}

function parseValue(def: LimitDef, raw: unknown): number {
  try {
    return parseLimitInput(def, raw)
  } catch (error) {
    if (error instanceof LimitValueError) throw ServiceError.validation(error.message)
    throw error
  }
}

async function requireWorkspace(deps: LimitAdminDeps, tenantId: string): Promise<{ id: string; name: string }> {
  if (!UUID_RE.test(String(tenantId ?? ''))) throw ServiceError.validation('Give a workspace id')
  const { data } = await deps.db().from('tenants').select('id, name').eq('id', tenantId).is('deleted_at', null).maybeSingle()
  if (!data) throw ServiceError.notFound('No such workspace')
  return data
}

async function storedOverride(deps: LimitAdminDeps, tenantId: string, key: string): Promise<number | null> {
  const { data, error } = await deps.db().from(OVERRIDES_TABLE).select('value').eq('tenant_id', tenantId).eq('key', key).maybeSingle()
  if (error) {
    if (missing(error)) throw new ServiceError('internal', `Workspace overrides need migration ${MIGRATION_LIMITS}`, { status: 503 })
    throw new Error(`${OVERRIDES_TABLE}: ${error.message}`)
  }
  return data ? Number(data.value) : null
}

/** Set the instance-wide value of a limit. */
export async function setInstanceLimit(admin: LimitAdmin, key: string, raw: unknown, reason?: string, deps: LimitAdminDeps = defaultLimitAdminDeps): Promise<LimitChangeResult> {
  const def = requireDef(key)
  const env = deps.env()
  await requireAuditTable(deps)
  const why = normaliseReason(reason, 'Changed in instance limits')
  let value: number
  try {
    refuseLocked(def, env)
    value = parseValue(def, raw)
  } catch (error) {
    await audit(deps, admin, 'limits.set', def, null, why, 'refused', { attempted: String(raw).slice(0, 40), error: (error as Error).message.slice(0, 200) })
    throw error
  }
  await primeLimits()
  const before = resolveLimitSync(def.key, { tenantId: null, env })
  const old = before.instanceValue
  if (old === value) {
    await audit(deps, admin, 'limits.set', def, null, why, 'noop', { old_value: old, new_value: value })
    return { key: def.key, outcome: 'noop', scope: 'instance', workspace_id: null, old_value: old, new_value: value, limit: viewOf(def, null, env) }
  }
  await deps.writeSetting(limitSettingKey(def.key), value, admin.userId)
  await audit(deps, admin, 'limits.set', def, null, why, 'ok', { old_value: old, new_value: value, effective_before: before.value })
  await primeLimits()
  return { key: def.key, outcome: 'ok', scope: 'instance', workspace_id: null, old_value: old, new_value: value, limit: viewOf(def, null, env) }
}

/** Remove the instance-wide value: the environment variable or default applies again. */
export async function resetInstanceLimit(admin: LimitAdmin, key: string, reason?: string, deps: LimitAdminDeps = defaultLimitAdminDeps): Promise<LimitChangeResult> {
  const def = requireDef(key)
  const env = deps.env()
  await requireAuditTable(deps)
  const why = normaliseReason(reason, 'Reset to the default in instance limits')
  if (!isConfigurable(def)) throw ServiceError.validation(`${def.key} is fixed: ${def.fixed}`)
  await primeLimits()
  const old = resolveLimitSync(def.key, { tenantId: null, env }).instanceValue
  if (old === null) {
    await audit(deps, admin, 'limits.reset', def, null, why, 'noop', { old_value: null, new_value: null })
    return { key: def.key, outcome: 'noop', scope: 'instance', workspace_id: null, old_value: null, new_value: null, limit: viewOf(def, null, env) }
  }
  await deps.deleteSetting(limitSettingKey(def.key))
  await audit(deps, admin, 'limits.reset', def, null, why, 'ok', { old_value: old, new_value: null })
  await primeLimits()
  return { key: def.key, outcome: 'ok', scope: 'instance', workspace_id: null, old_value: old, new_value: null, limit: viewOf(def, null, env) }
}

/** Override a limit for one workspace (limits marked per-workspace only). */
export async function setWorkspaceLimit(admin: LimitAdmin, tenantId: string, key: string, raw: unknown, reason?: string, deps: LimitAdminDeps = defaultLimitAdminDeps): Promise<LimitChangeResult> {
  const def = requireDef(key)
  const env = deps.env()
  await requireAuditTable(deps)
  const workspace = await requireWorkspace(deps, tenantId)
  const why = normaliseReason(reason, `Workspace override in instance limits`)
  let value: number
  try {
    refuseLocked(def, env)
    if (!def.workspace) throw ServiceError.validation(`${def.key} applies to the whole instance: it cannot be overridden for one workspace`)
    value = parseValue(def, raw)
  } catch (error) {
    await audit(deps, admin, 'limits.workspace_set', def, workspace.id, why, 'refused', { attempted: String(raw).slice(0, 40), error: (error as Error).message.slice(0, 200) })
    throw error
  }
  const old = await storedOverride(deps, workspace.id, def.key)
  if (old === value) {
    await audit(deps, admin, 'limits.workspace_set', def, workspace.id, why, 'noop', { old_value: old, new_value: value })
    return { key: def.key, outcome: 'noop', scope: 'workspace', workspace_id: workspace.id, old_value: old, new_value: value, limit: viewOf(def, workspace.id, env) }
  }
  const { error } = await deps.db().from(OVERRIDES_TABLE).upsert(
    { tenant_id: workspace.id, key: def.key, value, updated_at: new Date().toISOString(), updated_by: admin.userId },
    { onConflict: 'tenant_id,key' },
  )
  if (error) throw new Error(`${OVERRIDES_TABLE}: ${error.message}`)
  const auditId = await audit(deps, admin, 'limits.workspace_set', def, workspace.id, why, 'ok', { old_value: old, new_value: value })
  await workspaceAudit(deps, admin, workspace.id, def, `${def.label} set to ${formatLimitValue(def, value)} for this workspace`, why, auditId, { before: old, after: value })
  await deps.overridesChanged()
  await primeLimits()
  return { key: def.key, outcome: 'ok', scope: 'workspace', workspace_id: workspace.id, old_value: old, new_value: value, limit: viewOf(def, workspace.id, env) }
}

/** Remove a workspace's override: the instance value applies to it again. */
export async function resetWorkspaceLimit(admin: LimitAdmin, tenantId: string, key: string, reason?: string, deps: LimitAdminDeps = defaultLimitAdminDeps): Promise<LimitChangeResult> {
  const def = requireDef(key)
  const env = deps.env()
  await requireAuditTable(deps)
  const workspace = await requireWorkspace(deps, tenantId)
  const why = normaliseReason(reason, 'Workspace override removed in instance limits')
  const old = await storedOverride(deps, workspace.id, def.key)
  if (old === null) {
    await audit(deps, admin, 'limits.workspace_reset', def, workspace.id, why, 'noop', { old_value: null, new_value: null })
    return { key: def.key, outcome: 'noop', scope: 'workspace', workspace_id: workspace.id, old_value: null, new_value: null, limit: viewOf(def, workspace.id, env) }
  }
  const { error } = await deps.db().from(OVERRIDES_TABLE).delete().eq('tenant_id', workspace.id).eq('key', def.key)
  if (error) throw new Error(`${OVERRIDES_TABLE}: ${error.message}`)
  const auditId = await audit(deps, admin, 'limits.workspace_reset', def, workspace.id, why, 'ok', { old_value: old, new_value: null })
  await workspaceAudit(deps, admin, workspace.id, def, `${def.label} override removed (the instance value applies)`, why, auditId, { before: old, after: null })
  await deps.overridesChanged()
  await primeLimits()
  return { key: def.key, outcome: 'ok', scope: 'workspace', workspace_id: workspace.id, old_value: old, new_value: null, limit: viewOf(def, workspace.id, env) }
}

/** Snapshot of the overrides as loaded in this process (tests). */
export function loadedOverridesForTests(): Map<string, Map<string, number>> | null {
  return readOverridesSnapshot()?.byTenant ?? null
}
