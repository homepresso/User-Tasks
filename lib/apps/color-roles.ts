import { contrastRatio, parseColor } from '@/lib/theme/colors'
import { onColor } from '@/lib/theme/legibility'
import { BRAND_SURFACES, DEFAULT_CHART, brandChartPalette, brandColorFor, brandTextFor } from './brand'
import { readHeaderBackground } from './header-background'
import { COLOR_ROLE_KEYS, COLOR_ROLES, MAX_CHART_COLORS, readColorRoles, type ColorRole, type ColorRoleValue, type ColorRoles, type RoleKind, type TextRoleValue } from './color-roles-schema'

export * from './color-roles-schema'

/**
 * App colour roles (pure, client-safe; __tests__/apps-color-roles.test.ts):
 * finer control over where colours go than the accent / secondary pair.
 * Stored at nav.colors (app.brand.colors in a spec) — no new column. Every
 * role is optional; a role left out keeps today's derivation from the accent
 * and secondary, so an app without roles gets exactly the CSS variables it
 * had before (appColorRoles returns none).
 *
 * A role's value: a #rrggbb colour, a brand token (accent | secondary |
 * neutral), or { light, dark? } with either. Without a dark value one is
 * derived: surfaces (backgrounds) flip their lightness to a dark surface of
 * the same hue; marks (links, icons, chart series, rings) move until they
 * reach 4.5:1 on dark cards (lib/apps/brand.ts brandColorFor); fills
 * (buttons) keep their colour; text roles are re-checked on their dark
 * background. Text roles also take "auto": black or white, whichever reads
 * on the role's background (lib/theme/legibility.ts). Every text-on-
 * background pair is checked per mode (contrastWarnings) — the designer
 * warns below 4.5:1 (3:1 for icons).
 *
 * The values reach the page as --app-c-<role>-l / -d variables on the app
 * root (components/apps/apps.css picks the mode's value and applies each
 * set role, keyed on data-app-colors).
 */

const HEX_RE = /^#[0-9a-f]{6}$/i

/* ── Resolution ──────────────────────────────────────────────────────── */

export const NEUTRAL = { light: '#64748b', dark: '#94a3b8' } as const
/** The text colour the theme draws on cards, per mode (contrast checks of links and cards). */
export const DEFAULT_TEXT = { light: '#0f172a', dark: '#f4f4f5' } as const

type Mode = 'light' | 'dark'
interface BrandColors { accent: string | null; secondary: string | null }

function hsl(hex: string): { h: number; s: number; l: number } | null {
  const c = parseColor(hex)
  if (!c) return null
  const r = c.r / 255, g = c.g / 255, b = c.b / 255
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min
  if (!d) return { h: 0, s: 0, l }
  const s = d / (1 - Math.abs(2 * l - 1))
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return { h: (h * 60 + 360) % 360, s, l }
}
function fromHsl(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x]
  const to = (v: number) => Math.round(Math.min(1, Math.max(0, v + m)) * 255).toString(16).padStart(2, '0')
  return `#${to(r)}${to(g)}${to(b)}`
}

/** A light surface as a dark one (same hue, lightness flipped into the dark-surface range); dark surfaces stay. */
export function darkSurfaceFor(hex: string, kind: 'surface' | 'border' = 'surface'): string {
  const c = hsl(hex)
  if (!c || c.l <= 0.5) return hex.toLowerCase()
  const l = kind === 'border' ? Math.min(0.42, Math.max(0.16, 1 - c.l + 0.12)) : Math.min(0.24, Math.max(0.07, 1 - c.l + 0.06))
  return fromHsl(c.h, Math.min(c.s, 0.5), l)
}

function token(value: string, mode: Mode, brand: BrandColors): string | null {
  if (HEX_RE.test(value)) return value.toLowerCase()
  if (value === 'accent') return brand.accent ? (mode === 'dark' ? brandColorFor(brand.accent, 'dark') : brand.accent.toLowerCase()) : null
  if (value === 'secondary') return brand.secondary ? (mode === 'dark' ? brandColorFor(brand.secondary, 'dark') : brand.secondary.toLowerCase()) : brand.accent ? token('accent', mode, brand) : null
  if (value === 'neutral') return NEUTRAL[mode]
  return null
}

/** A role's colour per mode (null: the token can't be resolved — no accent — so the role is left to its default). */
export function resolveRole(value: ColorRoleValue | undefined, kind: RoleKind, brand: BrandColors): { light: string; dark: string } | null {
  if (value === undefined) return null
  const lightRaw = typeof value === 'string' ? value : value.light
  const darkRaw = typeof value === 'string' ? null : value.dark ?? null
  const light = token(lightRaw, 'light', brand)
  if (!light) return null
  if (darkRaw) { const dark = token(darkRaw, 'dark', brand); if (dark) return { light, dark } }
  // A token resolves per mode itself (accent → its dark-safe variant).
  if (!HEX_RE.test(lightRaw)) {
    const dark = kind === 'surface' || kind === 'border' ? darkSurfaceFor(light, kind) : token(lightRaw, 'dark', brand) ?? light
    return { light, dark }
  }
  const dark = kind === 'surface' || kind === 'border' ? darkSurfaceFor(light, kind)
    : kind === 'mark' ? brandColorFor(light, 'dark')
    : kind === 'text' ? brandTextFor(light, 'dark')
    : light
  return { light, dark }
}

/** Black or white, whichever reads better on every fill. */
function autoText(fills: string[]): string {
  return onColor(...fills).toLowerCase() === '#ffffff' ? '#ffffff' : '#0f172a'
}

/** The header's fill per mode when known (solid / gradient / band headers), else the page surface. */
export function headerFills(app: { color?: string | null; nav?: Record<string, unknown> | null }, mode: Mode): string[] {
  const nav = (app.nav ?? {}) as Record<string, unknown>
  const accent = typeof app.color === 'string' && HEX_RE.test(app.color) ? app.color : null
  const secondary = typeof nav.secondary_color === 'string' && HEX_RE.test(nav.secondary_color) ? nav.secondary_color : null
  const bg = readHeaderBackground(nav.header_background)
  const style = String(nav.header_style ?? 'plain')
  const hexes = (list: Array<string | null | undefined>) => list.filter((c): c is string => typeof c === 'string' && HEX_RE.test(c))
  if (style === 'colored') { const f = hexes([bg.color ?? accent]); if (f.length) return f }
  if (style === 'band') { const f = hexes([accent, secondary]); if (f.length) return f }
  if (style === 'gradient') { const f = hexes([bg.gradient_from ?? accent, bg.gradient_to ?? secondary]); if (f.length) return f }
  return [BRAND_SURFACES[mode][0]]
}

export interface ContrastWarning { role: ColorRole; against: string; mode: Mode; ratio: number; required: number; text: string; background: string }

export interface ResolvedColorRoles {
  /** CSS variables for the app root (none when no role is set). */
  vars: Record<string, string>
  /** Roles that are set (data-app-colors). */
  roles: string[]
  /** Text-on-background pairs below the required contrast. */
  warnings: ContrastWarning[]
  /** The resolved colour per role and mode (the designer's swatches). */
  resolved: Partial<Record<ColorRole | `chart_${number}`, { light: string; dark: string }>>
}

/**
 * The CSS variables, set roles and contrast warnings for an app's colour roles.
 * No roles: { vars: {}, roles: [] } — the app's CSS is exactly as before.
 */
export function appColorRoles(app: { color?: string | null; nav?: Record<string, unknown> | null }): ResolvedColorRoles {
  const nav = (app.nav ?? {}) as Record<string, unknown>
  const roles = readColorRoles(nav.colors)
  const brand: BrandColors = {
    accent: typeof app.color === 'string' && HEX_RE.test(app.color) ? app.color : null,
    secondary: typeof nav.secondary_color === 'string' && HEX_RE.test(nav.secondary_color) ? nav.secondary_color : null,
  }
  const out: ResolvedColorRoles = { vars: {}, roles: [], warnings: [], resolved: {} }
  const set = (role: string, value: { light: string; dark: string }) => {
    out.vars[`--app-c-${role}-l`] = value.light
    out.vars[`--app-c-${role}-d`] = value.dark
    out.roles.push(role)
  }
  // Backgrounds and marks first: the text roles are checked (or picked, for auto) against them.
  for (const key of COLOR_ROLE_KEYS) {
    const def = COLOR_ROLES[key]
    if (def.kind === 'text') continue
    const value = resolveRole(roles[key] as ColorRoleValue | undefined, def.kind, brand)
    if (value) { set(key, value); out.resolved[key] = value }
  }
  // The header icon tile's glyph reads on its fill.
  if (out.resolved.header_icon) {
    const f = out.resolved.header_icon
    set('header_icon_fg', { light: autoText([f.light]), dark: autoText([f.dark]) })
  }
  const background = (role: string, mode: Mode): string[] => {
    if (role === 'header') return headerFills(app, mode)
    const r = out.resolved[role as ColorRole]
    if (r) return [r[mode]]
    if (role === 'nav_active_bg' && out.resolved.nav_bg) return [out.resolved.nav_bg[mode]]
    if (role === 'card_bg' || role === 'nav_bg' || role === 'table_header_bg' || role === 'nav_active_bg') return [BRAND_SURFACES[mode][0]]
    if (role === 'button_bg') return brand.accent ? [mode === 'dark' ? brand.accent : brand.accent] : []
    return []
  }
  for (const key of COLOR_ROLE_KEYS) {
    const def = COLOR_ROLES[key] as { kind: RoleKind; on?: string }
    if (def.kind !== 'text') continue
    const raw = roles[key] as TextRoleValue | undefined
    const bgRole = def.on!
    const bgSet = !!out.resolved[bgRole as ColorRole] || (bgRole === 'header' && !!roles.header_text)
    // auto, or a background set without its text: black / white by contrast with the background.
    if (raw === 'auto' || (raw === undefined && bgSet && bgRole !== 'header')) {
      const light = background(bgRole, 'light'), dark = background(bgRole, 'dark')
      if (!light.length) continue
      const value = { light: autoText(light), dark: autoText(dark.length ? dark : light) }
      set(key, value); out.resolved[key] = value
      continue
    }
    if (raw === undefined) continue
    const value = resolveRole(raw, 'text', brand)
    if (!value) continue
    // A derived dark text is re-checked on its dark background.
    if (typeof raw === 'string' || !raw.dark) {
      const darkBg = background(bgRole, 'dark')
      if (darkBg.length && HEX_RE.test(raw === undefined ? '' : typeof raw === 'string' ? raw : raw.light)) {
        const best = [value.dark, brandTextFor(value.light, 'dark')].sort((a, b) => worst(b, darkBg) - worst(a, darkBg))[0]
        value.dark = best
      }
    }
    set(key, value); out.resolved[key] = value
  }
  // Chart palette: the series in order, then the default palette (apps.css) for the rest.
  if (roles.chart?.length) {
    roles.chart.forEach((c, i) => {
      const v = resolveRole(c, 'mark', brand)
      if (!v) return
      out.vars[`--app-chart-${i + 1}-l`] = v.light
      out.vars[`--app-chart-${i + 1}-d`] = v.dark
      out.resolved[`chart_${i + 1}`] = v
    })
    if (out.vars['--app-chart-1-l']) {
      // The rest of the eight series: the brand palette (or the default one) minus the colours already used.
      for (const mode of ['light', 'dark'] as const) {
        const suffix = mode === 'light' ? 'l' : 'd'
        const used = new Set(Array.from({ length: MAX_CHART_COLORS }, (_, i) => out.vars[`--app-chart-${i + 1}-${suffix}`]).filter(Boolean))
        const rest = brandChartPalette(brand.accent, brand.secondary, mode).filter((c) => !used.has(c))
        for (let i = 1; i <= MAX_CHART_COLORS; i++) if (!out.vars[`--app-chart-${i}-${suffix}`]) out.vars[`--app-chart-${i}-${suffix}`] = rest.shift() ?? DEFAULT_CHART[mode][i - 1]
      }
      out.roles.push('chart')
    }
  }
  out.warnings = contrastWarnings(out.resolved, (role, mode) => background(role, mode))
  return out
}

function worst(fg: string, bgs: string[]): number {
  return Math.min(...bgs.map((b) => contrastRatio(fg, b) ?? 21))
}

/** The pairs checked: each text role on its background, links / secondary buttons on cards, the KPI icon on its chip. */
export function contrastWarnings(resolved: ResolvedColorRoles['resolved'], background: (role: string, mode: Mode) => string[]): ContrastWarning[] {
  const out: ContrastWarning[] = []
  for (const key of COLOR_ROLE_KEYS) {
    const def = COLOR_ROLES[key] as { kind: RoleKind; on?: string; icon?: boolean }
    if (!def.on) continue
    const fg = resolved[key]
    if (!fg) continue
    for (const mode of ['light', 'dark'] as const) {
      const bgs = background(def.on, mode)
      if (!bgs.length) continue
      const required = def.icon ? 3 : 4.5
      for (const bg of bgs) {
        const ratio = contrastRatio(fg[mode], bg)
        if (ratio !== null && ratio < required) { out.push({ role: key, against: def.on, mode, ratio: Math.round(ratio * 100) / 100, required, text: fg[mode], background: bg }); break }
      }
    }
  }
  return out
}

/* ── Presets ─────────────────────────────────────────────────────────── */

export interface ColorPreset { id: string; label: string; description: string; build: (brand: BrandColors) => ColorRoles }

/** One-click starting points. Each sets only some roles; the rest keep their defaults. */
export const COLOR_PRESETS: ColorPreset[] = [
  {
    id: 'from_accent', label: 'From the accent', description: 'Every role derived from the app colour alone: tinted menu, accent buttons, links and charts in its shades.',
    build: ({ accent }) => {
      if (!accent) return {}
      const c = hsl(accent)!
      const shade = (l: number, s = c.s) => fromHsl(c.h, Math.min(1, s), l)
      return {
        nav_active_bg: shade(0.94, c.s * 0.7), nav_active_text: 'auto', nav_hover_bg: shade(0.97, c.s * 0.5),
        button_bg: 'accent', button_text: 'auto', button_secondary: 'accent', link: 'accent', tab_active: 'accent', focus_ring: 'accent',
        kpi_icon: 'accent', kpi_icon_bg: shade(0.94, c.s * 0.7),
        table_header_bg: shade(0.96, c.s * 0.4), table_header_text: 'auto', table_row_hover: shade(0.975, c.s * 0.4), table_row_selected: shade(0.92, c.s * 0.6),
        chart: [accent, shade(Math.max(0.25, c.l - 0.18)), shade(Math.min(0.75, c.l + 0.18)), shade(Math.max(0.2, c.l - 0.3)), shade(Math.min(0.82, c.l + 0.28))],
      }
    },
  },
  {
    id: 'dark_menu', label: 'Dark menu', description: 'A deep menu in the accent’s hue with light text; the page stays light.',
    build: ({ accent }) => {
      const c = accent ? hsl(accent)! : { h: 222, s: 0.4, l: 0.5 }
      return { nav_bg: fromHsl(c.h, Math.min(c.s, 0.45), 0.16), nav_text: 'auto', nav_active_bg: fromHsl(c.h, Math.min(c.s, 0.45), 0.28), nav_active_text: 'auto', nav_hover_bg: fromHsl(c.h, Math.min(c.s, 0.45), 0.22), header_text: 'auto' }
    },
  },
  {
    id: 'soft', label: 'Soft page', description: 'A faint wash of the accent behind white cards with quiet borders.',
    build: ({ accent }) => {
      const c = accent ? hsl(accent)! : { h: 220, s: 0.2, l: 0.5 }
      return { page_bg: fromHsl(c.h, Math.min(c.s, 0.35), 0.975), card_bg: '#ffffff', card_border: fromHsl(c.h, Math.min(c.s, 0.25), 0.9), table_header_bg: fromHsl(c.h, Math.min(c.s, 0.3), 0.96), table_header_text: 'auto' }
    },
  },
  {
    id: 'mono', label: 'Monochrome', description: 'Neutral greys everywhere, the accent only on primary buttons.',
    build: () => ({ link: 'neutral', tab_active: 'neutral', focus_ring: 'neutral', kpi_icon: 'neutral', kpi_icon_bg: '#f1f5f9', button_secondary: 'neutral', chart: ['#334155', '#64748b', '#94a3b8', '#cbd5e1', '#475569'] }),
  },
]

/* ── From a saved workspace theme ────────────────────────────────────── */

type ThemeColors = Record<string, unknown>
const themeHex = (v: unknown) => (typeof v === 'string' && HEX_RE.test(v.trim()) ? v.trim().toLowerCase() : null)

/**
 * Colour roles from a saved workspace theme's palette (theme.colors.light /
 * .dark — lib/theme/schema.ts): sidebar → menu, surface / card → page and
 * cards, primary → buttons, links, tabs and focus, status, row highlights and
 * the chart series. Only #rrggbb values are taken; each role gets the
 * theme's own light and dark value.
 */
export function colorRolesFromTheme(colors: { light?: ThemeColors; dark?: ThemeColors } | null | undefined): ColorRoles {
  const light = colors?.light ?? {}, dark = colors?.dark ?? {}
  const pair = (key: string, fallbackKey?: string): ColorRoleValue | undefined => {
    const l = themeHex(light[key]) ?? (fallbackKey ? themeHex(light[fallbackKey]) : null)
    if (!l) return undefined
    const d = themeHex(dark[key]) ?? (fallbackKey ? themeHex(dark[fallbackKey]) : null)
    return d ? { light: l, dark: d } : l
  }
  const out: Record<string, unknown> = {
    nav_bg: pair('sidebar'), nav_text: pair('sidebarText'), nav_active_bg: pair('sidebarActive'),
    page_bg: pair('surface'), card_bg: pair('cardBg'), card_border: pair('surfaceBorder'),
    button_bg: pair('primary'), button_text: pair('onPrimary') ?? 'auto', button_secondary: pair('primary'),
    link: pair('primary'), tab_active: pair('primary'), focus_ring: pair('focusRing', 'primary'),
    status_success: pair('success'), status_warning: pair('warning'), status_danger: pair('danger'), status_info: pair('info'),
    table_row_hover: pair('rowHighlight'), table_row_selected: pair('rowHighlightStrong'),
  }
  const lc = Array.isArray(light.chart) ? light.chart : [], dc = Array.isArray(dark.chart) ? dark.chart : []
  const chart = lc.slice(0, MAX_CHART_COLORS).map((c, i) => { const l = themeHex(c); const d = themeHex(dc[i]); return l ? (d ? { light: l, dark: d } : l) : null }).filter(Boolean)
  if (chart.length) out.chart = chart
  if (!out.button_bg) delete out.button_text
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k]
  return readColorRoles(out)
}
