import { z } from 'zod'
import { CONTROL_EVENT_NAME_RE, type ControlCapability, type ControlContextSpec, type ControlPropSpec, type FormControlManifest } from '@/lib/forms/custom-controls/contract'
import { coercePropValue, isSemver, isValidTag, supportsTarget } from '@/lib/forms/custom-controls/manifest'
import { resolveValue, valueSourceSchema, type ValueContext, type ValueSource } from './params'

/**
 * The Custom component app widget (pure; __tests__/apps-custom-component.test.ts).
 *
 * One library of web components serves forms and apps: Extensibility → Form
 * controls (lib/services/form-controls.ts). Every enabled control is offered
 * in the app builder's widget palette ("Plugins") unless its manifest says
 * `targets: ["form"]` (form only); without `targets` it works in both. It
 * runs exactly as a custom form control does — a sandboxed, opaque-origin
 * iframe served by /form-controls/frame/<tag>/<version> under its own CSP,
 * talking to the page only through the validated postMessage bridge
 * (lib/forms/custom-controls/bridge.ts). Apps never render components
 * inline, even ones an admin marked trusted for forms.
 *
 * What the widget stores:
 *   tag / version   the component (a pinned semver; a newer build with the
 *                   same major is served when that exact version is gone)
 *   props           fixed property values (the manifest's props)
 *   bindings        props bound to a value source (variable, parameter,
 *                   filter, system value, expression) — they win over props
 *   context_map     the manifest's `context` names → value sources
 *   value_variable  a page / app variable the component's value is bound to
 *                   (two-way: the variable is sent in, `ut-change` sets it)
 *   on_event        simple reactions to a declared event: set a variable or
 *                   a page filter from the event's detail; every event also
 *                   raises the rule trigger "Custom component event"
 *                   (component_event) for anything else.
 *
 * Capabilities: only `network` (the admin-approved hosts, enforced by the
 * frame's CSP) — lookup, files and reports belong to form fields and are
 * refused in apps.
 */

const varName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/, 'A variable name')
const filterId = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/, 'A page filter id')
const propName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/)
const eventName = z.string().regex(CONTROL_EVENT_NAME_RE, 'An event name the component declares')
/** A dot path into the event's detail ("" or absent: the whole detail). */
const detailPath = z.string().regex(/^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+){0,7}$/).max(200)

export const COMPONENT_LIMITS = { props: 50, bindings: 50, context: 20, reactions: 20, propBytes: 32 * 1024, staticBytes: 64 * 1024 } as const

/** A fixed prop value (coerced to the prop's declared type when the widget renders). */
const propValueSchema = z.union([z.string().max(10_000), z.number(), z.boolean(), z.array(z.string().max(1000)).max(200), z.record(z.string(), z.unknown()), z.array(z.unknown()), z.null()])
  .refine((v) => { try { return JSON.stringify(v).length <= COMPONENT_LIMITS.propBytes } catch { return false } }, 'The value is too large (32 KB at most)')

export const componentReactionSchema = z.object({
  /** The declared event (manifest `events`). */
  event: eventName,
  action: z.enum(['set_variable', 'set_filter']),
  /** set_variable: the variable; set_filter: the page filter ('' while not chosen: the reaction does nothing). */
  target: z.string().max(40).default(''),
  /** Where the value is in the event's detail (absent: the whole detail). */
  path: detailPath.nullable().optional(),
}).strict().superRefine((r, ctx) => {
  if (!r.target) return
  const ok = r.action === 'set_variable' ? varName.safeParse(r.target).success : filterId.safeParse(r.target).success
  if (!ok) ctx.addIssue({ code: 'custom', path: ['target'], message: r.action === 'set_variable' ? 'A variable name' : 'A page filter id' })
})
export type ComponentReaction = z.output<typeof componentReactionSchema>

export const customComponentConfigSchema = z.object({
  /** The component's custom element tag (Extensibility → Form controls); '' until one is chosen. */
  tag: z.string().max(100).refine((t) => t === '' || isValidTag(t), 'A custom element tag (e.g. acme-org-map)').default(''),
  version: z.string().max(64).refine((v) => v === '' || isSemver(v), 'A semantic version (e.g. 1.0.0)').default(''),
  /** The component's name when it was chosen (shown while it loads / when it is missing). */
  name: z.string().trim().max(120).nullable().optional(),
  props: z.record(propName, propValueSchema).refine((r) => Object.keys(r).length <= COMPONENT_LIMITS.props, `At most ${COMPONENT_LIMITS.props} props`)
    .refine((r) => JSON.stringify(r).length <= COMPONENT_LIMITS.staticBytes, 'Property values are too large (64 KB at most)').default({}),
  bindings: z.record(propName, valueSourceSchema).refine((r) => Object.keys(r).length <= COMPONENT_LIMITS.bindings, `At most ${COMPONENT_LIMITS.bindings} bindings`).default({}),
  context_map: z.record(propName, valueSourceSchema).refine((r) => Object.keys(r).length <= COMPONENT_LIMITS.context, `At most ${COMPONENT_LIMITS.context} context values`).default({}),
  value_variable: varName.nullable().optional(),
  on_event: z.array(componentReactionSchema).max(COMPONENT_LIMITS.reactions).default([]),
}).strict()
export type CustomComponentConfig = z.output<typeof customComponentConfigSchema>

/** Capabilities an app widget may use: the manifest's, limited to these. */
export const APP_COMPONENT_CAPABILITIES: readonly ControlCapability[] = ['network']

export function appComponentCapabilities(manifest: Pick<FormControlManifest, 'capabilities'>): ControlCapability[] {
  return manifest.capabilities.filter((c) => APP_COMPONENT_CAPABILITIES.includes(c))
}

/** Is this manifest placeable as an app widget? */
export function isAppComponent(manifest: Pick<FormControlManifest, 'targets'> | null | undefined): boolean {
  return !!manifest && supportsTarget(manifest, 'app')
}

/** The event names an app instance accepts: the manifest's declared events with valid names. */
export function appEventNames(manifest: Pick<FormControlManifest, 'events'>): string[] {
  return [...new Set(manifest.events.map((e) => e.name).filter((n) => CONTROL_EVENT_NAME_RE.test(n)))]
}

/** A value source's value as text, for a prop of this type (lists and JSON as JSON text). */
function sourceValue(source: ValueSource, ctx: ValueContext): string | null {
  return resolveValue(source, ctx)
}

/**
 * The props the component is given: each declared prop's binding (resolved
 * against the page — variables, parameters, filters, system values,
 * expressions), else its fixed value, else the manifest default — coerced to
 * the declared type (numbers clamped, choices checked). Undeclared names are
 * dropped.
 */
export function resolveComponentProps(
  props: readonly ControlPropSpec[],
  config: Pick<CustomComponentConfig, 'props' | 'bindings'>,
  ctx: ValueContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const prop of props) {
    const binding = config.bindings?.[prop.name]
    let value: unknown
    if (binding) {
      const raw = sourceValue(binding, ctx)
      value = raw === null ? undefined : coercePropValue(prop, raw)
    }
    if (value === undefined && config.props && Object.prototype.hasOwnProperty.call(config.props, prop.name)) value = coercePropValue(prop, config.props[prop.name])
    if (value === undefined && prop.default !== undefined) value = prop.default
    if (value !== undefined) out[prop.name] = value
  }
  return out
}

/** The manifest's declared context names → their mapped values (unmapped: null). JSON text from a variable stays text. */
export function resolveComponentContext(context: readonly ControlContextSpec[], map: CustomComponentConfig['context_map'] | undefined, ctx: ValueContext): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const entry of context) {
    const source = map?.[entry.name]
    out[entry.name] = source ? sourceValue(source, ctx) : null
  }
  return out
}

/** A dot path into an event's detail (absent / empty: the whole detail). */
export function detailAt(detail: unknown, path: string | null | undefined): unknown {
  if (!path) return detail
  let cur: unknown = detail
  for (const part of path.split('.')) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined
    cur = Object.prototype.hasOwnProperty.call(cur, part) ? (cur as Record<string, unknown>)[part] : undefined
  }
  return cur
}

/** A filter value from an event value: text (numbers and yes / no as text; objects as JSON), 200 characters at most. */
function filterText(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  const text = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value)
  return text.slice(0, 200)
}

export type ComponentEffect =
  | { kind: 'set_variable'; name: string; value: unknown }
  | { kind: 'set_filter'; filter: string; value: string | null }

/** What the widget's own reactions do for one (already validated) event. */
export function componentEventEffects(reactions: readonly ComponentReaction[] | undefined, name: string, detail: unknown): ComponentEffect[] {
  const out: ComponentEffect[] = []
  for (const r of reactions ?? []) {
    if (r.event !== name || !r.target) continue
    const value = detailAt(detail, r.path)
    if (r.action === 'set_variable') out.push({ kind: 'set_variable', name: r.target, value: value === undefined ? null : value })
    else out.push({ kind: 'set_filter', filter: r.target, value: filterText(value) })
  }
  return out
}

/** The rule event payload ({{event.*}}): the widget, the event name, its detail, and `value` (the detail when it is a scalar, else its `value` key). */
export function componentEventPayload(widget: string, name: string, detail: unknown): Record<string, unknown> {
  const scalar = (v: unknown) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'
  const value = scalar(detail) ? detail : detail && typeof detail === 'object' && !Array.isArray(detail) && scalar((detail as Record<string, unknown>).value) ? (detail as Record<string, unknown>).value : null
  return { widget, name, detail: detail ?? null, value }
}

/** Builder checks for a configured widget against the component's manifest (warnings, not errors). */
export function componentConfigProblems(config: CustomComponentConfig, manifest: FormControlManifest | null, known: { variables: readonly string[]; filters: readonly string[] }): string[] {
  if (!config.tag) return ['Choose a component']
  if (!manifest) return [`The component <${config.tag}> is not in this workspace’s library (or is disabled)`]
  const problems: string[] = []
  if (!isAppComponent(manifest)) problems.push(`${manifest.name} is a form control only (its manifest says targets: ["form"])`)
  const declared = new Set(manifest.props.map((p) => p.name))
  for (const p of manifest.props) {
    if (p.required && config.props[p.name] === undefined && !config.bindings[p.name] && p.default === undefined) problems.push(`Set the required property “${p.label ?? p.name}”`)
  }
  for (const name of [...Object.keys(config.props), ...Object.keys(config.bindings)]) if (!declared.has(name)) problems.push(`“${name}” is not a property of ${manifest.name}`)
  const events = new Set(appEventNames(manifest))
  for (const r of config.on_event) {
    if (!r.target) problems.push(`Choose the ${r.action === 'set_variable' ? 'variable' : 'page filter'} “${r.event}” sets`)
    else if (r.action === 'set_variable' && !known.variables.includes(r.target)) problems.push(`Unknown variable “${r.target}”`)
    else if (r.action === 'set_filter' && !known.filters.includes(r.target)) problems.push(`Unknown page filter “${r.target}”`)
    if (!events.has(r.event)) problems.push(`${manifest.name} never raises “${r.event}”`)
  }
  if (config.value_variable && !known.variables.includes(config.value_variable)) problems.push(`Unknown variable “${config.value_variable}”`)
  return [...new Set(problems)]
}
