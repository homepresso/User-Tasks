/**
 * Built-in themes as WorkspaceThemes.
 *
 * The 37 legacy THEMES (lib/themes.ts) plus the 6 marketplace THEME_PRESETS
 * are the designer's starting templates. A large part of their look used to
 * live in app/globals.css keyed by `html[data-theme="<id>"]` (sidebar
 * gradients and dot textures, glows, row highlights, the Noir status palette,
 * Fraunces headings, the paper dot grid). PRESET_EXTRAS carries those values
 * so the converted theme renders the same through the generic CSS; only the
 * Dawn / Nebula canvas effects stay as named CSS (`meta.decorationPreset`).
 *
 * Colours start from the legacy themeToCSS() output and then go through the
 * legibility pass (lib/theme/legibility.ts), so every template meets the
 * contrast pairs in lib/theme/contrast.ts in both modes. Every light theme
 * (and marketplace preset) carries its own dark palette (`dark`), so members
 * in dark mode get a dark workspace; a theme without one would use its one
 * palette in both modes — the legacy dark-OS rule darkened only primaryLight /
 * accentLight, which put near-black washes under dark text on light cards.
 * Dark cards get the dark status palette.
 */

import { CARD_SHADOWS, DEFAULT_COMPONENTS, THEMES, THEME_PRESETS, themeToCSS, type Theme, type ThemeComponents } from '@/lib/themes'
import { CHART_PALETTES } from '@/lib/report-sources'
import { isDarkColor } from './colors'
import { legiblePalette } from './legibility'
import {
  WORKSPACE_THEME_SCHEMA_VERSION, WorkspaceThemeSchema,
  type CanvasGlowValue, type ThemePalette, type WorkspaceTheme,
} from './schema'

type SidebarChrome = WorkspaceTheme['chrome']['sidebar']
type Gradient = NonNullable<SidebarChrome['gradient']>
type Status = ThemePalette['status']

/** The platform default (fallback for unreadable rows, public pages, new workspaces via seed_workspace_theme): the UserTasks website look (USERTASKS_SITE_PRESET_ID, below). */
export const DEFAULT_THEME_PRESET_ID = 'usertasks-site'

export const DEFAULT_STATUS: Status = {
  todo: '#5B6770', todoBg: 'rgba(91,103,112,0.12)',
  progress: '#A6721C', progressBg: 'rgba(166,114,28,0.14)',
  blocked: '#B23A2E', blockedBg: 'rgba(178,58,46,0.12)',
  done: '#4F7A5B', doneBg: 'rgba(79,122,91,0.14)',
  info: '#8A6D45', infoBg: 'rgba(138,109,69,0.14)',
  warningBg: 'rgba(178,138,30,0.14)', dangerBg: 'rgba(176,64,42,0.14)', successBg: 'rgba(91,119,87,0.16)',
}

// Noir (and every dark card): lightened so dots/badges clear 4.5:1 on dark cards.
const NOIR_STATUS: Status = {
  todo: '#A29A89', todoBg: 'rgba(162,154,137,0.16)',
  progress: '#D9A441', progressBg: 'rgba(217,164,65,0.16)',
  blocked: '#D07A6A', blockedBg: 'rgba(208,122,106,0.16)',
  done: '#7FA98A', doneBg: 'rgba(127,169,138,0.18)',
  info: '#C7A575', infoBg: 'rgba(199,165,117,0.16)',
  warningBg: 'rgba(217,164,65,0.16)', dangerBg: 'rgba(208,122,106,0.16)', successBg: 'rgba(127,169,138,0.18)',
}

export const DEFAULT_SHADOWS: WorkspaceTheme['shadows'] = {
  sm: '0 1px 2px rgba(0,0,0,0.04), 0 1px 1px rgba(0,0,0,0.02)',
  md: '0 2px 8px rgba(0,0,0,0.06), 0 1px 3px rgba(0,0,0,0.04)',
  lg: '0 8px 24px rgba(0,0,0,0.08), 0 2px 8px rgba(0,0,0,0.04)',
  xl: '0 16px 48px rgba(0,0,0,0.12), 0 4px 16px rgba(0,0,0,0.06)',
  card: CARD_SHADOWS.sm,
}

/**
 * Platform default families: Inter (UI), Fraunces (display, public brand
 * moments only), JetBrains Mono (code). Before the UI foundations pass the
 * defaults were DM Sans / Space Mono — LEGACY_DEFAULT_TYPOGRAPHY, which the
 * stored-theme migration (supabase/migrations/20261221000000_theme_defaults_refresh.sql)
 * recognises as "never customised".
 */
export const DEFAULT_TYPOGRAPHY = {
  sans: { source: 'google', family: 'Inter' },
  display: { source: 'google', family: 'Fraunces' },
  mono: { source: 'google', family: 'JetBrains Mono' },
} as const satisfies Record<'sans' | 'display' | 'mono', WorkspaceTheme['typography']['sans']>

export const LEGACY_DEFAULT_TYPOGRAPHY = {
  sans: { source: 'google', family: 'DM Sans' },
  mono: { source: 'google', family: 'Space Mono' },
} as const

export const DEFAULT_CHART_COLORS: string[] = [...CHART_PALETTES[0].colors]
export const DEFAULT_OVERLAY = 'rgba(0,0,0,0.5)'

interface PresetExtras {
  sidebar?: { gradient: Gradient }
  glows?: [glow1: string, glow2: string, hoverBg: string, brandColor: string]
  decorations?: SidebarChrome['decorations']
  decorationColor?: string
  rows?: [string, string]
  status?: Status
  canvasDots?: { color: string; size: number }
  displayHeadings?: boolean
  decorationPreset?: WorkspaceTheme['meta']['decorationPreset']
}

const g3 = (angle: number, a: string, b: string, c: string, mid = 50): Gradient => ({
  angle, stops: [{ color: a, at: 0 }, { color: b, at: mid }, { color: c, at: 100 }],
})

const NAVY = g3(135, '#0F172A', '#1B2A4A', '#0F172A')
const TEAL_LIGHT = g3(135, '#FFFFFF', '#F0FDFA', '#FFFFFF')
const W08 = 'rgba(255,255,255,0.08)'
const NONE = 'rgba(0,0,0,0)'
const MINIMAL_GLOWS: PresetExtras['glows'] = [NONE, NONE, 'rgba(255,255,255,0.06)', '#FFFFFF']
const TEAL_ROWS: [string, string] = ['rgba(20,184,166,0.08)', 'rgba(20,184,166,0.14)']
const TEAL_ROWS_STRONG: [string, string] = ['rgba(20,184,166,0.10)', 'rgba(20,184,166,0.18)']
const rows = (rgb: string): [string, string] => [`rgba(${rgb},0.08)`, `rgba(${rgb},0.14)`]
// The brand trio (Gallery / Atelier / Noir) used to carry a sidebar gradient,
// a dot texture on the sidebar and canvas, and Fraunces page titles. Since the
// UI foundations pass (docs/design/ui-polish-spec.md §2.1, §4.1) they are solid
// and calm: Inter headings, no textures. The schema still supports all three,
// so a custom theme that sets them keeps them.
export const PRESET_EXTRAS: Record<string, PresetExtras> = {
  basecamp: {},
  trailside: {},
  'night-drive': {
    rows: ['rgba(242,239,231,0.05)', 'rgba(242,239,231,0.10)'], status: NOIR_STATUS,
  },
  default: { sidebar: { gradient: NAVY }, decorations: 'on', rows: TEAL_ROWS },
  dawn: {
    sidebar: { gradient: NAVY }, decorations: 'on', rows: TEAL_ROWS,
    glows: ['rgba(20,184,166,0.15)', 'rgba(99,102,241,0.08)', W08, '#FFFFFF'], decorationPreset: 'dawn',
  },
  nebula: {
    sidebar: { gradient: NAVY }, decorations: 'on', rows: TEAL_ROWS_STRONG,
    glows: ['rgba(20,184,166,0.15)', 'rgba(99,102,241,0.08)', W08, '#FFFFFF'], decorationPreset: 'nebula',
  },
  aurora: {
    sidebar: { gradient: TEAL_LIGHT }, decorations: 'light', decorationColor: '#0D9488', rows: TEAL_ROWS,
    glows: ['rgba(20,184,166,0.20)', 'rgba(13,148,136,0.10)', 'rgba(15,23,42,0.06)', '#0F172A'],
  },
  eclipse: {
    sidebar: { gradient: TEAL_LIGHT }, decorations: 'light', decorationColor: '#0D9488', rows: TEAL_ROWS_STRONG,
    glows: ['rgba(20,184,166,0.20)', 'rgba(13,148,136,0.10)', 'rgba(15,23,42,0.06)', '#0F172A'],
  },
  ultraviolet: {
    sidebar: { gradient: g3(135, '#13102B', '#241B4A', '#13102B') },
    glows: ['rgba(167,139,250,0.22)', 'rgba(232,121,249,0.12)', W08, '#FFFFFF'],
  },
  abyss: {
    sidebar: { gradient: g3(160, '#020D1C', '#07305C', '#020D1C', 55) },
    glows: ['rgba(34,211,238,0.20)', 'rgba(56,189,248,0.10)', W08, '#FFFFFF'],
  },
  aurum: {
    sidebar: { gradient: g3(135, '#141210', '#2A2118', '#141210') },
    glows: ['rgba(202,138,4,0.20)', 'rgba(250,204,21,0.08)', W08, '#FFFFFF'],
  },
  sakura: {
    sidebar: { gradient: g3(150, '#2B0A1C', '#4A1230', '#2B0A1C') },
    glows: ['rgba(236,72,153,0.20)', 'rgba(190,24,93,0.10)', W08, '#FFFFFF'],
  },
  ember: {
    sidebar: { gradient: g3(135, '#1C1917', '#2D1F1A', '#1C1917') }, decorations: 'on',
    glows: ['rgba(249,115,22,0.18)', 'rgba(234,88,12,0.10)', W08, '#FFFFFF'], rows: rows('249,115,22'),
  },
  'ember-minimal': { glows: MINIMAL_GLOWS, rows: rows('249,115,22') },
  'ember-dawn': {
    sidebar: { gradient: g3(135, '#FFFFFF', '#FFF7ED', '#FFFFFF') }, decorations: 'light', decorationColor: '#EA580C',
    glows: ['rgba(249,115,22,0.22)', 'rgba(234,88,12,0.12)', 'rgba(28,25,23,0.05)', '#1C1917'], rows: rows('249,115,22'),
  },
  sage: {
    sidebar: { gradient: g3(135, '#0F1B17', '#152A21', '#0F1B17') }, decorations: 'on',
    glows: ['rgba(5,150,105,0.20)', 'rgba(4,120,87,0.10)', W08, '#FFFFFF'], rows: rows('5,150,105'),
  },
  'sage-minimal': { glows: MINIMAL_GLOWS, rows: rows('5,150,105') },
  'sage-dawn': {
    sidebar: { gradient: g3(135, '#FFFFFF', '#ECFDF5', '#FFFFFF') }, decorations: 'light', decorationColor: '#047857',
    glows: ['rgba(5,150,105,0.22)', 'rgba(4,120,87,0.12)', 'rgba(15,27,23,0.05)', '#0F1B17'], rows: rows('5,150,105'),
  },
  lagoon: {
    sidebar: { gradient: g3(135, '#0B1724', '#0F2333', '#0B1724') }, decorations: 'on',
    glows: ['rgba(13,148,136,0.22)', 'rgba(15,118,110,0.10)', W08, '#FFFFFF'], rows: rows('13,148,136'),
  },
  'lagoon-minimal': { glows: MINIMAL_GLOWS, rows: rows('13,148,136') },
  'lagoon-dawn': {
    sidebar: { gradient: TEAL_LIGHT }, decorations: 'light', decorationColor: '#0F766E',
    glows: ['rgba(13,148,136,0.22)', 'rgba(15,118,110,0.12)', 'rgba(11,23,36,0.05)', '#0B1724'], rows: rows('13,148,136'),
  },
  silver: {
    sidebar: { gradient: g3(135, '#1E293B', '#2A3A52', '#1E293B') }, decorations: 'on',
    glows: ['rgba(148,163,184,0.18)', 'rgba(100,116,139,0.10)', W08, '#FFFFFF'], rows: rows('71,85,105'),
  },
  'silver-minimal': { glows: MINIMAL_GLOWS, rows: rows('71,85,105') },
  'silver-dawn': {
    sidebar: { gradient: g3(135, '#FFFFFF', '#F1F5F9', '#FFFFFF') }, decorations: 'light', decorationColor: '#475569',
    glows: ['rgba(148,163,184,0.22)', 'rgba(71,85,105,0.12)', 'rgba(15,23,42,0.05)', '#0F172A'], rows: rows('71,85,105'),
  },
  onyx: {
    sidebar: { gradient: g3(135, '#0A0A0A', '#18181B', '#0A0A0A') }, decorations: 'on',
    glows: ['rgba(212,212,216,0.14)', 'rgba(161,161,170,0.08)', W08, '#FFFFFF'], rows: rows('55,65,81'),
  },
  'onyx-minimal': { glows: MINIMAL_GLOWS, rows: rows('55,65,81') },
  'onyx-dawn': {
    sidebar: { gradient: g3(135, '#FAFAFA', '#F4F4F5', '#FAFAFA') }, decorations: 'light', decorationColor: '#18181B',
    glows: ['rgba(161,161,170,0.18)', 'rgba(113,113,122,0.10)', 'rgba(10,10,10,0.05)', '#0A0A0A'], rows: rows('55,65,81'),
  },
}

const ROOT_GLOWS: NonNullable<PresetExtras['glows']> = ['rgba(176,138,84,0.12)', 'rgba(243,239,231,0.05)', W08, '#FFFFFF']
const ROOT_ROWS: [string, string] = ['rgba(176,138,84,0.10)', 'rgba(176,138,84,0.18)']

const FONT_SCALE_PX: Record<string, number> = { sm: 15, base: 16, lg: 17 }

function paletteFromLegacy(theme: Theme, dark: boolean, extras: PresetExtras): ThemePalette {
  const css = themeToCSS(theme, dark && Boolean(theme.dark))
  const onPrimary = dark ? theme.dark?.onPrimary : undefined
  const status = extras.status ?? (isDarkColor(css['--theme-card-bg']) ? NOIR_STATUS : DEFAULT_STATUS)
  const [rowHighlight, rowHighlightStrong] = extras.rows ?? ROOT_ROWS
  return {
    primary: css['--theme-primary'],
    primaryHover: css['--theme-primary-hover'],
    primaryLight: css['--theme-primary-light'],
    ...(onPrimary ? { onPrimary } : {}),
    accent: css['--theme-accent'],
    accentLight: css['--theme-accent-light'],
    sidebar: css['--theme-sidebar'],
    sidebarText: css['--theme-sidebar-text'],
    sidebarActive: css['--theme-sidebar-active'],
    sidebarBorder: css['--theme-sidebar-border'],
    topbar: css['--theme-topbar'],
    topbarText: css['--theme-topbar-text'],
    surface: css['--theme-surface'],
    surfaceBorder: css['--theme-surface-border'],
    cardBg: css['--theme-card-bg'],
    cardText: css['--theme-card-text'],
    mutedText: css['--theme-muted-text'],
    success: css['--theme-success'],
    warning: css['--theme-warning'],
    danger: css['--theme-danger'],
    info: status.info,
    status: { ...status },
    rowHighlight,
    rowHighlightStrong,
    overlay: DEFAULT_OVERLAY,
    chart: [...DEFAULT_CHART_COLORS],
  }
}

function legacyToWorkspaceTheme(theme: Theme, extras: PresetExtras, basePreset?: string): WorkspaceTheme {
  const comp: ThemeComponents = { ...DEFAULT_COMPONENTS, ...(theme.components ?? {}) }
  const px = (v: string) => Math.min(9999, Math.max(0, parseInt(v, 10) || 0))
  const [glow1, glow2, hoverBg, brandColor] = extras.glows ?? ROOT_GLOWS
  // Dot textures are no longer part of any built-in look (calm canvas, §4.1);
  // the decorated presets keep their sidebar gradients.
  const chrome: WorkspaceTheme['chrome'] = {
    sidebar: {
      style: extras.sidebar ? 'gradient' : 'solid',
      ...(extras.sidebar ? { gradient: extras.sidebar.gradient } : {}),
      glow1, glow2, hoverBg, brandColor,
      decorations: extras.decorations ?? 'off',
      ...(extras.decorationColor ? { decorationColor: extras.decorationColor } : {}),
    },
    topbar: { style: 'solid' },
    canvas: extras.canvasDots ? { texture: { pattern: 'dots', ...extras.canvasDots } } : {},
  }
  return {
    meta: {
      name: theme.name,
      ...(basePreset ? { basePreset } : {}),
      mode: theme.mode ?? 'auto',
      schemaVersion: WORKSPACE_THEME_SCHEMA_VERSION,
      ...(extras.decorationPreset ? { decorationPreset: extras.decorationPreset } : {}),
    },
    colors: {
      light: legiblePalette(paletteFromLegacy(theme, false, extras), chrome),
      dark: legiblePalette(paletteFromLegacy(theme, true, extras), chrome),
    },
    typography: {
      sans: { ...DEFAULT_TYPOGRAPHY.sans },
      display: { ...DEFAULT_TYPOGRAPHY.display },
      mono: { ...DEFAULT_TYPOGRAPHY.mono },
      weights: { normal: 400, medium: 500, semibold: 600, bold: 700 },
      baseSize: FONT_SCALE_PX[comp.fontSize] ?? 16,
      headingFont: extras.displayHeadings ? 'display' : 'sans',
      headingLetterSpacing: extras.displayHeadings ? '-0.015em' : 'normal',
      uppercaseLabels: false,
    },
    shape: {
      cardRadius: px(comp.borderRadius),
      buttonRadius: px(comp.buttonRadius),
      inputRadius: px(comp.inputRadius),
      badgeRadius: 4,
      dialogRadius: Math.max(12, px(comp.borderRadius)),
    },
    shadows: { ...DEFAULT_SHADOWS, card: CARD_SHADOWS[comp.cardShadow] ?? CARD_SHADOWS.sm },
    layout: { density: 'comfortable', sidebarWidth: px(comp.sidebarWidth) || 240, topbarHeight: 48 },
    chrome,
    branding: {},
  }
}

// ── UserTasks (the website look) ────────────────────────────────────────────

/** Website design tokens (components/site/tokens.css) the UserTasks preset is built from. */
const SITE = {
  n950: '#0B0E13', n900: '#12161D', n850: '#181D25', n800: '#1F2530', n700: '#2D3440', n600: '#434B58',
  n500: '#5D6573', n400: '#8A919D', n300: '#B5BBC4', n200: '#D9DDE3', n100: '#ECEEF1', n50: '#F6F7F9', n0: '#FFFFFF',
  accent: '#E8B266', accentHover: '#F2C988', accentInk: '#7A4E0F', onAccent: '#0B0E13',
  coral: '#D98E5A', violet: '#8B7CF6',
} as const

export const USERTASKS_SITE_PRESET_ID = 'usertasks-site'
/** UserTasks with the website hero on the sidebar too (grid pattern and glows, chrome.sidebar.splash). */
export const USERTASKS_GRID_PRESET_ID = 'usertasks-grid'

/**
 * Defaults for a new page texture, fade and glows (theme designer → Page
 * background): the website splash, toned down so text on the built-in
 * palettes stays at its contrast target on it (the text is still checked on
 * whatever the theme ends up with, lib/theme/contrast.ts).
 */
export const CANVAS_TEXTURE_DEFAULT = { pattern: 'grid', color: SITE.n400, opacity: 0.1, size: 44 } as const satisfies NonNullable<WorkspaceTheme['chrome']['canvas']['texture']>
export const CANVAS_FADE_DEFAULT = { width: 80, height: 440 } as const
export const CANVAS_GLOW_DEFAULTS: CanvasGlowValue[] = [
  { color: SITE.accent, opacity: 0.12, x: 40, y: 72, width: 576, height: 300 },
  { color: SITE.violet, opacity: 0.08, x: 94, y: 220, width: 300, height: 260 },
  { color: SITE.coral, opacity: 0.08, x: 8, y: 160, width: 320, height: 240 },
]

/** Defaults for a new sidebar pattern background (theme designer → Sidebar pattern & glows): UserTasks Grid's. */
export const SIDEBAR_TEXTURE_DEFAULT = { pattern: 'grid', color: SITE.n400, opacity: 0.16, size: 32 } as const satisfies NonNullable<WorkspaceTheme['chrome']['canvas']['texture']>
export const SIDEBAR_FADE_DEFAULT = { width: 100, height: 560 } as const
export const SIDEBAR_GLOW_DEFAULTS: CanvasGlowValue[] = [
  { color: SITE.accent, opacity: 0.18, x: 18, y: 56, width: 260, height: 220 },
  { color: SITE.violet, opacity: 0.14, x: 92, y: 520, width: 220, height: 280 },
]

/** The UserTasks preset's own splash: stronger, its palettes are tuned for it. */
const SITE_SPLASH: WorkspaceTheme['chrome']['canvas'] = {
  glows: [
    { color: SITE.accent, opacity: 0.22, x: 40, y: 72, width: 576, height: 300 },
    { color: SITE.violet, opacity: 0.12, x: 94, y: 220, width: 300, height: 260 },
  ],
  texture: { pattern: 'grid', color: SITE.n400, opacity: 0.14, size: 44, fade: { width: 80, height: 440 } },
}

/**
 * The UserTasks website as a workspace theme: charcoal and white surfaces,
 * brand amber for primary actions, Inter for headings and body, a near-black
 * sidebar and top bar like the site's dark nav (the top bar carries the site
 * header's amber-to-violet hairline, chrome.topbar.edge), and the hero splash on the page
 * background — a warm amber glow and a violet one behind the page header
 * plus the 44px grid fading out below it (chrome.canvas). The website's
 * amber-to-violet text gradient has no place in the theme model (no gradient
 * buttons or headings), so it is not used.
 */
function usertasksSiteTheme(): WorkspaceTheme {
  const sidebarDark = SITE.n950
  const chrome: WorkspaceTheme['chrome'] = {
    sidebar: {
      style: 'gradient',
      gradient: { angle: 180, stops: [{ color: SITE.n950, at: 0 }, { color: SITE.n900, at: 100 }] },
      glow1: 'rgba(232,178,102,0.16)', glow2: 'rgba(139,124,246,0.10)', hoverBg: 'rgba(255,255,255,0.06)', brandColor: SITE.n0,
      decorations: 'off',
    },
    // The website header: the near-black bar (the sidebar's top colour, so the two read as one
    // piece) with the amber-to-violet hairline fading out at both ends along its bottom edge.
    topbar: { style: 'solid', edge: { color: SITE.accent, color2: SITE.violet, opacity: 0.7, fade: true } },
    canvas: {
      // The hero splash, calmer: the glows are a little weaker than on the dark hero.
      glows: SITE_SPLASH.glows!.map((g) => ({ ...g })),
      texture: { ...SITE_SPLASH.texture!, fade: { ...SITE_SPLASH.texture!.fade! } },
    },
  }
  const rowWash: [string, string] = ['rgba(232,178,102,0.10)', 'rgba(232,178,102,0.18)']
  // Values already at their contrast targets (the legibility pass leaves them as they are):
  // muted text is a shade darker than the site's n-500 so it reads on the amber glow.
  const light: ThemePalette = {
    primary: SITE.accent, primaryHover: SITE.accentHover, primaryLight: 'rgba(232,178,102,0.16)', onPrimary: SITE.onAccent,
    accent: SITE.accentInk, accentLight: 'rgba(122,78,15,0.10)',
    sidebar: sidebarDark, sidebarText: SITE.n200, sidebarActive: 'rgba(232,178,102,0.16)', sidebarBorder: 'rgba(255,255,255,0.08)',
    sidebarAccent: SITE.accent,
    topbar: SITE.n950, topbarText: SITE.n100,
    surface: SITE.n50, surfaceBorder: SITE.n200, cardBg: SITE.n0, cardText: SITE.n950, mutedText: '#575F6C',
    inputBg: SITE.n0, inputBorder: SITE.n300, focusRing: '#B07A2C',
    success: '#386D49', warning: '#8D5D12', danger: '#B23A2E', info: '#4857D3',
    status: { ...DEFAULT_STATUS, progress: '#875D17', done: '#466C51', info: '#4857D3', infoBg: 'rgba(76,91,212,0.12)' },
    rowHighlight: rowWash[0], rowHighlightStrong: rowWash[1],
    overlay: 'rgba(11,14,19,0.55)',
    chart: [SITE.accentInk, '#6E5BD8', '#D37C3F', '#2F8F83', '#4C5BD4', '#B0476A', '#8A919D', '#C08A2E'],
  }
  const dark: ThemePalette = {
    primary: SITE.accent, primaryHover: SITE.accentHover, primaryLight: 'rgba(232,178,102,0.14)', onPrimary: SITE.onAccent,
    accent: SITE.accentHover, accentLight: 'rgba(242,201,136,0.12)',
    sidebar: '#080A0E', sidebarText: SITE.n200, sidebarActive: 'rgba(232,178,102,0.16)', sidebarBorder: 'rgba(255,255,255,0.08)',
    sidebarAccent: SITE.accent,
    topbar: SITE.n950, topbarText: SITE.n100,
    surface: SITE.n950, surfaceBorder: SITE.n800, cardBg: SITE.n900, cardText: SITE.n100, mutedText: SITE.n300,
    inputBg: SITE.n850, inputBorder: SITE.n700, focusRing: SITE.accent,
    success: '#7FA98A', warning: '#D9A441', danger: '#E08A7A', info: '#A99CF8',
    status: { ...NOIR_STATUS, info: '#A99CF8', infoBg: 'rgba(169,156,248,0.16)' },
    rowHighlight: 'rgba(232,178,102,0.08)', rowHighlightStrong: 'rgba(232,178,102,0.14)',
    overlay: 'rgba(0,0,0,0.6)',
    chart: [SITE.accent, SITE.violet, SITE.coral, '#5FC4B4', '#7C8CF0', '#E07FA0', SITE.n300, '#F2C988'],
  }
  return {
    meta: { name: 'UserTasks', basePreset: USERTASKS_SITE_PRESET_ID, mode: 'light', schemaVersion: WORKSPACE_THEME_SCHEMA_VERSION },
    colors: { light: legiblePalette(light, chrome), dark: legiblePalette(dark, chrome) },
    typography: {
      sans: { source: 'google', family: 'Inter' },
      display: { source: 'google', family: 'Inter' },
      mono: { ...DEFAULT_TYPOGRAPHY.mono },
      weights: { normal: 400, medium: 500, semibold: 600, bold: 700, heading: 600 },
      baseSize: 16,
      headingFont: 'sans',
      headingLetterSpacing: '-0.015em',
      uppercaseLabels: false,
    },
    shape: { cardRadius: 10, buttonRadius: 6, inputRadius: 6, badgeRadius: 4, dialogRadius: 14 },
    shadows: { ...DEFAULT_SHADOWS, card: '0 1px 2px rgba(11,14,19,0.06)' },
    layout: { density: 'comfortable', sidebarWidth: 240, topbarHeight: 48 },
    chrome,
    branding: {},
  }
}

/**
 * The sidebar of UserTasks Grid: the website hero's grid on the near-black
 * sidebar, strongest at the top and fading out downwards, with a warm amber
 * glow behind the wordmark and the first items and a faint violet one lower
 * down (chrome.sidebar.splash).
 */
const SITE_SIDEBAR_SPLASH: NonNullable<WorkspaceTheme['chrome']['sidebar']['splash']> = {
  texture: { ...SIDEBAR_TEXTURE_DEFAULT, fade: { ...SIDEBAR_FADE_DEFAULT } },
  glows: SIDEBAR_GLOW_DEFAULTS.map((g) => ({ ...g })),
}

/** UserTasks Grid: the UserTasks theme with the hero's grid and glows on the sidebar too. */
function usertasksGridTheme(): WorkspaceTheme {
  const base = usertasksSiteTheme()
  const chrome: WorkspaceTheme['chrome'] = {
    ...base.chrome,
    sidebar: { ...base.chrome.sidebar, splash: structuredClone(SITE_SIDEBAR_SPLASH) },
  }
  return {
    ...base,
    meta: { ...base.meta, name: 'UserTasks Grid', basePreset: USERTASKS_GRID_PRESET_ID },
    // The legibility pass runs again with the sidebar pattern: the active item's amber label is lifted a
    // shade (#EEC58C) so it stays AA over the amber glow under the active wash.
    colors: { light: legiblePalette(base.colors.light, chrome), dark: legiblePalette(base.colors.dark, chrome) },
    chrome,
  }
}

/** Built-in themes defined directly as WorkspaceThemes (not converted from lib/themes.ts). */
const NATIVE_PRESETS: Record<string, { name: string; description: string; category: string; build: () => WorkspaceTheme }> = {
  [USERTASKS_SITE_PRESET_ID]: {
    name: 'UserTasks',
    description: 'The UserTasks website look: charcoal and white, brand amber actions, Inter, a near-black sidebar and the hero\'s warm glow and fading grid behind page headers',
    category: 'UserTasks',
    build: usertasksSiteTheme,
  },
  [USERTASKS_GRID_PRESET_ID]: {
    name: 'UserTasks Grid',
    description: 'UserTasks with the website hero on the sidebar too: the fading grid with a warm amber glow at the top and a faint violet one lower down',
    category: 'UserTasks',
    build: usertasksGridTheme,
  },
}

/** Template id for a marketplace preset ("Corporate Blue" → "corporate-blue"). */
const marketplaceId = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

export interface ThemeTemplate {
  id: string
  name: string
  description: string
  category: string
}

/** Every built-in starting point: the native presets (UserTasks), the 37 legacy themes, then the marketplace presets. */
export const THEME_TEMPLATES: ThemeTemplate[] = [
  ...Object.entries(NATIVE_PRESETS).map(([id, p]) => ({ id, name: p.name, description: p.description, category: p.category })),
  ...THEMES.map((t) => ({ id: t.id, name: t.name, description: t.description, category: 'Built-in' })),
  ...THEME_PRESETS.map((p) => ({ id: marketplaceId(p.name), name: p.name, description: p.description, category: p.category })),
]

const cache = new Map<string, WorkspaceTheme>()

/**
 * WorkspaceTheme for a built-in template id, or null for an unknown id.
 * Returns a fresh copy (callers may edit it).
 */
export function presetToWorkspaceTheme(id: string): WorkspaceTheme | null {
  let theme = cache.get(id)
  if (!theme) {
    const legacy = THEMES.find((t) => t.id === id)
    const native = Object.prototype.hasOwnProperty.call(NATIVE_PRESETS, id) ? NATIVE_PRESETS[id] : undefined
    if (native) {
      theme = native.build()
    } else if (legacy) {
      theme = legacyToWorkspaceTheme(legacy, PRESET_EXTRAS[id] ?? {}, id)
    } else {
      const market = THEME_PRESETS.find((p) => marketplaceId(p.name) === id)
      if (!market) return null
      theme = legacyToWorkspaceTheme(
        { id, name: market.name, description: market.description, colors: market.colors, dark: market.dark, components: market.components },
        {},
        id,
      )
    }
    // Templates must satisfy the same schema as stored themes.
    theme = WorkspaceThemeSchema.parse(theme)
    cache.set(id, theme)
  }
  return structuredClone(theme)
}

/** The platform default theme: UserTasks (the website look, DEFAULT_THEME_PRESET_ID). */
export function defaultWorkspaceTheme(): WorkspaceTheme {
  return presetToWorkspaceTheme(DEFAULT_THEME_PRESET_ID)!
}

/** Elevation presets of the theme designer (Shape & elevation), also listed by the Agent's theme reference. */
export const WORKSPACE_SHADOW_PRESETS: Array<{ id: string; label: string; value: WorkspaceTheme['shadows'] }> = [
  { id: 'none', label: 'Flat', value: { sm: 'none', md: 'none', lg: 'none', xl: 'none', card: 'none' } },
  { id: 'soft', label: 'Soft', value: DEFAULT_SHADOWS },
  { id: 'crisp', label: 'Crisp', value: {
    sm: '0 1px 0 rgba(0,0,0,0.08)', md: '0 1px 2px rgba(0,0,0,0.12)', lg: '0 2px 4px rgba(0,0,0,0.14)', xl: '0 4px 8px rgba(0,0,0,0.16)', card: '0 1px 0 rgba(0,0,0,0.08)',
  } },
  { id: 'deep', label: 'Deep', value: {
    sm: '0 2px 4px rgba(0,0,0,0.08)', md: '0 6px 16px rgba(0,0,0,0.12)', lg: '0 16px 40px rgba(0,0,0,0.16)', xl: '0 28px 64px rgba(0,0,0,0.22)', card: '0 6px 16px rgba(0,0,0,0.10)',
  } },
]
