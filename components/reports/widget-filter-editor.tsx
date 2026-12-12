"use client"

import { useId } from "react"
import { Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { Select } from "@/components/ui/select"
import {
  MAX_WIDGET_CONDITIONS, RELATIVE_DAYS, reportFilterFieldKeys, RELATIVE_LABELS, WIDGET_FILTER_OPERATORS,
  type WidgetFilterCondition, type WidgetFilterSetting, type WidgetFilterValue,
} from "@/lib/reports/widget-filters"

/* eslint-disable @typescript-eslint/no-explicit-any -- saved report config */

const OPERATOR_LABELS: Record<string, string> = {
  eq: "is", neq: "is not", gt: "after / greater than", gte: "on or after / at least", lt: "before / less than", lte: "on or before / at most",
  like: "matches", ilike: "contains (any case)", in: "is one of", is_null: "is empty", is_not_null: "is not empty",
}
const KIND_LABELS: Record<WidgetFilterValue["kind"], string> = { static: "A value", me: "Logged-in user", date: "Date", range: "Date range", binding: "Page filter / value" }

/** Fields a report's widget can filter on, labelled. */
export function reportFilterFields(config: any): Array<{ key: string; label: string }> {
  return reportFilterFieldKeys(config).map((key) => ({ key, label: key.replace(/^data_/, "").replace(/^(vars|fields)\./, "").replace(/_/g, " ") }))
}

function defaultValue(kind: WidgetFilterValue["kind"], bindings?: ReadonlyArray<{ id: string }>): WidgetFilterValue {
  switch (kind) {
    case "static": return { kind: "static", value: "" }
    case "me": return { kind: "me", attr: "id" }
    case "date": return { kind: "date", relative: "today" }
    case "range": return { kind: "range", last_days: 30 }
    case "binding": return { kind: "binding", filter: bindings?.[0]?.id ?? "" }
  }
}

/**
 * "All" / "Filtered by" for a report-sourced widget (Home and app report
 * widgets). Conditions only narrow the report; values are static, the
 * logged-in user, a date, a date range, or (in apps) a page filter / value.
 * Resolved on the server (lib/reports/widget-filters.ts).
 */
export function WidgetFilterEditor({ value, onChange, fields, bindings, allowOverrideToggle = true, label = "Filters" }: {
  value: WidgetFilterSetting
  onChange: (next: WidgetFilterSetting) => void
  fields: ReadonlyArray<{ key: string; label: string }>
  /** Apps: the page filters and page values a condition can bind to. */
  bindings?: ReadonlyArray<{ id: string; label: string }>
  /** Show "Viewers can change these filters" (designers / admins / owners; not the viewer's own popover). */
  allowOverrideToggle?: boolean
  label?: string
}) {
  const listId = useId()
  const set = (patch: Partial<WidgetFilterSetting>) => onChange({ ...value, ...patch })
  const setCondition = (i: number, patch: Partial<WidgetFilterCondition>) => set({ conditions: value.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) })
  const kinds = (Object.keys(KIND_LABELS) as Array<WidgetFilterValue["kind"]>).filter((k) => k !== "binding" || bindings?.length)
  return (
    <fieldset className="space-y-2" data-widget-filter-editor>
      <legend className="text-ui font-medium text-fg">{label}</legend>
      <SegmentedControl size="sm" aria-label={label} value={value.mode}
        options={[{ value: "all", text: "All" }, { value: "filtered", text: "Filtered by" }]}
        onValueChange={(mode) => set({ mode: mode as WidgetFilterSetting["mode"], conditions: mode === "filtered" && !value.conditions.length ? [{ field: fields[0]?.key ?? "", operator: "eq", value: { kind: "static", value: "" } }] : value.conditions })} />
      {value.mode === "all" ? (
        <p className="text-xs text-fg-muted">Uses the report’s saved filters unchanged.</p>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-fg-muted">Every condition narrows what the report already shows (they never widen it).</p>
          <datalist id={listId}>{fields.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}</datalist>
          {value.conditions.map((c, i) => (
            <div key={i} className="space-y-1.5 rounded-md border border-border p-2" data-widget-filter-condition={i}>
              <div className="flex flex-wrap items-center gap-1.5">
                <Input size="sm" className="min-w-[8rem] flex-1" list={listId} aria-label="Field" placeholder="Field" value={c.field} onChange={(e) => setCondition(i, { field: e.target.value })} />
                <Select size="sm" wrapperClassName="w-auto" aria-label="Operator" value={c.operator} onChange={(e) => setCondition(i, { operator: e.target.value as WidgetFilterCondition["operator"] })}
                  options={WIDGET_FILTER_OPERATORS.map((op) => ({ value: op, label: OPERATOR_LABELS[op] }))} />
                <IconButton size="sm" variant="ghost" label="Remove condition" icon={<X />} onClick={() => set({ conditions: value.conditions.filter((_, j) => j !== i) })} />
              </div>
              {c.operator !== "is_null" && c.operator !== "is_not_null" && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Select size="sm" wrapperClassName="w-auto" aria-label="Value from" value={c.value.kind}
                    onChange={(e) => setCondition(i, { value: defaultValue(e.target.value as WidgetFilterValue["kind"], bindings) })}
                    options={kinds.map((k) => ({ value: k, label: KIND_LABELS[k] }))} />
                  <ValueInput value={c.value} bindings={bindings} onChange={(v) => setCondition(i, { value: v })} />
                </div>
              )}
            </div>
          ))}
          {value.conditions.length < MAX_WIDGET_CONDITIONS && (
            <Button type="button" size="sm" variant="ghost" leadingIcon={<Plus />}
              onClick={() => set({ conditions: [...value.conditions, { field: fields[0]?.key ?? "", operator: "eq", value: { kind: "static", value: "" } }] })}>Add condition</Button>
          )}
        </div>
      )}
      {allowOverrideToggle && (
        <Checkbox checked={value.viewer_override} onChange={(e) => set({ viewer_override: e.target.checked })}
          label="Viewers can change these filters" description="A filter button on the widget; their choice still only narrows the report." data-widget-filter-override />
      )}
    </fieldset>
  )
}

function ValueInput({ value, onChange, bindings }: { value: WidgetFilterValue; onChange: (v: WidgetFilterValue) => void; bindings?: ReadonlyArray<{ id: string; label: string }> }) {
  switch (value.kind) {
    case "static":
      return <Input size="sm" className="min-w-[8rem] flex-1" aria-label="Value (comma-separated for a list)" placeholder="Value (a, b for a list)"
        value={Array.isArray(value.value) ? value.value.join(", ") : value.value == null ? "" : String(value.value)}
        onChange={(e) => { const t = e.target.value; onChange({ kind: "static", value: t.includes(",") ? t.split(",").map((s) => s.trim()).filter(Boolean) : t }) }} />
    case "me":
      return <Select size="sm" wrapperClassName="w-auto" aria-label="Which" value={value.attr} onChange={(e) => onChange({ kind: "me", attr: e.target.value as "id" })}
        options={[{ value: "id", label: "Me (user id)" }, { value: "email", label: "My email" }, { value: "name", label: "My name" }, { value: "teams", label: "My teams" }]} />
    case "date":
    case "range": {
      const mode = value.relative ? `rel:${value.relative}` : value.kind === "date" ? (value.days_ago !== undefined ? "ago" : "abs") : value.last_days ? "last" : "abs"
      const choose = (m: string) => {
        if (m.startsWith("rel:")) onChange({ kind: value.kind, relative: m.slice(4) as never } as WidgetFilterValue)
        else if (m === "ago") onChange({ kind: "date", days_ago: 1 })
        else if (m === "last") onChange({ kind: "range", last_days: 30 })
        else onChange(value.kind === "date" ? { kind: "date", date: new Date().toISOString().slice(0, 10) } : { kind: "range", from: null, to: null })
      }
      return (
        <>
          <Select size="sm" wrapperClassName="w-auto" aria-label="When" value={mode} onChange={(e) => choose(e.target.value)}
            options={[
              ...RELATIVE_DAYS.map((r) => ({ value: `rel:${r}`, label: RELATIVE_LABELS[r] })),
              value.kind === "date" ? { value: "ago", label: "N days ago" } : { value: "last", label: "Last N days" },
              { value: "abs", label: value.kind === "date" ? "A date" : "From – to" },
            ]} />
          {mode === "ago" && value.kind === "date" && <Input size="sm" type="number" min={0} className="w-20" aria-label="Days ago" value={value.days_ago ?? 0} onChange={(e) => onChange({ kind: "date", days_ago: Math.max(0, Number(e.target.value) || 0) })} />}
          {mode === "last" && value.kind === "range" && <Input size="sm" type="number" min={1} className="w-20" aria-label="Days" value={value.last_days ?? 30} onChange={(e) => onChange({ kind: "range", last_days: Math.max(1, Number(e.target.value) || 1) })} />}
          {mode === "abs" && value.kind === "date" && <Input size="sm" type="date" className="w-auto" aria-label="Date" value={value.date ?? ""} onChange={(e) => onChange({ kind: "date", date: e.target.value || undefined })} />}
          {mode === "abs" && value.kind === "range" && (
            <>
              <Input size="sm" type="date" className="w-auto" aria-label="From" value={value.from ?? ""} onChange={(e) => onChange({ ...value, relative: undefined, from: e.target.value || null })} />
              <Input size="sm" type="date" className="w-auto" aria-label="To" value={value.to ?? ""} onChange={(e) => onChange({ ...value, relative: undefined, to: e.target.value || null })} />
            </>
          )}
        </>
      )
    }
    case "binding":
      return <Select size="sm" wrapperClassName="w-auto" aria-label="Page filter or value" value={value.filter} onChange={(e) => onChange({ kind: "binding", filter: e.target.value })}
        options={(bindings ?? []).map((b) => ({ value: b.id, label: b.label }))} />
  }
}
