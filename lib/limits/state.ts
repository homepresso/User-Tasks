import { readSettingsCache, readSettingsCacheStale } from '@/lib/config/settings-cache'
import { limitSettingKey, requireLimitDef } from './registry'
import { resolveLimit, type Env, type ResolvedLimit } from './resolve'

/**
 * Synchronous limit reads (browser-safe: no database imports).
 *
 * Reads the in-process caches that ./server fills — the instance settings
 * cache (lib/config/settings-cache, shared through globalThis) and the
 * workspace overrides — so a limit read never waits on the database. When
 * the caches are older than their TTL (or were never loaded in this process)
 * the last values are used and a background refresh is started through the
 * refresher ./server registers; with nothing loaded yet the result is the
 * environment variable or default — exactly the behaviour before limits
 * were configurable. In the browser there is no refresher and no
 * environment: the defaults. Client components get effective values from
 * the server instead (lib/limits/server: clientLimits).
 */

export interface OverridesSnapshot {
  /** The settings snapshot the overrides were loaded alongside (reload when it changes). */
  settingsRef: Map<string, unknown> | null
  byTenant: Map<string, Map<string, number>>
}

interface Holder {
  /** The workspace of the current server call (./scope, AsyncLocalStorage), when one was set. */
  scopeTenant?: (() => string | null | undefined) | null
  overrides?: OverridesSnapshot | null
  refresh?: (() => Promise<unknown>) | null
  refreshing?: Promise<unknown> | null
  /** Browser only: effective values the server sent (components/limits/client-limits-bridge). */
  client?: Record<string, number> | null
}

const SLOT = Symbol.for('usertasks.limitsState')
const holder = (globalThis as unknown as { [SLOT]?: Holder })[SLOT] ??= {}

export function writeOverridesSnapshot(snapshot: OverridesSnapshot | null): void {
  holder.overrides = snapshot
}

export function readOverridesSnapshot(): OverridesSnapshot | null {
  return holder.overrides ?? null
}

/** ./scope registers its AsyncLocalStorage reader here (server processes only). */
export function registerLimitScope(fn: (() => string | null | undefined) | null): void {
  holder.scopeTenant = fn
}

/** ./server registers its loader here (server processes only). */
export function registerLimitsRefresher(fn: (() => Promise<unknown>) | null): void {
  holder.refresh = fn
}

function kickRefresh(): void {
  if (!holder.refresh || holder.refreshing) return
  holder.refreshing = holder.refresh()
    .catch(() => undefined)
    .finally(() => { holder.refreshing = null })
}

const inBrowser = () => typeof window !== 'undefined'

/**
 * Browser only: the effective values of the limits client code reads
 * (lib/limits/server CLIENT_LIMIT_KEYS, for the signed-in workspace). Ignored
 * on the server — client components also render there, and one request's
 * workspace must never leak into another's.
 */
export function applyClientLimits(values: Record<string, number> | null): void {
  if (!inBrowser()) return
  holder.client = values
}

/** Browser: the server-sent value of a limit, or null when none was sent (then don't guess: leave the check to the server). */
export function clientLimitValue(key: string): number | null {
  if (!inBrowser()) return null
  const v = holder.client?.[key]
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function processEnv(): Env {
  return typeof process !== 'undefined' && process.env ? (process.env as Env) : {}
}

export interface LimitReadOptions {
  /** The workspace whose override applies (default: the workspace of the current scope, lib/limits/scope). */
  tenantId?: string | null
  /** Environment to read (default process.env); tests and env-taking helpers pass their own. */
  env?: Env
  /** Settings to read instead of the cache (the admin CLI passes rows it read). */
  settings?: Map<string, unknown>
  overrides?: Map<string, number> | null
}

/** Effective value and source of one limit, synchronously. */
export function resolveLimitSync(key: string, options: LimitReadOptions = {}): ResolvedLimit {
  const def = requireLimitDef(key)
  const sent = options.settings ? null : clientLimitValue(key)
  if (sent !== null) return { ...resolveLimit(def, {}), value: sent, source: 'instance' }
  let settings = options.settings
  if (!settings) {
    settings = readSettingsCacheStale() ?? undefined
    // Stale settings, or overrides loaded alongside an older settings snapshot: refresh in the background.
    if (!readSettingsCache() || (settings && holder.overrides?.settingsRef !== settings)) kickRefresh()
  }
  const tenantId = options.tenantId !== undefined ? options.tenantId : holder.scopeTenant?.()
  const workspace = options.overrides !== undefined
    ? options.overrides?.get(key)
    : tenantId ? holder.overrides?.byTenant.get(tenantId)?.get(key) : undefined
  return resolveLimit(def, { instance: settings?.get(limitSettingKey(key)), workspace, env: options.env ?? processEnv() })
}

/** Effective value of one limit, synchronously (no database wait). */
export function limitValue(key: string, options: LimitReadOptions = {}): number {
  return resolveLimitSync(key, options).value
}
