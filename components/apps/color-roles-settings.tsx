"use client"

import { useMemo, useState, type CSSProperties, type ReactNode } from "react"
import { AlertTriangle, Plus, RotateCcw, X } from "lucide-react"
import { Select } from "@/components/ui/select"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { listSavedWorkspaceThemes } from "@/app/actions/workspace-theme"
import { COLOR_RE, type AppNav } from "@/lib/apps/schema"
import { brandColorFor, DEFAULT_CHART, readableOnFill } from "@/lib/apps/brand"
import {
  COLOR_GROUPS, COLOR_PRESETS, COLOR_ROLE_KEYS, COLOR_ROLES, MAX_CHART_COLORS, appColorRoles, colorRolesFromTheme,
  type ColorRole, type ColorRoleValue, type ColorRoles, type ContrastWarning, type TextRoleValue,
} from "@/lib/apps/color-roles"
import { cn } from "@/lib/utils"

/**
 * App settings → Navigation → Colours: the app's colour roles
 * (lib/apps/color-roles.ts) grouped as Header, Navigation, Page, Buttons
 * and Data, each with a picker (a colour or a brand token), an optional
 * dark value and Reset; one-click presets (one built from the accent
 * alone), Load from a saved workspace theme, contrast warnings below 4.5:1
 * (3:1 for icons) and a live mini page that highlights where the hovered
 * role applies, in light or dark.
 */

type Mode = "light" | "dark"
type AnyValue = ColorRoleValue | TextRoleValue

const TOKEN_LABELS: Record<string, string> = { accent: "Accent", secondary: "Second colour", neutral: "Neutral", auto: "Auto (contrast)" }

/** The default look of each role in the preview (what the app draws when the role is left unset). */
function defaults(accent: string, mode: Mode) {
  const mark = brandColorFor(accent, mode)
  const dark = mode === "dark"
  return {
    header_text: dark ? "#f4f4f5" : "#0f172a", header_icon: accent, header_icon_fg: readableOnFill(accent),
    nav_bg: "transparent", nav_text: dark ? "#a1a1aa" : "#52525b", nav_active_bg: `color-mix(in oklab, ${mark} 14%, transparent)`, nav_active_text: dark ? "#f4f4f5" : "#18181b", nav_hover_bg: dark ? "#27272a" : "#f4f4f5",
    page_bg: dark ? "#111113" : "#f8f9fa", card_bg: dark ? "#18181b" : "#ffffff", card_border: dark ? "#2a2a2e" : "#e4e4e7",
    button_bg: accent, button_text: readableOnFill(accent), button_secondary: mark, link: mark, tab_active: mark, focus_ring: mark,
    kpi_icon: mark, kpi_icon_bg: `color-mix(in oklab, ${mark} 13%, transparent)`,
    status_success: dark ? "#4ade80" : "#16a34a", status_warning: dark ? "#fbbf24" : "#d97706", status_danger: dark ? "#fb7185" : "#e11d48", status_info: dark ? "#60a5fa" : "#2563eb", status_neutral: dark ? "#94a3b8" : "#64748b",
    table_header_bg: dark ? "#18181b" : "#ffffff", table_header_text: dark ? "#a1a1aa" : "#52525b", table_row_hover: dark ? "#27272a" : "#f4f4f5", table_row_selected: `color-mix(in oklab, ${mark} 12%, transparent)`,
  } as Record<ColorRole | "header_icon_fg", string>
}

function valueLight(v: AnyValue | undefined): string | null {
  if (v === undefined) return null
  return typeof v === "string" ? v : v.light
}

function RoleRow({ role, value, resolved, warnings, onChange, onHover }: {
  role: ColorRole; value: AnyValue | undefined; resolved: { light: string; dark: string } | undefined; warnings: ContrastWarning[]
  onChange: (v: AnyValue | undefined) => void; onHover: (role: ColorRole | null) => void
}) {
  const def = COLOR_ROLES[role]
  const text = def.kind === "text"
  const light = valueLight(value)
  const isToken = light !== null && !COLOR_RE.test(light)
  const dark = value && typeof value === "object" ? value.dark ?? null : null
  const tokenOptions = [{ value: "", label: light && !isToken ? "Custom" : "Default" }, ...(text ? [{ value: "auto", label: TOKEN_LABELS.auto }] : []), ...["accent", "secondary", "neutral"].map((t) => ({ value: t, label: TOKEN_LABELS[t] }))]
  const setLight = (l: string) => onChange(dark ? { light: l as never, dark: dark as never } : l as AnyValue)
  return (
    <div className="flex flex-wrap items-center gap-1.5 rounded-md px-1 py-1 hover:bg-subtle" onMouseEnter={() => onHover(role)} onMouseLeave={() => onHover(null)} onFocus={() => onHover(role)} onBlur={() => onHover(null)} data-color-role={role}>
      <span className="w-40 shrink-0 truncate text-xs text-fg" title={def.label}>{def.label}</span>
      <input type="color" aria-label={`${def.label} colour`} value={resolved?.light && COLOR_RE.test(resolved.light) ? resolved.light : "#888888"} onChange={(e) => setLight(e.target.value)} className="h-6 w-7 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5" />
      <Select size="sm" wrapperClassName="w-36" value={isToken ? light! : ""} onChange={(e) => { const t = e.target.value; if (!t) onChange(light && !isToken ? value : undefined); else setLight(t) }} options={tokenOptions} aria-label={`${def.label}: token`} />
      {light !== "auto" && light !== null && (
        <label className="inline-flex items-center gap-1 text-2xs text-fg-muted" title="The colour in dark mode (derived when left empty)">
          Dark
          <input type="color" aria-label={`${def.label} dark colour`} value={dark && COLOR_RE.test(dark) ? dark : resolved?.dark && COLOR_RE.test(resolved.dark) ? resolved.dark : "#444444"}
            onChange={(e) => onChange({ light: light as never, dark: e.target.value as never })} className={cn("h-6 w-7 cursor-pointer rounded border bg-transparent p-0.5", dark ? "border-border" : "border-dashed border-border opacity-70")} />
          {dark && <button type="button" onClick={() => onChange(light as AnyValue)} aria-label={`Derive the dark ${def.label.toLowerCase()} again`} className="rounded p-0.5 hover:bg-panel"><X className="size-3" aria-hidden /></button>}
        </label>
      )}
      {value !== undefined && <button type="button" onClick={() => onChange(undefined)} className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-fg-muted hover:bg-panel hover:text-fg" data-reset-role={role}><RotateCcw className="size-3" aria-hidden />Reset to default</button>}
      {warnings.length > 0 && (
        <p className="basis-full pl-40 text-2xs text-warning" role="status" data-contrast-warning={role}>
          <AlertTriangle className="mr-1 inline size-3" aria-hidden />
          {warnings.map((w) => `${w.ratio}:1 in ${w.mode} mode (needs ${w.required}:1)`).join("; ")}
        </p>
      )}
    </div>
  )
}

export function ColorRolesSettings({ accent, value, onChange }: { accent: string | null; value: AppNav; onChange: (patch: Partial<AppNav>) => void }) {
  const roles: ColorRoles = value.colors ?? {}
  const [hover, setHover] = useState<ColorRole | "chart" | null>(null)
  const [mode, setMode] = useState<Mode>("light")
  const [themes, setThemes] = useState<Array<{ id: string; name: string; theme: unknown }> | null>(null)
  const app = useMemo(() => ({ color: accent, nav: value as unknown as Record<string, unknown> }), [accent, value])
  const result = useMemo(() => appColorRoles(app), [app])
  const setRoles = (next: ColorRoles) => onChange({ colors: Object.keys(next).length ? next : undefined })
  const setRole = (role: ColorRole | "chart", v: unknown) => {
    const next: Record<string, unknown> = { ...roles }
    if (v === undefined || (Array.isArray(v) && !v.length)) delete next[role]
    else next[role] = v
    setRoles(next as ColorRoles)
  }
  const brand = { accent, secondary: value.secondary_color && COLOR_RE.test(value.secondary_color) ? value.secondary_color : null }
  const loadThemes = async () => {
    if (themes) return
    const r = await listSavedWorkspaceThemes()
    setThemes("themes" in r ? r.themes.map((t) => ({ id: t.id, name: t.name, theme: t.theme })) : [])
  }
  const chart = roles.chart ?? []
  return (
    <fieldset className="space-y-3" data-color-roles>
      <legend className="mb-1 text-ui font-medium text-fg">Colours</legend>
      <p className="text-2xs text-fg-muted">Choose where colours go. Anything left on Default follows the app colour and second colour, in light and dark mode. Text set to Auto is black or white, whichever reads.</p>
      <div className="flex flex-wrap items-center gap-1.5" aria-label="Colour presets">
        {COLOR_PRESETS.map((p) => (
          <button key={p.id} type="button" title={p.description} disabled={p.id === "from_accent" && !accent} onClick={() => setRoles(p.build(brand))}
            className="rounded-md border border-border px-2 py-1 text-xs text-fg hover:bg-subtle disabled:opacity-50" data-color-preset={p.id}>{p.label}</button>
        ))}
        <Select size="sm" wrapperClassName="w-48" value="" onFocus={() => void loadThemes()} onMouseDown={() => void loadThemes()} aria-label="Load colours from a saved workspace theme"
          onChange={(e) => { const t = themes?.find((x) => x.id === e.target.value); if (t) setRoles(colorRolesFromTheme((t.theme as { colors?: never })?.colors)) }}
          options={[{ value: "", label: themes === null ? "From a saved theme…" : themes.length ? "From a saved theme…" : "No saved themes" }, ...(themes ?? []).map((t) => ({ value: t.id, label: t.name }))]} data-color-from-theme />
        {Object.keys(roles).length > 0 && <button type="button" onClick={() => setRoles({})} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-fg-muted hover:bg-subtle" data-reset-colors><RotateCcw className="size-3" aria-hidden />Reset all</button>}
      </div>
      <div className="space-y-3">
        <div className="sticky top-0 z-[2] space-y-1.5 bg-panel pb-1">
          <SegmentedControl size="sm" aria-label="Preview mode" value={mode} onValueChange={setMode} options={[{ value: "light", text: "Light" }, { value: "dark", text: "Dark" }]} />
          <ColorPreview accent={accent ?? "#2563eb"} mode={mode} resolved={result.resolved} highlight={hover} />
          {result.warnings.length > 0 && <p className="text-2xs text-warning" role="status">{result.warnings.length} colour pair{result.warnings.length === 1 ? "" : "s"} below the recommended contrast.</p>}
        </div>
        <div className="space-y-3">
          {COLOR_GROUPS.map((g) => (
            <div key={g.id} data-color-group={g.id}>
              <p className="mb-0.5 text-2xs font-medium uppercase tracking-wide text-fg-subtle">{g.label}</p>
              {COLOR_ROLE_KEYS.filter((k) => COLOR_ROLES[k].group === g.id).map((k) => (
                <RoleRow key={k} role={k} value={roles[k] as AnyValue | undefined} resolved={result.resolved[k]} warnings={result.warnings.filter((w) => w.role === k)} onChange={(v) => setRole(k, v)} onHover={setHover} />
              ))}
              {g.id === "data" && (
                <div className="flex flex-wrap items-center gap-1.5 rounded-md px-1 py-1 hover:bg-subtle" onMouseEnter={() => setHover("chart")} onMouseLeave={() => setHover(null)} data-color-role="chart">
                  <span className="w-40 shrink-0 text-xs text-fg">Chart series</span>
                  {chart.map((c, i) => (
                    <span key={i} className="inline-flex items-center">
                      <input type="color" aria-label={`Chart series ${i + 1}`} value={result.resolved[`chart_${i + 1}`]?.light ?? "#888888"} onChange={(e) => setRole("chart", chart.map((x, j) => (j === i ? e.target.value : x)))} className="h-6 w-7 cursor-pointer rounded border border-border bg-transparent p-0.5" />
                      <button type="button" aria-label={`Remove series ${i + 1}`} onClick={() => setRole("chart", chart.filter((_, j) => j !== i))} className="rounded p-0.5 text-fg-muted hover:bg-panel"><X className="size-3" aria-hidden /></button>
                    </span>
                  ))}
                  {chart.length < MAX_CHART_COLORS && <button type="button" onClick={() => setRole("chart", [...chart, chart.length ? (DEFAULT_CHART.light[chart.length] ?? "#64748b") : accent ?? DEFAULT_CHART.light[0]])} className="inline-flex items-center gap-1 rounded border border-dashed border-border px-1.5 py-0.5 text-2xs text-fg-muted hover:bg-panel" data-add-chart-color><Plus className="size-3" aria-hidden />Add</button>}
                  {chart.length > 0 && <button type="button" onClick={() => setRole("chart", undefined)} className="ml-auto inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-2xs text-fg-muted hover:bg-panel"><RotateCcw className="size-3" aria-hidden />Reset to default</button>}
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </fieldset>
  )
}

const HL: CSSProperties = { outline: "2px dashed #f59e0b", outlineOffset: 2, borderRadius: 4 }
function Area({ hl, children, style, className }: { hl: CSSProperties; children?: ReactNode; style?: CSSProperties; className?: string }) {
  return <div className={className} style={{ ...style, ...hl }}>{children}</div>
}

/** A small app page drawn with the resolved roles (defaults where unset); the hovered role's area is outlined. */
export function ColorPreview({ accent, mode, resolved, highlight }: { accent: string; mode: Mode; resolved: ReturnType<typeof appColorRoles>["resolved"]; highlight: ColorRole | "chart" | null }) {
  const d = defaults(accent, mode)
  const c = (role: ColorRole) => resolved[role]?.[mode] ?? d[role]
  const hl = (...roles: Array<ColorRole | "chart">): CSSProperties => (highlight && roles.includes(highlight) ? HL : {})
  const iconFg = resolved.header_icon ? readableOnFill(resolved.header_icon[mode]) : d.header_icon_fg
  const series = Array.from({ length: 5 }, (_, i) => resolved[`chart_${i + 1}`]?.[mode] ?? (i === 0 ? brandColorFor(accent, mode) : DEFAULT_CHART[mode][i]))
  return (
    <div className="overflow-hidden rounded-lg border border-border text-[9px] leading-tight" style={{ background: c("page_bg") }} aria-label="Colour preview" data-color-preview={mode}>
      <Area hl={hl(...(["header_text", "header_icon"] as Array<ColorRole | "chart">))} className="flex items-center gap-1.5 px-2 py-1.5">
        <span className="inline-flex size-4 items-center justify-center rounded" style={{ background: c("header_icon"), color: iconFg, ...hl("header_icon") }}>★</span>
        <span className="font-semibold" style={{ color: c("header_text"), fontSize: 11, ...hl("header_text") }}>App name</span>
      </Area>
      <div className="flex">
        <Area hl={hl(...(["nav_bg", "nav_text", "nav_active_bg", "nav_active_text", "nav_hover_bg"] as Array<ColorRole | "chart">))} className="w-16 shrink-0 space-y-0.5 p-1" style={{ background: c("nav_bg") }}>
          <div className="rounded px-1 py-0.5" style={{ background: c("nav_active_bg"), color: c("nav_active_text"), ...hl("nav_active_bg", "nav_active_text") }}>Home</div>
          <div className="rounded px-1 py-0.5" style={{ background: c("nav_hover_bg"), color: c("nav_text"), ...hl("nav_hover_bg") }}>Hover</div>
          <div className="px-1 py-0.5" style={{ color: c("nav_text"), ...hl("nav_text") }}>Reports</div>
        </Area>
        <div className="min-w-0 flex-1 space-y-1 p-1.5" style={hl("page_bg")}>
          <Area hl={hl(...(["tab_active"] as Array<ColorRole | "chart">))} className="flex gap-2 border-b" style={{ borderColor: c("card_border") }}>
            <span className="pb-0.5" style={{ boxShadow: `inset 0 -2px 0 ${c("tab_active")}`, color: d.header_text }}>Overview</span><span style={{ color: d.nav_text }}>Details</span>
          </Area>
          <div className="grid grid-cols-2 gap-1">
            <Area hl={hl(...(["card_bg", "card_border", "kpi_icon", "kpi_icon_bg"] as Array<ColorRole | "chart">))} className="rounded border p-1" style={{ background: c("card_bg"), borderColor: c("card_border") }}>
              <span className="inline-flex size-3.5 items-center justify-center rounded" style={{ background: c("kpi_icon_bg"), color: c("kpi_icon"), ...hl("kpi_icon", "kpi_icon_bg") }}>●</span>
              <div className="font-semibold" style={{ color: d.header_text, fontSize: 11 }}>128</div>
            </Area>
            <Area hl={hl(...(["card_bg", "card_border", "chart"] as Array<ColorRole | "chart">))} className="flex items-end gap-0.5 rounded border p-1" style={{ background: c("card_bg"), borderColor: c("card_border") }}>
              {series.map((s, i) => <span key={i} className="w-1.5 rounded-sm" style={{ background: s, height: [16, 11, 14, 8, 12][i] }} />)}
            </Area>
          </div>
          <Area hl={hl(...(["card_bg", "table_header_bg", "table_header_text", "table_row_hover", "table_row_selected"] as Array<ColorRole | "chart">))} className="overflow-hidden rounded border" style={{ background: c("card_bg"), borderColor: c("card_border") }}>
            <div className="px-1 py-0.5 font-medium" style={{ background: c("table_header_bg"), color: c("table_header_text"), ...hl("table_header_bg", "table_header_text") }}>Name · Status</div>
            <div className="flex items-center justify-between px-1 py-0.5" style={{ color: d.header_text, background: c("table_row_hover"), ...hl("table_row_hover") }}>
              Row (hover) <span className="rounded-full px-1" style={{ background: `color-mix(in oklab, ${c("status_success")} 16%, transparent)`, color: c("status_success"), ...hl("status_success") }}>Done</span>
            </div>
            <div className="flex items-center justify-between px-1 py-0.5" style={{ color: d.header_text, background: c("table_row_selected"), ...hl("table_row_selected") }}>
              Selected <span className="flex gap-0.5">{(["status_warning", "status_danger", "status_info", "status_neutral"] as const).map((s) => <span key={s} className="size-1.5 rounded-full" style={{ background: c(s), ...hl(s) }} />)}</span>
            </div>
          </Area>
          <div className="flex items-center gap-1">
            <span className="rounded px-1.5 py-0.5 font-medium" style={{ background: c("button_bg"), color: c("button_text"), ...hl("button_bg", "button_text") }}>Primary</span>
            <span className="rounded border px-1.5 py-0.5" style={{ borderColor: c("button_secondary"), color: c("button_secondary"), ...hl("button_secondary") }}>Outline</span>
            <span className="underline" style={{ color: c("link"), ...hl("link") }}>Link</span>
            <span className="rounded px-1" style={{ outline: `2px solid ${c("focus_ring")}`, color: d.header_text, ...hl("focus_ring") }}>Focus</span>
          </div>
        </div>
      </div>
    </div>
  )
}
