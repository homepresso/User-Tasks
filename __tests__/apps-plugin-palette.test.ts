/**
 * The app builder's Plugins palette: one entry per library control usable in
 * apps (no generic "Custom component" entry), an empty-state hint, and app
 * widgets saved with the generic entry keep working.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { pluginIcon, pluginPaletteEntries, pluginVersion, pluginWidget } from '@/lib/apps/plugin-palette'
import { pageLayoutSchema, widgetSchema } from '@/lib/apps/schema'
import { catalogEntry } from '@/lib/apps/widgets'

const lib = [
  { tag: 'acme-rating', name: 'Star rating', description: 'Rate 1–5', icon: null, latest_version: '2.0.0', versions: ['2.0.0', '1.4.0'], manifest: { icon: 'star' } },
  { tag: 'acme-org-map', name: 'Org map', description: null, icon: 'map', latest_version: '1.3.0', versions: ['1.2.0'], manifest: null },
  { tag: 'acme-sign', name: 'Signature pad', description: 'Sign here', icon: null, latest_version: '1.0.0' },
]

describe('plugin palette entries', () => {
  it('lists every plugin by name; search matches name, description or tag', () => {
    expect(pluginPaletteEntries(lib).map((p) => p.name)).toEqual(['Org map', 'Signature pad', 'Star rating'])
    expect(pluginPaletteEntries(lib, 'rate').map((p) => p.tag)).toEqual(['acme-rating'])
    expect(pluginPaletteEntries(lib, 'acme-org').map((p) => p.tag)).toEqual(['acme-org-map'])
    expect(pluginPaletteEntries(lib, 'plugin')).toHaveLength(3)
    expect(pluginPaletteEntries([], '')).toEqual([])
  })

  it('icon: the manifest\'s, else the stored one, else none (the puzzle piece)', () => {
    expect(pluginIcon(lib[0])).toBe('star')
    expect(pluginIcon(lib[1])).toBe('map')
    expect(pluginIcon(lib[2])).toBeNull()
  })

  it('adds a preconfigured Custom component widget pinned to the newest version usable in apps', () => {
    expect(pluginVersion(lib[1])).toBe('1.2.0')
    expect(pluginVersion(lib[2])).toBe('1.0.0')
    const w = pluginWidget(lib[0], ['custom-component-1'])
    expect(w.id).toBe('custom-component-2')
    expect(w.type).toBe('custom_component')
    expect(w.config).toMatchObject({ tag: 'acme-rating', version: '2.0.0', name: 'Star rating', props: {}, bindings: {}, on_event: [] })
    expect(w.height).toBe('auto')
    expect(widgetSchema.safeParse(w).success).toBe(true)
  })

  it('the palette shows the Plugins group (with an empty-state link) instead of the generic entry', () => {
    const view = readFileSync('components/apps/app-page-view.tsx', 'utf8')
    expect(view).toContain('e.type !== "custom_component"')
    expect(view).toMatch(/<PluginPaletteGroup app=\{app\.id\}/)
    const group = readFileSync('components/apps/plugin-palette.tsx', 'utf8')
    expect(group).toContain('No plugins yet. Upload one in')
    expect(group).toContain('href="/extensibility?tab=form-controls"')
    expect(group).toContain('serverQuery("apps.components", { app })')
  })
})

describe('widgets saved with the generic entry keep working', () => {
  it('an unconfigured and a configured custom_component widget still parse and keep their catalogue entry', () => {
    const layout = pageLayoutSchema.parse({
      widgets: [
        { id: 'custom-component-1', type: 'custom_component', w: 6, h: 5, config: {} },
        { id: 'map', type: 'custom_component', w: 6, h: 5, height: 'auto', config: { tag: 'acme-org-map', version: '1.0.0', name: 'Org map', props: { levels: 2 }, on_event: [{ event: 'node_selected', action: 'set_variable', target: 'person' }] } },
      ],
    })
    expect(layout.widgets.map((w) => (w.config as { tag: string }).tag)).toEqual(['', 'acme-org-map'])
    expect(catalogEntry('custom_component').title).toBe('Custom component')
  })
})
