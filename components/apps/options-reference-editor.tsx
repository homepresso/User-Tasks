"use client"

import { Input } from "@/components/ui/input"
import { ObjectPicker } from "./object-picker"

type OptionsReference = { reference_id: string; reference_inputs?: Record<string, string>; results_path?: string | null; value_field: string; label_field?: string | null; description_field?: string | null; results_paths?: string[]; allow_viewers?: boolean }

/**
 * A picker's API reference (prompt fields, page filters, Input widgets):
 * the reference, where its rows are, the value / label / second-line fields
 * ("." for a list of plain values) and inputs (one per line, name=template;
 * {{page.q}} is the typed search). Read on the server with the viewer's
 * access, for the saved page only.
 */
export function OptionsReferenceEditor({ app, value, onChange }: { app: string; value: OptionsReference | null | undefined; onChange: (v: OptionsReference | null) => void }) {
  const v = value ?? { reference_id: "", value_field: "id" }
  const put = (patch: Partial<OptionsReference>) => onChange({ ...v, ...patch })
  return (
    <div className="space-y-1.5 rounded-md border border-border p-2" data-options-reference-editor>
      <ObjectPicker app={app} kind="reference" label="Choices from (API reference)" value={v.reference_id || null} onChange={(id) => (id ? put({ reference_id: id }) : onChange(null))} placeholder="Search API references…" />
      {v.reference_id && <>
        <div className="grid grid-cols-2 gap-1">
          <Input size="sm" aria-label="Rows at" value={v.results_path ?? ""} placeholder="Rows at, e.g. rows" onChange={(e) => put({ results_path: e.target.value.replace(/[^A-Za-z0-9_.[\]-]/g, "") || null })} />
          <Input size="sm" aria-label="Value field" value={v.value_field} placeholder="Value field (. = the item)" onChange={(e) => put({ value_field: e.target.value.trim() || "id" })} />
          <Input size="sm" aria-label="Label field" value={v.label_field ?? ""} placeholder="Label field (default: value)" onChange={(e) => put({ label_field: e.target.value.trim() || null })} />
          <Input size="sm" aria-label="Second line field" value={v.description_field ?? ""} placeholder="Second line, e.g. email" onChange={(e) => put({ description_field: e.target.value.trim() || null })} />
        </div>
        <Input size="sm" aria-label="Reference inputs" className="font-mono text-xs" defaultValue={Object.entries(v.reference_inputs ?? {}).map(([k, t]) => `${k}=${t}`).join(", ")} placeholder="Inputs: q={{page.q}}, status={{filter.status}}"
          onBlur={(e) => { const inputs = Object.fromEntries(e.target.value.split(",").map((p) => { const i = p.indexOf("="); return i > 0 ? [p.slice(0, i).trim(), p.slice(i + 1).trim()] : null }).filter((x): x is [string, string] => !!x && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(x[0]))); put({ reference_inputs: Object.keys(inputs).length ? inputs : undefined }) }} />
      </>}
    </div>
  )
}
