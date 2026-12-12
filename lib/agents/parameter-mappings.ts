/**
 * Run Agent step → Parameters: `config.parameter_mappings` is
 * `{ [parameterName]: expression }` (a literal, `{{var}}` — a whole
 * placeholder keeps its type, so a list stays a list — or text with
 * placeholders). Pure: shared by the engine, save-time validation, the
 * workflow integrity warnings and the step's settings panel.
 */
import { agentParameterSpecs, coerceParameterValue, PARAMETER_NAME_RE, type AgentParameterSpec } from './parameters'

export type ParameterMappings = Record<string, string>

const UNSAFE = new Set(['__proto__', 'prototype', 'constructor'])

/** The mappings of a node config (non-strings and blanks dropped). */
export function parameterMappingsOf(raw: unknown): ParameterMappings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ParameterMappings = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (UNSAFE.has(k)) continue
    if (typeof v === 'string' && v.trim()) out[k] = v
  }
  return out
}

/**
 * The mapped values for a run: each expression resolved (blank results are
 * left out, so the agent's default applies). null when nothing is mapped —
 * an old step passes no parameters.
 */
export function runAgentParameterMappings(raw: unknown, resolve: (expression: string) => unknown): Record<string, unknown> | null {
  const mappings = parameterMappingsOf(raw)
  const names = Object.keys(mappings)
  if (!names.length) return null
  const out: Record<string, unknown> = {}
  for (const name of names) {
    const value = resolve(mappings[name])
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) continue
    out[name] = value
  }
  return out
}

/** Save-time errors: the shape, and names the agent does not declare (when its declarations are known). */
export function parameterMappingErrors(raw: unknown, specs: readonly AgentParameterSpec[] | null): string[] {
  if (raw === undefined || raw === null) return []
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['Parameters must map parameter names to values']
  const errors: string[] = []
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (UNSAFE.has(k) || !PARAMETER_NAME_RE.test(k)) { errors.push(`Parameter "${k}" is not a valid parameter name`); continue }
    if (v !== undefined && v !== null && typeof v !== 'string') errors.push(`Parameter "${k}" must be a value or {{variable}}`)
    if (specs && !specs.some((s) => s.name === k)) errors.push(`The agent has no parameter "${k}"${specs.length ? ` (it takes ${specs.map((s) => s.name).join(', ')})` : ' (it takes none)'}`)
  }
  return errors
}

const WHOLE_PLACEHOLDER = /^\s*\{\{[^{}]+\}\}\s*$/

export interface ParameterMappingWarning { key: string; message: string }

/**
 * Warnings against the agent's declarations: unmapped required parameters
 * (no default), names it doesn't take, and literals that won't convert.
 */
export function parameterMappingWarnings(raw: unknown, specs: readonly AgentParameterSpec[]): ParameterMappingWarning[] {
  const mappings = parameterMappingsOf(raw)
  const out: ParameterMappingWarning[] = []
  const names = specs.map((s) => s.name)
  for (const k of Object.keys(mappings)) {
    if (!names.includes(k)) out.push({ key: k, message: `parameter_mappings names "${k}", which the agent does not take${names.length ? ` (parameters: ${names.join(', ')})` : ''}` })
  }
  for (const spec of specs) {
    const expr = mappings[spec.name]
    if (!expr) {
      if (spec.required && spec.default === undefined) out.push({ key: spec.name, message: `required parameter "${spec.name}" is not mapped — the step fails until it is` })
      continue
    }
    // Literals only: placeholders are checked when the step runs.
    if (expr.includes('{{') || WHOLE_PLACEHOLDER.test(expr)) continue
    if (['file', 'files', 'collection', 'record', 'object'].includes(spec.type)) continue
    const checked = coerceParameterValue(spec, expr)
    if (!checked.ok) out.push({ key: spec.name, message: `parameter "${spec.name}" ${checked.message}` })
  }
  return out
}

/** The declarations cached on a node (`_agent_parameters`) or read from an agent row. */
export function cachedAgentParameters(config: Record<string, unknown> | null | undefined): AgentParameterSpec[] | null {
  const cached = config?._agent_parameters
  if (!Array.isArray(cached)) return null
  return agentParameterSpecs({ parameters: cached })
}
