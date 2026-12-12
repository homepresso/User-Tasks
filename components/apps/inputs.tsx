"use client"

import { conditionsHold } from "@/lib/apps/field-format"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import type { PickerKind } from "@/lib/services/app-search"
import { ObjectPicker, usePickerLabels, type PickerToken } from "./object-picker"
import { cn } from "@/lib/utils"
import { Switch } from "@/components/ui/switch"
import { CustomRangeFields, DateRangePill, FilterChip, FilterChipGroup, FilterSearch, FilterSegmented, FilterSelect, FilterToolbar, defaultCustomRange } from "./filter-bar"
import { DATE_PRESETS, type DateRangeValue, type FilterKind, type FilterRef, type PageFilter } from "@/lib/apps/schema"
import { DATE_PRESET_LABELS, datePresetLabel, datePresetShort, isFilterRef, type FilterValues } from "@/lib/apps/widgets"
import { useAppDecls } from "./value-source"
import { Popover } from "@/components/ui/popover"
import { ReferencePicker } from "./prompt-dialog"

/**
 * Inputs shared by the page filter bar and the widget settings: a person,
 * team, form, workflow, data table, date range or status — in the settings
 * also "From page filter: …" for the page's filters of the same kind, which
 * stores { filter: '<id>' } so one filter drives several widgets.
 */

export type InputValue = string | DateRangeValue | FilterRef | null | undefined

const STATUS_LABELS: Record<string, string> = { open: "Open", completed: "Completed", all: "Any status" }

/** Object inputs use the searchable picker; date ranges and statuses stay small selects. */
export const PICKER_KIND_OF: Partial<Record<FilterKind, PickerKind>> = { user: "user", team: "team", form: "form", workflow: "workflow", table: "table" }

function smallOptions(kind: FilterKind, includeAny: boolean): Array<{ value: string; label: string }> {
  if (kind === "status") return (["open", "completed", "all"] as const).map((s) => ({ value: s, label: STATUS_LABELS[s] }))
  return [...(includeAny ? [{ value: "", label: "All time" }] : []), ...DATE_PRESETS.filter((p) => p !== "all").map((p) => ({ value: `preset:${p}`, label: DATE_PRESET_LABELS[p] }))]
}

/** Fixed picker choices: the viewer tokens ("Me", "My teams"). */
export function viewerTokens(kind: FilterKind): PickerToken[] {
  if (kind === "user") return [{ value: "me", label: "Me (whoever is viewing)", hint: "The signed-in viewer" }]
  if (kind === "team") return [{ value: "my_teams", label: "My teams (the viewer’s)", hint: "Every team the viewer is in" }]
  return []
}

export function encodeInput(value: InputValue): string {
  if (value === null || value === undefined) return ""
  if (isFilterRef(value)) return `filter:${value.filter}`
  if (typeof value === "string") return value
  if ("preset" in value) return value.preset === "all" ? "" : `preset:${value.preset}`
  return ""
}

export function decodeInput(raw: string): InputValue {
  if (!raw) return null
  if (raw.startsWith("filter:")) return { filter: raw.slice(7) }
  if (raw.startsWith("preset:")) return { preset: raw.slice(7) as never }
  return raw
}

/** One widget input: a searchable picker (or small select) plus the page's filters of the same kind. */
export function BindableInput({ label, kind, value, onChange, app, filters, includeAny = true, id }: {
  label: string
  kind: FilterKind
  value: InputValue
  onChange: (value: InputValue) => void
  app: string
  filters: readonly PageFilter[]
  includeAny?: boolean
  id?: string
}) {
  const decls = useAppDecls()
  // Page filters of the same kind, then parameters, variables and fitting system variables ({ filter: "var.x" } — lib/apps/variables.ts bindings).
  const bound = [
    ...filters.filter((f) => f.kind === kind).map((f) => ({ value: `filter:${f.id}`, label: `From page filter: ${f.label}`, hint: "Follows the filter at the top of the page" })),
    ...decls.params.map((p) => ({ value: `filter:param.${p.name}`, label: `Parameter: ${p.label || p.name}`, hint: "Follows the page / app parameter" })),
    ...decls.variables.map((v) => ({ value: `filter:var.${v.name}`, label: `Variable: ${v.label || v.name}`, hint: "Follows the variable (rules and widgets set it)" })),
    ...(kind === "user" ? [{ value: "filter:sys.user.manager.id", label: "System: the viewer’s manager", hint: "Read-only" }] : []),
    ...(kind === "text" ? [{ value: "filter:sys.user.email", label: "System: viewer’s email", hint: "Read-only" }, { value: "filter:sys.today", label: "System: today", hint: "Read-only" }] : []),
  ]
  const current = encodeInput(value)
  const picker = PICKER_KIND_OF[kind]
  return (
    <div className="block space-y-1" data-bindable-input={kind}>
      <label className="text-ui font-medium text-fg" htmlFor={id}>{label}</label>
      {picker ? (
        <ObjectPicker app={app} kind={picker} id={id} label={label} value={current || null} tokens={[...viewerTokens(kind), ...bound]}
          clearLabel={includeAny ? "Any" : undefined} placeholder={`Search ${label.toLowerCase()}…`} onChange={(v) => onChange(decodeInput(v ?? ""))} />
      ) : kind === "text" ? (
        <div className="flex gap-1">
          <Select size="sm" aria-label={`${label}: source`} value={current.startsWith("filter:") ? current : ""} onChange={(e) => onChange(e.target.value ? decodeInput(e.target.value) : null)} options={[{ value: "", label: "Fixed text" }, ...bound]} className="w-36" />
          {!current.startsWith("filter:") && <Input id={id} size="sm" value={current} maxLength={200} placeholder="Text" onChange={(e) => onChange(e.target.value || null)} />}
        </div>
      ) : (
        <Select id={id} size="sm" value={current} onChange={(e) => onChange(decodeInput(e.target.value))} options={[...smallOptions(kind, includeAny), ...bound]} />
      )}
    </div>
  )
}

/** A filter value in its URL / select form ("" = any). */
function rawValue(v: FilterValues[string]): string {
  return typeof v === "string" ? v : v && "preset" in v ? (v.preset === "all" ? "" : `preset:${v.preset}`) : v && ("from" in v || "to" in v) ? `${v.from ?? ""}..${v.to ?? ""}` : ""
}

/**
 * The page filter bar: one pill per filter (values in the URL, ?f.<id>=…;
 * pickers list what the viewer may see) — choices and date ranges as
 * "Label: value ▾" pills, text as a search box with an icon, people / teams /
 * objects as a labelled picker — then "Reset" when any filter differs from
 * its default. Built on the shared kit (./filter-bar), which widgets use too.
 */
export function FilterBar({ filters, values, onChange, app, page, defaults }: {
  filters: readonly PageFilter[]
  values: FilterValues
  onChange: (id: string, value: FilterValues[string]) => void
  app: string
  /** The page (slug) — reference-picker filters read their choices for the saved page. */
  page?: string
  /** The filters' defaults (enables Reset and the changed state). */
  defaults?: readonly PageFilter[]
}) {
  // Hidden filters (a record page's id) are set by navigation / rules, not shown; show_if hides a filter until other filters hold (it keeps its value).
  const scopeRec = { filter: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, rawValue(v)])) }
  filters = filters.filter((f) => !f.hidden && (!f.show_if?.conditions?.length || conditionsHold(f.show_if, scopeRec)))
  if (!filters.length) return null
  const changed = defaults ? filters.filter((f) => rawValue(values[f.id]) !== rawValue(f.default ?? null)) : []
  return (
    <FilterToolbar label="Page filters" className="app-page-filters"
      actions={changed.length > 0 ? (
        <button type="button" className="app-filter-clear" onClick={() => { for (const f of changed) onChange(f.id, f.default ?? null) }} data-app-filters-reset>
          {changed.length > 1 ? "Reset filters" : "Reset"}
        </button>
      ) : null}>
      {filters.map((f) => {
        const raw = rawValue(values[f.id])
        const picker = PICKER_KIND_OF[f.kind]
        return (
          <div key={f.id} className="contents" data-app-filter={f.id}>
            {f.kind === "text" && f.options_reference?.reference_id && page ? (
              <ReferenceFilterPill filter={f} value={raw} source={{ app, page, filters: values as Record<string, unknown> }} onChange={(v) => onChange(f.id, v || null)} />
            ) : f.kind === "text" && f.options?.length && f.display === "switch" ? (
              <Switch checked={raw === f.options[0]} onCheckedChange={(on) => onChange(f.id, on ? f.options![0] : null)} label={f.option_labels?.[f.options[0]] ?? f.label} data-switch-filter={f.id} />
            ) : f.kind === "text" && f.options?.length && f.display === "segmented" && !f.multiple ? (
              <FilterSegmented label={f.label} options={f.options} labels={f.option_labels} value={raw} allLabel={f.all_label ?? "All"} onChange={(v) => onChange(f.id, v)} />
            ) : f.kind === "text" && f.options?.length && (f.multiple || f.display === "chips") ? (
              <FilterChipGroup label={f.label} options={f.options} tones={f.colors} labels={f.option_labels} single={!f.multiple} allLabel={f.display === "chips" ? f.all_label ?? "All" : f.all_label} value={raw.split(",").map((v) => v.trim()).filter(Boolean)} onChange={(v) => onChange(f.id, v.join(",") || null)} />
            ) : picker ? (
              <div className={cn("app-filter-pill app-filter-picker", raw && "is-set")}>
                <span className="shrink-0 text-fg-muted">{f.label}</span>
                <ObjectPicker app={app} kind={picker} mode="filter" label={f.label} value={raw || null} tokens={viewerTokens(f.kind)} clearLabel="Any" className="min-w-28 flex-1"
                  onChange={(next) => onChange(f.id, next || null)} />
              </div>
            ) : f.kind === "text" && f.options?.length ? (
              <FilterSelect label={f.label} value={raw} options={f.options.map((o) => ({ value: o, label: f.option_labels?.[o] ?? o }))} onChange={(v) => onChange(f.id, v || null)} />
            ) : f.kind === "text" ? (
              <FilterSearch value={raw} label={f.label} placeholder={`${f.label}…`} debounce={350} onChange={(v) => onChange(f.id, v || null)} />
            ) : f.kind === "date_range" && f.presets?.length && f.display === "segmented" ? (
              (() => {
                const cur = values[f.id] as { preset?: string; from?: string | null; to?: string | null } | null
                const isCustom = !!cur && !cur.preset && (cur.from !== undefined || cur.to !== undefined)
                return (
                  <span className="inline-flex flex-wrap items-center gap-1.5">
                    <FilterSegmented label={f.label} options={f.custom_range ? [...f.presets, "__custom"] : f.presets} labels={{ ...Object.fromEntries(f.presets.map((p) => [p, datePresetShort(p)])), __custom: "Custom range" }}
                      value={isCustom ? "__custom" : cur?.preset ?? ""} allLabel={f.all_label}
                      onChange={(v) => onChange(f.id, (v === "__custom" ? (isCustom ? cur : defaultCustomRange()) : v ? { preset: v } : null) as never)} />
                    {f.custom_range && isCustom && <CustomRangeFields label={f.label} value={cur!} onChange={(r) => onChange(f.id, r as never)} />}
                  </span>
                )
              })()
            ) : f.kind === "date_range" ? (
              <DateRangePill label={f.label} value={(values[f.id] as never) ?? null} onChange={(v) => onChange(f.id, v as never)} customRange={!!f.custom_range} {...(f.presets?.length ? { presets: f.presets.map((p) => ({ value: p, label: datePresetLabel(p) })) } : {})} />
            ) : (
              <FilterSelect label={f.label} value={raw} allowAny={false} options={smallOptions(f.kind, false)} onChange={(v) => onChange(f.id, v || null)} />
            )}
          </div>
        )
      })}
    </FilterToolbar>
  )
}

/** One changed filter as a chip: "Team: Facilities ×" (× puts its default back) — for widgets that list their applied filters. */
export function PageFilterChip({ app, filter, value, onReset }: { app: string; filter: PageFilter; value: FilterValues[string]; onReset: () => void }) {
  const raw = rawValue(value)
  const picker = PICKER_KIND_OF[filter.kind]
  const tokens = viewerTokens(filter.kind)
  const labels = usePickerLabels(app, picker ?? "user", picker && raw && !tokens.some((t) => t.value === raw) ? [raw] : [], { mode: "filter" })
  const text = !raw ? "Any"
    : tokens.find((t) => t.value === raw)?.label.replace(/ \(.*\)$/, "")
      ?? (picker ? labels.data?.items?.find((i) => i.id === raw)?.name ?? "…" : raw.startsWith("preset:") ? datePresetLabel(raw.slice(7)) : STATUS_LABELS[raw] ?? raw.replace("..", " – "))
  return <FilterChip label={filter.label} value={text} onRemove={onReset} removeLabel={`Reset ${filter.label}`} />
}

/**
 * A text filter whose choices come from an API reference (options_reference):
 * a pill showing the picked label(s) — "3 selected" for several — that opens
 * the searchable picker (the prompt picker, read on the server for the saved
 * page's filter), with Clear.
 */
export function ReferenceFilterPill({ filter: f, value, source, onChange }: { filter: PageFilter; value: string; source: { app: string; page: string; filters?: Record<string, unknown> }; onChange: (v: string) => void }) {
  const picked = value ? value.split(",").map((x) => x.trim()).filter(Boolean) : []
  const text = !picked.length ? (f.all_label ?? "Any") : picked.length === 1 ? picked[0] : `${picked.length} selected`
  return (
    <Popover width={320} aria-label={f.label}
      trigger={(t) => (
        <button type="button" {...t} className={cn("app-filter-pill", picked.length > 0 && "is-set")} data-reference-filter={f.id}>
          <span className="shrink-0 text-fg-muted">{f.label}</span><span className="max-w-40 truncate font-medium">{text}</span>
        </button>
      )}>
      {(close: () => void) => (
        <div className="space-y-2">
          <ReferencePicker id={`filter-${f.id}`} field={{ name: f.id, label: f.label, kind: "reference", multiple: f.multiple, options_reference: f.options_reference } as never} value={value} set={(v) => { onChange(v); if (!f.multiple) close() }} source={source} />
          {picked.length > 0 && <button type="button" className="app-filter-clear" onClick={() => { onChange(""); close() }} data-reference-filter-clear>Clear</button>}
        </div>
      )}
    </Popover>
  )
}
