/**
 * App brand (pure, client-safe; __tests__/apps-brand.test.ts): the small
 * option set that makes an app look like its own product inside UserTasks —
 *
 *  - accent      the app colour (apps.color, #rrggbb): buttons, the active
 *                tab, KPI icon chips, the first chart series, focus washes;
 *  - secondary   an optional second brand colour (nav.secondary_color): the
 *                second chart series, "accent" badges, the band gradient;
 *  - header      plain | tinted | band | colored | gradient | banner | pattern |
 *                outline (nav.header_style), with nav.header_background (the
 *                colours, image fit / overlay, pattern, border — lib/apps/header-background.ts),
 *                nav.banner_url and nav.header_height (compact | normal | tall);
 *  - colors      optional colour roles (nav.colors — header, navigation, page,
 *                buttons, links, KPIs, status tones, charts, tables; lib/apps/color-roles.ts);
 *  - density     comfortable | compact (nav.density): card padding, gaps;
 *  - radius      sm | md | lg (nav.radius): card and control corners.
 *
 * Stored on the app's existing settings (colour column + nav), so drafts,
 * versions, packages and the spec carry it with no new column. The app spec
 * also takes the shorthand `app.brand: { accent, secondary, header, density,
 * radius }` (lib/apps/spec.ts brandToSettings).
 *
 * Colours are made safe per mode: each brand colour is moved (same hue, only
 * lightness) until it reaches 3:1 on the card surfaces of that mode (WCAG
 * non-text contrast), and the accent's text variant reaches 4.5:1 — so a
 * deep teal stays legible on a dark canvas and a pale yellow on a light one.
 * The chart palette starts with the accent and secondary, then the default
 * categorical colours whose hue is not too close to either.
 */
import { z } from 'zod'
import { parseColor } from '@/lib/theme/colors'
import { ensureContrast } from '@/lib/theme/legibility'
import { HEADER_HEIGHTS, headerBackgroundSchema, type HeaderBackground } from './header-background'
import { colorRolesSchema } from './color-roles-schema'

export const APP_HEADER_STYLES = ['plain', 'tinted', 'band', 'colored', 'gradient', 'banner', 'pattern', 'outline'] as const
export type AppHeaderStyle = (typeof APP_HEADER_STYLES)[number]
export const APP_RADII = ['sm', 'md', 'lg'] as const
export type AppRadius = (typeof APP_RADII)[number]
export const APP_DENSITIES = ['comfortable', 'compact'] as const
export type AppDensity = (typeof APP_DENSITIES)[number]

/** Card corner radius (px) per option; controls use a step smaller. */
export const RADIUS_PX: Record<AppRadius, { card: number; control: number }> = { sm: { card: 8, control: 6 }, md: { card: 12, control: 8 }, lg: { card: 16, control: 10 } }
/** Card padding (px) per density — the grid's auto-height maths reads it (CARD_CHROME_PX in widget-view.tsx). */
export const CARD_PAD_PX: Record<AppDensity, number> = { comfortable: 16, compact: 12 }
/** The gap between cards (px) per density (the auto-height maths: lib/apps/grid.ts displayLayout / contentBudgetForRows). */
export const GRID_GAP_PX: Record<AppDensity, number> = { comfortable: 16, compact: 12 }
/** A card's padding + border (both sides), px. */
export const cardChromePx = (density: AppDensity) => CARD_PAD_PX[density] * 2 + 2

export const HEADER_STYLE_LABELS: Record<AppHeaderStyle, string> = {
  plain: 'Plain', tinted: 'Tinted', band: 'Brand band', colored: 'Solid colour', gradient: 'Gradient', banner: 'Banner image', pattern: 'Pattern', outline: 'Outline',
}

export interface AppBrand {
  accent: string | null
  secondary: string | null
  header: AppHeaderStyle
  density: AppDensity
  radius: AppRadius
}

const HEX_RE = /^#[0-9a-f]{6}$/i

/** The brand of an app from its colour and nav settings (unknown values fall back to the defaults). */
export function appBrand(app: { color?: string | null; nav?: { header_style?: string; density?: string; radius?: string; secondary_color?: string | null } | null }): AppBrand {
  const nav = app.nav ?? {}
  return {
    accent: app.color && HEX_RE.test(app.color) ? app.color : null,
    secondary: nav.secondary_color && HEX_RE.test(nav.secondary_color) ? nav.secondary_color : null,
    header: (APP_HEADER_STYLES as readonly string[]).includes(nav.header_style ?? '') ? nav.header_style as AppHeaderStyle : 'plain',
    density: nav.density === 'compact' ? 'compact' : 'comfortable',
    radius: (APP_RADII as readonly string[]).includes(nav.radius ?? '') ? nav.radius as AppRadius : 'md',
  }
}

/* ── Mode-safe colours ───────────────────────────────────────────────── */

/** Card / page surfaces a brand colour must stand out on, per mode (the platform defaults and their usual variants). */
export const BRAND_SURFACES = {
  light: ['#ffffff', '#f8f9fa', '#f4f4f5'],
  dark: ['#18181b', '#1f1f23', '#111113'],
} as const

const rgba = (hex: string) => parseColor(hex)

/**
 * `hex` moved (lightness only) until it reaches `ratio` on every surface of `mode`. Marks default to 3:1 on
 * light cards (WCAG non-text) and 4.5:1 on dark ones — deep brand colours look muddy at the bare minimum on a dark canvas.
 */
export function brandColorFor(hex: string, mode: 'light' | 'dark', ratio = mode === 'dark' ? 4.5 : 3): string {
  if (!HEX_RE.test(hex)) return hex
  return ensureContrast(hex, BRAND_SURFACES[mode].map(rgba), ratio).toLowerCase()
}

/** The accent for text and icons on cards (AA 4.5:1). */
export function brandTextFor(hex: string, mode: 'light' | 'dark'): string {
  return brandColorFor(hex, mode, mode === 'dark' ? 5 : 4.5)
}

/** Black or white, whichever reads better on a fill (WCAG luminance). */
export function readableOnFill(hex: string): '#000000' | '#ffffff' {
  const c = rgba(hex)
  if (!c) return '#ffffff'
  const lin = (v: number) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
  const l = 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b)
  // Contrast with black (l+0.05)/0.05 vs white 1.05/(l+0.05): pick the larger.
  return (l + 0.05) / 0.05 >= 1.05 / (l + 0.05) ? '#000000' : '#ffffff'
}

/* ── Chart palette ───────────────────────────────────────────────────── */

/** The default categorical colours (components/apps/apps.css --app-chart-*), light and dark. */
export const DEFAULT_CHART = {
  light: ['#2563eb', '#7c3aed', '#0d9488', '#d97706', '#e11d48', '#16a34a', '#0284c7', '#ea580c'],
  dark: ['#60a5fa', '#a78bfa', '#2dd4bf', '#fbbf24', '#fb7185', '#4ade80', '#38bdf8', '#fb923c'],
} as const

/** Hue (0–360) of a #rrggbb colour; null for greys. */
export function hueOf(hex: string): number | null {
  const c = rgba(hex)
  if (!c) return null
  const r = c.r / 255, g = c.g / 255, b = c.b / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min
  if (d < 0.06) return null
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return (h * 60 + 360) % 360
}

const hueGap = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d }

/**
 * Eight chart colours for a mode: the accent, the secondary (when set), then
 * the default palette minus colours within 28° of hue of either — every one
 * at 3:1 on the mode's cards. No accent: the default palette unchanged.
 */
export function brandChartPalette(accent: string | null, secondary: string | null, mode: 'light' | 'dark'): string[] {
  const defaults = [...DEFAULT_CHART[mode]]
  if (!accent) return defaults
  const lead = [brandColorFor(accent, mode), ...(secondary ? [brandColorFor(secondary, mode)] : [])]
  const hues = lead.map(hueOf).filter((h): h is number => h !== null)
  const rest = defaults.filter((c) => { const h = hueOf(c); return h === null || hues.every((x) => hueGap(h, x) >= 28) })
  const out = [...lead, ...rest]
  // Never fewer than eight: top up from the skipped defaults, the most distinct hue (from the brand colours) first.
  const gapTo = (c: string) => { const h = hueOf(c); return h === null ? 180 : Math.min(...hues.map((x) => hueGap(h, x)), 180) }
  const skipped = defaults.filter((c) => !out.includes(c)).sort((a, b) => gapTo(b) - gapTo(a))
  for (const c of skipped) { if (out.length >= 8) break; out.push(c) }
  return out.slice(0, 8)
}

/* ── CSS variables ───────────────────────────────────────────────────── */

/**
 * The CSS custom properties an app's root carries (components/apps/apps.css
 * picks the light or dark value by the canvas mode). Without an accent only
 * the shape tokens (radius, padding) are set and the workspace theme shows.
 */
export function brandCssVars(brand: AppBrand): Record<string, string> {
  const r = RADIUS_PX[brand.radius]
  const vars: Record<string, string> = {
    '--app-radius': `${r.card}px`,
    '--app-radius-control': `${r.control}px`,
    '--app-card-pad': `${CARD_PAD_PX[brand.density]}px`,
    '--app-gap': `${GRID_GAP_PX[brand.density]}px`,
  }
  const { accent, secondary } = brand
  if (accent) {
    const fg = readableOnFill(accent)
    Object.assign(vars, {
      // The raw colour: solid fills (buttons, the coloured header, badges) with --app-accent-fg on them.
      '--theme-accent': accent,
      '--app-accent': accent,
      '--app-accent-fg': fg,
      '--app-accent-wash': `color-mix(in oklab, ${accent} 14%, transparent)`,
      // Mode-safe variants (apps.css chooses): marks on cards and text / icons on cards.
      '--app-accent-l': brandColorFor(accent, 'light'),
      '--app-accent-d': brandColorFor(accent, 'dark'),
      '--app-accent-text-l': brandTextFor(accent, 'light'),
      '--app-accent-text-d': brandTextFor(accent, 'dark'),
    })
    brandChartPalette(accent, secondary, 'light').forEach((c, i) => { vars[`--app-chart-${i + 1}-l`] = c })
    brandChartPalette(accent, secondary, 'dark').forEach((c, i) => { vars[`--app-chart-${i + 1}-d`] = c })
  }
  if (secondary) {
    Object.assign(vars, {
      '--app-secondary': secondary,
      '--app-secondary-fg': readableOnFill(secondary),
      '--app-secondary-l': brandColorFor(secondary, 'light'),
      '--app-secondary-d': brandColorFor(secondary, 'dark'),
      '--app-secondary-text-l': brandTextFor(secondary, 'light'),
      '--app-secondary-text-d': brandTextFor(secondary, 'dark'),
    })
  }
  if (accent && (brand.header === 'band' || brand.header === 'colored')) {
    // The band runs from the accent to the secondary (or a deeper accent); its text is the colour that reads on both ends.
    const end = secondary && readableOnFill(secondary) === readableOnFill(accent) ? secondary : null
    vars['--app-band'] = end
      ? `linear-gradient(120deg, ${accent} 0%, color-mix(in oklab, ${accent} 55%, ${end}) 70%, ${end} 130%)`
      : `linear-gradient(120deg, ${accent} 0%, color-mix(in oklab, ${accent} 78%, ${readableOnFill(accent) === '#ffffff' ? '#000' : '#fff'}) 100%)`
  }
  return vars
}

/* ── The app spec's brand shorthand ──────────────────────────────────── */

const hex = z.string().regex(HEX_RE, 'A #rrggbb colour')

/** `app.brand` in an app spec: { accent, secondary, header, header_background, header_height, banner_url, colors, density, radius } — every key optional. */
export const appBrandSpecSchema = z.object({
  accent: hex.nullable().optional().describe('The app colour (#rrggbb): buttons, the active tab, KPI icons, the first chart series'),
  secondary: hex.nullable().optional().describe('A second brand colour (#rrggbb): the second chart series, accent badges, the band gradient'),
  header: z.enum(APP_HEADER_STYLES).optional().describe('plain | tinted | band | colored (solid) | gradient | banner (image) | pattern | outline'),
  header_background: headerBackgroundSchema.nullable().optional().describe('Header background options (null clears): { color, gradient_from, gradient_to, gradient_direction, image_fit, image_position, overlay_color, overlay_opacity, text: auto | light | dark, pattern: dots | grid | diagonal, border_width, border_radius }'),
  header_height: z.enum(HEADER_HEIGHTS).nullable().optional().describe('Boxed header height: compact | normal (default) | tall'),
  banner_url: z.string().trim().max(2000).refine((u) => u === '' || /^(https:\/\/|\/(?!\/)|storage:\/\/task-files\/app-banners\/)/i.test(u), 'Use an https:// address, a path or an uploaded image').nullable().optional().describe('banner: the header image — https:// URL or an uploaded image’s URL (apps_media_upload kind banner)'),
  colors: colorRolesSchema.nullable().optional().describe('Colour roles (null clears; any role left out keeps its default from accent / secondary). Each takes #rrggbb, a token (accent | secondary | neutral) or { light, dark? } (dark derived when left out); text roles also take "auto". Roles: header_text, header_icon, nav_bg, nav_text, nav_active_bg, nav_active_text, nav_hover_bg, page_bg, card_bg, card_border, button_bg, button_text, button_secondary, link, tab_active, focus_ring, kpi_icon, kpi_icon_bg, status_success, status_warning, status_danger, status_info, status_neutral, table_header_bg, table_header_text, table_row_hover, table_row_selected, chart: [series colours in order]'),
  density: z.enum(APP_DENSITIES).optional().describe('comfortable (default) | compact'),
  radius: z.enum(APP_RADII).optional().describe('Corners: sm 8px | md 12px (default) | lg 16px'),
}).strict()
export type AppBrandSpec = z.infer<typeof appBrandSpecSchema>

/**
 * The shorthand as app settings: the accent is the app colour; the rest go
 * into nav (merged over `nav` — the spec's own nav, else the app's current
 * one — so nothing else in it changes). Keys left out stay as they are.
 */
export function brandToSettings(brand: AppBrandSpec, nav: Record<string, unknown> | null | undefined): { color?: string | null; nav: Record<string, unknown> } {
  const next: Record<string, unknown> = { ...(nav ?? {}) }
  if (brand.header !== undefined) next.header_style = brand.header
  if (brand.density !== undefined) next.density = brand.density
  if (brand.radius !== undefined) next.radius = brand.radius
  if (brand.secondary !== undefined) next.secondary_color = brand.secondary
  if (brand.header_background !== undefined) setOrDrop(next, 'header_background', brand.header_background as HeaderBackground | null)
  if (brand.header_height !== undefined) setOrDrop(next, 'header_height', brand.header_height)
  if (brand.banner_url !== undefined) next.banner_url = brand.banner_url || null
  if (brand.colors !== undefined) setOrDrop(next, 'colors', brand.colors && Object.keys(brand.colors).length ? brand.colors : null)
  return { ...(brand.accent !== undefined ? { color: brand.accent } : {}), nav: next }
}

/** null clears an optional nav key (it is left out, so the default applies). */
function setOrDrop(target: Record<string, unknown>, key: string, value: unknown) {
  if (value === null) delete target[key]
  else target[key] = value
}
