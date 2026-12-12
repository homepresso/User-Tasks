import { getServiceDb, hasServiceDb } from '@/lib/providers/db'
import { loadInstanceSettings } from '@/lib/config/instance-settings'
import { LIMITS, requireLimitDef } from './registry'
import { readOverridesSnapshot, registerLimitsRefresher, resolveLimitSync, writeOverridesSnapshot, type LimitReadOptions } from './state'
import type { ResolvedLimit } from './resolve'

/**
 * Server-side limit reads: getLimit() (async; loads the caches when they are
 * stale) and primeLimits() for entry points whose code then reads limits
 * synchronously (lib/limits/state: limitValue).
 *
 * Instance values are `limits.<key>` rows of instance_settings (30 s cache,
 * invalidated across replicas through the shared cache store). Workspace
 * overrides live in tenant_limit_overrides (migration 20270205110000) and are
 * reloaded whenever the settings snapshot is (every write to either
 * publishes the `config` invalidation), so both are equally fresh. The whole
 * overrides table is small (a handful of rows per overridden workspace) and
 * is read in one query.
 */

export const OVERRIDES_TABLE = 'tenant_limit_overrides'

let warned = false

async function readOverrides(): Promise<Map<string, Map<string, number>>> {
  const byTenant = new Map<string, Map<string, number>>()
  if (!hasServiceDb()) return byTenant
  try {
    const { data, error } = await getServiceDb().from(OVERRIDES_TABLE).select('tenant_id, key, value')
    if (error) throw new Error(error.message)
    for (const row of (data ?? []) as Array<{ tenant_id: string; key: string; value: unknown }>) {
      const n = Number(row.value)
      if (!Number.isFinite(n)) continue
      let map = byTenant.get(row.tenant_id)
      if (!map) byTenant.set(row.tenant_id, (map = new Map()))
      map.set(row.key, n)
    }
  } catch (error) {
    if (!warned) {
      warned = true
      console.warn(`[limits] workspace overrides unavailable (apply migration 20270205110000): ${(error as Error).message}`)
    }
  }
  return byTenant
}

let loading: Promise<void> | null = null

/** Load (or confirm fresh) the instance settings and the workspace overrides. Never throws. */
export async function primeLimits(): Promise<void> {
  try {
    const settings = await loadInstanceSettings()
    if (readOverridesSnapshot()?.settingsRef === settings) return
    loading ??= readOverrides()
      .then((byTenant) => writeOverridesSnapshot({ settingsRef: settings, byTenant }))
      .finally(() => { loading = null })
    await loading
  } catch (error) {
    console.warn(`[limits] could not load limits: ${(error as Error).message}`)
  }
}

registerLimitsRefresher(primeLimits)

/** Drop this process's overrides (the next read reloads them). */
export function invalidateLimitOverrides(): void {
  writeOverridesSnapshot(null)
}

/** Effective value of a limit, after making sure the caches are fresh. */
export async function getLimit(key: string, options: LimitReadOptions = {}): Promise<number> {
  return (await getResolvedLimit(key, options)).value
}

export async function getResolvedLimit(key: string, options: LimitReadOptions = {}): Promise<ResolvedLimit> {
  requireLimitDef(key)
  if (!options.settings) await primeLimits()
  return resolveLimitSync(key, options)
}

/** Every limit resolved (for a workspace when given). */
export async function resolveAllLimits(options: LimitReadOptions = {}): Promise<ResolvedLimit[]> {
  if (!options.settings) await primeLimits()
  return LIMITS.map((def) => resolveLimitSync(def.key, options))
}

/** The workspace's overrides as loaded (empty map when none). */
export async function workspaceOverrides(tenantId: string): Promise<Map<string, number>> {
  await primeLimits()
  return readOverridesSnapshot()?.byTenant.get(tenantId) ?? new Map()
}

/** Limits browser code needs, as effective values for a workspace (client components get these as props). */
export const CLIENT_LIMIT_KEYS = [
  'uploads.form_attachment_max_mb',
  'uploads.task_attachments_per_task',
  'imports.max_file_bytes',
  'imports.max_rows',
  'imports.max_columns',
  'packages.library_max',
  'references.max_rows_ceiling',
] as const
export type ClientLimitKey = (typeof CLIENT_LIMIT_KEYS)[number]
export type ClientLimits = Record<ClientLimitKey, number>

export async function clientLimits(tenantId?: string | null): Promise<ClientLimits> {
  await primeLimits()
  return Object.fromEntries(CLIENT_LIMIT_KEYS.map((key) => [key, resolveLimitSync(key, { tenantId }).value])) as ClientLimits
}
