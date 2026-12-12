import type { AppWidget } from './schema'
import { newWidget } from './widgets'

/**
 * The app builder's "Plugins" palette group (pure; __tests__/apps-plugin-palette.test.ts):
 * each enabled custom control of the workspace library that can run in apps
 * (lib/services/form-controls.ts listAppComponents) is its own palette item,
 * added as a Custom component widget preconfigured with that control.
 */

export interface PluginPaletteEntry {
  tag: string
  name: string
  description: string | null
  icon: string | null
  latest_version: string
  /** Versions usable in apps, newest first. */
  versions?: string[]
  manifest?: { icon?: string; description?: string } | null
}

/** Entries matching the palette search (name, description, tag); sorted by name. */
export function pluginPaletteEntries<T extends PluginPaletteEntry>(list: readonly T[], needle = ''): T[] {
  const q = needle.trim().toLowerCase()
  return list
    .filter((p) => !q || `${p.name} ${p.description ?? ''} ${p.tag} plugin custom component`.toLowerCase().includes(q))
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** The icon to draw: the manifest's (Lucide kebab name or SVG data URI), else the control's stored icon, else none (the puzzle piece). */
export function pluginIcon(entry: PluginPaletteEntry): string | null {
  return entry.manifest?.icon ?? entry.icon ?? null
}

/** The version a new widget pins: the newest version usable in apps (else the latest). */
export function pluginVersion(entry: PluginPaletteEntry): string {
  return entry.versions?.[0] ?? entry.latest_version
}

/** A new Custom component widget for this plugin (same id scheme and size as the catalogue entry). */
export function pluginWidget(entry: PluginPaletteEntry, taken: Iterable<string>): AppWidget {
  const widget = newWidget('custom_component', taken)
  widget.config = { ...(widget.config as object), tag: entry.tag, version: pluginVersion(entry), name: entry.name } as never
  return widget
}
