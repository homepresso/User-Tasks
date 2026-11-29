import { resolveInstanceConfig } from '@/lib/config'
import {
  formatLimitValue, getLimitDef, isConfigurable, LIMIT_CATEGORIES, LIMIT_CATEGORY_LABELS, LIMITS, limitEnvName, limitSettingKey, type LimitDef,
} from '@/lib/limits/registry'
import { isPinned, limitWarnings, LimitValueError, parseLimitInput, type Env } from '@/lib/limits/resolve'
import { resolveLimitSync } from '@/lib/limits/state'
import type { SqlClient } from '@/lib/admin/ops/instance-db'
import { apiData, apiOf, isMissingObject } from '@/lib/admin/ops/service-sql'
import { decodeSettings, deleteSetting, encodeSetting, notifyConfigChanged, readSettingRows, upsertSettingRow } from './instance'

/**
 * usertasks-admin limits — instance limits (lib/limits; docs: Self-hosting → Limits):
 *
 *   limits list [--category <c>] [--tenant <workspace id>] [--changed] [--json]
 *   limits get <key> [--tenant <workspace id>] [--json]
 *   limits set <key> <value> [--tenant <workspace id>] [--reason <text>]
 *   limits reset <key> [--tenant <workspace id>] [--reason <text>]
 *
 * Values are `limits.<key>` instance settings; --tenant reads / writes the
 * workspace's override (tenant_limit_overrides, migration 20270205110000).
 * Effective values are resolved with this shell's environment — run the CLI
 * where the app runs (same LIMITS_PINNED and limit variables). Every change
 * is recorded in instance_admin_audit (via cli, the --actor as the admin) and
 * running app processes are told (shared cache store) or pick it up within 30 s.
 */

export const LIMITS_ACTIONS = ['list', 'get', 'set', 'reset'] as const
export type LimitsAction = (typeof LIMITS_ACTIONS)[number]

export interface LimitsIO { out: (line: string) => void; err: (line: string) => void; env: NodeJS.ProcessEnv }

export interface LimitsOptions { json?: boolean; tenant?: string; category?: string; changed?: boolean; reason?: string; actor: string }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** instance_admin_audit.admin_user_id for changes made with the admin CLI (no signed-in person). */
export const CLI_ADMIN_USER_ID = '00000000-0000-0000-0000-000000000000'

async function readOverrides(db: SqlClient, tenantId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  const api = apiOf(db)
  try {
    const rows = api
      ? await apiData<Array<{ key: string; value: unknown }>>(api.from('tenant_limit_overrides').select('key, value').eq('tenant_id', tenantId))
      : (await db.query<{ key: string; value: unknown }>('SELECT key, value FROM public.tenant_limit_overrides WHERE tenant_id = $1', [tenantId])).rows
    for (const row of rows ?? []) out.set(row.key, Number(row.value))
  } catch (error) {
    if (!isMissingObject(error as { code?: string; message?: string }) && !/does not exist/.test((error as Error).message)) throw error
  }
  return out
}

async function tenantExists(db: SqlClient, tenantId: string): Promise<boolean> {
  const api = apiOf(db)
  if (api) {
    const rows = await apiData<Array<{ id: string }>>(api.from('tenants').select('id').eq('id', tenantId).is('deleted_at', null).limit(1))
    return (rows ?? []).length > 0
  }
  const { rows } = await db.query('SELECT 1 FROM public.tenants WHERE id = $1 AND deleted_at IS NULL', [tenantId])
  return rows.length > 0
}

async function writeOverride(db: SqlClient, tenantId: string, key: string, value: number | null): Promise<void> {
  const api = apiOf(db)
  if (api) {
    if (value === null) await apiData(api.from('tenant_limit_overrides').delete().eq('tenant_id', tenantId).eq('key', key))
    else await apiData(api.from('tenant_limit_overrides').upsert({ tenant_id: tenantId, key, value, updated_at: new Date().toISOString(), updated_by: null }, { onConflict: 'tenant_id,key' }))
    return
  }
  if (value === null) {
    await db.query('DELETE FROM public.tenant_limit_overrides WHERE tenant_id = $1 AND key = $2', [tenantId, key])
    return
  }
  await db.query(
    `INSERT INTO public.tenant_limit_overrides (tenant_id, key, value, updated_at, updated_by) VALUES ($1, $2, $3, now(), NULL)
     ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = NULL`,
    [tenantId, key, value],
  )
}

async function writeAudit(db: SqlClient, row: { actor: string; action: string; def: LimitDef; tenantId: string | null; reason: string; outcome: string; detail: Record<string, unknown> }): Promise<void> {
  const record = {
    admin_user_id: CLI_ADMIN_USER_ID, admin_email: `cli:${row.actor}`.slice(0, 320), action: row.action, target_tenant_id: row.tenantId,
    target_type: 'limit', target_id: row.def.key, target_label: row.def.label, reason: row.reason, outcome: row.outcome,
    detail: { key: row.def.key, unit: row.def.unit, ...row.detail }, via: 'cli',
  }
  const api = apiOf(db)
  if (api) { await apiData(api.from('instance_admin_audit').insert(record)); return }
  await db.query(
    `INSERT INTO public.instance_admin_audit (admin_user_id, admin_email, action, target_tenant_id, target_type, target_id, target_label, reason, outcome, detail, via)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
    [record.admin_user_id, record.admin_email, record.action, record.target_tenant_id, record.target_type, record.target_id, record.target_label, record.reason, record.outcome, JSON.stringify(record.detail), record.via],
  )
}

const SOURCE: Record<string, string> = { pinned: 'pinned (LIMITS_PINNED)', workspace: 'workspace override', instance: 'instance setting', env: 'environment', default: 'default' }

function row(def: LimitDef, settings: Map<string, unknown>, overrides: Map<string, number> | null, env: Env) {
  const r = resolveLimitSync(def.key, { settings, overrides, env })
  return {
    key: def.key, label: def.label, category: def.category, unit: def.unit, value: r.value, source: r.source, locked: r.locked,
    default: def.default, min: def.min, max: def.max, env: limitEnvName(def), env_value: r.envValue, instance_value: r.instanceValue,
    workspace_value: r.workspaceValue, workspace_overridable: Boolean(def.workspace) && isConfigurable(def), fixed: def.fixed ?? null,
    warnings: isConfigurable(def) ? limitWarnings(def, r.value, env) : [],
  }
}

export async function runLimitsCommand(action: LimitsAction, args: string[], db: SqlClient, opts: LimitsOptions, io: LimitsIO): Promise<number> {
  const env = io.env as Env
  const tenantId = opts.tenant?.trim() || null
  if (tenantId && !UUID_RE.test(tenantId)) { io.err('--tenant needs a workspace id'); return 2 }
  if (tenantId && !(await tenantExists(db, tenantId))) { io.err(`No workspace ${tenantId}`); return 1 }
  const rows = await readSettingRows(db)
  const settings = decodeSettings(rows, io.err)
  const overrides = tenantId ? await readOverrides(db, tenantId) : null

  if (action === 'list') {
    if (opts.category && !(LIMIT_CATEGORIES as readonly string[]).includes(opts.category)) { io.err(`Unknown category "${opts.category}". Categories: ${LIMIT_CATEGORIES.join(', ')}`); return 2 }
    const list = LIMITS.filter((def) => !opts.category || def.category === opts.category).map((def) => row(def, settings, overrides, env))
      .filter((r) => !opts.changed || r.source === 'instance' || r.source === 'workspace' || r.source === 'env' || r.source === 'pinned')
    if (opts.json) { io.out(JSON.stringify(list, null, 2)); return 0 }
    let category = ''
    for (const r of list) {
      if (r.category !== category) { category = r.category; io.out(`\n${LIMIT_CATEGORY_LABELS[r.category]}`) }
      const def = getLimitDef(r.key)!
      const flag = r.fixed ? ' [fixed]' : r.locked ? ' [pinned]' : ''
      io.out(`  ${r.key.padEnd(52)} ${formatLimitValue(def, r.value).padEnd(14)} ${SOURCE[r.source] ?? r.source}${flag}${r.warnings.length ? '  WARN' : ''}`)
    }
    io.out(`\n${list.length} limit(s)${tenantId ? ` for workspace ${tenantId}` : ''}. Details: usertasks-admin limits get <key>`)
    return 0
  }

  const key = args[0]
  const def = key ? getLimitDef(key) : undefined
  if (!def) { io.err(`Unknown limit "${key ?? ''}". List them with: usertasks-admin limits list`); return 2 }

  if (action === 'get') {
    const r = row(def, settings, overrides, env)
    if (opts.json) { io.out(JSON.stringify({ ...r, description: def.description, applies_to: def.appliesTo, ceiling: def.ceiling, risk: def.risk }, null, 2)); return 0 }
    io.out(`${def.label} (${def.key})`)
    io.out(`  ${def.description}`)
    io.out(`  value       ${formatLimitValue(def, r.value)} (${r.value}) — ${SOURCE[r.source] ?? r.source}`)
    io.out(`  default     ${formatLimitValue(def, def.default)} (${def.default})`)
    io.out(`  range       ${def.min} – ${def.max} ${def.unit}  (ceiling: ${def.ceiling})`)
    io.out(`  env         ${r.env}${r.env_value !== null ? ` = ${r.env_value}` : ' (not set in this shell)'}`)
    io.out(`  setting     ${r.instance_value !== null ? r.instance_value : '(not set)'}`)
    if (tenantId) io.out(`  workspace   ${r.workspace_value !== null ? r.workspace_value : '(no override)'}${def.workspace ? '' : ' — not overridable per workspace'}`)
    if (def.fixed) io.out(`  fixed       ${def.fixed}`)
    for (const w of r.warnings) io.out(`  WARN        ${w}`)
    return 0
  }

  const reason = (opts.reason?.trim() || (action === 'set' ? 'usertasks-admin limits set' : 'usertasks-admin limits reset')).slice(0, 1000)
  const auditAction = `limits.${tenantId ? 'workspace_' : ''}${action}`
  const refuse = async (message: string) => {
    io.err(message)
    await writeAudit(db, { actor: opts.actor, action: auditAction, def, tenantId, reason, outcome: 'refused', detail: { error: message.slice(0, 200) } }).catch(() => undefined)
    return 2
  }
  if (!isConfigurable(def)) return refuse(`${def.key} is fixed: ${def.fixed}`)
  if (isPinned(def, env)) return refuse(`${def.key} is pinned by LIMITS_PINNED: change ${limitEnvName(def)} in the app's environment instead`)
  if (tenantId && !def.workspace) return refuse(`${def.key} applies to the whole instance: it cannot be overridden for one workspace`)

  const before = row(def, settings, overrides, env)
  const old = tenantId ? before.workspace_value : before.instance_value
  let next: number | null = null
  if (action === 'set') {
    if (args.length !== 2) { io.err('limits set needs <key> <value>'); return 2 }
    try {
      next = parseLimitInput(def, args[1])
    } catch (error) {
      if (error instanceof LimitValueError) return refuse(error.message)
      throw error
    }
  }
  if (old === next) {
    await writeAudit(db, { actor: opts.actor, action: auditAction, def, tenantId, reason, outcome: 'noop', detail: { old_value: old, new_value: next } })
    io.out(`${def.key} is already ${next === null ? 'unset' : next}${tenantId ? ` for workspace ${tenantId}` : ''}: nothing changed.`)
    return 0
  }
  if (tenantId) await writeOverride(db, tenantId, def.key, next)
  else if (next === null) await deleteSetting(db, limitSettingKey(def.key))
  else await upsertSettingRow(db, encodeSetting(limitSettingKey(def.key), next, false), null)
  await writeAudit(db, { actor: opts.actor, action: auditAction, def, tenantId, reason, outcome: 'ok', detail: { old_value: old, new_value: next } })
  const warning = await notifyConfigChanged(db, [resolveInstanceConfig(settings)])
  if (warning) io.err(`warning: ${warning}`)

  const afterSettings = new Map(settings)
  if (!tenantId) { if (next === null) afterSettings.delete(limitSettingKey(def.key)); else afterSettings.set(limitSettingKey(def.key), next) }
  const afterOverrides = overrides ? new Map(overrides) : null
  if (tenantId && afterOverrides) { if (next === null) afterOverrides.delete(def.key); else afterOverrides.set(def.key, next) }
  const after = row(def, afterSettings, afterOverrides, env)
  io.out(`${def.key}${tenantId ? ` (workspace ${tenantId})` : ''}: ${old ?? '(unset)'} → ${next ?? '(unset)'}; effective ${formatLimitValue(def, after.value)} (${SOURCE[after.source] ?? after.source}).`)
  for (const w of after.warnings) io.err(`WARN ${w}`)
  return 0
}
