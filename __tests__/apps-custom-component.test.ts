import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { controlTargets, parseFormControlManifest, supportsTarget, ManifestError } from '@/lib/forms/custom-controls/manifest'
import { acceptFrameMessage, eventRateLimiter, OPAQUE_ORIGIN } from '@/lib/forms/custom-controls/bridge'
import { BRIDGE_LIMITS, CONTROL_EVENTS } from '@/lib/forms/custom-controls/contract'
import { FRAME_RUNTIME, frameConfig, frameContentSecurityPolicy } from '@/lib/forms/custom-controls/frame'
import {
  appComponentCapabilities, appEventNames, componentConfigProblems, componentEventEffects, componentEventPayload, customComponentConfigSchema, detailAt,
  isAppComponent, resolveComponentContext, resolveComponentProps,
} from '@/lib/apps/custom-component'
import { widgetSchema, WIDGET_TYPES } from '@/lib/apps/schema'
import { catalogEntry, fitsContent, newWidget } from '@/lib/apps/widgets'
import { widgetsRaising } from '@/lib/apps/widget-events'
import { appRuleSchema, describeTrigger, ruleMatches, RULE_TRIGGERS, TRIGGER_LABELS, TRIGGER_PAYLOAD } from '@/lib/apps/rules'

const base = { tag: 'acme-org-map', name: 'Org map', version: '1.2.0', value: { type: 'string' } }
const appManifest = parseFormControlManifest({
  ...base,
  targets: ['app'],
  props: [
    { name: 'levels', type: 'number', min: 1, max: 5, default: 2 },
    { name: 'layout', type: 'select', options: ['tree', 'radial'], default: 'tree' },
    { name: 'root', type: 'string' },
    { name: 'tags', type: 'string[]' },
    { name: 'config', type: 'json' },
  ],
  events: [{ name: 'node_selected', description: 'A person was clicked' }, { name: 'zoom' }],
  context: [{ name: 'team' }, { name: 'region' }],
  capabilities: ['network'],
  network: { allowed_hosts: ['api.example.com'] },
})

describe('manifest targets: one library for forms and apps', () => {
  it('no targets = forms and apps; explicit form-only, app-only, both, invalid', () => {
    const plain = parseFormControlManifest(base)
    expect(plain.targets).toBeUndefined()
    expect(controlTargets(plain)).toEqual(['form', 'app'])
    expect(supportsTarget(plain, 'app')).toBe(true)
    expect(supportsTarget(plain, 'form')).toBe(true)
    expect(isAppComponent(plain)).toBe(true)
    const form = parseFormControlManifest({ ...base, targets: ['form'] })
    expect(form.targets).toEqual(['form'])
    expect(controlTargets(form)).toEqual(['form'])
    expect(supportsTarget(form, 'app')).toBe(false)
    expect(isAppComponent(form)).toBe(false)
    expect(controlTargets(appManifest)).toEqual(['app'])
    expect(supportsTarget(appManifest, 'form')).toBe(false)
    expect(isAppComponent(appManifest)).toBe(true)
    const both = parseFormControlManifest({ ...base, targets: ['app', 'form', 'app'] })
    expect(both.targets).toEqual(['form', 'app'])
    expect(() => parseFormControlManifest({ ...base, targets: ['page'] })).toThrow(ManifestError)
    expect(() => parseFormControlManifest({ ...base, targets: [] })).toThrow(/at least one/)
  })

  it('an app component\'s events need names it can raise', () => {
    expect(() => parseFormControlManifest({ ...base, targets: ['app'], events: [{ name: 'node selected!' }] })).toThrow(/can't be raised/)
    // Without explicit targets, free-text (documentation) event names stay accepted; they are just never raised in apps.
    const plain = parseFormControlManifest({ ...base, events: [{ name: 'node selected!' }, { name: 'picked' }] })
    expect(plain.events).toHaveLength(2)
    expect(appEventNames(plain)).toEqual(['picked'])
    expect(appEventNames(appManifest)).toEqual(['node_selected', 'zoom'])
  })

  it('apps may use the network capability only', () => {
    expect(appComponentCapabilities(appManifest)).toEqual(['network'])
    expect(appComponentCapabilities({ capabilities: ['lookup', 'reports', 'files'] })).toEqual([])
  })
})

describe('bridge: app events', () => {
  const win = { name: 'frame' }
  const expect_ = { frameWindow: win, channel: 'c1', capabilities: [] as never[], events: ['node_selected'] }
  const msg = (data: Record<string, unknown>, over: Partial<{ source: unknown; origin: string }> = {}) =>
    acceptFrameMessage({ source: over.source ?? win, origin: over.origin ?? OPAQUE_ORIGIN, data: { ut: 1, channel: 'c1', ...data } }, expect_)

  it('accepts a declared event with plain JSON detail', () => {
    const r = msg({ type: 'event', name: 'node_selected', detail: { id: 'u1', n: 2, fn: () => 1, nested: { ok: true } } })
    expect(r).toEqual({ ok: true, message: { ut: 1, channel: 'c1', type: 'event', name: 'node_selected', detail: { id: 'u1', n: 2, nested: { ok: true } } } })
    const empty = msg({ type: 'event', name: 'node_selected' })
    expect(empty.ok && empty.message.type === 'event' && empty.message.detail).toBe(null)
  })

  it('refuses undeclared names, forms (no events), bad names, oversize and non-JSON details', () => {
    expect(msg({ type: 'event', name: 'zoom', detail: 1 })).toEqual({ ok: false, reason: 'event', detail: 'zoom' })
    const form = acceptFrameMessage({ source: win, origin: OPAQUE_ORIGIN, data: { ut: 1, channel: 'c1', type: 'event', name: 'node_selected' } }, { frameWindow: win, channel: 'c1', capabilities: [] })
    expect(form).toEqual({ ok: false, reason: 'event', detail: 'node_selected' })
    expect(msg({ type: 'event', name: '__proto__' })).toEqual({ ok: false, reason: 'shape' })
    expect(msg({ type: 'event', name: 42 })).toEqual({ ok: false, reason: 'shape' })
    expect(msg({ type: 'event', name: 'node_selected', detail: 'x'.repeat(BRIDGE_LIMITS.eventBytes + 10) })).toEqual({ ok: false, reason: 'size' })
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(msg({ type: 'event', name: 'node_selected', detail: cyclic })).toEqual({ ok: false, reason: 'shape' })
  })

  it('keeps the source, origin and channel checks for events', () => {
    expect(msg({ type: 'event', name: 'node_selected' }, { source: {} })).toEqual({ ok: false, reason: 'source' })
    expect(msg({ type: 'event', name: 'node_selected' }, { origin: 'https://app.example.com' })).toMatchObject({ ok: false, reason: 'origin' })
    expect(acceptFrameMessage({ source: win, origin: OPAQUE_ORIGIN, data: { ut: 1, channel: 'other', type: 'event', name: 'node_selected' } }, expect_)).toEqual({ ok: false, reason: 'channel' })
  })

  it('rate-limits events per instance', () => {
    const allow = eventRateLimiter(3)
    expect([allow(0), allow(10), allow(20), allow(30)]).toEqual([true, true, true, false])
    expect(allow(1001)).toBe(true)
  })

  it('the frame runtime forwards ut-event; the frame CSP is unchanged', () => {
    expect(CONTROL_EVENTS.event).toBe('ut-event')
    expect(frameConfig(appManifest).events.event).toBe('ut-event')
    expect(FRAME_RUNTIME).toContain("addEventListener(cfg.events.event")
    expect(FRAME_RUNTIME).toContain("type: 'event'")
    const csp = frameContentSecurityPolicy({ scriptHashes: ['a'], approvedHosts: [] })
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).toContain("frame-ancestors 'self'")
  })

  it('the package SDK and starter carry the same event (contract parity)', () => {
    expect(readFileSync('packages/form-control/src/contract.ts', 'utf8')).toContain("event: 'ut-event'")
    expect(readFileSync('packages/form-control/src/element.ts', 'utf8')).toContain('emitEvent(name: string')
  })
})

describe('the Custom component widget schema', () => {
  it('is a catalogue widget with defaults, auto height and its rule event', () => {
    expect(WIDGET_TYPES).toContain('custom_component')
    const w = newWidget('custom_component', [])
    expect(w.config).toEqual({ tag: '', version: '', props: {}, bindings: {}, context_map: {}, on_event: [] })
    expect(w.height).toBe('auto')
    expect(fitsContent('custom_component')).toBe(true)
    expect(catalogEntry('custom_component').events).toEqual(['component_event'])
    expect(widgetsRaising('component_event')).toEqual(['custom_component'])
    expect(widgetSchema.safeParse(w).success).toBe(true)
  })

  it('validates tag, version, bindings and reactions', () => {
    const ok = customComponentConfigSchema.parse({
      tag: 'acme-org-map', version: '1.2.0', props: { levels: 3, layout: 'radial', tags: ['a'], config: { x: 1 } },
      bindings: { root: { from: 'variable', name: 'person' } }, context_map: { team: { from: 'filter', filter: 'team' } },
      value_variable: 'selected', on_event: [{ event: 'node_selected', action: 'set_filter', target: 'person', path: 'id' }, { event: 'zoom', action: 'set_variable', target: '' }],
    })
    expect(ok.on_event[1].target).toBe('')
    const bad = (c: Record<string, unknown>) => customComponentConfigSchema.safeParse(c).success
    expect(bad({ tag: 'NotATag' })).toBe(false)
    expect(bad({ tag: 'acme-x', version: 'latest' })).toBe(false)
    expect(bad({ bindings: { root: { from: 'cookie', name: 'x' } } })).toBe(false)
    expect(bad({ on_event: [{ event: 'bad name', action: 'set_variable', target: 'x' }] })).toBe(false)
    expect(bad({ on_event: [{ event: 'zoom', action: 'set_filter', target: 'Not-A-Filter' }] })).toBe(false)
    expect(bad({ on_event: [{ event: 'zoom', action: 'navigate', target: 'x' }] })).toBe(false)
    expect(bad({ props: { big: 'x'.repeat(40_000) } })).toBe(false)
    expect(bad({ script: 'x' })).toBe(false)
  })
})

describe('property and context resolution', () => {
  const config = customComponentConfigSchema.parse({
    tag: 'acme-org-map', version: '1.2.0',
    props: { levels: 99, layout: 'spiral', root: 'fixed-root', unknown: 'x', tags: 'a, b' },
    bindings: { root: { from: 'variable', name: 'person' }, config: { from: 'variable', name: 'cfg' } },
    context_map: { team: { from: 'filter', filter: 'team' } },
  })

  it('bindings win, fixed values next, then defaults; coerced to the declared types', () => {
    const props = resolveComponentProps(appManifest.props, config, { filters: {}, variables: { person: 'u-42', cfg: '{"depth":2}' } })
    expect(props).toEqual({ levels: 5, layout: 'tree', root: 'u-42', tags: ['a', 'b'], config: { depth: 2 } })
    expect('unknown' in props).toBe(false)
  })

  it('an empty binding falls back to the fixed value', () => {
    const props = resolveComponentProps(appManifest.props, config, { filters: {}, variables: {} })
    expect(props.root).toBe('fixed-root')
    expect(props.config).toBeUndefined()
  })

  it('maps the declared context (unmapped → null)', () => {
    expect(resolveComponentContext(appManifest.context, config.context_map, { filters: { team: 't1' } })).toEqual({ team: 't1', region: null })
  })
})

describe('events → effects and rules', () => {
  const reactions = customComponentConfigSchema.parse({
    on_event: [
      { event: 'node_selected', action: 'set_variable', target: 'person', path: 'person.id' },
      { event: 'node_selected', action: 'set_filter', target: 'team', path: 'team' },
      { event: 'zoom', action: 'set_variable', target: 'zoom' },
      { event: 'zoom', action: 'set_filter', target: '' },
    ],
  }).on_event

  it('applies only the reactions for that event, reading the detail path', () => {
    expect(componentEventEffects(reactions, 'node_selected', { person: { id: 'u1' }, team: { id: 't1' } })).toEqual([
      { kind: 'set_variable', name: 'person', value: 'u1' },
      { kind: 'set_filter', filter: 'team', value: '{"id":"t1"}' },
    ])
    expect(componentEventEffects(reactions, 'zoom', 3)).toEqual([{ kind: 'set_variable', name: 'zoom', value: 3 }])
    expect(componentEventEffects(reactions, 'other', {})).toEqual([])
  })

  it('detail paths never walk prototypes', () => {
    expect(detailAt({ a: { b: 1 } }, 'a.b')).toBe(1)
    expect(detailAt({}, '__proto__')).toBeUndefined()
    expect(detailAt({ a: 1 }, 'constructor')).toBeUndefined()
    expect(detailAt({ a: 1 }, null)).toEqual({ a: 1 })
  })

  it('the rule event payload and trigger', () => {
    expect(componentEventPayload('map', 'node_selected', { value: 'u1', x: 1 })).toEqual({ widget: 'map', name: 'node_selected', detail: { value: 'u1', x: 1 }, value: 'u1' })
    expect(componentEventPayload('map', 'zoom', 4).value).toBe(4)
    expect(RULE_TRIGGERS).toContain('component_event')
    expect(TRIGGER_LABELS.component_event).toBe('Custom component event')
    expect(TRIGGER_PAYLOAD.component_event).toContain('event.detail.<key>')
    const rule = appRuleSchema.parse({ id: 'r1', when: { type: 'component_event', widget: 'map', event: 'node_selected' }, then: [] })
    expect(describeTrigger(rule.when)).toBe('Custom component event (widget map, event node_selected)')
    expect(ruleMatches(rule, { type: 'component_event', widget: 'map', event: 'node_selected', payload: {} })).toBe(true)
    expect(ruleMatches(rule, { type: 'component_event', widget: 'map', event: 'zoom', payload: {} })).toBe(false)
    expect(ruleMatches(rule, { type: 'component_event', widget: 'other', event: 'node_selected', payload: {} })).toBe(false)
    const any = appRuleSchema.parse({ id: 'r2', when: { type: 'component_event' }, then: [] })
    expect(ruleMatches(any, { type: 'component_event', widget: 'map', event: 'zoom', payload: {} })).toBe(true)
    expect(appRuleSchema.safeParse({ id: 'r3', when: { type: 'component_event', event: 'no spaces' }, then: [] }).success).toBe(false)
  })
})

describe('builder checks', () => {
  it('warns about missing, form-only, undeclared and unknown targets', () => {
    const empty = customComponentConfigSchema.parse({})
    expect(componentConfigProblems(empty, null, { variables: [], filters: [] })).toEqual(['Choose a component'])
    const cfg = customComponentConfigSchema.parse({ tag: 'acme-org-map', version: '1.2.0', props: { nope: 1 }, value_variable: 'ghost', on_event: [{ event: 'pan', action: 'set_variable', target: 'x' }, { event: 'zoom', action: 'set_filter', target: '' }] })
    expect(componentConfigProblems(cfg, null, { variables: [], filters: [] })[0]).toMatch(/not in this workspace/)
    const problems = componentConfigProblems(cfg, appManifest, { variables: ['x'], filters: [] })
    expect(problems).toEqual(expect.arrayContaining([
      '“nope” is not a property of Org map',
      'Org map never raises “pan”',
      'Choose the page filter “zoom” sets',
      'Unknown variable “ghost”',
    ]))
    const formOnly = parseFormControlManifest({ ...base, targets: ['form'] })
    expect(componentConfigProblems(cfg, formOnly, { variables: ['x', 'ghost'], filters: [] })[0]).toMatch(/form control only/)
  })
})
