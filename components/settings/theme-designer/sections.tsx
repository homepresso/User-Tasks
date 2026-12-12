"use client"

import { useMemo, useRef, useState } from "react"
import { Plus, Trash2, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { InlineNotice } from "@/components/ui/inline-notice"
import { SearchInput } from "@/components/ui/input"
import { cn } from "@/lib/utils"
import { LogoUpload } from "@/components/settings/logo-upload"
import { uploadWorkspaceThemeFont } from "@/app/actions/workspace-theme"
import { paletteContrastChecks, checkThemeContrast, type ContrastCheck } from "@/lib/theme/contrast"
import { SYSTEM_FONT_STACKS, findThemeFont, type FontSlot } from "@/lib/theme/fonts"
import { FontPicker as CatalogFontPicker } from "@/components/fonts/font-picker"
import { CANVAS_FADE_DEFAULT, CANVAS_GLOW_DEFAULTS, CANVAS_TEXTURE_DEFAULT, SIDEBAR_FADE_DEFAULT, SIDEBAR_GLOW_DEFAULTS, SIDEBAR_TEXTURE_DEFAULT, THEME_TEMPLATES, WORKSPACE_SHADOW_PRESETS, presetToWorkspaceTheme } from "@/lib/theme/presets"
import { isValidShadow, type CanvasGlowValue, type FontRef, type ThemeMode, type ThemePalette, type WorkspaceTheme } from "@/lib/theme/schema"
import { fontFamilyValue } from "@/lib/theme/to-css"
import { legiblePalette } from "@/lib/theme/legibility"
import type { ThemePath } from "@/lib/theme/designer-state"
import { ColorField, ContrastBadge, DesignerSection, FieldGroup, RangeField, SegmentedField, SelectField, TextField, ToggleField } from "./controls"

/*
 * The designer's left-hand sections. Each edits the draft through `set(path,
 * value)` (one undoable step per field gesture); `mode` is the palette being
 * edited (and previewed).
 */

export type SetThemeField = (path: ThemePath, value: unknown) => void

interface SectionProps {
  theme: WorkspaceTheme
  set: SetThemeField
  mode: ThemeMode
}

// ── Start from template ─────────────────────────────────────────────────────

export function TemplateSection({ theme, mode, onApply }: { theme: WorkspaceTheme; mode: ThemeMode; onApply: (id: string) => void }) {
  const [query, setQuery] = useState("")
  const templates = useMemo(() => THEME_TEMPLATES.map((t) => ({ ...t, theme: presetToWorkspaceTheme(t.id)! })), [])
  const q = query.trim().toLowerCase()
  const shown = q ? templates.filter((t) => `${t.name} ${t.description} ${t.category}`.toLowerCase().includes(q)) : templates
  return (
    <DesignerSection title="Start from template" description={`${THEME_TEMPLATES.length} built-in themes; your logos are kept`} defaultOpen>
      <SearchInput size="sm" value={query} onValueChange={setQuery} placeholder="Search templates…" aria-label="Search templates" />
      <ul className="grid max-h-80 grid-cols-2 gap-2 overflow-y-auto p-1 sm:grid-cols-3" aria-label="Theme templates">
        {shown.map((t) => {
          const p = t.theme.colors[mode]
          const current = theme.meta.basePreset === t.id
          return (
            <li key={t.id}>
              <button
                type="button"
                onClick={() => onApply(t.id)}
                aria-pressed={current}
                aria-describedby={`tpl-${t.id}-desc`}
                data-variant="interactive"
                // The interactive Card look (hover border-strong + elev-1); selected = 2px primary outline.
                className={cn(
                  "w-full rounded-lg border border-border bg-panel p-1.5 text-left",
                  "transition-[border-color,box-shadow] duration-[var(--ds-dur-fast)] ease-[var(--ds-ease-standard)] hover:border-border-strong hover:shadow-elev-1",
                  current && "border-transparent outline outline-2 outline-offset-0 outline-primary",
                )}
              >
                <span aria-hidden className="flex h-12 overflow-hidden rounded border" style={{ borderColor: p.surfaceBorder }}>
                  <span className="w-4" style={{ backgroundColor: p.sidebar }} />
                  <span className="flex flex-1 flex-col" style={{ backgroundColor: p.surface }}>
                    <span className="h-2.5" style={{ backgroundColor: p.topbar, borderBottom: `1px solid ${p.surfaceBorder}` }} />
                    <span className="m-1 flex-1 rounded-sm p-1" style={{ backgroundColor: p.cardBg }}>
                      <span className="block h-1.5 w-2/3 rounded-sm" style={{ backgroundColor: p.cardText, opacity: 0.6 }} />
                      <span className="mt-1 block h-1.5 w-1/3 rounded-sm" style={{ backgroundColor: p.primary }} />
                    </span>
                  </span>
                </span>
                <span className="mt-1.5 block truncate text-xs font-medium text-fg">{t.name}</span>
                <span className="block truncate text-2xs text-fg-muted">{t.category}</span>
                <span id={`tpl-${t.id}-desc`} className="sr-only">{t.description}</span>
              </button>
            </li>
          )
        })}
        {shown.length === 0 && <li className="col-span-full py-4 text-center text-xs text-fg-muted">No template matches “{query}”.</li>}
      </ul>
    </DesignerSection>
  )
}

// ── Colours ─────────────────────────────────────────────────────────────────

type PaletteKey = Exclude<keyof ThemePalette, "status" | "chart">

const COLOR_GROUPS: Array<{ title: string; fields: Array<{ key: PaletteKey; label: string; optional?: boolean }> }> = [
  { title: "Brand", fields: [
    { key: "primary", label: "Primary" }, { key: "primaryHover", label: "Primary hover" }, { key: "primaryLight", label: "Primary tint" },
    { key: "onPrimary", label: "Text on primary", optional: true }, { key: "accent", label: "Accent" }, { key: "accentLight", label: "Accent tint" },
  ] },
  { title: "Navigation", fields: [
    { key: "sidebar", label: "Sidebar" }, { key: "sidebarText", label: "Sidebar text" }, { key: "sidebarActive", label: "Sidebar active" },
    { key: "sidebarBorder", label: "Sidebar border" }, { key: "sidebarAccent", label: "Sidebar accent", optional: true },
    { key: "topbar", label: "Top bar" }, { key: "topbarText", label: "Top bar text" },
  ] },
  { title: "Surfaces & text", fields: [
    { key: "surface", label: "Page background" }, { key: "surfaceBorder", label: "Borders" }, { key: "cardBg", label: "Cards" },
    { key: "cardText", label: "Text" }, { key: "mutedText", label: "Muted text" }, { key: "inputBg", label: "Input background", optional: true },
    { key: "inputBorder", label: "Input border", optional: true }, { key: "focusRing", label: "Focus ring", optional: true }, { key: "overlay", label: "Dialog backdrop" },
  ] },
  { title: "Feedback", fields: [
    { key: "success", label: "Success" }, { key: "warning", label: "Warning" }, { key: "danger", label: "Danger" }, { key: "info", label: "Info" },
  ] },
  { title: "Table rows", fields: [
    { key: "rowHighlight", label: "Highlighted row" }, { key: "rowHighlightStrong", label: "Critical row" },
  ] },
]

const STATUS_FIELDS: Array<{ key: keyof ThemePalette["status"]; label: string }> = [
  { key: "todo", label: "To do" }, { key: "todoBg", label: "To do tint" },
  { key: "progress", label: "In progress" }, { key: "progressBg", label: "In progress tint" },
  { key: "blocked", label: "Blocked" }, { key: "blockedBg", label: "Blocked tint" },
  { key: "done", label: "Done" }, { key: "doneBg", label: "Done tint" },
  { key: "info", label: "Info" }, { key: "infoBg", label: "Info tint" },
  { key: "warningBg", label: "Warning tint" }, { key: "dangerBg", label: "Danger tint" }, { key: "successBg", label: "Success tint" },
]

/** Contrast pair (lib/theme/contrast.ts) → the field its badge sits on: the foreground's field. */
function pairField(pair: string): string {
  const fg = pair.split("/")[0]
  if (fg === "primaryText" || fg === "onPrimary") return "primary"
  if (fg === "accentText") return "accent"
  return fg
}

/** Worst check per field (lowest share of its target), so each field shows one badge. */
function worstByField(checks: ContrastCheck[]): Map<string, ContrastCheck[]> {
  const map = new Map<string, ContrastCheck[]>()
  const score = (c: ContrastCheck) => (c.ratio ?? Infinity) / c.required
  for (const check of checks) {
    const field = pairField(check.pair)
    const prev = map.get(field)?.[0]
    if (!prev || score(check) < score(prev)) map.set(field, [check])
  }
  return map
}

export function ColorsSection({ theme, set, mode, onModeChange }: SectionProps & { onModeChange: (mode: ThemeMode) => void }) {
  const palette = theme.colors[mode]
  const checks = useMemo(() => paletteContrastChecks(palette, theme.chrome), [palette, theme.chrome])
  const byField = useMemo(() => worstByField(checks), [checks])
  const lowCount = checks.filter((c) => !c.ok && c.level !== "block").length
  const blocking = checks.filter((c) => !c.ok && c.level === "block")
  const unused = theme.meta.mode !== "auto" && theme.meta.mode !== mode
  const path = (...rest: Array<string | number>) => ["colors", mode, ...rest]

  return (
    <DesignerSection title="Colours" description="Light and dark palettes with WCAG contrast checks">
      <SegmentedField label="Editing palette" value={mode} options={[{ value: "light", label: "Light" }, { value: "dark", label: "Dark" }]} onChange={onModeChange} />
      {unused && (
        <p className="text-xs text-fg-muted">
          The theme is always {theme.meta.mode}, so members never see this palette. Change “Appearance” to “Follow device” to use it.
        </p>
      )}
      {blocking.length > 0 && (
        <div role="alert">
          <InlineNotice tone="danger" message={`${blocking.map((c) => `${c.pair.replace("/", " on ")} is ${c.ratio}:1`).join("; ")} — below 3:1, so the theme can’t be saved until it is fixed.`} />
        </div>
      )}
      {lowCount > 0 && (
        <InlineNotice tone="warning" message={`${lowCount} text ${lowCount === 1 ? "pair is" : "pairs are"} below the WCAG target (4.5:1 for text, 3:1 for large text, sidebar highlights and charts) — hover a badge for details. Members see those colours nudged to the nearest readable shade.`} />
      )}
      {(blocking.length > 0 || lowCount > 0) && (
        <Button
          type="button" variant="secondary" size="sm"
          onClick={() => set(["colors"], { light: legiblePalette(theme.colors.light, theme.chrome), dark: legiblePalette(theme.colors.dark, theme.chrome) })}
        >
          Fix contrast in both palettes
        </Button>
      )}
      {COLOR_GROUPS.map((group) => (
        <FieldGroup key={group.title} title={group.title}>
          {group.fields.map((f) => (
            <ColorField
              key={f.key}
              label={f.label}
              optional={f.optional}
              value={palette[f.key] as string | undefined}
              onChange={(v) => set(path(f.key), v)}
              checks={byField.get(f.key) ?? []}
            />
          ))}
        </FieldGroup>
      ))}
      <FieldGroup title="Status pills">
        {STATUS_FIELDS.map((f) => (
          <ColorField key={f.key} label={f.label} value={palette.status[f.key]} onChange={(v) => v && set(path("status", f.key), v)} checks={byField.get(`status.${f.key}`) ?? []} />
        ))}
      </FieldGroup>
      <FieldGroup title={`Chart series (${palette.chart.length} of 6–10)`}>
        {palette.chart.map((color, i) => (
          <div key={i} className="flex items-center gap-1">
            <div className="flex-1"><ColorField label={`Series ${i + 1}`} value={color} onChange={(v) => v && set(path("chart", i), v)} checks={byField.get(`chart${i + 1}`) ?? []} /></div>
            <IconButton
              size="sm"
              label={`Remove series ${i + 1}`}
              icon={<Trash2 />}
              disabled={palette.chart.length <= 6}
              onClick={() => set(path("chart"), palette.chart.filter((_, j) => j !== i))}
            />
          </div>
        ))}
        <Button type="button" variant="secondary" size="sm" leadingIcon={<Plus />} disabled={palette.chart.length >= 10} onClick={() => set(path("chart"), [...palette.chart, palette.chart[palette.chart.length % 6]])}>
          Add series
        </Button>
      </FieldGroup>
    </DesignerSection>
  )
}

// ── Typography ──────────────────────────────────────────────────────────────

const WEIGHTS = [100, 200, 300, 400, 500, 600, 700, 800, 900].map((w) => ({ value: w, label: String(w) }))
const LETTER_SPACING = ["-0.03em", "-0.02em", "-0.01em", "normal", "0.01em", "0.02em", "0.05em"].map((v) => ({ value: v, label: v }))
const SLOT_LABEL: Record<FontSlot, string> = { sans: "Body & UI", display: "Display (headings)", mono: "Monospace (code, ids)" }
const SLOT_CATEGORY: Record<FontSlot, "sans" | "serif" | "mono"> = { sans: "sans", display: "serif", mono: "mono" }
const SPECIMEN = "Approve invoice INV-2041 · The quick brown fox jumps over the lazy dog 0123456789"

function FontPicker({ slot, font, onChange }: { slot: FontSlot; font: FontRef; onChange: (font: FontRef) => void }) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // System stacks (and the uploaded font) first; then every Google family, the slot's natural category preselected.
  const options = [
    ...Object.keys(SYSTEM_FONT_STACKS).map((family) => ({ value: `system:${family}`, label: `${family} (system font)`, stack: SYSTEM_FONT_STACKS[family] })),
    ...(font.source === "upload" ? [{ value: `upload:${font.family}`, label: `${font.family} (uploaded)`, stack: fontFamilyValue(font, slot) }] : []),
  ]
  const current = `${font.source}:${font.family}`

  async function upload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ""
    if (!file) return
    setBusy(true); setError(null)
    const form = new FormData()
    form.set("file", file)
    const result = await uploadWorkspaceThemeFont(form)
    setBusy(false)
    if ("error" in result) { setError(result.error); return }
    onChange(result.font)
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-3">
        <label className="w-36 shrink-0 text-ui text-fg" htmlFor={`theme-font-${slot}`}>{SLOT_LABEL[slot]}</label>
        <CatalogFontPicker
          id={`theme-font-${slot}`}
          size="sm"
          className="min-w-0 flex-1"
          aria-label={SLOT_LABEL[slot]}
          value={current}
          options={options}
          preferredCategory={SLOT_CATEGORY[slot]}
          onChange={(value) => {
            if (!value) return
            const [source, ...rest] = value.split(":")
            const family = rest.join(":")
            const google = source === "google" ? findThemeFont(family) : undefined
            if (google) onChange({ source: "google", family: google.family })
            else if (source === "system" && SYSTEM_FONT_STACKS[family]) onChange({ source: "system", family })
          }}
        />
      </div>
      <p className="truncate rounded-md bg-subtle px-3 py-2 text-sm text-fg" style={{ fontFamily: fontFamilyValue(font, slot) }} aria-label={`${SLOT_LABEL[slot]} specimen`}>
        {SPECIMEN}
      </p>
      <div className="flex items-center gap-2">
        <input ref={fileRef} type="file" accept=".woff2,font/woff2" className="hidden" onChange={upload} aria-label={`Upload a woff2 font for ${SLOT_LABEL[slot]}`} />
        <Button type="button" variant="ghost" size="sm" leadingIcon={<Upload />} onClick={() => fileRef.current?.click()} loading={busy}>
          {busy ? "Uploading…" : "Upload woff2"}
        </Button>
        <span className="text-xs text-fg-muted">Max 1 MB</span>
      </div>
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  )
}

export function TypographySection({ theme, set }: SectionProps) {
  const t = theme.typography
  return (
    <DesignerSection title="Typography" description="Fonts, weights and sizes">
      {(["sans", "display", "mono"] as const).map((slot) => (
        <FontPicker key={slot} slot={slot} font={t[slot]} onChange={(font) => set(["typography", slot], font)} />
      ))}
      <FieldGroup title="Weights">
        <SelectField label="Regular" value={t.weights.normal} options={WEIGHTS} onChange={(v) => set(["typography", "weights", "normal"], v)} />
        <SelectField label="Medium" value={t.weights.medium} options={WEIGHTS} onChange={(v) => set(["typography", "weights", "medium"], v)} />
        <SelectField label="Semibold" value={t.weights.semibold} options={WEIGHTS} onChange={(v) => set(["typography", "weights", "semibold"], v)} />
        <SelectField label="Bold" value={t.weights.bold} options={WEIGHTS} onChange={(v) => set(["typography", "weights", "bold"], v)} />
        <SelectField
          label="Page titles"
          value={t.weights.heading ?? 0}
          options={[{ value: 0, label: "Default (semibold)" }, ...WEIGHTS]}
          onChange={(v) => set(["typography", "weights", "heading"], v === 0 ? undefined : v)}
        />
      </FieldGroup>
      <FieldGroup title="Size & headings">
        <RangeField label="Base size" value={t.baseSize} min={12} max={20} step={0.5} onChange={(v) => set(["typography", "baseSize"], v)} />
        <SegmentedField label="Heading font" value={t.headingFont} options={[{ value: "sans", label: "Body font" }, { value: "display", label: "Display font" }]} onChange={(v) => set(["typography", "headingFont"], v)} />
        <SelectField label="Heading letter spacing" value={t.headingLetterSpacing} options={LETTER_SPACING.some((o) => o.value === t.headingLetterSpacing) ? LETTER_SPACING : [...LETTER_SPACING, { value: t.headingLetterSpacing, label: t.headingLetterSpacing }]} onChange={(v) => set(["typography", "headingLetterSpacing"], v)} />
        <ToggleField label="Uppercase form labels" checked={t.uppercaseLabels} onChange={(v) => set(["typography", "uppercaseLabels"], v)} />
      </FieldGroup>
    </DesignerSection>
  )
}

// ── Shape & elevation ───────────────────────────────────────────────────────

// Shared with the Agent's theme reference (lib/theme/reference.ts).
const SHADOW_PRESETS = WORKSPACE_SHADOW_PRESETS

const RADII: Array<{ key: keyof WorkspaceTheme["shape"]; label: string; pill?: boolean }> = [
  { key: "cardRadius", label: "Cards" }, { key: "buttonRadius", label: "Buttons", pill: true }, { key: "inputRadius", label: "Inputs" },
  { key: "badgeRadius", label: "Badges", pill: true }, { key: "dialogRadius", label: "Dialogs" },
]

export function ShapeSection({ theme, set }: SectionProps) {
  const active = SHADOW_PRESETS.find((p) => (Object.keys(p.value) as Array<keyof WorkspaceTheme["shadows"]>).every((k) => p.value[k] === theme.shadows[k]))
  return (
    <DesignerSection title="Shape & elevation" description="Corner radii and shadows">
      <FieldGroup title="Corner radius">
        {RADII.map((r) => {
          const value = theme.shape[r.key]
          const pill = value >= 9999
          return (
            <div key={r.key} className="space-y-1">
              <RangeField label={r.label} value={pill ? 32 : Math.min(value, 32)} min={0} max={32} format={(v) => (pill ? "pill" : `${v}px`)} onChange={(v) => set(["shape", r.key], v)} />
              {r.pill && <div className="pl-[9.75rem]"><ToggleField label="Fully rounded (pill)" checked={pill} onChange={(on) => set(["shape", r.key], on ? 9999 : 8)} /></div>}
            </div>
          )
        })}
      </FieldGroup>
      <FieldGroup title="Shadows">
        <div className="grid grid-cols-4 gap-2" role="radiogroup" aria-label="Shadow style">
          {SHADOW_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={active?.id === p.id}
              onClick={() => set(["shadows"], p.value)}
              className={cn(
                "flex flex-col items-center gap-2 rounded-lg border border-border bg-panel p-2 text-xs font-medium text-fg transition-[border-color,box-shadow] duration-[var(--ds-dur-fast)] hover:border-border-strong",
                active?.id === p.id && "border-transparent outline outline-2 outline-primary",
              )}
            >
              <span aria-hidden className="h-8 w-10 rounded-md border border-border bg-panel" style={{ boxShadow: p.value.lg }} />
              {p.label}
            </button>
          ))}
        </div>
        {(["sm", "md", "lg", "xl", "card"] as const).map((k) => (
          <TextField
            key={k}
            label={k === "card" ? "Card shadow" : `Shadow ${k}`}
            value={theme.shadows[k]}
            validate={(v) => (isValidShadow(v) ? null : "Use `none` or lengths plus one colour per layer, e.g. 0 2px 8px rgba(0,0,0,0.1)")}
            onChange={(v) => set(["shadows", k], v.trim())}
          />
        ))}
      </FieldGroup>
    </DesignerSection>
  )
}

// ── Density & layout ────────────────────────────────────────────────────────

const DENSITY_HINT: Record<WorkspaceTheme["layout"]["density"], string> = {
  compact: "32px table rows, 28px controls",
  comfortable: "40px table rows, 32px controls",
  spacious: "48px table rows, 36px controls",
}

/** Density: table row and control heights across the app (the preview follows it). */
export function DensityField({ theme, set }: Pick<SectionProps, "theme" | "set">) {
  return (
    <div className="space-y-1">
      <SegmentedField
        label="Density"
        value={theme.layout.density}
        options={[{ value: "compact", label: "Compact" }, { value: "comfortable", label: "Comfortable" }, { value: "spacious", label: "Spacious" }]}
        onChange={(v) => set(["layout", "density"], v)}
      />
      <p className="text-xs text-fg-muted sm:pl-[9.75rem]">{DENSITY_HINT[theme.layout.density]}</p>
    </div>
  )
}

export function LayoutSection({ theme, set }: SectionProps) {
  return (
    <DesignerSection title="Density & layout" description="Row and control heights, sidebar width and top bar height">
      <DensityField theme={theme} set={set} />
      <RangeField label="Sidebar width" value={theme.layout.sidebarWidth} min={200} max={360} step={4} onChange={(v) => set(["layout", "sidebarWidth"], v)} />
      <RangeField label="Top bar height" value={theme.layout.topbarHeight} min={48} max={72} onChange={(v) => set(["layout", "topbarHeight"], v)} />
    </DesignerSection>
  )
}

// ── Sidebar & top bar ───────────────────────────────────────────────────────

type Surface = "sidebar" | "topbar"

function BackgroundEditor({ surface, theme, set }: { surface: Surface } & SectionProps) {
  const chrome = theme.chrome[surface]
  const base = theme.colors.light[surface]
  const gradient = chrome.gradient ?? { angle: 180, stops: [{ color: base, at: 0 }, { color: base, at: 100 }] }
  const texture = chrome.texture ?? { pattern: "dots" as const, color: "rgba(255,255,255,0.06)", size: 24 }
  const root = ["chrome", surface]
  return (
    <div className="space-y-2">
      <SegmentedField
        label="Background"
        value={chrome.style}
        options={[{ value: "solid", label: "Solid" }, { value: "gradient", label: "Gradient" }, { value: "texture", label: "Texture" }]}
        onChange={(style) => set(root, {
          ...chrome,
          style,
          ...(style === "gradient" && !chrome.gradient ? { gradient } : {}),
          ...(style === "texture" && !chrome.texture ? { texture } : {}),
        })}
      />
      {chrome.style === "solid" && <p className="text-xs text-fg-muted">Uses the {surface === "sidebar" ? "Sidebar" : "Top bar"} colour of each palette.</p>}
      {(chrome.style === "gradient" || (chrome.style === "texture" && chrome.gradient)) && (
        <>
          <RangeField label="Gradient angle" value={gradient.angle} min={0} max={360} unit="°" onChange={(v) => set([...root, "gradient", "angle"], v)} />
          {gradient.stops.map((stop, i) => (
            <div key={i} className="space-y-1 rounded-md bg-subtle p-2">
              <ColorField label={`Stop ${i + 1}`} value={stop.color} onChange={(v) => v && set([...root, "gradient", "stops", i, "color"], v)} />
              <RangeField label="Position" value={stop.at} min={0} max={100} unit="%" onChange={(v) => set([...root, "gradient", "stops", i, "at"], v)} />
            </div>
          ))}
          <div className="flex gap-2">
            <Button type="button" variant="secondary" size="sm" disabled={gradient.stops.length >= 3} onClick={() => set([...root, "gradient", "stops"], [...gradient.stops.slice(0, 1), { color: gradient.stops[0].color, at: 50 }, ...gradient.stops.slice(1)])}>Add stop</Button>
            <Button type="button" variant="ghost" size="sm" disabled={gradient.stops.length <= 2} onClick={() => set([...root, "gradient", "stops"], [gradient.stops[0], gradient.stops[gradient.stops.length - 1]])}>Remove middle stop</Button>
          </div>
        </>
      )}
      {chrome.style === "texture" && (
        <>
          <TextureFields texture={texture} path={[...root, "texture"]} set={set} />
          <ToggleField label="Pattern over a gradient" checked={Boolean(chrome.gradient)} onChange={(on) => set([...root, "gradient"], on ? gradient : undefined)} />
        </>
      )}
    </div>
  )
}

type Texture = NonNullable<WorkspaceTheme["chrome"]["sidebar"]["texture"]>
type CanvasGlow = CanvasGlowValue

const pct = (v: number) => `${Math.round(v * 100)}%`

/** Pattern, colour, spacing and strength of a dots / grid texture (sidebar, top bar, page). */
function TextureFields({ texture, path, set, choosePattern = true }: { texture: Texture; path: ThemePath; set: SetThemeField; choosePattern?: boolean }) {
  const noun = texture.pattern === "dots" ? "Dot" : "Line"
  return (
    <>
      {choosePattern && <SegmentedField label="Pattern" value={texture.pattern} options={[{ value: "dots", label: "Dots" }, { value: "grid", label: "Grid" }, { value: "diagonal", label: "Diagonal" }]}
        onChange={(v) => set([...path, "pattern"], v)} />}
      <ColorField label={`${noun} colour`} value={texture.color} onChange={(v) => v && set([...path, "color"], v)} />
      <RangeField label={`${noun} spacing`} value={texture.size} min={8} max={96} onChange={(v) => set([...path, "size"], v)} />
      <RangeField label="Strength" value={texture.opacity ?? 1} min={0.02} max={1} step={0.01} format={pct}
        onChange={(v) => set([...path, "opacity"], v >= 1 ? undefined : v)} />
    </>
  )
}

/**
 * Page background (chrome.canvas): a dots or grid texture, optionally faded
 * out below the page header, and up to three soft glows near the top. All of
 * it is one static background that scrolls with the page; the text colours
 * are checked on the glows and grid lines (issues listed here).
 */
interface SplashConfig {
  /** Where the texture / glows live in the theme. */
  root: ThemePath
  splash: { texture?: WorkspaceTheme["chrome"]["canvas"]["texture"]; glows?: CanvasGlow[] }
  /** The whole splash is unset (rather than an empty object) when its last part is removed. */
  clearRoot?: boolean
  maxGlows: number
  textureDefault: NonNullable<WorkspaceTheme["chrome"]["canvas"]["texture"]>
  /** A new dots pattern. */
  dotsDefault: NonNullable<WorkspaceTheme["chrome"]["canvas"]["texture"]>
  glowDefaults: CanvasGlow[]
  fadeDefault: { width: number; height: number }
  fadeLabel: string
  fadeDescription: string
  glowsNote: string
  /** Contrast issues shown under the fields (pair labels containing this). */
  issuesMatch: string
  issuesLabel: string
  where: string
  data: string
}

/**
 * A pattern background (page or sidebar): a dots / grid / diagonal texture,
 * optionally faded out from the top, and soft glows. The text colours are
 * checked on the glows and pattern lines (issues listed here).
 */
function SplashFields({ theme, set, cfg }: Pick<SectionProps, "theme" | "set"> & { cfg: SplashConfig }) {
  const { root, splash } = cfg
  const texture = splash.texture
  const glows = splash.glows ?? []
  const issues = useMemo(() => checkThemeContrast(theme).filter((i) => i.pair.includes(cfg.issuesMatch)), [theme, cfg.issuesMatch])
  // Sets one part; a splash object left with nothing in it is removed (sidebar), so the theme stays as it was.
  const setPart = (key: "texture" | "glows", value: unknown) => {
    if (!cfg.clearRoot) return set([...root, key], value)
    const next: Record<string, unknown> = { ...splash, [key]: value }
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k]
    set(root, Object.keys(next).length ? next : undefined)
  }
  const setGlows = (next: CanvasGlow[]) => setPart("glows", next.length ? next : undefined)
  return (
    <div className="space-y-2" data-splash-fields={cfg.data}>
      <SegmentedField
        label="Pattern"
        value={texture ? texture.pattern : "off"}
        options={[{ value: "off", label: "Off" }, { value: "dots", label: "Dots" }, { value: "grid", label: "Grid" }, { value: "diagonal", label: "Diagonal" }]}
        onChange={(v) => setPart("texture", v === "off" ? undefined
          : texture ? { ...texture, pattern: v }
          : v === "dots" ? { ...cfg.dotsDefault }
          : { ...cfg.textureDefault, pattern: v, fade: { ...cfg.fadeDefault } })}
      />
      {texture && (
        <>
          <TextureFields texture={texture} path={[...root, "texture"]} set={set} choosePattern={false} />
          <ToggleField
            label={cfg.fadeLabel}
            description={cfg.fadeDescription}
            checked={Boolean(texture.fade)}
            onChange={(on) => set([...root, "texture", "fade"], on ? { ...cfg.fadeDefault } : undefined)}
          />
          {texture.fade && (
            <>
              <RangeField label="Fade width" value={texture.fade.width} min={20} max={100} unit="%" onChange={(v) => set([...root, "texture", "fade", "width"], v)} />
              <RangeField label="Fade depth" value={texture.fade.height} min={120} max={1600} step={10} onChange={(v) => set([...root, "texture", "fade", "height"], v)} />
            </>
          )}
        </>
      )}
      <div className="space-y-2 pt-1">
        <p className="text-xs text-fg-muted">{cfg.glowsNote}</p>
        {glows.map((g, i) => (
          <div key={i} className="space-y-1 rounded-md bg-subtle p-2" data-splash-glow={i}>
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-fg">Glow {i + 1}</span>
              <IconButton size="sm" label={`Remove glow ${i + 1}`} icon={<Trash2 />} onClick={() => setGlows(glows.filter((_, n) => n !== i))} />
            </div>
            <ColorField label="Colour" value={g.color} onChange={(v) => v && set([...root, "glows", i, "color"], v)} />
            <RangeField label="Strength" value={g.opacity} min={0.02} max={0.4} step={0.01} format={pct} onChange={(v) => set([...root, "glows", i, "opacity"], v)} />
            <RangeField label="Across" value={g.x} min={0} max={100} unit="%" onChange={(v) => set([...root, "glows", i, "x"], v)} />
            <RangeField label="From top" value={g.y} min={0} max={1200} step={4} onChange={(v) => set([...root, "glows", i, "y"], v)} />
            <RangeField label="Width" value={g.width} min={80} max={1600} step={8} onChange={(v) => set([...root, "glows", i, "width"], v)} />
            <RangeField label="Height" value={g.height} min={80} max={1200} step={8} onChange={(v) => set([...root, "glows", i, "height"], v)} />
          </div>
        ))}
        <Button type="button" variant="secondary" size="sm" leadingIcon={<Plus />} disabled={glows.length >= cfg.maxGlows}
          onClick={() => setGlows([...glows, { ...cfg.glowDefaults[glows.length] }])}>
          Add glow
        </Button>
      </div>
      {issues.length > 0 && (
        <ul className="space-y-1 text-xs" aria-label={cfg.issuesLabel}>
          {issues.map((i, n) => (
            <li key={n} className="flex items-center gap-2">
              <ContrastBadge check={{ pair: i.pair, ratio: i.ratio, required: i.required, level: i.level, ok: false }} />
              <span className="text-fg">{i.pair.split("/")[0]} on {cfg.where} ({i.background}, {i.mode})</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

function CanvasFields({ theme, set }: SectionProps) {
  return (
    <SplashFields theme={theme} set={set} cfg={{
      root: ["chrome", "canvas"], splash: theme.chrome.canvas, maxGlows: 3,
      textureDefault: CANVAS_TEXTURE_DEFAULT, dotsDefault: { pattern: "dots", color: "rgba(27,25,22,0.045)", size: 28 }, glowDefaults: CANVAS_GLOW_DEFAULTS, fadeDefault: CANVAS_FADE_DEFAULT,
      fadeLabel: "Fade out below the page header", fadeDescription: "The pattern shows at the top of each page and fades into the page background.",
      glowsNote: "Glows: soft colour behind the page header (up to three). They are drawn once and scroll with the page.",
      issuesMatch: "canvas", issuesLabel: "Page background contrast", where: "the page background", data: "canvas",
    }} />
  )
}

/**
 * Sidebar pattern background (chrome.sidebar.splash): the page background's
 * pattern, fade and glows (up to two) on the sidebar, over its colour or
 * gradient. Sidebar text, muted text and the active item are checked on it.
 */
function SidebarSplashFields({ theme, set }: SectionProps) {
  return (
    <SplashFields theme={theme} set={set} cfg={{
      root: ["chrome", "sidebar", "splash"], splash: theme.chrome.sidebar.splash ?? {}, clearRoot: true, maxGlows: 2,
      textureDefault: SIDEBAR_TEXTURE_DEFAULT, dotsDefault: { pattern: "dots", color: "rgba(255,255,255,0.10)", size: 20 }, glowDefaults: SIDEBAR_GLOW_DEFAULTS, fadeDefault: SIDEBAR_FADE_DEFAULT,
      fadeLabel: "Fade out down the sidebar", fadeDescription: "The pattern is strongest at the top of the sidebar and fades out further down.",
      glowsNote: "Glows: soft colour on the sidebar (up to two), positioned across and down from its top.",
      issuesMatch: "sidebar pattern", issuesLabel: "Sidebar pattern contrast", where: "the sidebar pattern", data: "sidebar",
    }} />
  )
}

/**
 * The top bar's colours (also under Colours → Navigation) and its text: font,
 * size, weight (B4). Breadcrumbs, the search field and the buttons in the bar
 * follow these colours; the contrast badge checks the text on the bar.
 */
function TopbarFields({ theme, set, mode }: SectionProps) {
  const palette = theme.colors[mode]
  const checks = useMemo(() => paletteContrastChecks(palette), [palette])
  const text = theme.chrome.topbar.text ?? {}
  const setText = (key: "font" | "size" | "weight", value: unknown) => {
    const next = { ...text, [key]: value === "" ? undefined : value }
    for (const k of Object.keys(next) as Array<keyof typeof next>) if (next[k] === undefined) delete next[k]
    set(["chrome", "topbar", "text"], Object.keys(next).length ? next : undefined)
  }
  return (
    <div className="space-y-2" data-topbar-fields>
      <ColorField label={`Bar colour (${mode})`} value={palette.topbar} onChange={(v) => v && set(["colors", mode, "topbar"], v)} />
      <ColorField label={`Text and icons (${mode})`} value={palette.topbarText} onChange={(v) => v && set(["colors", mode, "topbarText"], v)}
        checks={checks.filter((c) => c.pair.startsWith("topbarText/"))} />
      <SelectField label="Font" value={text.font ?? ""} onChange={(v) => setText("font", v)}
        options={[{ value: "", label: "Default" }, { value: "sans", label: "Body font" }, { value: "display", label: "Display font" }]} />
      <SelectField label="Text size" value={text.size ?? 0} onChange={(v) => setText("size", v || "")}
        options={[{ value: 0, label: "Default (13 px)" }, ...[12, 13, 14, 15, 16, 17, 18].map((n) => ({ value: n, label: `${n} px` }))]} />
      <SelectField label="Text weight" value={text.weight ?? 0} onChange={(v) => setText("weight", v || "")}
        options={[{ value: 0, label: "Default" }, { value: 400, label: "Regular (400)" }, { value: 500, label: "Medium (500)" }, { value: 600, label: "Semibold (600)" }, { value: 700, label: "Bold (700)" }]} />
      <p className="text-xs text-fg-muted">Breadcrumbs, the search field and the buttons in the top bar use these colours; menus opened from it keep the card colours.</p>
    </div>
  )
}

/** Default accent line when it is turned on: the theme's primary fading out at both ends. */
function defaultEdge(theme: WorkspaceTheme): NonNullable<WorkspaceTheme["chrome"]["topbar"]["edge"]> {
  return { color: theme.colors.light.primary, opacity: 0.7, fade: true }
}

/**
 * The accent line along the top bar's bottom edge (chrome.topbar.edge, the
 * website header's hairline): one or two colours, strength, thickness and a
 * fade toward both ends. Decorative: no contrast target.
 */
function TopbarEdgeFields({ theme, set }: SectionProps) {
  const edge = theme.chrome.topbar.edge
  const patch = (next: Partial<NonNullable<typeof edge>>) => edge && set(["chrome", "topbar", "edge"], { ...edge, ...next })
  return (
    <div className="space-y-2" data-topbar-edge-fields>
      <ToggleField label="Accent line along the bottom edge" checked={Boolean(edge)}
        description="A thin coloured line under the top bar, like the UserTasks website header."
        onChange={(on) => set(["chrome", "topbar", "edge"], on ? defaultEdge(theme) : undefined)} />
      {edge && (
        <>
          <ColorField label="Line colour" value={edge.color} onChange={(v) => v && patch({ color: v })} />
          <ColorField label="Second colour" value={edge.color2} optional placeholder="One colour"
            onChange={(v) => { const { color2: _c, ...rest } = edge; set(["chrome", "topbar", "edge"], v ? { ...rest, color2: v } : rest) }} />
          <RangeField label="Strength" value={Math.round(edge.opacity * 100)} min={10} max={100} unit="%" onChange={(v) => patch({ opacity: v / 100 })} />
          <RangeField label="Thickness" value={edge.width ?? 1} min={1} max={3} onChange={(v) => patch({ width: v })} />
          <ToggleField label="Fade out toward both ends" checked={edge.fade} onChange={(v) => patch({ fade: v })} />
        </>
      )}
    </div>
  )
}

export function ChromeSection({ theme, set, mode }: SectionProps) {
  const sidebar = theme.chrome.sidebar
  const gradientIssues = useMemo(() => checkThemeContrast(theme).filter((i) => i.pair.includes("gradient")), [theme])
  return (
    <DesignerSection title="Sidebar & top bar" description="Backgrounds, glows, hover and decorations">
      <FieldGroup title="Sidebar">
        <BackgroundEditor surface="sidebar" theme={theme} set={set} mode={mode} />
        {gradientIssues.length > 0 && (
          <ul className="space-y-1 text-xs" aria-label="Gradient contrast">
            {gradientIssues.map((i, n) => (
              <li key={n} className="flex items-center gap-2">
                <ContrastBadge check={{ pair: i.pair, ratio: i.ratio, required: i.required, level: i.level, ok: false }} />
                <span className="text-fg">{i.pair.split("/")[0]} on a gradient stop ({i.background}, {i.mode})</span>
              </li>
            ))}
          </ul>
        )}
        <ColorField label="Hover background" value={sidebar.hoverBg} onChange={(v) => v && set(["chrome", "sidebar", "hoverBg"], v)} />
        <ColorField label="Wordmark colour" value={sidebar.brandColor} onChange={(v) => v && set(["chrome", "sidebar", "brandColor"], v)} />
        <ColorField label="Glow 1" value={sidebar.glow1} onChange={(v) => v && set(["chrome", "sidebar", "glow1"], v)} />
        <ColorField label="Glow 2" value={sidebar.glow2} onChange={(v) => v && set(["chrome", "sidebar", "glow2"], v)} />
        <SegmentedField
          label="Decorations"
          value={sidebar.decorations}
          options={[{ value: "off", label: "Off" }, { value: "on", label: "On" }, { value: "light", label: "For light sidebars" }]}
          onChange={(v) => set(["chrome", "sidebar", "decorations"], v)}
        />
        {sidebar.decorations === "light" && (
          <ColorField label="Decoration colour" value={sidebar.decorationColor} optional onChange={(v) => set(["chrome", "sidebar", "decorationColor"], v)} />
        )}
      </FieldGroup>
      <FieldGroup title="Sidebar pattern & glows">
        <SidebarSplashFields theme={theme} set={set} mode={mode} />
      </FieldGroup>
      <FieldGroup title="Top bar">
        <TopbarFields theme={theme} set={set} mode={mode} />
        <BackgroundEditor surface="topbar" theme={theme} set={set} mode={mode} />
        <TopbarEdgeFields theme={theme} set={set} mode={mode} />
      </FieldGroup>
    </DesignerSection>
  )
}

// ── Page background ─────────────────────────────────────────────────────────

export function PageBackgroundSection({ theme, set, mode }: SectionProps) {
  return (
    <DesignerSection title="Page background" description="Texture (dots or grid), fade and glows behind the page header">
      <CanvasFields theme={theme} set={set} mode={mode} />
    </DesignerSection>
  )
}

// ── Branding ────────────────────────────────────────────────────────────────

export function BrandingSection({ theme, set, tenantId, readOnly }: SectionProps & { tenantId: string; readOnly: boolean }) {
  const b = theme.branding
  return (
    <DesignerSection title="Branding" description="Logos, favicon and wordmark">
      <FieldGroup title="Logo on light sidebars">
        <LogoUpload tenantId={tenantId} variant="logo-light" currentLogoUrl={b.logoLight ?? null} readOnly={readOnly} previewBackground={theme.colors.light.sidebar} onChange={(url) => set(["branding", "logoLight"], url ?? undefined)} />
      </FieldGroup>
      <FieldGroup title="Logo on dark sidebars">
        <LogoUpload tenantId={tenantId} variant="logo-dark" currentLogoUrl={b.logoDark ?? null} readOnly={readOnly} previewBackground={theme.colors.dark.sidebar} onChange={(url) => set(["branding", "logoDark"], url ?? undefined)} />
      </FieldGroup>
      <FieldGroup title="Favicon">
        <LogoUpload tenantId={tenantId} variant="favicon" currentLogoUrl={b.favicon ?? null} readOnly={readOnly} onChange={(url) => set(["branding", "favicon"], url ?? undefined)} />
      </FieldGroup>
      <TextField
        label="Wordmark text"
        value={b.wordmark ?? ""}
        maxLength={40}
        placeholder="usertasks"
        validate={(v) => (/[<>{}]/.test(v) ? "No <, >, { or }" : null)}
        onChange={(v) => set(["branding", "wordmark"], v.trim() ? v : undefined)}
      />
      <p className="text-xs text-fg-muted">Shown in the sidebar when there is no logo for the current mode.</p>
    </DesignerSection>
  )
}
