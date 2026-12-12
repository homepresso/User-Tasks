/**
 * Rollback safety for widgets: a page with widgets of a type this version
 * doesn't know (saved by a newer version) or an Input widget keeps them
 * verbatim through read → normalise → the designer's save → the page write;
 * they draw as a "needs a newer version" placeholder and never fail the page.
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalisePageLayout, pageUpdateSchema, pageCreateSchema, splitUnknownWidgets, mergeUnknownWidgets, isUnknownWidget, unexpectedUnknownWidgets } from '@/lib/apps/schema'
import { catalogEntry, gridDefFor, autoHeightCap, widgetTitle } from '@/lib/apps/widgets'
import { withKeptWidgets } from '@/lib/services/apps'
const validate = <T,>(schema: { parse: (v: unknown) => T }, v: unknown): T => schema.parse(v)

const src = (f: string) => readFileSync(path.resolve(__dirname, '..', f), 'utf8')
const future = { id: 'map-1', type: 'geo_map_v9', w: 6, h: 5, title: 'Sites', config: { layers: [{ kind: 'pins', table_id: '11111111-1111-4111-8111-111111111111' }], zoom: 7 }, style: { future_key: true } }
const input = { id: 'who', type: 'input', w: 4, h: 2, title: 'Customer', config: { variable: 'who', kind: 'text', options: [] } }
const heading = { id: 'h1', type: 'heading', w: 12, h: 2, config: { text: 'Hello', level: 2 } }
const stored = { widgets: [heading, future, input] }

describe('widgets of unknown (newer) types are kept', () => {
  it('normalise keeps them verbatim, in place; junk is still dropped', () => {
    const layout = normalisePageLayout({ widgets: [...stored.widgets, { id: 'bad', type: 'geo_map_v9' }, { type: 'x' }] })
    expect(layout.widgets.map((w) => w.id)).toEqual(['h1', 'map-1', 'who'])
    expect(layout.widgets[1]).toEqual(future)
    expect(layout.widgets[2]).toEqual(input)
    expect(isUnknownWidget(future)).toBe(true)
  })

  it('the designer save path (layout as read → page write) round-trips them unchanged', () => {
    const read = normalisePageLayout(stored)
    // What the builder sends back: the widgets it holds, untouched.
    const payload = JSON.parse(JSON.stringify({ layout: { widgets: read.widgets } }))
    const body = withKeptWidgets(payload, (clean) => validate(pageUpdateSchema, clean))
    expect(body.layout).toEqual(stored)
    expect(normalisePageLayout(body.layout)).toEqual(read)
    // Only widgets the stored page already has are kept: a new unknown type (a typo from the API / Agent) is refused.
    expect(unexpectedUnknownWidgets(body.layout as never, read)).toEqual([])
    expect(unexpectedUnknownWidgets({ widgets: [...stored.widgets, { id: 'x', type: 'iframe', w: 1, h: 1 }] }, read)).toEqual(['iframe'])
    const created = withKeptWidgets({ title: 'Map', layout: stored }, (clean) => validate(pageCreateSchema, clean))
    expect(unexpectedUnknownWidgets(created.layout as never, null).length).toBeGreaterThanOrEqual(1)
  })

  it('a duplicate id or a broken known widget is still refused', () => {
    expect(() => withKeptWidgets({ layout: { widgets: [heading, { ...future, id: 'h1' }] } }, (clean) => validate(pageUpdateSchema, clean))).toThrow(/more than once/)
    expect(() => withKeptWidgets({ layout: { widgets: [{ ...heading, config: { level: 9 } }, future] } }, (clean) => validate(pageUpdateSchema, clean))).toThrow()
    const { layout, kept } = splitUnknownWidgets({ widgets: [heading] })
    expect(kept).toEqual([])
    expect(mergeUnknownWidgets(layout, kept)).toEqual({ widgets: [heading] })
  })

  it('the builder and runtime draw a placeholder, never fail', () => {
    const e = catalogEntry('geo_map_v9' as never)
    expect(e).toMatchObject({ type: 'geo_map_v9', title: 'Widget from a newer version' })
    expect(gridDefFor('geo_map_v9' as never, 'Sites')).toMatchObject({ title: 'Sites', minW: 1, maxW: 12 })
    expect(autoHeightCap(future as never)).toBeNull()
    expect(widgetTitle(future as never)).toBe('Sites')
    expect(src('components/apps/widgets/widget-view.tsx')).toMatch(/if \(!isWidgetType\(widget\.type\)\) body = <Empty text="This widget needs a newer version of UserTasks\." \/>/)
    expect(src('components/apps/widget-settings.tsx')).toMatch(/if \(!isWidgetType\(props\.widget\.type\)\) return/)
    expect(src('lib/services/apps.ts')).toMatch(/withKeptWidgets\(input, \(clean\) => validate\(pageUpdateSchema, clean\)\)/)
    expect(src('lib/services/apps.ts')).toMatch(/withKeptWidgets\(input, \(clean\) => validate\(pageCreateSchema, clean\)\)/)
    expect(src('lib/services/apps.ts')).toMatch(/unexpectedUnknownWidgets\(body\.layout as \{ widgets\?: unknown\[\] \} \| undefined, page\.layout\)/)
  })
})
