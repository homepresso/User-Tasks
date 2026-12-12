import { onColor } from '@/lib/theme/legibility'
import { parseColor } from '@/lib/theme/colors'
import { resolveStorageUrl } from '@/lib/storage/refs'
import { APP_HEADER_STYLES, brandColorFor, readableOnFill, type AppHeaderStyle } from './brand'
import { HEADER_HEIGHTS, HEADER_OUTLINE_RADIUS_PX, readHeaderBackground, type HeaderBackground, type HeaderHeight, type HeaderImagePosition, type HeaderTextMode } from './header-background'

/**
 * How an app header is drawn (pure, client-safe; __tests__/apps-header-background.test.ts):
 * nav.header_style + nav.header_background + nav.banner_url + nav.header_height
 * → the box's inline CSS and the flags the header component keys on.
 *
 * Styles without header_background options return no inline CSS (plain,
 * tinted, band and colored are drawn by their classes in components/apps/apps.css,
 * exactly as before); the banner without image options keeps its original
 * left-to-right surface fade.
 *
 * Colours: fills keep the colour given and put black or white text on it
 * (auto: whichever reads better on every fill — lib/theme/legibility.ts
 * onColor); pattern and outline marks are moved per mode until they reach
 * 3:1 on the card surfaces (brandColorFor), picked by apps.css from
 * --app-hdr-mark-l / -d, so they work in light and dark mode.
 */

export interface HeaderLook {
  style: AppHeaderStyle
  /** Drawn in a box (padding, rounded corners) rather than on the page. */
  boxed: boolean
  /** The title and header actions take a fixed colour (currentColor washes) instead of the theme text colours. */
  onColor: boolean
  /** Inline CSS for the box (undefined: the classes alone draw it). */
  css: Record<string, string> | undefined
  height: HeaderHeight
  /** Built-in pattern (data-app-header-pattern). */
  pattern: HeaderBackground['pattern'] | null
}

const HEX_RE = /^#[0-9a-f]{6}$/i
const hexOrNull = (v: unknown) => (typeof v === 'string' && HEX_RE.test(v) ? v : null)

/** The banner's original look (no image options): the image under a fade of the page surface on the left. */
export function legacyBannerCss(url: string): Record<string, string> {
  return { backgroundImage: `linear-gradient(to right, color-mix(in oklab, var(--theme-surface) 85%, transparent), transparent), url("${cssUrl(url)}")`, backgroundSize: 'cover', backgroundPosition: 'center' }
}

/** A URL safe inside url("…") (an uploaded image's storage:// reference resolved to its /files address; quotes, backslashes and line breaks escaped). */
export function cssUrl(url: string): string {
  return resolveStorageUrl(url).replace(/[\\"\n\r]/g, (c) => (c === '\n' ? '%0A' : c === '\r' ? '%0D' : `\\${c}`))
}

/** Text on fills: auto → black or white, whichever reads on all of them. */
export function headerTextOn(mode: HeaderTextMode | undefined, fills: string[]): string {
  if (mode === 'light') return '#ffffff'
  if (mode === 'dark') return '#000000'
  const hexes = fills.filter((f) => HEX_RE.test(f))
  if (!hexes.length) return '#ffffff'
  if (hexes.length === 1) return readableOnFill(hexes[0])
  return onColor(...hexes).toLowerCase() === '#ffffff' ? '#ffffff' : '#000000'
}

const DIRECTION_CSS: Record<string, string> = {
  'to-right': 'to right', 'to-left': 'to left', 'to-bottom': 'to bottom', 'to-top': 'to top', 'to-bottom-right': 'to bottom right', 'to-top-right': 'to top right',
}
const POSITION_CSS: Record<HeaderImagePosition, string> = {
  center: 'center', top: 'center top', bottom: 'center bottom', left: 'left center', right: 'right center',
  'top-left': 'left top', 'top-right': 'right top', 'bottom-left': 'left bottom', 'bottom-right': 'right bottom',
}

function rgba(hex: string, opacityPct: number): string {
  const c = parseColor(hex)
  if (!c) return 'transparent'
  return `rgb(${c.r} ${c.g} ${c.b} / ${Math.max(0, Math.min(90, opacityPct)) / 100})`
}

/** Mode-safe mark variables for a custom pattern / outline colour (apps.css picks -l / -d). */
function markVars(color: string | null): Record<string, string> {
  if (!color) return {}
  return { '--app-hdr-mark-l': brandColorFor(color, 'light'), '--app-hdr-mark-d': brandColorFor(color, 'dark') }
}

/** Opacity at or above which an overlay tint decides the automatic text colour. */
export const OVERLAY_TEXT_THRESHOLD = 45

export function headerLook(app: { color?: string | null; nav?: Record<string, unknown> | null }): HeaderLook {
  const nav = (app.nav ?? {}) as Record<string, unknown>
  const style: AppHeaderStyle = (APP_HEADER_STYLES as readonly string[]).includes(String(nav.header_style ?? '')) ? nav.header_style as AppHeaderStyle : 'plain'
  const bg = readHeaderBackground(nav.header_background)
  const height: HeaderHeight = (HEADER_HEIGHTS as readonly string[]).includes(String(nav.header_height ?? '')) ? nav.header_height as HeaderHeight : 'normal'
  const accent = hexOrNull(app.color)
  const secondary = hexOrNull(nav.secondary_color)
  const out: HeaderLook = { style, boxed: false, onColor: false, css: undefined, height, pattern: null }

  switch (style) {
    case 'plain': return out
    case 'tinted': return { ...out, boxed: true }
    case 'band': return { ...out, boxed: true, onColor: true }
    case 'colored': {
      const color = hexOrNull(bg.color)
      if (!color && !bg.text) return { ...out, boxed: true, onColor: true }
      // A custom colour (or a forced text colour on the accent).
      const fill = color ?? accent
      const css: Record<string, string> = fill ? { background: fill, color: headerTextOn(bg.text, [fill]) } : { color: headerTextOn(bg.text, []) }
      return { ...out, boxed: true, onColor: true, css }
    }
    case 'gradient': {
      const dir = DIRECTION_CSS[bg.gradient_direction ?? 'to-right'] ?? 'to right'
      const from = hexOrNull(bg.gradient_from) ?? accent
      const to = hexOrNull(bg.gradient_to) ?? (from === accent ? secondary : null)
      if (!from) {
        // No colours at all: the theme primary into the secondary (or a deeper primary), in the primary's text colour.
        const start = 'var(--app-accent, var(--theme-primary))'
        const css: Record<string, string> = {
          background: `linear-gradient(${dir}, ${start}, var(--app-secondary, color-mix(in oklab, ${start} 70%, #000)))`,
          color: bg.text === 'dark' ? '#000000' : bg.text === 'light' ? '#ffffff' : 'var(--app-accent-fg, var(--theme-on-primary))',
        }
        return { ...out, boxed: true, onColor: true, css }
      }
      const end = to ?? null
      const endCss = end ?? `color-mix(in oklab, ${from} 68%, ${readableOnFill(from) === '#ffffff' ? '#000' : '#fff'})`
      return { ...out, boxed: true, onColor: true, css: { background: `linear-gradient(${dir}, ${from}, ${endCss})`, color: headerTextOn(bg.text, end ? [from, end] : [from]) } }
    }
    case 'banner': {
      const url = typeof nav.banner_url === 'string' ? nav.banner_url.trim() : ''
      if (!url) return out
      const hasOptions = bg.image_fit !== undefined || bg.image_position !== undefined || bg.overlay_color != null || bg.overlay_opacity !== undefined || bg.text !== undefined
      if (!hasOptions) return { ...out, boxed: true, css: legacyBannerCss(url) }
      const overlay = hexOrNull(bg.overlay_color)
      const opacity = overlay ? (bg.overlay_opacity ?? 40) : 0
      const layers: string[] = []
      let color: string | null = null
      let shadow: string | null = null
      if (overlay && opacity > 0) layers.push(`linear-gradient(${rgba(overlay, opacity)}, ${rgba(overlay, opacity)})`)
      const mode = bg.text ?? 'auto'
      if (mode === 'auto') {
        if (overlay && opacity >= OVERLAY_TEXT_THRESHOLD) color = readableOnFill(overlay)
        // A light or no tint: the original surface fade keeps the theme text readable.
        else layers.push('linear-gradient(to right, color-mix(in oklab, var(--theme-surface) 85%, transparent), transparent)')
      } else {
        color = mode === 'light' ? '#ffffff' : '#000000'
        if (!(overlay && opacity >= OVERLAY_TEXT_THRESHOLD)) shadow = mode === 'light' ? '0 1px 3px rgb(0 0 0 / 0.65)' : '0 1px 3px rgb(255 255 255 / 0.75)'
      }
      const fit = bg.image_fit ?? 'cover'
      const css: Record<string, string> = {
        backgroundImage: [...layers, `url("${cssUrl(url)}")`].join(', '),
        backgroundSize: fit,
        backgroundPosition: POSITION_CSS[bg.image_position ?? 'center'],
        backgroundRepeat: 'no-repeat',
      }
      // Contain leaves bands beside the image: fill them with the tint (or the card surface).
      if (fit === 'contain') css.backgroundColor = overlay ?? 'var(--theme-card-bg, var(--color-panel))'
      if (color) css.color = color
      if (shadow) css.textShadow = shadow
      return { ...out, boxed: true, onColor: color !== null, css }
    }
    case 'pattern': {
      const color = hexOrNull(bg.color)
      return { ...out, boxed: true, pattern: bg.pattern ?? 'dots', css: color ? markVars(color) : undefined }
    }
    case 'outline': {
      const color = hexOrNull(bg.color)
      const css: Record<string, string> = { ...markVars(color), borderWidth: `${bg.border_width ?? 2}px` }
      if (bg.border_radius) css.borderRadius = `${HEADER_OUTLINE_RADIUS_PX[bg.border_radius]}px`
      return { ...out, boxed: true, css }
    }
  }
}
