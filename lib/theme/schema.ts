/**
 * WorkspaceTheme — the one brand theme every member of a workspace sees.
 *
 * Shared by the renderer (lib/theme/to-css.ts), the service
 * (lib/services/workspace-theme.ts) and, later, the designer UI, REST, MCP and
 * config-as-code. Validation is strict on purpose: every value ends up in a
 * server-rendered <style> tag, so colours, lengths, shadows, font names and
 * URLs are each limited to a closed grammar (no `url()`, `var()`, quotes,
 * semicolons or braces can get through) and unknown keys are rejected.
 */

import { z } from 'zod'
import { isValidColor } from './colors'
import { FONT_FAMILY_RE, SYSTEM_FONT_STACKS, findThemeFont } from './fonts'
import { getPublicConfig } from '@/lib/config/public'
import { isOwnStorageObject } from '@/lib/storage/refs'

export const WORKSPACE_THEME_SCHEMA_VERSION = 1

// ── primitives ──────────────────────────────────────────────────────────────

export const ColorSchema = z.string().trim().max(64).refine(isValidColor, {
  message: 'Colours must be #rgb, #rrggbb, #rrggbbaa, rgb(), rgba(), hsl() or hsla()',
}).meta({ format: 'color' })

const SHADOW_COLOR_RE = /(?:#[0-9a-f]{3,8}\b|rgba?\([^()]*\)|hsla?\([^()]*\))/gi
const SHADOW_TOKEN_RE = /^(?:inset|0|-?\d{1,3}(?:\.\d+)?(?:px|rem|em))$/

/** `none` or a comma list of box shadows made of lengths, `inset` and accepted colours. */
export function isValidShadow(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 300) return false
  const v = value.trim()
  if (v === 'none') return true
  if (/[;{}\\'"<>]|url\(|var\(|expression/i.test(v)) return false
  for (const layer of v.split(/,(?![^(]*\))/)) {
    const colors = layer.match(SHADOW_COLOR_RE) ?? []
    if (colors.length > 1 || colors.some((c) => !isValidColor(c))) return false
    const rest = layer.replace(SHADOW_COLOR_RE, ' ').trim().split(/\s+/).filter(Boolean)
    if (rest.length < 2 || rest.length > 5 || !rest.every((t) => SHADOW_TOKEN_RE.test(t))) return false
  }
  return true
}

export const ShadowSchema = z.string().trim().refine(isValidShadow, { message: 'Shadows must be `none` or lengths plus one colour per layer' }).meta({ format: 'box-shadow' })

/** Radius in px (9999 = pill). */
const Radius = z.number().int().min(0).max(9999).meta({ unit: 'px', note: '9999 = pill' })

const LetterSpacing = z.string().trim().regex(/^(?:normal|-?0(?:\.\d{1,3})?em)$/, 'Letter spacing must be `normal` or an em value between -1em and 1em')

const Weight = z.number().int().min(100).max(900).refine((w) => w % 100 === 0, { message: 'Font weights are multiples of 100' })

/**
 * An object in one of our own storage `buckets`: a `storage://` reference, the
 * app's /files route, a public base URL configured for the store, or a
 * (legacy) Supabase public URL on our Supabase origin. The tenant-folder
 * check needs the tenant id and is done by the service.
 */
export function isOwnStorageUrl(value: unknown, buckets: readonly string[], supabaseUrl?: string): value is string {
  if (typeof value !== 'string' || value.length > 500) return false
  const config = supabaseUrl === undefined ? undefined : { ...getPublicConfig(), supabaseUrl }
  return isOwnStorageObject(value, buckets, config)
}

const ImageUrl = z.string().refine((v) => isOwnStorageUrl(v, ['logos']), { message: 'Images must be uploads in this workspace’s logos storage' })
const FontUrl = z.string().refine((v) => isOwnStorageUrl(v, ['brand-fonts']) && /\.woff2(?:\?.*)?$/i.test(v), { message: 'Font files must be woff2 uploads in this workspace’s brand-fonts storage' })

// ── fonts ───────────────────────────────────────────────────────────────────

const FamilyName = z.string().trim().regex(FONT_FAMILY_RE, 'Font family names may contain letters, digits, spaces and hyphens only')

export const FontRefSchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('google'),
    family: FamilyName.refine((f) => Boolean(findThemeFont(f)), { message: 'Not a Google Fonts family (any family on fonts.google.com; served from this site)' }),
  }).strict(),
  z.object({
    source: z.literal('system'),
    family: z.enum(Object.keys(SYSTEM_FONT_STACKS) as [string, ...string[]]),
  }).strict(),
  z.object({
    source: z.literal('upload'),
    family: FamilyName,
    url: FontUrl,
  }).strict(),
])
export type FontRef = z.infer<typeof FontRefSchema>

// ── colours ─────────────────────────────────────────────────────────────────

const StatusSchema = z.object({
  todo: ColorSchema, todoBg: ColorSchema,
  progress: ColorSchema, progressBg: ColorSchema,
  blocked: ColorSchema, blockedBg: ColorSchema,
  done: ColorSchema, doneBg: ColorSchema,
  info: ColorSchema, infoBg: ColorSchema,
  warningBg: ColorSchema, dangerBg: ColorSchema, successBg: ColorSchema,
}).strict()

export const PaletteSchema = z.object({
  primary: ColorSchema,
  primaryHover: ColorSchema,
  primaryLight: ColorSchema,
  /** Text on primary fills; derived from the primary (best of white / ink) when omitted. */
  onPrimary: ColorSchema.optional(),
  accent: ColorSchema,
  accentLight: ColorSchema,
  sidebar: ColorSchema,
  sidebarText: ColorSchema,
  sidebarActive: ColorSchema,
  sidebarBorder: ColorSchema,
  /** Wordmark / active item on the sidebar; derived (primary → accent → text, ≥3:1) when omitted. */
  sidebarAccent: ColorSchema.optional(),
  topbar: ColorSchema,
  topbarText: ColorSchema,
  surface: ColorSchema,
  surfaceBorder: ColorSchema,
  cardBg: ColorSchema,
  cardText: ColorSchema,
  mutedText: ColorSchema,
  success: ColorSchema,
  warning: ColorSchema,
  danger: ColorSchema,
  info: ColorSchema,
  status: StatusSchema,
  rowHighlight: ColorSchema,
  rowHighlightStrong: ColorSchema,
  /** Focus ring; the primary when omitted. */
  focusRing: ColorSchema.optional(),
  /** Form control background / border; card background / surface border when omitted. */
  inputBg: ColorSchema.optional(),
  inputBorder: ColorSchema.optional(),
  /** Modal backdrop. */
  overlay: ColorSchema,
  /** Chart series, in order. */
  chart: z.array(ColorSchema).min(6).max(10),
}).strict()
export type ThemePalette = z.infer<typeof PaletteSchema>

// ── chrome (sidebar / topbar / canvas backgrounds) ──────────────────────────

export const GradientSchema = z.object({
  angle: z.number().int().min(0).max(360),
  stops: z.array(z.object({ color: ColorSchema, at: z.number().min(0).max(100) }).strict()).min(2).max(3),
}).strict()

/** Repeating patterns a background can carry: a dot grid, a line grid or diagonal lines. */
export const TEXTURE_PATTERNS = ['dots', 'grid', 'diagonal'] as const

export const TextureSchema = z.object({
  pattern: z.enum(TEXTURE_PATTERNS).meta({ description: 'dots = a dot at every grid point; grid = 1px lines (the website hero\'s grid); diagonal = 1px lines at 45°.' }),
  color: ColorSchema,
  /** Grid spacing in px. */
  size: z.number().int().min(8).max(96).meta({ unit: 'px', description: 'Spacing between dots or grid lines.' }),
  /** Multiplies the colour's own alpha (1 when omitted). */
  opacity: z.number().min(0.02).max(1).optional().meta({ description: 'Strength of the pattern: multiplies the colour\'s alpha.', when_unset: 'The colour as given.' }),
}).strict()

/**
 * Fade for the page-background texture: the pattern shows in an ellipse at
 * the top of the page (behind the page header) and fades into the page
 * background colour below and to the sides, like the website hero's grid.
 */
export const TextureFadeSchema = z.object({
  /** Width of the visible ellipse, % of the page width. */
  width: z.number().int().min(20).max(100).meta({ unit: '%', description: 'Width of the area where the pattern shows, as a share of the page width.' }),
  /** Depth of the visible ellipse from the top of the page, px. */
  height: z.number().int().min(120).max(1600).meta({ unit: 'px', description: 'How far down the page the pattern reaches before it has faded out.' }),
}).strict()

export const CanvasTextureSchema = TextureSchema.extend({
  fade: TextureFadeSchema.optional().meta({ description: 'Fade the pattern out from the top of the page (strongest behind the page header).', when_unset: 'The pattern covers the whole page.' }),
}).strict()

/**
 * A soft radial glow on the page background, positioned from the top of the
 * page so it sits behind the page header and scrolls away with the content.
 * The peak strength is capped (opacity ≤ 0.4) and the text colours are held
 * to their contrast targets on the glow's peak (lib/theme/legibility.ts).
 */
export const CanvasGlowSchema = z.object({
  color: ColorSchema,
  opacity: z.number().min(0.02).max(0.4).meta({ description: 'Peak strength (0.02–0.4) at the centre; fades to nothing at the edge.' }),
  /** Centre, % of the page width from the left. */
  x: z.number().min(0).max(100).meta({ unit: '%', description: 'Centre, as a share of the page width from the left.' }),
  /** Centre, px from the top of the page. */
  y: z.number().int().min(0).max(1200).meta({ unit: 'px', description: 'Centre, from the top of the page.' }),
  /** Horizontal / vertical radius in px. */
  width: z.number().int().min(80).max(1600).meta({ unit: 'px', description: 'Horizontal radius.' }),
  height: z.number().int().min(80).max(1200).meta({ unit: 'px', description: 'Vertical radius.' }),
}).strict()

export type CanvasGlowValue = z.infer<typeof CanvasGlowSchema>

export const CanvasChromeSchema = z.object({
  texture: CanvasTextureSchema.optional().meta({ description: 'A dot or line-grid pattern over the page background, optionally faded out from the top.' }),
  glows: z.array(CanvasGlowSchema).max(3).optional().meta({ description: 'Up to three soft radial glows near the top of the page (behind the page header). Static: drawn once and scroll with the page.' }),
}).strict()

/**
 * The sidebar's pattern background (chrome.sidebar.splash): the page
 * background's pieces on the sidebar — a dots, grid or diagonal pattern
 * (optionally faded out from the top: `fade` width is a share of the sidebar
 * width, height how far down it reaches) and up to two soft glows (x % across
 * the sidebar, y px from its top). Drawn over the sidebar's own background
 * (solid, gradient or texture); the sidebar text is held to its contrast
 * targets on the glow peaks and pattern lines.
 */
export const SidebarSplashSchema = z.object({
  texture: CanvasTextureSchema.optional().meta({ description: 'A dots, grid or diagonal pattern over the sidebar, optionally fading out from the top.' }),
  glows: z.array(CanvasGlowSchema).max(2).optional().meta({ description: 'Up to two soft radial glows on the sidebar (x % across, y px from the top).' }),
}).strict()

const BackgroundStyle = z.enum(['solid', 'gradient', 'texture'])

const SurfaceChrome = z.object({
  /** solid = the palette colour; gradient = `gradient`; texture = dots / grid over the gradient (or the solid colour). */
  style: BackgroundStyle,
  gradient: GradientSchema.optional(),
  texture: TextureSchema.optional(),
}).strict()

export const SidebarChromeSchema = SurfaceChrome.extend({
  glow1: ColorSchema,
  glow2: ColorSchema,
  hoverBg: ColorSchema,
  brandColor: ColorSchema,
  /** Floating illustrations + glows: off, on (for dark sidebars), light (recoloured for light sidebars). */
  decorations: z.enum(['off', 'on', 'light']),
  /** Illustration colour for `light` decorations. */
  decorationColor: ColorSchema.optional(),
  /** Pattern and glows over the sidebar background (optional). */
  splash: SidebarSplashSchema.optional().meta({ description: 'Pattern background for the sidebar: a dots / grid / diagonal pattern (optionally fading out from the top) and up to two glows, over the sidebar\'s own background.', when_unset: 'No pattern or glows.' }),
}).strict()

/**
 * Top bar text (B4): font family (the theme's body or display font), size in
 * px and weight. All optional: a theme without it keeps the app's defaults.
 */
export const TopbarTextSchema = z.object({
  font: z.enum(['sans', 'display']).optional().meta({ description: 'sans = typography.sans (body), display = typography.display.' }),
  size: z.number().min(12).max(18).optional().meta({ unit: 'px', description: 'Text size of breadcrumbs and search in the top bar.' }),
  weight: Weight.optional(),
}).strict()

/**
 * An accent line along the top bar's bottom edge (the website header's
 * hairline): one colour, or a two-colour gradient, optionally fading out at
 * both ends. Decorative, drawn over the bar's border; it carries no text, so
 * it has no contrast target.
 */
export const TopbarEdgeSchema = z.object({
  color: ColorSchema.meta({ description: 'Line colour (the left half when color2 is set).' }),
  color2: ColorSchema.optional().meta({ description: 'Second colour: the line runs from color to color2.', when_unset: 'One colour.' }),
  opacity: z.number().min(0.1).max(1).meta({ description: 'Strength of the line (0.1–1).' }),
  /** Line thickness in px. */
  width: z.number().int().min(1).max(3).optional().meta({ unit: 'px', description: 'Thickness of the line.', when_unset: '1px.' }),
  fade: z.boolean().meta({ description: 'Fade the line out toward both ends (like the website header) instead of running edge to edge.' }),
}).strict()

export const TopbarChromeSchema = SurfaceChrome.extend({
  /** Top bar text: font, size, weight (optional). */
  text: TopbarTextSchema.optional(),
  /** Accent line along the bottom edge (optional). */
  edge: TopbarEdgeSchema.optional().meta({ description: 'An accent line along the top bar\'s bottom edge, like the website header.', when_unset: 'The plain hairline border.' }),
}).strict()

export const ChromeSchema = z.object({
  sidebar: SidebarChromeSchema,
  topbar: TopbarChromeSchema,
  /** Main content area: optional texture (dots or grid, optionally faded) and glows over the surface colour. */
  canvas: CanvasChromeSchema,
}).strict()

// ── the theme ───────────────────────────────────────────────────────────────

/** Built-in canvas effects that the model can't express (kept as CSS keyed by name). */
export const DECORATION_PRESETS = ['dawn', 'nebula'] as const

export const WorkspaceThemeSchema = z.object({
  meta: z.object({
    name: z.string().trim().min(1).max(80).regex(/^[^<>{}]*$/, 'Name may not contain <, >, { or }'),
    /** Built-in template this theme started from (informational; THEMES id). */
    basePreset: z.string().regex(/^[a-z0-9-]{1,40}$/).optional(),
    /** auto = follow the OS light/dark setting; light/dark force one palette. */
    mode: z.enum(['auto', 'light', 'dark']).meta({ description: 'Light / dark: auto follows each member\'s OS setting; light or dark forces one palette for everyone.' }),
    schemaVersion: z.literal(WORKSPACE_THEME_SCHEMA_VERSION),
    decorationPreset: z.enum(DECORATION_PRESETS).optional(),
  }).strict(),
  colors: z.object({
    light: PaletteSchema.meta({ description: 'The light palette.' }),
    dark: PaletteSchema.meta({ description: 'The dark palette (used in dark mode: mode dark, or auto with a dark OS).' }),
  }).strict().meta({ description: 'Colours per mode. Text below its contrast target is raised when drawn; button / navigation text below 3:1 is refused.' }),
  typography: z.object({
    sans: FontRefSchema.meta({ description: 'Body font.' }),
    display: FontRefSchema.meta({ description: 'Display / heading font (used for h1 / h2 when headingFont is display).' }),
    mono: FontRefSchema.meta({ description: 'Monospace font (code, ids).' }),
    weights: z.object({
      normal: Weight,
      medium: Weight,
      semibold: Weight,
      bold: Weight,
      /** Page-title weight; headings keep their own classes when omitted. */
      heading: Weight.optional(),
    }).strict(),
    /** Root font size in px — rem-based sizes scale with it (16 = browser default). */
    baseSize: z.number().min(12).max(20).meta({ unit: 'px', description: 'Root font size; rem sizes scale with it.' }),
    /** Which family h1/h2 use. `sans` leaves headings alone. */
    headingFont: z.enum(['sans', 'display']).meta({ description: 'Which family page headings use: display = typography.display.' }),
    headingLetterSpacing: LetterSpacing.meta({ description: 'Heading letter spacing: normal or an em value (-1em to 1em).' }),
    uppercaseLabels: z.boolean().meta({ description: 'Upper-case form labels.' }),
  }).strict().meta({ description: 'Fonts, weights and sizes.' }),
  shape: z.object({
    cardRadius: Radius,
    buttonRadius: Radius.meta({ description: 'Button corners in px: 0 square, 6–10 rounded, 9999 pill.' }),
    inputRadius: Radius,
    badgeRadius: Radius,
    dialogRadius: Radius,
  }).strict(),
  shadows: z.object({
    sm: ShadowSchema,
    md: ShadowSchema,
    lg: ShadowSchema,
    xl: ShadowSchema,
    card: ShadowSchema,
  }).strict().meta({ description: 'Elevation. `none` or box shadows built from lengths and one colour per layer (no url(), var() or other CSS). Suggested values: see shadow_presets.' }),
  layout: z.object({
    density: z.enum(['compact', 'comfortable', 'spacious']).meta({ description: 'Row, control and navigation heights across the app (forms keep 40px controls).' }),
    sidebarWidth: z.number().int().min(200).max(360),
    topbarHeight: z.number().int().min(48).max(72),
  }).strict(),
  chrome: ChromeSchema.meta({ description: 'Sidebar, top bar and page (canvas) backgrounds: solid, gradient or a dot / grid texture; the page can also carry soft glows and a grid that fades out below the page header.' }),
  branding: z.object({
    logoLight: ImageUrl.optional(),
    logoDark: ImageUrl.optional(),
    favicon: ImageUrl.optional(),
    wordmark: z.string().trim().max(40).regex(/^[^<>{}]*$/).optional(),
  }).strict().meta({ description: 'Logos (uploads in this workspace\'s logos storage) and the wordmark.' }),
}).strict()

export type WorkspaceTheme = z.infer<typeof WorkspaceThemeSchema>
export type ThemeMode = 'light' | 'dark'

/** Largest stored theme (bytes of JSON) the service accepts. */
export const MAX_THEME_BYTES = 64 * 1024

export function formatThemeIssues(error: z.ZodError): string {
  return error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'theme'}: ${i.message}`).join('; ')
}
