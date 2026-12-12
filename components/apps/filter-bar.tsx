"use client"

import { useEffect, useRef, useState, type ReactNode } from "react"
import { CalendarDays, Check, ChevronDown, Search, X } from "lucide-react"
import { cn } from "@/lib/utils"
import { DATE_PRESETS } from "@/lib/apps/schema"
import { DATE_PRESET_LABELS } from "@/lib/apps/widgets"

/**
 * The app filter bar kit (shared visual layer: the page filter bar in
 * components/apps/inputs.tsx and any widget that filters its own rows —
 * data grids, card views, reference lists — use the same pieces, so every
 * filter in an app looks and behaves alike). Styles: components/apps/apps.css
 * ("Filter bar"). Pure presentation: values in, changes out; no data access.
 *
 *   <FilterToolbar label="Class filters" actions={<Button size="sm">Export</Button>}>
 *     <FilterSearch value={q} onChange={setQ} placeholder="Search classes…" />
 *     <FilterSelect label="Category" value={cat} options={["Pottery", "Cooking"]} onChange={setCat} />
 *     <DateRangePill value={range} onChange={setRange} />
 *   </FilterToolbar>
 *   <ActiveFilters chips={[{ id: "cat", label: "Category", value: "Pottery" }]} onRemove={clear} onClear={clearAll} />
 *
 * Every control is keyboard reachable with a visible focus ring, labelled for
 * screen readers (the pill's label is its accessible name) and 32px tall
 * (28px in compact apps); a pill with a value set takes the app's accent wash.
 */

export interface FilterOption { value: string; label: string }
type OptionInput = string | FilterOption
const toOption = (o: OptionInput): FilterOption => (typeof o === "string" ? { value: o, label: o } : o)

/**
 * The row that holds the filters: wraps on narrow screens, `actions` sit at
 * the right end (e.g. a primary button, "Reset"), `children` are the pills.
 */
export function FilterToolbar({ children, actions, label = "Filters", className }: {
  children: ReactNode
  /** Right-aligned controls (buttons, a result count). */
  actions?: ReactNode
  /** Accessible name of the group. */
  label?: string
  className?: string
}) {
  return (
    <div role="group" aria-label={label} className={cn("app-filter-toolbar flex flex-wrap items-center gap-2", className)} data-filter-toolbar>
      {children}
      {actions && <div className="ml-auto flex shrink-0 items-center gap-2" data-filter-actions>{actions}</div>}
    </div>
  )
}

/**
 * A search box with a leading icon and a clear button; reports the text
 * after `debounce` ms (0: on every key). `value` resets it from outside.
 */
export function FilterSearch({ value, onChange, placeholder = "Search…", label, debounce = 300, className }: {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  /** Accessible name (default: the placeholder). */
  label?: string
  debounce?: number
  className?: string
}) {
  const [text, setText] = useState(value)
  const last = useRef(value)
  useEffect(() => { last.current = value; setText(value) }, [value])
  useEffect(() => {
    if (text === last.current) return
    if (!debounce) { last.current = text; onChange(text); return }
    const t = setTimeout(() => { last.current = text; onChange(text) }, debounce)
    return () => clearTimeout(t)
  }, [text]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <label className={cn("app-filter-pill app-filter-search", text && "is-set", className)} data-filter-search>
      <Search className="size-3.5 shrink-0 text-fg-subtle" aria-hidden />
      <input type="search" value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label={label ?? placeholder} maxLength={200}
        className="min-w-0 flex-1 bg-transparent text-ui text-fg outline-none placeholder:text-fg-subtle [&::-webkit-search-cancel-button]:hidden" />
      {text && (
        <button type="button" onClick={() => { setText(""); last.current = ""; onChange("") }} aria-label="Clear search" className="app-filter-x">
          <X className="size-3" aria-hidden />
        </button>
      )}
    </label>
  )
}

/**
 * A choice as a pill — "Category: Any ▾" — over a native select (keyboard,
 * screen readers and phones get the platform's list). `value` "" = any.
 */
export function FilterSelect({ label, value, options, onChange, anyLabel = "Any", icon, allowAny = true, className }: {
  label: string
  value: string
  options: readonly OptionInput[]
  onChange: (value: string) => void
  /** The "no filter" choice's label. */
  anyLabel?: string
  icon?: ReactNode
  /** Offer the "any" choice (off for filters that always hold a value). */
  allowAny?: boolean
  className?: string
}) {
  const opts = options.map(toOption)
  const current = opts.find((o) => o.value === value)
  const shown = value ? current?.label ?? value : anyLabel
  return (
    <label className={cn("app-filter-pill", value && "is-set", className)} data-filter-select={label}>
      {icon && <span className="inline-flex shrink-0 text-fg-subtle [&>svg]:size-3.5" aria-hidden>{icon}</span>}
      <span className="shrink-0 text-fg-muted">{label}</span>
      <span className="min-w-0 truncate font-medium text-fg" aria-hidden>{shown}</span>
      <ChevronDown className="size-3.5 shrink-0 text-fg-subtle" aria-hidden />
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} className="app-filter-native">
        {allowAny && <option value="">{anyLabel}</option>}
        {value && !current && <option value={value}>{value}</option>}
        {opts.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  )
}

/** Presets a date range pill offers by default (values are the page filter presets, lib/apps/schema.ts DATE_PRESETS). */
export const DEFAULT_DATE_PRESETS: FilterOption[] = DATE_PRESETS.filter((p) => p !== "all").map((p) => ({ value: p, label: DATE_PRESET_LABELS[p] }))

/**
 * A date range as a pill with a calendar icon: preset choices (and "All
 * time" when `allowAll`). A custom from–to range set elsewhere shows as is.
 */
export function DateRangePill({ label = "Date", value, onChange, presets = DEFAULT_DATE_PRESETS, allowAll = true, className, customRange = false }: {
  label?: string
  /** A preset key ("30d"), a custom range, or null (all time). */
  value: { preset: string } | { from?: string | null; to?: string | null } | null
  onChange: (value: { preset: string } | { from: string | null; to: string | null } | null) => void
  presets?: readonly FilterOption[]
  allowAll?: boolean
  className?: string
  /** Offer "Custom range…" (from / to dates beside the pill). */
  customRange?: boolean
}) {
  const preset = value && "preset" in value ? (value.preset === "all" ? "" : value.preset) : ""
  const isCustom = !!value && !("preset" in value)
  const custom = isCustom && !customRange ? `${(value as { from?: string | null }).from ?? "…"} – ${(value as { to?: string | null }).to ?? "…"}` : null
  const select = (
    <FilterSelect label={label} icon={<CalendarDays />} value={isCustom ? "__custom" : preset} anyLabel="All time" allowAny={allowAll}
      options={[...(custom ? [{ value: "__custom", label: custom }] : []), ...presets, ...(customRange ? [{ value: "__custom", label: "Custom range…" }] : [])]}
      onChange={(v) => { if (v === "__custom") { if (customRange && !isCustom) onChange(defaultCustomRange()) } else onChange(v ? { preset: v } : null) }} className={className} />
  )
  if (!customRange || !isCustom) return select
  return <span className="inline-flex flex-wrap items-center gap-1.5">{select}<CustomRangeFields label={label} value={value as { from?: string | null; to?: string | null }} onChange={onChange} /></span>
}

/** The from / to dates of a custom range (YYYY-MM-DD; the to day counts). */
export function CustomRangeFields({ label, value, onChange }: { label: string; value: { from?: string | null; to?: string | null }; onChange: (value: { from: string | null; to: string | null }) => void }) {
  const day = (v: string | null | undefined) => (v ? String(v).slice(0, 10) : "")
  return (
    <span className="inline-flex items-center gap-1" data-custom-range>
      <input type="date" aria-label={`${label}: from`} className="h-7 rounded-[var(--app-radius-control,6px)] border border-border bg-panel px-1.5 text-xs text-fg" value={day(value.from)} max={day(value.to) || undefined} onChange={(e) => onChange({ from: e.target.value || null, to: value.to ? day(value.to) : null })} />
      <span className="text-xs text-fg-muted">–</span>
      <input type="date" aria-label={`${label}: to`} className="h-7 rounded-[var(--app-radius-control,6px)] border border-border bg-panel px-1.5 text-xs text-fg" value={day(value.to)} min={day(value.from) || undefined} onChange={(e) => onChange({ from: value.from ? day(value.from) : null, to: e.target.value || null })} />
    </span>
  )
}

/** A custom range starting point: the last 30 days, as dates. */
export function defaultCustomRange(now = new Date()): { from: string; to: string } {
  const to = now.toISOString().slice(0, 10)
  const from = new Date(now.getTime() - 29 * 86_400_000).toISOString().slice(0, 10)
  return { from, to }
}

/** One applied filter as a removable chip: "Team: Facilities ×". */
export function FilterChip({ label, value, onRemove, removeLabel }: { label: string; value: ReactNode; onRemove: () => void; removeLabel?: string }) {
  return (
    <span className="app-filter-chip" data-filter-chip={label}>
      <span className="truncate"><span className="text-fg-muted">{label}:</span> <span className="font-medium">{value}</span></span>
      <button type="button" onClick={onRemove} aria-label={removeLabel ?? `Remove ${label}`} className="app-filter-x"><X className="size-3" aria-hidden /></button>
    </span>
  )
}

/** The applied filters as chips plus "Clear all" (shown when two or more are applied). Renders nothing when `chips` is empty. */
export function ActiveFilters({ chips, onRemove, onClear, clearLabel = "Clear all" }: {
  chips: ReadonlyArray<{ id: string; label: string; value: ReactNode }>
  onRemove: (id: string) => void
  onClear?: () => void
  clearLabel?: string
}) {
  if (!chips.length) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5" aria-label="Applied filters" data-active-filters>
      {chips.map((c) => <FilterChip key={c.id} label={c.label} value={c.value} onRemove={() => onRemove(c.id)} />)}
      {onClear && chips.length > 1 && <button type="button" onClick={onClear} className="app-filter-clear" data-filters-clear>{clearLabel}</button>}
    </div>
  )
}

/** Tones a toggle chip takes when picked (the card badge tones). */
export const CHIP_TONES = ["neutral", "info", "success", "warning", "danger", "accent"] as const
export type ChipTone = (typeof CHIP_TONES)[number]

/**
 * A multi-select as toggle chips: one chip per option, picked chips take
 * their tone (badge colours; default accent) with a check. `value` is the
 * picked options; `onChange` gets them in option order.
 */
export function FilterChipGroup({ label, options, value, onChange, tones, labels, showLabel = true, single = false, allLabel }: {
  label: string
  options: readonly string[]
  value: readonly string[]
  onChange: (value: string[]) => void
  /** Option → tone for its picked state. */
  tones?: Readonly<Record<string, string>>
  /** Option value → its display label. */
  labels?: Readonly<Record<string, string>>
  /** Show the label before the chips (it is always the group's accessible name). */
  showLabel?: boolean
  /** One value at a time (picking a chip replaces the value). */
  single?: boolean
  /** A first chip that clears the value ("All", "Everything"). */
  allLabel?: string | null
}) {
  const picked = new Set(value)
  const toggle = (o: string) => {
    if (single) { onChange(picked.has(o) ? [] : [o]); return }
    const n = new Set(picked); if (n.has(o)) n.delete(o); else n.add(o); onChange(options.filter((x) => n.has(x)))
  }
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-1" role="group" aria-label={label} data-chip-filter>
      {showLabel && <span className="mr-0.5 text-ui text-fg-muted">{label}</span>}
      {allLabel && <button type="button" aria-pressed={!picked.size} onClick={() => onChange([])} className="app-filter-toggle" data-tone={!picked.size ? "accent" : undefined} data-chip-all>{!picked.size && <Check className="size-3" aria-hidden />}{allLabel}</button>}
      {options.map((o) => {
        const on = picked.has(o)
        const tone = (CHIP_TONES as readonly string[]).includes(tones?.[o] ?? "") ? tones![o] : "accent"
        return (
          <button key={o} type="button" aria-pressed={on} onClick={() => toggle(o)} className="app-filter-toggle" data-tone={on ? tone : undefined} data-chip-value={o}>
            {on && <Check className="size-3" aria-hidden />}{labels?.[o] ?? o.replace(/_/g, " ")}
          </button>
        )
      })}
    </div>
  )
}

/**
 * A segmented control for a one-value filter: "All" (clears it, when given)
 * then one segment per option; the picked segment is pressed.
 */
export function FilterSegmented({ label, options, value, onChange, labels, allLabel }: {
  label: string
  options: readonly string[]
  value: string
  onChange: (value: string | null) => void
  labels?: Readonly<Record<string, string>>
  allLabel?: string | null
}) {
  const items: Array<[string | null, string]> = [...(allLabel ? [[null, allLabel] as [null, string]] : []), ...options.map((o) => [o, labels?.[o] ?? o.replace(/_/g, " ")] as [string, string])]
  return (
    <div className="flex items-center gap-1.5" data-segmented-filter>
      <span className="text-ui text-fg-muted">{label}</span>
      <div role="radiogroup" aria-label={label} className="inline-flex rounded-[var(--app-radius-control,6px)] border border-border bg-subtle p-0.5">
        {items.map(([v, l]) => {
          const on = (v ?? "") === value
          return <button key={v ?? "__all"} type="button" role="radio" aria-checked={on} onClick={() => onChange(v)} className={cn("rounded-[calc(var(--app-radius-control,6px)-2px)] px-2.5 py-1 text-xs font-medium transition-colors", on ? "bg-panel text-fg shadow-sm" : "text-fg-muted hover:text-fg")} data-segment={v ?? ""}>{l}</button>
        })}
      </div>
    </div>
  )
}
