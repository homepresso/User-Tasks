/**
 * Sensitive workflow values: one-time secrets a run produces (an API key it
 * created, a webhook signing secret) that the person who started the run
 * sees once and nothing else ever stores.
 *
 *  - Declared on a workflow variable ({ name, sensitive: true }) or on a Call
 *    API / Reference step (an output mapping's `sensitive: true`, the step's
 *    `sensitive: true` for all its mapped outputs, or `redact_paths` into
 *    the response).
 *  - In the run the real value lives only in memory, on a Symbol key of the
 *    variables (SENSITIVE): JSON, Object.keys / entries and every copy the
 *    engine persists never see it. The variable itself holds a marker
 *    ({ $sensitive: true }), so node results, the trace, reportable
 *    variables, pause variables, checkpoints, logs and everything derived
 *    from them (timeline, event stream, log export, exports) read the marker.
 *  - Steps still get the real value: the expression resolver reveals a
 *    marker from the Symbol store ({{api_key}} in a later step's field).
 *  - Anything else that echoes a secret (a step output, a log message, a
 *    variable built from it) is scrubbed when the run is written
 *    (scrubForRun): every string leaf of a sensitive value of at least
 *    MIN_SECRET_LENGTH characters is replaced by REDACTED.
 *  - Delivery: lib/services/workflow-run-secrets.ts keeps an encrypted copy
 *    (workflow_run_secrets) for the run's starter, readable once for about
 *    ten minutes, and for a run that waits and resumes meanwhile.
 *
 * No imports: the expression resolver uses it.
 */

/** The in-memory store of a run's sensitive values (name → value), on the variables object. */
export const SENSITIVE: unique symbol = Symbol.for('usertasks.workflow.sensitive') as never
/** Engine variable listing the names that are sensitive (names only — kept across a wait). */
export const SENSITIVE_NAMES_VAR = '_sensitive_variables'
/** What a sensitive variable holds wherever the run is stored or shown. */
export const SENSITIVE_MARKER = Object.freeze({ $sensitive: true as const })
/** What an echoed secret is replaced with. */
export const REDACTED = '[sensitive]'
/** Shorter strings are not scrubbed as echoes (too likely to match ordinary text); the variable itself is still a marker. */
export const MIN_SECRET_LENGTH = 6
/** Most secret strings tracked per run (each sensitive value's string leaves). */
export const MAX_SECRET_STRINGS = 200

const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export type SensitiveStore = Map<string, unknown>
type Vars = Record<string | symbol, unknown>

export function isSensitiveMarker(value: unknown): value is { $sensitive: true } {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (value as { $sensitive?: unknown }).$sensitive === true
}

/** A valid sensitive variable name. */
export function isSensitiveName(name: unknown): name is string {
  return typeof name === 'string' && NAME_RE.test(name)
}

/** The run's store (created when `create`). */
export function sensitiveStore(vars: object, create = false): SensitiveStore | undefined {
  const v = vars as Vars
  const found = v[SENSITIVE]
  if (found instanceof Map) return found as SensitiveStore
  if (!create) return undefined
  const store: SensitiveStore = new Map()
  Object.defineProperty(v, SENSITIVE, { value: store, enumerable: true, configurable: true, writable: true })
  return store
}

/** Does this variables object hold any sensitive value? */
export function hasSensitive(vars: object | null | undefined): boolean {
  if (!vars) return false
  const s = (vars as Vars)[SENSITIVE]
  return s instanceof Map && s.size > 0
}

/** The real value of `key` when `value` is its marker (else `value`). */
export function revealValue(vars: object, key: string, value: unknown): unknown {
  if (!isSensitiveMarker(value)) return value
  const store = sensitiveStore(vars)
  // A marker whose value is gone (expired while the run waited): empty, never the marker.
  return store && store.has(key) ? store.get(key) : null
}

/**
 * A read-only view of the variables with markers revealed (expression
 * function scopes). The variables object itself when nothing is sensitive.
 */
export function revealingView<T extends object>(vars: T): T {
  if (!hasSensitive(vars)) return vars
  return new Proxy(vars, {
    get: (target, key) => {
      const value = (target as Vars)[key as string]
      return typeof key === 'string' ? revealValue(target, key, value) : value
    },
  })
}

/** The declared sensitive names of the run (SENSITIVE_NAMES_VAR). */
export function sensitiveNames(vars: object): string[] {
  const list = (vars as Vars)[SENSITIVE_NAMES_VAR]
  return Array.isArray(list) ? list.filter(isSensitiveName) : []
}

/** Declare more sensitive names (kept in SENSITIVE_NAMES_VAR). */
export function declareSensitive(vars: object, names: Iterable<string>): void {
  const v = vars as Vars
  const current = new Set(sensitiveNames(v))
  let changed = false
  for (const n of names) if (isSensitiveName(n) && !current.has(n)) { current.add(n); changed = true }
  if (changed || !Array.isArray(v[SENSITIVE_NAMES_VAR])) { if (current.size) v[SENSITIVE_NAMES_VAR] = [...current].slice(0, 50) }
}

/**
 * Move each declared sensitive variable's real value into the store and put
 * the marker in its place. Returns the names sealed now with their values
 * (to deliver and to scrub). Undefined / null values are left alone.
 */
export function sealVariables(vars: object): Array<{ name: string; value: unknown }> {
  const v = vars as Vars
  const names = sensitiveNames(v)
  if (!names.length) return []
  const sealed: Array<{ name: string; value: unknown }> = []
  for (const name of names) {
    const value = v[name]
    if (value === undefined || value === null || value === '' || isSensitiveMarker(value)) continue
    sensitiveStore(v, true)!.set(name, value)
    v[name] = { ...SENSITIVE_MARKER }
    sealed.push({ name, value })
  }
  return sealed
}

/** The string leaves of a value worth scrubbing as echoes (numbers too, as text). */
export function secretStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length >= MAX_SECRET_STRINGS || depth > 6 || value === null || value === undefined) return out
  if (typeof value === 'string') { if (value.length >= MIN_SECRET_LENGTH) out.push(value) }
  else if (typeof value === 'number' || typeof value === 'bigint') { const s = String(value); if (s.length >= MIN_SECRET_LENGTH) out.push(s) }
  else if (Array.isArray(value)) for (const x of value) secretStrings(x, out, depth + 1)
  else if (typeof value === 'object' && !isSensitiveMarker(value)) for (const x of Object.values(value as Record<string, unknown>)) secretStrings(x, out, depth + 1)
  return out
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A deep copy of `value` with every occurrence of each secret replaced by REDACTED (and keys too). Unchanged when there are none. */
export function scrubSecrets<T>(value: T, secrets: Iterable<string>): T {
  const list = [...new Set([...secrets].filter((s) => typeof s === 'string' && s.length >= MIN_SECRET_LENGTH))].sort((a, b) => b.length - a.length)
  if (!list.length) return value
  const re = new RegExp(list.map(escapeRe).join('|'), 'g')
  const seen = new WeakMap<object, unknown>()
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return x.replace(re, REDACTED)
    if (typeof x === 'number' && String(x).length >= MIN_SECRET_LENGTH && list.includes(String(x))) return REDACTED
    if (!x || typeof x !== 'object') return x
    if (seen.has(x)) return seen.get(x)
    if (Array.isArray(x)) { const arr: unknown[] = []; seen.set(x, arr); for (const item of x) arr.push(walk(item)); return arr }
    if (x instanceof Date) return x
    const out: Record<string, unknown> = {}
    seen.set(x, out)
    for (const [k, v] of Object.entries(x as Record<string, unknown>)) out[k.replace(re, REDACTED)] = walk(v)
    return out
  }
  return walk(value) as T
}

/** The value at a dotted / indexed path ("data.key", "items[0].secret"). */
function splitPath(path: string): string[] {
  return path.replace(/\[(\d+)\]/g, '.$1').replace(/^\./, '').split('.').filter(Boolean)
}

/**
 * A copy of `value` with each path replaced by REDACTED, and the values that
 * were there (to scrub their echoes). Paths that aren't there are skipped.
 */
export function redactPaths<T>(value: T, paths: readonly string[]): { value: T; removed: unknown[] } {
  const removed: unknown[] = []
  if (!paths.length || !value || typeof value !== 'object') return { value, removed }
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>
  for (const p of paths) {
    const parts = splitPath(p)
    if (!parts.length || parts.some((x) => x === '__proto__' || x === 'constructor' || x === 'prototype')) continue
    let cur: unknown = copy
    for (let i = 0; i < parts.length - 1 && cur && typeof cur === 'object'; i++) cur = (cur as Record<string, unknown>)[parts[i]]
    const last = parts[parts.length - 1]
    if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, last)) {
      const was = (cur as Record<string, unknown>)[last]
      if (was !== undefined && was !== null && was !== REDACTED) { removed.push(was); (cur as Record<string, unknown>)[last] = REDACTED }
    }
  }
  return { value: copy as T, removed }
}

/* ── Per-process registry of the secrets of runs executing here ───────────
 * The persistence funnels (workflow_runs updates, workflow_logs inserts, the
 * run's result to its caller, live events) scrub with the run's secrets.
 */

const runSecrets = new Map<string, Set<string>>()
const MAX_TRACKED_RUNS = 500

/** Remember a run's secret strings (from sealed values and redacted paths). */
export function registerRunSecrets(runId: string | null | undefined, values: readonly unknown[]): void {
  if (!runId || !values.length) return
  const strings = values.flatMap((v) => secretStrings(v))
  if (!strings.length) return
  let set = runSecrets.get(runId)
  if (!set) {
    set = new Set()
    runSecrets.set(runId, set)
    while (runSecrets.size > MAX_TRACKED_RUNS) runSecrets.delete(runSecrets.keys().next().value as string)
  }
  for (const s of strings) if (set.size < MAX_SECRET_STRINGS) set.add(s)
}

/** The run's tracked secret strings. */
export function runSecretStrings(runId: string | null | undefined): string[] {
  return runId ? [...(runSecrets.get(runId) ?? [])] : []
}

/** Scrub a value written or sent for this run (unchanged when the run has no secrets). */
export function scrubForRun<T>(runId: string | null | undefined, value: T): T {
  if (!runId) return value
  const set = runSecrets.get(runId)
  return set && set.size ? scrubSecrets(value, set) : value
}

/** Forget a run's secrets (it finished in this process). */
export function forgetRunSecrets(runId: string | null | undefined): void {
  if (runId) runSecrets.delete(runId)
}

/** Tests. */
export function _resetRunSecrets(): void { runSecrets.clear() }
