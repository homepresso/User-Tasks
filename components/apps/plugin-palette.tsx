"use client"

import Link from "next/link"
import { useQuery } from "@tanstack/react-query"
import { Puzzle } from "lucide-react"
import { serverQuery } from "@/lib/server-read"
import { pluginIcon, pluginPaletteEntries, type PluginPaletteEntry } from "@/lib/apps/plugin-palette"
import { ControlIcon } from "@/components/forms/designer/control-icon"

/**
 * The "Plugins" group of the app builder's Add widget palette: each enabled
 * custom control of the workspace library (Extensibility → Form controls)
 * that can run in apps, by its own name, icon and description. Picking one
 * adds a Custom component widget preconfigured with it (lib/apps/plugin-palette.ts).
 * With none: one hint entry pointing at the library.
 */
export function usePluginLibrary(app: string) {
  return useQuery({ queryKey: ["apps", "components", app], staleTime: 30_000, queryFn: async () => ((await serverQuery("apps.components", { app })) ?? []) as PluginPaletteEntry[] })
}

export function PluginPaletteGroup({ app, needle, onAdd }: { app: string; needle: string; onAdd: (entry: PluginPaletteEntry) => void }) {
  const query = usePluginLibrary(app)
  const all = query.data ?? []
  const list = pluginPaletteEntries(all, needle)
  // Searching: show the group only when something matches (or the search asks for plugins).
  if (needle && !list.length && !"plugins".includes(needle)) return null
  return (
    <section data-catalogue-plugins>
      <h3 className="mb-1 text-2xs font-medium uppercase tracking-wide text-fg-subtle">Plugins</h3>
      {query.isPending ? (
        <p className="px-2 py-1 text-xs text-fg-muted">Loading…</p>
      ) : !all.length ? (
        <Link href="/extensibility?tab=form-controls" className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-subtle" data-catalogue-plugins-empty>
          <Puzzle className="mt-0.5 size-4 shrink-0 text-fg-subtle" aria-hidden />
          <span className="min-w-0 text-xs text-fg-muted">No plugins yet. Upload one in <span className="text-primary-text underline">Extensibility → Form controls</span>.</span>
        </Link>
      ) : (
        <ul className="space-y-0.5">
          {list.map((p) => (
            <li key={p.tag}>
              <button type="button" onClick={() => onAdd(p)} className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left hover:bg-subtle" data-catalogue-plugin={p.tag} title={`<${p.tag}> ${p.latest_version}`}>
                <ControlIcon icon={pluginIcon(p)} size={16} className="mt-0.5 shrink-0 text-primary-text" />
                <span className="min-w-0"><span className="block text-ui font-medium text-fg">{p.name}</span><span className="block text-xs text-fg-muted">{p.description || p.manifest?.description || "A custom web component from your workspace library."}</span></span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
