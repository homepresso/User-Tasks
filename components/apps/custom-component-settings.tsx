"use client"

import Link from "next/link"
import { useQuery } from "@tanstack/react-query"
import { AlertTriangle, Plus, X } from "lucide-react"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { serverQuery } from "@/lib/server-read"
import { appEventNames, componentConfigProblems, type ComponentReaction, type CustomComponentConfig } from "@/lib/apps/custom-component"
import type { ControlPropSpec, FormControlManifest } from "@/lib/forms/custom-controls/contract"
import type { PageFilter } from "@/lib/apps/schema"
import { ValueSourceEditor, useAppDecls } from "./value-source"

/**
 * Settings of the Custom component widget (lib/apps/custom-component.ts):
 * pick a component from the workspace library (enabled, manifest targets
 * include "app"), its version, each declared property as a fixed value or
 * bound to the page (variable, parameter, filter, system value, expression),
 * its declared context, the variable its value is bound to, and what its
 * events do (set a variable / filter; every event also triggers rules).
 */

interface ComponentInfo { tag: string; name: string; description: string | null; latest_version: string; versions: string[]; manifest: FormControlManifest }

const L = ({ children }: { children: React.ReactNode }) => <span className="text-ui font-medium text-fg">{children}</span>

function FixedValue({ prop, value, onChange }: { prop: ControlPropSpec; value: unknown; onChange: (v: unknown) => void }) {
  const label = prop.label ?? prop.name
  const text = (v: unknown) => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v))
  switch (prop.type) {
    case "boolean":
      return <Switch checked={value === undefined ? prop.default === true : value === true} onCheckedChange={(v) => onChange(v)} label={label} />
    case "number":
      return <Input size="sm" type="number" aria-label={label} min={prop.min} max={prop.max} value={typeof value === "number" ? value : ""} placeholder={prop.default !== undefined ? String(prop.default) : undefined}
        onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} />
    case "select":
      return <Select size="sm" aria-label={label} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value || undefined)}
        options={[{ value: "", label: prop.default !== undefined ? `Default (${String(prop.default)})` : "—" }, ...(prop.options ?? []).map((o) => (typeof o === "string" ? { value: o, label: o } : { value: o.value, label: o.label ?? o.value }))]} />
    case "string[]":
      return <Textarea rows={3} aria-label={label} value={Array.isArray(value) ? value.join("\n") : ""} placeholder="One per line" onChange={(e) => { const list = e.target.value.split("\n").map((l) => l.trim()).filter(Boolean); onChange(list.length ? list : undefined) }} />
    case "json":
    case "text":
      return <Textarea rows={prop.type === "json" ? 4 : 3} aria-label={label} className={prop.type === "json" ? "font-mono text-xs" : undefined} defaultValue={text(value)} placeholder={prop.default !== undefined ? text(prop.default) : undefined}
        onBlur={(e) => {
          const raw = e.target.value
          if (!raw.trim()) return onChange(undefined)
          if (prop.type !== "json") return onChange(raw)
          try { onChange(JSON.parse(raw)) } catch { /* not JSON yet: keep the last valid value */ }
        }} />
    default:
      return <Input size="sm" aria-label={label} value={text(value)} placeholder={prop.default !== undefined ? text(prop.default) : undefined} onChange={(e) => onChange(e.target.value === "" ? undefined : e.target.value)} />
  }
}

export function CustomComponentEditor({ app, config, onChange, filters }: { app: string; config: CustomComponentConfig; onChange: (patch: Partial<CustomComponentConfig>) => void; filters: readonly PageFilter[] }) {
  const decls = useAppDecls()
  const list = useQuery({ queryKey: ["apps", "components", app], staleTime: 30_000, queryFn: async () => ((await serverQuery("apps.components", { app })) ?? []) as ComponentInfo[] })
  const components = list.data ?? []
  const chosen = components.find((x) => x.tag === config.tag) ?? null
  // The pinned version's manifest (it can differ from the latest one).
  const pinned = useQuery({
    queryKey: ["apps", "component", app, config.tag, config.version], enabled: !!config.tag && !!config.version, retry: false, staleTime: 60_000,
    queryFn: async () => (await serverQuery("apps.component", { app, tag: config.tag, version: config.version })) as { manifest: FormControlManifest },
  })
  const manifest = pinned.data?.manifest ?? (chosen && chosen.latest_version === config.version ? chosen.manifest : null)
  const variables = decls.variables.map((v) => v.name)
  const problems = list.isSuccess && (!config.tag || !pinned.isPending) ? componentConfigProblems(config, manifest, { variables, filters: filters.map((f) => f.id) }) : []
  const events = manifest ? appEventNames(manifest) : []
  const setProp = (name: string, v: unknown) => {
    const next = { ...config.props }
    if (v === undefined) delete next[name]
    else next[name] = v as never
    onChange({ props: next })
  }
  const setReaction = (i: number, patch: Partial<ComponentReaction>) => onChange({ on_event: config.on_event.map((r, j) => (j === i ? { ...r, ...patch } as ComponentReaction : r)) })

  return (
    <div className="space-y-3" data-custom-component-editor>
      <label className="block space-y-1">
        <L>Plugin</L>
        <Select size="sm" aria-label="Plugin" value={config.tag} data-custom-component-picker
          onChange={(e) => {
            const pick = components.find((x) => x.tag === e.target.value)
            if (!pick) return onChange({ tag: "", version: "", name: null })
            onChange({ tag: pick.tag, version: pick.latest_version, name: pick.name, ...(pick.tag !== config.tag ? { props: {}, bindings: {}, context_map: {}, on_event: [] } : {}) })
          }}
          options={[{ value: "", label: list.isPending ? "Loading…" : "Choose a plugin…" }, ...components.map((x) => ({ value: x.tag, label: `${x.name} (<${x.tag}>)` })), ...(config.tag && !chosen && list.isSuccess ? [{ value: config.tag, label: `${config.name ?? config.tag} (not available)` }] : [])]} />
        <span className="block text-2xs text-fg-muted">
          Web components from <Link href="/extensibility?tab=form-controls" className="text-primary-text underline">Extensibility → Form controls</Link> (every enabled one, unless its manifest says <code>&quot;targets&quot;: [&quot;form&quot;]</code>). They run sandboxed, as on forms.
        </span>
      </label>
      {list.isSuccess && components.length === 0 && <p className="text-2xs text-fg-muted">No plugins yet. Upload one in <Link href="/extensibility?tab=form-controls" className="text-primary-text underline">Extensibility → Form controls</Link>.</p>}
      {chosen && chosen.versions.length > 1 && (
        <label className="block space-y-1"><L>Version</L>
          <Select size="sm" aria-label="Version" value={config.version} onChange={(e) => onChange({ version: e.target.value })} options={chosen.versions.map((v) => ({ value: v, label: v === chosen.latest_version ? `${v} (latest)` : v }))} />
        </label>
      )}
      {manifest?.description && <p className="text-2xs text-fg-muted">{manifest.description}</p>}

      {manifest && manifest.props.length > 0 && (
        <fieldset className="space-y-2 rounded-lg border border-border p-2" data-custom-component-props>
          <legend className="px-1 text-2xs font-semibold text-primary-text">Properties</legend>
          {manifest.props.map((prop) => (
            <div key={prop.name} className="space-y-1" data-component-prop={prop.name}>
              <div className="flex items-baseline gap-1"><L>{prop.label ?? prop.name}</L>{prop.required && <span className="text-2xs text-danger">required</span>}</div>
              {prop.description && <p className="text-2xs text-fg-muted">{prop.description}</p>}
              {!config.bindings[prop.name] && <FixedValue prop={prop} value={config.props[prop.name]} onChange={(v) => setProp(prop.name, v)} />}
              <ValueSourceEditor label={`${prop.label ?? prop.name}: from the page`} emptyLabel="Fixed value" fallbackName={prop.name} value={config.bindings[prop.name]} filters={filters}
                onChange={(src) => { const next = { ...config.bindings }; if (src) next[prop.name] = src; else delete next[prop.name]; onChange({ bindings: next }) }} />
            </div>
          ))}
        </fieldset>
      )}

      {manifest && manifest.context.length > 0 && (
        <fieldset className="space-y-2 rounded-lg border border-border p-2" data-custom-component-context>
          <legend className="px-1 text-2xs font-semibold text-primary-text">Context it reads</legend>
          {manifest.context.map((c) => (
            <div key={c.name} className="space-y-1">
              <L>{c.label ?? c.name}</L>
              {c.description && <p className="text-2xs text-fg-muted">{c.description}</p>}
              <ValueSourceEditor label={c.label ?? c.name} fallbackName={c.name} value={config.context_map[c.name]} filters={filters}
                onChange={(src) => { const next = { ...config.context_map }; if (src) next[c.name] = src; else delete next[c.name]; onChange({ context_map: next }) }} />
            </div>
          ))}
        </fieldset>
      )}

      {manifest && (
        <label className="block space-y-1">
          <L>Its value sets the variable</L>
          <Select size="sm" aria-label="Value variable" value={config.value_variable ?? ""} onChange={(e) => onChange({ value_variable: e.target.value || null })}
            options={[{ value: "", label: "None" }, ...decls.variables.map((v) => ({ value: v.name, label: v.label || v.name }))]} />
          <span className="block text-2xs text-fg-muted">Two-way: the component shows the variable and sets it when its value changes (rules on “Parameter or variable changes” react).</span>
        </label>
      )}

      {manifest && (
        <fieldset className="space-y-2 rounded-lg border border-border p-2" data-custom-component-events>
          <legend className="px-1 text-2xs font-semibold text-primary-text">When it raises an event</legend>
          {events.length === 0
            ? <p className="text-2xs text-fg-muted">{manifest.name} declares no events.</p>
            : <p className="text-2xs text-fg-muted">Declared: {manifest.events.filter((e) => events.includes(e.name)).map((e) => (e.description ? `${e.name} (${e.description})` : e.name)).join(" · ")}. Every event also triggers rules: When “Custom component event” ({"{{event.name}}"}, {"{{event.detail}}"}).</p>}
          {config.on_event.map((r, i) => (
            <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-start gap-1" data-component-reaction={i}>
              <Select size="sm" aria-label="Event" value={r.event} onChange={(e) => setReaction(i, { event: e.target.value })} options={[...events, ...(events.includes(r.event) ? [] : [r.event])].map((n) => ({ value: n, label: n }))} />
              <Select size="sm" aria-label="Action" value={r.action} onChange={(e) => setReaction(i, { action: e.target.value as ComponentReaction["action"], target: "" })} options={[{ value: "set_variable", label: "Set a variable" }, { value: "set_filter", label: "Set a page filter" }]} />
              <IconButton size="sm" label="Remove" icon={<X />} onClick={() => onChange({ on_event: config.on_event.filter((_, j) => j !== i) })} />
              <Select size="sm" aria-label={r.action === "set_variable" ? "Variable" : "Filter"} value={r.target} onChange={(e) => setReaction(i, { target: e.target.value })}
                options={[{ value: "", label: "Choose…" }, ...(r.action === "set_variable" ? decls.variables.map((v) => ({ value: v.name, label: v.label || v.name })) : filters.map((f) => ({ value: f.id, label: f.label })))]} />
              <Input size="sm" aria-label="From the event detail (path)" placeholder="detail path, e.g. id (empty: all)" value={r.path ?? ""} onChange={(e) => setReaction(i, { path: e.target.value.trim() || null })} />
            </div>
          ))}
          {events.length > 0 && config.on_event.length < 20 && (
            <button type="button" className="flex items-center gap-1 text-2xs font-medium text-primary-text" onClick={() => onChange({ on_event: [...config.on_event, { event: events[0], action: "set_variable", target: variables[0] ?? "", path: null }] })}><Plus size={11} /> Reaction</button>
          )}
        </fieldset>
      )}

      {problems.length > 0 && (
        <ul className="space-y-0.5" data-custom-component-problems>
          {problems.map((p) => <li key={p} role="alert" className="flex items-start gap-1 text-2xs text-warning"><AlertTriangle size={12} className="mt-0.5 shrink-0" aria-hidden />{p}</li>)}
        </ul>
      )}
    </div>
  )
}
