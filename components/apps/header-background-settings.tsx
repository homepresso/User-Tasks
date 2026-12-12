"use client"

import { useRef, useState, type CSSProperties } from "react"
import { ImageUp, X } from "lucide-react"
import { Field } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { uploadAppBannerAction } from "@/app/actions/apps"
import { COLOR_RE, type AppNav } from "@/lib/apps/schema"
import { APP_HEADER_STYLES, HEADER_STYLE_LABELS } from "@/lib/apps/brand"
import {
  HEADER_DIRECTION_LABELS, HEADER_GRADIENT_DIRECTIONS, HEADER_HEIGHTS, HEADER_IMAGE_POSITIONS, HEADER_OUTLINE_RADII, HEADER_PATTERNS,
  type HeaderBackground, type HeaderHeight, type HeaderTextMode,
} from "@/lib/apps/header-background"
import { headerLook } from "@/lib/apps/header-look"
import { resolveStorageUrl } from "@/lib/storage/refs"
import { cn } from "@/lib/utils"
import { AppIconTile, appBrandAttrs, appBrandStyle } from "./app-icon"

/**
 * The header's look in App settings → Navigation: the style (plain, tinted,
 * band, solid colour, gradient, banner image, pattern, outline), each
 * style's background options (lib/apps/header-background.ts), the height and
 * a live preview drawn with the same rules as the app header
 * (lib/apps/header-look.ts + components/apps/apps.css).
 */

const POSITION_LABELS: Record<(typeof HEADER_IMAGE_POSITIONS)[number], string> = {
  center: "Centre", top: "Top", bottom: "Bottom", left: "Left", right: "Right", "top-left": "Top left", "top-right": "Top right", "bottom-left": "Bottom left", "bottom-right": "Bottom right",
}
const RADIUS_LABELS: Record<(typeof HEADER_OUTLINE_RADII)[number], string> = { none: "Square", sm: "Subtle (6px)", md: "Rounded (12px)", lg: "Soft (16px)", xl: "Round (24px)" }
const HEIGHT_LABELS: Record<HeaderHeight, string> = { compact: "Compact", normal: "Normal", tall: "Tall" }
const TEXT_OPTIONS: Array<{ value: HeaderTextMode; text: string }> = [{ value: "auto", text: "Auto" }, { value: "light", text: "Light" }, { value: "dark", text: "Dark" }]

export interface HeaderPreviewApp { name: string; subtitle: string; icon: string | null; color: string | null }

/** A #rrggbb colour: a swatch picker plus the hex, with Clear (back to the default). */
function ColorInput({ label, value, placeholder, onChange, testId }: { label: string; value: string | null | undefined; placeholder: string; onChange: (v: string | null) => void; testId?: string }) {
  const [text, setText] = useState(value ?? "")
  const valid = !text || COLOR_RE.test(text)
  return (
    <div>
      <div className="flex items-center gap-1.5">
        <input type="color" aria-label={`${label} picker`} value={value && COLOR_RE.test(value) ? value : "#888888"} onChange={(e) => { setText(e.target.value); onChange(e.target.value) }}
          className="h-7 w-8 shrink-0 cursor-pointer rounded border border-border bg-transparent p-0.5" />
        <Input size="sm" value={text} placeholder={placeholder} aria-label={label} data-header-color={testId}
          onChange={(e) => { const v = e.target.value.trim(); setText(v); if (!v) onChange(null); else if (COLOR_RE.test(v)) onChange(v.toLowerCase()) }} />
        {value && <button type="button" onClick={() => { setText(""); onChange(null) }} className="rounded p-1 text-fg-muted hover:bg-subtle" aria-label={`Clear ${label.toLowerCase()}`}><X className="size-3.5" aria-hidden /></button>}
      </div>
      {!valid && <p className="mt-1 text-xs text-danger">Use a #rrggbb colour.</p>}
    </div>
  )
}

/** The header as the app draws it: icon, title and subtitle on the chosen background. */
export function HeaderPreview({ app, nav, className }: { app: HeaderPreviewApp; nav: AppNav; className?: string }) {
  const brandApp = { color: app.color && COLOR_RE.test(app.color) ? app.color : null, nav }
  const look = headerLook(brandApp)
  const colored = look.style === "colored", band = look.style === "band"
  const onColor = look.onColor
  return (
    <div className={cn("app-root rounded-lg border border-border bg-bg p-3", className)} style={appBrandStyle(brandApp)} {...appBrandAttrs(brandApp)} aria-label="Header preview" data-header-preview>
      <div className="app-header" data-app-header={look.style}>
        <div className={cn(look.boxed && "app-header-box overflow-hidden", colored && "app-header-colored bg-[var(--app-accent,var(--theme-primary))] text-[color:var(--app-accent-fg,var(--theme-on-primary))]",
          band && "app-header-colored app-header-band text-[color:var(--app-accent-fg,var(--theme-on-primary))]", look.style === "tinted" && "app-header-tinted",
          onColor && !colored && !band && "app-header-colored", look.style === "gradient" && "app-header-gradient", look.style === "pattern" && "app-header-pattern", look.style === "outline" && "app-header-outline")}
          style={look.css as CSSProperties | undefined} data-app-header-pattern={look.pattern ?? undefined}
          data-app-header-height={look.boxed && look.height !== "normal" ? look.height : undefined} data-app-header-mark={look.css?.["--app-hdr-mark-l"] ? "" : undefined}>
          <div className={cn("flex min-w-0 items-center gap-3", look.boxed && (look.height === "compact" ? "px-3 py-2" : "px-4 py-3"))} data-app-header-row>
            {nav.show_icon && <AppIconTile icon={app.icon} color={onColor ? null : app.color && COLOR_RE.test(app.color) ? app.color : null} size="lg" className={cn("app-header-icon", onColor && "bg-current/15 text-current")} />}
            <div className="min-w-0">
              <p className={cn("truncate text-lg font-semibold leading-tight", onColor ? "text-current" : "text-fg")}>{app.name || "App name"}</p>
              {nav.show_subtitle && app.subtitle && <p className={cn("truncate text-xs", onColor ? "opacity-85" : "text-fg-muted")}>{app.subtitle}</p>}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export function HeaderBackgroundSettings({ appId, app, value, onChange }: { appId: string | null; app: HeaderPreviewApp; value: AppNav; onChange: (patch: Partial<AppNav>) => void }) {
  const bg: HeaderBackground = value.header_background ?? {}
  const setBg = (patch: Partial<HeaderBackground>) => {
    const next: Record<string, unknown> = { ...bg, ...patch }
    for (const k of Object.keys(next)) if (next[k] === null || next[k] === undefined) delete next[k]
    onChange({ header_background: Object.keys(next).length ? next as HeaderBackground : undefined })
  }
  const style = value.header_style
  const boxed = style !== "plain"
  const filled = style === "colored" || style === "gradient" || style === "banner"
  return (
    <div className="space-y-2" data-header-background-settings>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Header style"><Select size="sm" value={style} onChange={(e) => onChange({ header_style: e.target.value as AppNav["header_style"] })} options={APP_HEADER_STYLES.map((h) => ({ value: h, label: HEADER_STYLE_LABELS[h] }))} data-brand-header /></Field>
        {boxed && (
          <Field label="Height"><Select size="sm" value={value.header_height ?? "normal"} onChange={(e) => onChange({ header_height: e.target.value === "normal" ? undefined : e.target.value as HeaderHeight })} options={HEADER_HEIGHTS.map((h) => ({ value: h, label: HEIGHT_LABELS[h] }))} data-header-height /></Field>
        )}
      </div>

      {style === "colored" && (
        <Field label="Header colour" description="Leave empty to use the app colour."><ColorInput label="Header colour" value={bg.color} placeholder="App colour" onChange={(color) => setBg({ color })} testId="solid" /></Field>
      )}

      {style === "gradient" && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="From" description="Default: the app colour."><ColorInput label="Gradient start" value={bg.gradient_from} placeholder="App colour" onChange={(gradient_from) => setBg({ gradient_from })} testId="from" /></Field>
          <Field label="To" description="Default: the second colour."><ColorInput label="Gradient end" value={bg.gradient_to} placeholder="Second colour" onChange={(gradient_to) => setBg({ gradient_to })} testId="to" /></Field>
          <Field label="Direction"><Select size="sm" value={bg.gradient_direction ?? "to-right"} onChange={(e) => setBg({ gradient_direction: e.target.value === "to-right" ? undefined : e.target.value as HeaderBackground["gradient_direction"] })} options={HEADER_GRADIENT_DIRECTIONS.map((d) => ({ value: d, label: HEADER_DIRECTION_LABELS[d] }))} data-header-direction /></Field>
        </div>
      )}

      {style === "banner" && <BannerImageFields appId={appId} value={value} bg={bg} onNav={onChange} setBg={setBg} />}

      {style === "pattern" && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="Pattern"><Select size="sm" value={bg.pattern ?? "dots"} onChange={(e) => setBg({ pattern: e.target.value === "dots" ? undefined : e.target.value as HeaderBackground["pattern"] })} options={HEADER_PATTERNS.map((p) => ({ value: p, label: p[0].toUpperCase() + p.slice(1) }))} data-header-pattern /></Field>
          <Field label="Pattern colour" description="Default: the app colour."><ColorInput label="Pattern colour" value={bg.color} placeholder="App colour" onChange={(color) => setBg({ color })} testId="pattern" /></Field>
        </div>
      )}

      {style === "outline" && (
        <div className="grid grid-cols-3 gap-2">
          <Field label="Border colour"><ColorInput label="Border colour" value={bg.color} placeholder="App colour" onChange={(color) => setBg({ color })} testId="outline" /></Field>
          <Field label="Width"><Select size="sm" value={String(bg.border_width ?? 2)} onChange={(e) => setBg({ border_width: Number(e.target.value) === 2 ? undefined : Number(e.target.value) })} options={[1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: `${n}px` }))} data-header-border-width /></Field>
          <Field label="Corners"><Select size="sm" value={bg.border_radius ?? ""} onChange={(e) => setBg({ border_radius: (e.target.value || undefined) as HeaderBackground["border_radius"] })} options={[{ value: "", label: "App corners" }, ...HEADER_OUTLINE_RADII.map((r) => ({ value: r, label: RADIUS_LABELS[r] }))]} data-header-border-radius /></Field>
        </div>
      )}

      {filled && (
        <div className="space-y-1">
          <span className="text-ui font-medium text-fg">Title colour</span>
          <SegmentedControl size="sm" aria-label="Title colour" options={TEXT_OPTIONS} value={bg.text ?? "auto"} onValueChange={(v) => setBg({ text: v === "auto" ? undefined : v })} />
          <p className="text-2xs text-fg-muted">Auto picks black or white, whichever reads better on the background{style === "banner" ? " (on an image, add a tint of at least 45% for Auto to use it)" : ""}.</p>
        </div>
      )}

      <HeaderPreview app={app} nav={value} />
    </div>
  )
}

function BannerImageFields({ appId, value, bg, onNav, setBg }: { appId: string | null; value: AppNav; bg: HeaderBackground; onNav: (patch: Partial<AppNav>) => void; setBg: (patch: Partial<HeaderBackground>) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const upload = async (file: File) => {
    if (!appId) return
    setBusy(true); setError(null)
    const form = new FormData()
    form.set("file", file); form.set("app", appId)
    const r = await uploadAppBannerAction(form)
    setBusy(false)
    if (!r.ok) { setError(r.error); return }
    onNav({ banner_url: r.data.url })
  }
  const url = value.banner_url ?? ""
  return (
    <div className="space-y-2" data-banner-settings>
      <div className="space-y-1">
        <span className="text-ui font-medium text-fg">Image</span>
        <div className="flex items-center gap-2">
          {url && (
            // eslint-disable-next-line @next/next/no-img-element -- preview of the header image (uploaded or https)
            <img src={resolveStorageUrl(url)} alt="" className="h-9 w-16 shrink-0 rounded border border-border object-cover" />
          )}
          {appId && (
            <>
              <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml,.png,.jpg,.jpeg,.webp,.svg" className="sr-only" aria-label="Upload header image"
                onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); e.target.value = "" }} />
              <button type="button" onClick={() => input.current?.click()} disabled={busy} className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs text-fg hover:bg-subtle disabled:opacity-50" data-upload-banner>
                <ImageUp className="size-3.5" aria-hidden />{busy ? "Uploading…" : url ? "Replace" : "Upload"}
              </button>
            </>
          )}
          <Input size="sm" value={url} placeholder="https://… or upload" aria-label="Banner image URL" onChange={(e) => onNav({ banner_url: e.target.value.trim() || null })} data-banner-url />
        </div>
        <p className="text-2xs text-fg-muted">PNG, JPEG or WebP up to 2 MB, or SVG up to 512 KB (cleaned of scripts). Wide images (about 4:1) work best. Everyone who can open the app sees it.</p>
        {error && <p role="alert" className="text-xs text-danger">{error}</p>}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Fit"><Select size="sm" value={bg.image_fit ?? "cover"} onChange={(e) => setBg({ image_fit: e.target.value as HeaderBackground["image_fit"] })} options={[{ value: "cover", label: "Cover (fill, crop)" }, { value: "contain", label: "Contain (whole image)" }]} data-banner-fit /></Field>
        <Field label="Position"><Select size="sm" value={bg.image_position ?? "center"} onChange={(e) => setBg({ image_position: e.target.value as HeaderBackground["image_position"] })} options={HEADER_IMAGE_POSITIONS.map((p) => ({ value: p, label: POSITION_LABELS[p] }))} data-banner-position /></Field>
        <Field label="Tint"><ColorInput label="Tint colour" value={bg.overlay_color} placeholder="No tint" onChange={(overlay_color) => setBg({ overlay_color })} testId="overlay" /></Field>
        <Field label={`Tint opacity (${bg.overlay_color ? bg.overlay_opacity ?? 40 : 0}%)`}>
          <input type="range" min={0} max={90} step={5} disabled={!bg.overlay_color} value={bg.overlay_color ? bg.overlay_opacity ?? 40 : 0} onChange={(e) => setBg({ overlay_opacity: Number(e.target.value) })} className="w-full accent-[var(--theme-primary)]" aria-label="Tint opacity" data-banner-opacity />
        </Field>
      </div>
    </div>
  )
}
