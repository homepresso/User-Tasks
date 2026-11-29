import { getLimitDef, isConfigurable, isFractional, LIMIT_SETTING_PREFIX, limitEnvName, LIMITS_PINNED_ENV, type LimitDef } from './registry'

/**
 * Limit precedence (pure; see ./registry for the order and docs). Browser-safe.
 */

export type LimitSource = 'pinned' | 'workspace' | 'instance' | 'env' | 'default'

export interface ResolvedLimit {
  key: string
  value: number
  source: LimitSource
  /** The pinned / fixed value can't be changed from the UI, CLI or API. */
  locked: boolean
  default: number
  /** Value of the environment variable (clamped), when set and valid. */
  envValue: number | null
  /** Stored instance setting (clamped), when set and valid. */
  instanceValue: number | null
  /** The workspace's override (clamped), when asked for a workspace that has one. */
  workspaceValue: number | null
}

export type Env = Record<string, string | undefined>

export interface LimitInputs {
  /** `limits.<key>` instance setting value as stored. */
  instance?: unknown
  /** The workspace's override as stored. */
  workspace?: unknown
  env?: Env
}

/** Clamp into [min, max]; whole numbers unless the limit allows fractions. */
export function clampLimit(def: LimitDef, n: number): number {
  const v = isFractional(def) ? n : def.clampEnv ? Math.round(n) : Math.floor(n)
  return Math.min(def.max, Math.max(def.min, v))
}

/**
 * A stored or environment value as a number for this limit, or null when it
 * is missing or not usable. Negative values, and zero where the minimum is
 * above zero, are ignored (the next source applies) — the same as the
 * per-module env parsing this replaced; other out-of-range values are
 * clamped into the safe range.
 */
export function coerceLimit(def: LimitDef, raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : NaN
  if (!Number.isFinite(n)) return null
  if (!def.clampEnv && (n < 0 || (n === 0 && def.min > 0))) return null
  if (def.envInteger && !Number.isInteger(n)) return null
  return clampLimit(def, n)
}

/** Keys pinned by LIMITS_PINNED (`*` pins every limit). */
export function pinnedKeys(env: Env): Set<string> | '*' {
  const raw = env[LIMITS_PINNED_ENV]?.trim()
  if (!raw) return new Set()
  if (raw === '*') return '*'
  return new Set(raw.split(/[\s,;]+/).map((k) => k.trim()).filter(Boolean))
}

export function isPinned(def: LimitDef, env: Env): boolean {
  const pinned = pinnedKeys(env)
  return pinned === '*' || pinned.has(def.key)
}

export function readEnvValue(def: LimitDef, env: Env): number | null {
  return coerceLimit(def, env[limitEnvName(def)])
}

/** The effective value of one limit and where it came from. */
export function resolveLimit(def: LimitDef, inputs: LimitInputs = {}): ResolvedLimit {
  const env = inputs.env ?? {}
  const envValue = readEnvValue(def, env)
  const base = { key: def.key, default: def.default, envValue, instanceValue: null, workspaceValue: null }
  if (!isConfigurable(def)) {
    return { ...base, value: envValue ?? def.default, source: envValue !== null ? 'env' : 'default', locked: true }
  }
  const instanceValue = coerceLimit(def, inputs.instance)
  const workspaceValue = def.workspace ? coerceLimit(def, inputs.workspace) : null
  const out = { ...base, instanceValue, workspaceValue }
  if (isPinned(def, env)) return { ...out, value: envValue ?? def.default, source: 'pinned', locked: true }
  if (workspaceValue !== null) return { ...out, value: workspaceValue, source: 'workspace', locked: false }
  if (instanceValue !== null) return { ...out, value: instanceValue, source: 'instance', locked: false }
  if (envValue !== null) return { ...out, value: envValue, source: 'env', locked: false }
  return { ...out, value: def.default, source: 'default', locked: false }
}

/** Validate a value an admin typed / sent (strings like "25" accepted). Throws with the allowed range. */
export function parseLimitInput(def: LimitDef, raw: unknown): number {
  if (!isConfigurable(def)) throw new LimitValueError(`${def.key} is fixed: ${def.fixed}`)
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw.trim().replace(/_/g, '')) : NaN
  if (!Number.isFinite(n)) throw new LimitValueError(`${def.key} must be a number`)
  if (!isFractional(def) && !Number.isInteger(n)) throw new LimitValueError(`${def.key} must be a whole number`)
  if (n < def.min || n > def.max) throw new LimitValueError(`${def.key} must be from ${def.min} to ${def.max}`)
  return n
}

export class LimitValueError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LimitValueError'
  }
}

/** Above the platform ceiling, or within the top 10% of the safe range. */
export function limitWarnings(def: LimitDef, value: number, env: Env): string[] {
  const out: string[] = []
  const platformMax = env.VERCEL && def.platform?.vercel !== undefined ? def.platform.vercel : null
  if (platformMax !== null && value > platformMax) out.push(`Above what this deployment platform allows: ${def.platform!.note}`)
  if (def.max > def.min && value >= def.min + (def.max - def.min) * 0.9 && value > def.default) out.push(`Near the safety ceiling: ${def.ceiling}`)
  return out
}

/**
 * Validation hook for instance_settings writes (lib/config/instance-settings,
 * the admin CLI): a `limits.<key>` row must name a configurable limit and
 * hold a number within its range, stored as a JSON number.
 */
export function validateLimitSetting(settingKey: string, value: unknown): void {
  if (!settingKey.startsWith(LIMIT_SETTING_PREFIX)) return
  const key = settingKey.slice(LIMIT_SETTING_PREFIX.length)
  const def = getLimitDef(key)
  if (!def) throw new LimitValueError(`Unknown limit "${key}"`)
  const parsed = parseLimitInput(def, value)
  if (typeof value !== 'number' || parsed !== value) throw new LimitValueError(`${settingKey}: store ${JSON.stringify(parsed)}, not ${JSON.stringify(value)}`)
}
